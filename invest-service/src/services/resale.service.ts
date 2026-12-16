import { Types } from 'mongoose';
import { config } from '../config';
import {
    AccountStatus, IInvestAccount, IInvestListing, IInvestTrade, InvestAccount, InvestHolding, InvestListing, InvestPartEvent, InvestTrade,
} from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { oid } from './accounts.service';
import { audit, SYSTEM } from './audit';
import { getBuyer, isRefusal, memberNames, openFinanceCase, pushMember, verifyMemberCode, walletCredits, walletSpend, walletSpendRefund } from './clients';
import { costOf, tradeEvents } from './earnings.service';
import { round2 } from './money';
import { assertBuyer, ensureHolding } from './purchase.service';

/**
 * Resale of parts between members. The buyer pays from their Invest wallet; the seller is credited
 * on theirs, minus SBC's fee. Neither sees who the other is.
 *
 * No transactions: every reservation enters a `holds` list in the same write as the count it
 * changes, and leaves it the same way, so each one counts once whatever crashes. A trade goes
 * pending → paid (the debit is certain) → completed; once paid it can only go forward.
 */
const log = childLogger('Resale');
const LIVE = [AccountStatus.SELLING, AccountStatus.PAUSED, AccountStatus.ACTIVE];
const MAX_OPEN_LISTINGS = 10;
const RETRY_MS = 2 * 60_000;
const GIVE_UP_MS = 15 * 60_000;
const DAY = 86_400_000;
const fmt = (n: number) => n.toLocaleString('fr-FR');
const label = (n: number) => `${n} part${n > 1 ? 's' : ''}`;
const KEY = /^[A-Za-z0-9_-]{8,100}$/;

export const resaleOpenFor = (userId: string) =>
    config.resale.mode === 'on' || (config.resale.mode === 'allowlist' && config.sales.allowlist.has(userId));
const assertOpen = (userId: string) => {
    if (!resaleOpenFor(userId)) throw new AppError('La revente de parts n’est pas encore ouverte.', 423, 'RESALE_CLOSED');
};
export const priceBounds = (unitPrice: number) => ({
    min: Math.max(1, Math.ceil((unitPrice * config.resale.minPct) / 100)), max: Math.floor((unitPrice * config.resale.maxPct) / 100),
});
export const feeOf = (amount: number) => Math.floor((amount * config.resale.feePct) / 100);

export const presentListing = (l: IInvestListing | Record<string, any>, x: { accountName?: string | null; unitPrice?: number | null; mine?: boolean } = {}) => ({
    _id: String(l._id), accountId: String(l.accountId), accountName: x.accountName ?? null, unitPrice: x.unitPrice ?? null, parts: l.parts, available: l.available, pricePerPart: l.pricePerPart,
    status: l.status === 'opening' ? 'open' : l.status, mine: Boolean(x.mine), closedReason: l.closedReason ?? null, createdAt: l.createdAt,
});
/** Seen from one side: what they paid, or what they received after the fee. */
export const presentTrade = (t: IInvestTrade | Record<string, any>, userId: string, accountName?: string | null) => {
    const side = String(t.buyerId) === userId ? 'buy' : 'sell';
    return {
        _id: String(t._id), accountId: String(t.accountId), accountName: accountName ?? null, side, parts: t.parts, pricePerPart: t.pricePerPart,
        amount: side === 'buy' ? t.amount : t.amount - t.fee, fee: side === 'sell' ? t.fee : 0, status: t.status === 'paid' ? 'pending' : t.status, failure: side === 'buy' ? t.failure ?? null : null,
        createdAt: t.createdAt, completedAt: t.completedAt ?? null,
    };
};

const needCode = async (userId: string, raw: unknown) => {
    const code = String(raw ?? '').trim();
    if (!code) throw new AppError('Entrez le code de votre application d’authentification.', 403, 'AUTHENTICATOR_CODE_REQUIRED');
    await verifyMemberCode(userId, code);
};

// ---------------- sell ----------------

/** Parts a member may put up for sale now: kept long enough (oldest leave first), not listed yet. */
export const sellable = async (accountId: Types.ObjectId, userId: Types.ObjectId, now = new Date()) => {
    const h = await InvestHolding.findOne({ accountId, userId }).select('parts listedParts').lean();
    if (!h || h.parts <= 0) return { parts: h?.parts ?? 0, listed: h?.listedParts ?? 0, sellable: 0, nextAt: null as Date | null };
    const cutoff = new Date(now.getTime() - config.resale.holdDays * DAY);
    const ev = await InvestPartEvent.find({ accountId, userId }).select('delta at').sort({ at: 1 }).lean();
    const old = ev.filter((e) => e.delta > 0 && e.at <= cutoff).reduce((s, e) => s + e.delta, 0);
    const gone = -ev.filter((e) => e.delta < 0).reduce((s, e) => s + e.delta, 0);
    const listed = h.listedParts ?? 0;
    const next = ev.find((e) => e.delta > 0 && e.at > cutoff);
    return {
        parts: h.parts, listed, sellable: Math.max(0, Math.min(h.parts, old - gone) - listed),
        nextAt: next ? new Date(new Date(next.at).getTime() + config.resale.holdDays * DAY) : null,
    };
};

/** Matches a holding's listed count; a missing field counts as 0. */
export const listedIs = (n: number) => (n ? n : { $in: [0, null] as any[] });

export const createListing = async (userId: string, body: Record<string, any>) => {
    const key = String(body?.idempotencyKey ?? '').trim();
    if (!KEY.test(key)) throw new AppError('Clé de requête invalide.', 400, 'BAD_REQUEST');
    const uid = new Types.ObjectId(userId);
    const existing = await InvestListing.findOne({ sellerId: uid, idempotencyKey: key });
    if (existing) return presentListing(existing, { mine: true });
    assertOpen(userId);
    const a = await InvestAccount.findById(oid(body?.accountId));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (!LIVE.includes(a.status) || (a.endsAt && a.endsAt <= new Date())) throw new AppError('Les parts de ce compte ne se revendent plus.', 409, 'RESALE_OVER');
    const parts = Number(body?.parts), price = Number(body?.pricePerPart);
    const { min, max } = priceBounds(a.unitPrice);
    if (!Number.isInteger(parts) || parts < 1) throw new AppError('Choisissez un nombre de parts.', 400, 'BAD_PARTS');
    if (!Number.isInteger(price) || price < min || price > max) throw new AppError(`Prix par part : entre ${fmt(min)} et ${fmt(max)} F.`, 400, 'BAD_PRICE', { min, max });
    const seller = await getBuyer(userId);
    if (!seller || seller.unavailable) throw new AppError('Ce compte ne peut pas vendre de parts.', 403, 'ACCOUNT_UNAVAILABLE');
    if (seller.frozen) throw new AppError('Votre compte est en cours de vérification : vente impossible pour le moment. Contactez le support depuis « Aide ».', 403, 'ACCOUNT_FROZEN');
    if (await InvestListing.countDocuments({ sellerId: uid, status: { $in: ['opening', 'open'] } }) >= MAX_OPEN_LISTINGS) throw new AppError(`Vous avez déjà ${MAX_OPEN_LISTINGS} offres en ligne.`, 409, 'TOO_MANY_LISTINGS');
    const s = await sellable(a._id, uid);
    if (s.sellable < parts) {
        throw new AppError(
            s.sellable > 0 ? `Vous pouvez revendre ${label(s.sellable)} aujourd’hui.` : s.nextAt ? `Vos parts se revendent ${config.resale.holdDays} jours après leur achat.` : 'Vous n’avez pas de part à revendre.',
            409, 'NOT_SELLABLE', { sellable: s.sellable, nextAt: s.nextAt },
        );
    }
    await needCode(userId, body?.authCode);
    let l: IInvestListing;
    try {
        l = await InvestListing.create({ accountId: a._id, sellerId: uid, parts, available: parts, pricePerPart: price, status: 'opening', idempotencyKey: key });
    } catch (err: any) {
        if (err?.code !== 11000) throw err;
        return presentListing((await InvestListing.findOne({ sellerId: uid, idempotencyKey: key }))!, { mine: true });
    }
    // On the listed count read above: two offers at once cannot both take the same parts.
    // Parts bought before the resale existed have no `listedParts` at all: that is 0.
    const h = await InvestHolding.updateOne(
        { accountId: a._id, userId: uid, listedParts: listedIs(s.listed), $expr: { $gte: [{ $subtract: ['$parts', { $ifNull: ['$listedParts', 0] }] }, parts] }, holds: { $ne: l._id } },
        { $inc: { listedParts: parts }, $push: { holds: l._id } },
    );
    if (h.modifiedCount !== 1) {
        await InvestListing.updateOne({ _id: l._id, status: 'opening' }, { $set: { status: 'cancelled', available: 0, releasedParts: 0, releasedAt: new Date(), closedReason: 'Parts déjà en vente' } });
        throw new AppError('Vos parts ont bougé entre-temps. Réessayez.', 409, 'CONFLICT');
    }
    await InvestListing.updateOne({ _id: l._id, status: 'opening' }, { $set: { status: 'open' } });
    await audit({ actor: { role: 'member', userId }, action: 'listing.created', accountId: a._id, after: { listingId: String(l._id), parts, pricePerPart: price } });
    return presentListing({ ...(l as any).toObject(), status: 'open' }, { accountName: a.name, unitPrice: a.unitPrice, mine: true });
};

/** Gives the unsold parts of an ended listing back to the seller, once. */
const releaseListing = async (l: IInvestListing) => {
    await InvestHolding.updateOne({ accountId: l.accountId, userId: l.sellerId, holds: l._id }, { $inc: { listedParts: -(l.releasedParts ?? 0) }, $pull: { holds: l._id } });
    await InvestListing.updateOne({ _id: l._id }, { $set: { releasedAt: new Date() } });
};

/** Ends a listing nobody is buying from right now. false: a purchase is in progress (or it is over). */
const endListing = async (id: Types.ObjectId, status: 'cancelled' | 'sold', reason: string | null): Promise<boolean> => {
    const l = await InvestListing.findOneAndUpdate(
        { _id: id, status: 'open', holds: { $size: 0 }, ...(status === 'sold' ? { available: 0 } : {}) },
        [{ $set: { status, releasedParts: '$available', available: 0, closedReason: { $literal: reason }, updatedAt: new Date() } }], { new: true },
    );
    if (!l) return false;
    await releaseListing(l);
    return true;
};

export const cancelListing = async (userId: string, id: string) => {
    const l = await InvestListing.findOne({ _id: oid(id, 'Offre'), sellerId: new Types.ObjectId(userId) });
    if (!l) throw new AppError('Offre introuvable.', 404, 'NOT_FOUND');
    if (l.status === 'cancelled' || l.status === 'sold') return presentListing(l, { mine: true });
    if (!(await endListing(l._id, 'cancelled', 'Retirée par vous'))) throw new AppError('Un achat de cette offre est en cours. Réessayez dans un instant.', 409, 'TRADE_IN_PROGRESS');
    await audit({ actor: { role: 'member', userId }, action: 'listing.cancelled', accountId: l.accountId, after: { listingId: String(l._id) } });
    return presentListing((await InvestListing.findById(l._id))!, { mine: true });
};

export const cancelListingsOf = async (accountId: Types.ObjectId, reason: string) => {
    for (const l of await InvestListing.find({ accountId, status: 'open' }).select('_id').lean()) await endListing(l._id, 'cancelled', reason);
};

// ---------------- buy ----------------

const takeOff = async (t: IInvestTrade, status: 'failed', failure: string) => {
    const x = await InvestTrade.findOneAndUpdate({ _id: t._id, status: 'pending' }, { $set: { status, failure } }, { new: true });
    if (x) await releaseTrade(x);
    return Boolean(x);
};
/** A failed trade: its parts back on the listing, its room back under the buyer's cap. Once each. */
const releaseTrade = async (t: IInvestTrade) => {
    await InvestListing.updateOne({ _id: t.listingId, holds: t._id }, { $inc: { available: t.parts }, $pull: { holds: t._id } });
    await InvestHolding.updateOne({ accountId: t.accountId, userId: t.buyerId, holds: t._id }, { $inc: { reservedParts: -t.parts }, $pull: { holds: t._id } });
    await InvestTrade.updateOne({ _id: t._id }, { $set: { releasedAt: new Date() } });
};

export const buyListing = async (userId: string, listingId: string, body: Record<string, any>) => {
    const key = String(body?.idempotencyKey ?? '').trim();
    if (!KEY.test(key)) throw new AppError('Clé de requête invalide.', 400, 'BAD_REQUEST');
    const uid = new Types.ObjectId(userId);
    const lid = oid(listingId, 'Offre');
    const existing = await InvestTrade.findOne({ buyerId: uid, idempotencyKey: key });
    if (existing) {
        if (!existing.listingId.equals(lid)) throw new AppError('Clé de requête déjà utilisée pour un autre achat.', 409, 'IDEMPOTENCY_MISMATCH');
        return presentTrade(existing, userId);
    }
    assertOpen(userId);
    const l = await InvestListing.findById(lid);
    if (!l || l.status !== 'open') throw new AppError('Cette offre n’est plus disponible.', 409, 'LISTING_OVER');
    if (l.sellerId.equals(uid)) throw new AppError('C’est votre propre offre.', 409, 'OWN_LISTING');
    const a = await InvestAccount.findById(l.accountId);
    if (!a || !LIVE.includes(a.status) || (a.endsAt && a.endsAt <= new Date())) throw new AppError('Les parts de ce compte ne se revendent plus.', 409, 'RESALE_OVER');
    const parts = Number(body?.parts);
    if (!Number.isInteger(parts) || parts < 1 || parts > l.available) throw new AppError(l.available > 0 ? `Choisissez entre 1 et ${fmt(l.available)} parts.` : 'Cette offre n’est plus disponible.', l.available > 0 ? 400 : 409, l.available > 0 ? 'BAD_PARTS' : 'LISTING_OVER');
    // The price the buyer saw: an offer's price never changes, this guards a mixed-up screen.
    if (body?.pricePerPart !== undefined && Number(body.pricePerPart) !== l.pricePerPart) throw new AppError('Le prix affiché n’est plus le bon. Rechargez la page.', 409, 'PRICE_CHANGED', { pricePerPart: l.pricePerPart });
    if (!a.infoSheet || Number(body?.infoSheetVersion) !== a.infoSheet.version) {
        throw new AppError('La fiche d’information a changé : lisez-la et acceptez-la à nouveau.', 409, 'INFO_SHEET_CHANGED', { version: a.infoSheet?.version ?? null });
    }
    await assertBuyer(userId, a);
    const recent = await InvestTrade.countDocuments({ buyerId: uid, createdAt: { $gt: new Date(Date.now() - 3_600_000) } });
    if (recent >= config.purchasesPerHour) throw new AppError('Trop d’achats en une heure. Réessayez plus tard.', 429, 'PURCHASE_LIMIT');
    try {
        await needCode(userId, body?.authCode);
    } catch (err) {
        // The same tap twice: the first one used the code (recorded just after it was accepted).
        for (const wait of [0, 250]) {
            if (wait) await new Promise((r) => setTimeout(r, wait));
            const same = await InvestTrade.findOne({ buyerId: uid, idempotencyKey: key });
            if (same) return presentTrade(same, userId, a.name);
        }
        throw err;
    }
    const amount = parts * l.pricePerPart;
    let t: IInvestTrade;
    try {
        t = await InvestTrade.create({
            listingId: l._id, accountId: a._id, sellerId: l.sellerId, buyerId: uid, parts, pricePerPart: l.pricePerPart, amount, fee: feeOf(amount),
            status: 'pending', idempotencyKey: key, infoSheetVersion: a.infoSheet.version, infoSheetAcceptedAt: new Date(),
        });
    } catch (err: any) {
        if (err?.code !== 11000) throw err;
        return presentTrade((await InvestTrade.findOne({ buyerId: uid, idempotencyKey: key }))!, userId, a.name);
    }
    await ensureHolding(a._id, uid);
    const cap = await InvestHolding.updateOne(
        { accountId: a._id, userId: uid, holds: { $ne: t._id }, $expr: { $lte: [{ $add: ['$parts', '$reservedParts', parts] }, a.maxPartsPerMember] } },
        { $inc: { reservedParts: parts }, $push: { holds: t._id } },
    );
    if (cap.modifiedCount !== 1) {
        await takeOff(t, 'failed', 'MEMBER_CAP_REACHED');
        throw new AppError(`Maximum ${fmt(a.maxPartsPerMember)} parts de ce compte par membre.`, 409, 'MEMBER_CAP_REACHED');
    }
    const took = await InvestListing.updateOne({ _id: l._id, status: 'open', available: { $gte: parts }, holds: { $ne: t._id } }, { $inc: { available: -parts }, $push: { holds: t._id } });
    if (took.modifiedCount !== 1) {
        await takeOff(t, 'failed', 'LISTING_OVER');
        throw new AppError('Un autre membre vient d’acheter ces parts.', 409, 'LISTING_OVER');
    }
    await audit({ actor: { role: 'member', userId }, action: 'trade.started', accountId: a._id, after: { tradeId: String(t._id), parts, amount } });
    await payTrade(t, a.name, true);
    return presentTrade((await InvestTrade.findById(t._id))!, userId, a.name);
};

/** Debits the buyer's Invest wallet (once per reference), then carries the trade through. */
const payTrade = async (t: IInvestTrade, accountName: string, first: boolean) => {
    await InvestTrade.updateOne({ _id: t._id }, { $set: { attemptAt: new Date() } });
    try {
        await walletSpend({ userId: String(t.buyerId), amount: t.amount, reference: `invest-trade:${t._id}`, description: `SBC Invest : ${label(t.parts)} de ${accountName} (revente)` });
    } catch (err: any) {
        if (isRefusal(err)) {
            await takeOff(t, 'failed', err.code ?? 'REFUSED');
            if (first) throw err;
            return;
        }
        log.warn({ tradeId: String(t._id), message: err?.message }, 'wallet debit outcome unknown: the sweeper will retry');
        return;
    }
    // The seller's average cost of these parts leaves with them (« investi », early closure).
    const c = (await costOf(t.sellerId)).get(String(t.accountId));
    const sellerCost = c && c.parts > 0 ? round2((c.cost * Math.min(t.parts, c.parts)) / c.parts) : 0;
    const paid = await InvestTrade.findOneAndUpdate({ _id: t._id, status: 'pending' }, { $set: { status: 'paid', executedAt: new Date(), sellerCost } }, { new: true });
    const cur = paid ?? await InvestTrade.findById(t._id);
    if (cur?.status === 'paid') { await carryThrough(cur, accountName); return; }
    if (cur?.status === 'failed') {
        // Given up meanwhile (the sweeper): the money goes back.
        await walletSpendRefund({ userId: String(t.buyerId), reference: `invest-trade:${t._id}`, description: 'SBC Invest : achat annulé' });
    }
};

/** A paid trade: parts, history, seller's money. Every step can be repeated. */
const carryThrough = async (t: IInvestTrade, accountName: string): Promise<boolean> => {
    await InvestHolding.updateOne({ accountId: t.accountId, userId: t.buyerId, applied: { $ne: t._id } }, { $inc: { parts: t.parts, reservedParts: -t.parts }, $push: { applied: t._id }, $pull: { holds: t._id } });
    await InvestHolding.updateOne({ accountId: t.accountId, userId: t.buyerId, firstPaidAt: null }, { $set: { firstPaidAt: t.executedAt } });
    await InvestHolding.updateOne({ accountId: t.accountId, userId: t.sellerId, applied: { $ne: t._id } }, { $inc: { parts: -t.parts, listedParts: -t.parts }, $push: { applied: t._id } });
    await tradeEvents(t);
    await InvestListing.updateOne({ _id: t.listingId, holds: t._id }, { $pull: { holds: t._id } });
    await endListing(t.listingId, 'sold', null);
    const net = t.amount - t.fee;
    let failure: string | null = null;
    try {
        const { results } = net > 0 ? await walletCredits({ items: [{ userId: String(t.sellerId), amount: net, reference: `invest-trade:${t._id}:sell` }], source: 'invest-sale', description: `SBC Invest : vente de ${label(t.parts)} de ${accountName}` }) : { results: [{ ok: true } as any] };
        if (!results[0]?.ok) {
            if (results[0]?.code !== 'USER_NOT_FOUND') return false; // the job tries again
            failure = 'SELLER_GONE';
            await openFinanceCase({ dedupKey: `invest-trade-seller:${t._id}`, severity: 'critical', amount: net, summary: `SBC Invest : le vendeur de ${label(t.parts)} (${accountName}) n’existe plus ; ${net} F ne lui ont pas été versés.` });
        }
    } catch (err: any) {
        log.warn({ tradeId: String(t._id), message: err?.message }, 'seller not credited yet: the job resumes it');
        return false;
    }
    const done = await InvestTrade.updateOne({ _id: t._id, status: 'paid' }, { $set: { status: 'completed', completedAt: new Date(), failure } });
    if (done.modifiedCount === 1) {
        await audit({ actor: SYSTEM, action: 'trade.completed', accountId: t.accountId, after: { tradeId: String(t._id), parts: t.parts, amount: t.amount, fee: t.fee } });
        await pushMember(String(t.buyerId), 'SBC Invest : parts achetées', `${label(t.parts)} de ${accountName} sont à vous.`, `invest-trade-${t._id}`, '/invest');
        await pushMember(String(t.sellerId), 'SBC Invest : parts vendues', `Votre offre sur ${accountName} a trouvé un acheteur. L’argent est sur votre portefeuille Invest.`, `invest-sale-${t._id}`, '/invest/portefeuille');
    }
    return true;
};

/** Trades and listings a crash or an unanswered call left in the middle. */
export const sweepResale = async (): Promise<number> => {
    const now = Date.now();
    let n = 0;
    const name = async (id: Types.ObjectId) => (await InvestAccount.findById(id).select('name').lean())?.name ?? '';
    const quiet = { updatedAt: { $lt: new Date(now - RETRY_MS) } };
    for (const t of await InvestTrade.find({ status: { $in: ['pending', 'paid'] }, ...quiet }).sort({ _id: 1 }).limit(50)) {
        try {
            if (t.status === 'paid') { if (await carryThrough(t, await name(t.accountId))) n++; continue; }
            const held = await InvestListing.exists({ _id: t.listingId, holds: t._id });
            if (held && t.attemptAt && now - t.createdAt.getTime() < GIVE_UP_MS) { await payTrade(t, await name(t.accountId), false); n++; continue; }
            // Never attempted, or too long ago: anything taken goes back, under the same reference.
            await walletSpendRefund({ userId: String(t.buyerId), reference: `invest-trade:${t._id}`, description: 'SBC Invest : achat annulé' });
            if (await takeOff(t, 'failed', 'TIMEOUT')) n++;
        } catch (err: any) { log.warn({ tradeId: String(t._id), message: err?.message }, 'resale sweep failed'); }
    }
    for (const t of await InvestTrade.find({ status: 'failed', releasedAt: null, ...quiet }).limit(50)) { await releaseTrade(t); n++; }
    for (const l of await InvestListing.find({ status: 'opening', ...quiet }).limit(50)) {
        const held = await InvestHolding.exists({ accountId: l.accountId, userId: l.sellerId, holds: l._id });
        await InvestListing.updateOne({ _id: l._id, status: 'opening' }, held ? { $set: { status: 'open' } } : { $set: { status: 'cancelled', available: 0, releasedParts: 0, releasedAt: new Date(), closedReason: 'Non publiée' } });
        n++;
    }
    for (const l of await InvestListing.find({ status: { $in: ['cancelled', 'sold'] }, releasedAt: null, ...quiet }).limit(50)) { await releaseListing(l); n++; }
    for (const l of await InvestListing.find({ status: 'open', available: 0, holds: { $size: 0 } }).select('_id').limit(50).lean()) if (await endListing(l._id, 'sold', null)) n++;
    return n;
};

// ---------------- reads ----------------

const accountsOf = async (ids: Types.ObjectId[]) => new Map((ids.length ? await InvestAccount.find({ _id: { $in: ids } }).select('name unitPrice').lean() : []).map((a) => [String(a._id), a as IInvestAccount]));

export const market = async (userId: string, q: Record<string, any>) => {
    if (!resaleOpenFor(userId)) return { open: false, listings: [], next: null };
    const filter: Record<string, unknown> = { status: 'open', available: { $gt: 0 } };
    if (q.accountId) filter.accountId = oid(q.accountId);
    const page = Math.max(1, Math.min(200, Number(q.page) || 1));
    const rows = await InvestListing.find(filter).sort(q.accountId ? { pricePerPart: 1, _id: 1 } : { _id: -1 }).skip((page - 1) * 30).limit(30).lean();
    const acc = await accountsOf(rows.map((r) => r.accountId));
    return {
        open: true, page, next: rows.length === 30 ? page + 1 : null,
        listings: rows.map((l) => presentListing(l, { accountName: acc.get(String(l.accountId))?.name, unitPrice: acc.get(String(l.accountId))?.unitPrice, mine: String(l.sellerId) === userId })),
    };
};

export const myListings = async (userId: string) => {
    const uid = new Types.ObjectId(userId);
    const rows = await InvestListing.find({ sellerId: uid }).sort({ _id: -1 }).limit(50).lean();
    const held = await InvestHolding.find({ userId: uid, parts: { $gt: 0 } }).select('accountId').lean();
    const acc = await accountsOf([...rows.map((r) => r.accountId), ...held.map((h) => h.accountId)]);
    const can = await Promise.all(held.map(async (h) => {
        const a = acc.get(String(h.accountId));
        return { accountId: String(h.accountId), accountName: a?.name ?? null, unitPrice: a?.unitPrice ?? null, ...(await sellable(h.accountId, uid)), price: priceBounds(a?.unitPrice ?? 0) };
    }));
    return {
        open: resaleOpenFor(userId), feePct: config.resale.feePct, holdDays: config.resale.holdDays,
        listings: rows.map((l) => presentListing(l, { accountName: acc.get(String(l.accountId))?.name, unitPrice: acc.get(String(l.accountId))?.unitPrice, mine: true })),
        sellable: can,
    };
};

export const myTrades = async (userId: string) => {
    const uid = new Types.ObjectId(userId);
    const rows = await InvestTrade.find({ $or: [{ buyerId: uid }, { sellerId: uid, status: { $in: ['paid', 'completed'] } }] }).sort({ _id: -1 }).limit(50).lean();
    const acc = await accountsOf(rows.map((r) => r.accountId));
    return rows.map((t) => presentTrade(t, userId, acc.get(String(t.accountId))?.name));
};

export const adminTrades = async (q: Record<string, any>) => {
    const filter: Record<string, unknown> = {};
    if (q.accountId) filter.accountId = oid(q.accountId);
    if (['pending', 'paid', 'completed', 'failed'].includes(q.status)) filter.status = q.status;
    if (q.before && Types.ObjectId.isValid(String(q.before))) filter._id = { $lt: new Types.ObjectId(String(q.before)) };
    const rows = await InvestTrade.find(filter).sort({ _id: -1 }).limit(50).lean();
    const [acc, names] = await Promise.all([accountsOf(rows.map((r) => r.accountId)), memberNames(rows.flatMap((r) => [r.sellerId, r.buyerId]))]);
    return {
        trades: rows.map((t) => ({ _id: String(t._id), accountId: String(t.accountId), accountName: acc.get(String(t.accountId))?.name ?? null, sellerId: String(t.sellerId), sellerName: names.get(String(t.sellerId)) ?? null, buyerId: String(t.buyerId), buyerName: names.get(String(t.buyerId)) ?? null, parts: t.parts, pricePerPart: t.pricePerPart, amount: t.amount, fee: t.fee, status: t.status, failure: t.failure ?? null, createdAt: t.createdAt, completedAt: t.completedAt ?? null })),
        next: rows.length === 50 ? String(rows[49]._id) : null,
    };
};

export const adminListings = async (q: Record<string, any>) => {
    const filter: Record<string, unknown> = { status: ['open', 'sold', 'cancelled'].includes(q.status) ? q.status : 'open' };
    if (q.accountId) filter.accountId = oid(q.accountId);
    const rows = await InvestListing.find(filter).sort({ _id: -1 }).limit(100).lean();
    const [acc, names] = await Promise.all([accountsOf(rows.map((r) => r.accountId)), memberNames(rows.map((r) => r.sellerId))]);
    return { listings: rows.map((l) => ({ ...presentListing(l, { accountName: acc.get(String(l.accountId))?.name, unitPrice: acc.get(String(l.accountId))?.unitPrice }), sellerId: String(l.sellerId), sellerName: names.get(String(l.sellerId)) ?? null })) };
};
