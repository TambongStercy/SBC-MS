import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { config } from '../config';
import {
    AccountStatus, DistributionStatus, IInvestAccount, IInvestPurchase, InvestAccount, InvestCloseRefund, InvestDistribution, InvestHolding, InvestPurchase, PayMethod, PurchaseStatus,
} from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { available, oid, presentPublic } from './accounts.service';
import { Actor, audit, SYSTEM } from './audit';
import {
    creditBalance, getBuyer, getIntentState, InsufficientBalanceError, memberNames, openPurchaseIntent, pushMember, refundBalanceSpend,
    isRefusal, spendFromBalance, verifyMemberCode, walletSpend, walletSpendRefund,
} from './clients';
import { costOf, purchaseEvent } from './earnings.service';
import { trendOf } from './revenue.service';

const log = childLogger('Purchases');

/** One settler at a time per purchase; a crashed one is taken over after this. */
export const SETTLEMENT_LEASE_MS = 10 * 60_000;

const hashSignal = (v?: string) => (v ? createHmac('sha256', config.serviceSecret).update(`invest|${v}`).digest('hex').slice(0, 32) : undefined);
const fmt = (n: number) => n.toLocaleString('fr-FR');
const partsLabel = (n: number) => `${n} part${n > 1 ? 's' : ''}`;

export const presentPurchase = (p: IInvestPurchase | Record<string, any>, accountName?: string) => ({
    _id: String(p._id),
    accountId: String(p.accountId),
    accountName: accountName ?? null,
    parts: p.parts,
    unitPrice: p.unitPrice,
    amount: p.amount,
    method: p.method,
    status: p.status,
    reservedUntil: p.status === PurchaseStatus.PENDING ? p.reservedUntil : null,
    paymentSessionId: p.paymentSessionId ?? null,
    refund: p.refund ? { reason: p.refund.reason, at: p.refund.at ?? null } : null,
    createdAt: p.createdAt,
    settledAt: p.settledAt ?? null,
});

// ---------------- sales gate ----------------

/** INVEST_SALES_MODE: off (default) → nobody; allowlist → listed members only; on → everyone. */
export const salesOpenFor = (userId: string) =>
    config.sales.mode === 'on' || (config.sales.mode === 'allowlist' && config.sales.allowlist.has(userId));

const assertSalesOpen = (userId: string) => {
    if (!salesOpenFor(userId)) throw new AppError('SBC Invest n’est pas encore ouvert à l’achat.', 423, 'SALES_CLOSED');
};

// ---------------- reservation counters ----------------

export const ensureHolding = async (accountId: Types.ObjectId, userId: Types.ObjectId) => {
    try {
        await InvestHolding.updateOne(
            { accountId, userId },
            { $setOnInsert: { parts: 0, reservedParts: 0, listedParts: 0, applied: [], holds: [], firstPaidAt: null } },
            { upsert: true },
        );
    } catch (err: any) {
        if (err?.code !== 11000) throw err; // a concurrent upsert created it
    }
};

/** Gives back what a closed purchase still held (called only by the write that closed it). */
const releaseCounts = async (p: IInvestPurchase) => {
    if (p.reservation?.holding && !p.reservation?.convertedAt) {
        await InvestHolding.updateOne({ accountId: p.accountId, userId: p.userId }, { $inc: { reservedParts: -p.parts } });
    }
    if (p.reservation?.account && !p.reservation?.convertedAt) {
        await InvestAccount.updateOne({ _id: p.accountId }, { $inc: { reservedParts: -p.parts } });
    }
};

/**
 * Closes a waiting purchase (failed, cancelled, expired) and releases its parts. Only the one
 * write that moves it out of PENDING releases, so a reservation is never given back twice.
 */
export const closeAndRelease = async (purchaseId: Types.ObjectId, status: PurchaseStatus, providerStatus: string): Promise<boolean> => {
    const closed = await InvestPurchase.findOneAndUpdate(
        { _id: purchaseId, status: PurchaseStatus.PENDING, settlingAt: null, 'reservation.releasedAt': null },
        { $set: { status, providerStatus, 'reservation.releasedAt': new Date() } },
        { new: true },
    );
    if (!closed) return false;
    await releaseCounts(closed);
    return true;
};

/**
 * Reserves the parts: the member's cap first (their holding), then the account's remaining
 * parts, each one conditional write. Anything refused releases what was taken.
 */
const reserve = async (p: IInvestPurchase, a: IInvestAccount) => {
    await ensureHolding(a._id, p.userId);
    const h = await InvestHolding.updateOne(
        { accountId: a._id, userId: p.userId, $expr: { $lte: [{ $add: ['$parts', '$reservedParts', p.parts] }, a.maxPartsPerMember] } },
        { $inc: { reservedParts: p.parts } },
    );
    if (h.modifiedCount !== 1) {
        await InvestPurchase.updateOne({ _id: p._id }, { $set: { status: PurchaseStatus.FAILED, providerStatus: 'CAP_REACHED', 'reservation.releasedAt': new Date() } });
        const mine = await InvestHolding.findOne({ accountId: a._id, userId: p.userId }).select('parts reservedParts').lean();
        const left = Math.max(0, a.maxPartsPerMember - (mine?.parts ?? 0) - (mine?.reservedParts ?? 0));
        throw new AppError(
            left > 0 ? `Vous pouvez encore acheter ${partsLabel(left)} de ce compte (maximum ${fmt(a.maxPartsPerMember)} par membre).`
                : `Vous détenez déjà le maximum de ${fmt(a.maxPartsPerMember)} parts de ce compte.`,
            409, 'MEMBER_CAP_REACHED', { remaining: left },
        );
    }
    await InvestPurchase.updateOne({ _id: p._id }, { $set: { 'reservation.holding': true } });

    const acc = await InvestAccount.updateOne(
        { _id: a._id, status: AccountStatus.SELLING, $expr: { $lte: [{ $add: ['$soldParts', '$reservedParts', p.parts] }, '$totalParts'] } },
        { $inc: { reservedParts: p.parts } },
    );
    if (acc.modifiedCount !== 1) {
        await closeAndRelease(p._id, PurchaseStatus.FAILED, 'SOLD_OUT');
        const fresh = await InvestAccount.findById(a._id).select('totalParts soldParts reservedParts status').lean();
        const left = fresh && fresh.status === AccountStatus.SELLING ? available(fresh) : 0;
        throw new AppError(
            left > 0 ? `Il ne reste que ${partsLabel(left)} disponibles.` : 'Toutes les parts sont vendues ou réservées.',
            409, 'NOT_ENOUGH_PARTS', { available: left },
        );
    }
    await InvestPurchase.updateOne({ _id: p._id }, { $set: { 'reservation.account': true } });
};

// ---------------- who may buy ----------------

/** First purchase or resale: the member's account, their country, and no one who manages SBC Invest. */
export const assertBuyer = async (userId: string, a: IInvestAccount) => {
    const buyer = await getBuyer(userId);
    if (!buyer || buyer.unavailable || buyer.investAccount) throw new AppError('Ce compte ne peut pas acheter de parts.', 403, 'ACCOUNT_UNAVAILABLE');
    if (buyer.managesInvest) throw new AppError('Les comptes qui gèrent SBC Invest ne peuvent pas acheter de parts.', 403, 'STAFF_CANNOT_BUY');
    if (buyer.frozen) throw new AppError('Votre compte est en cours de vérification : achat impossible pour le moment. Contactez le support depuis « Aide ».', 403, 'ACCOUNT_FROZEN');
    if (a.allowedCountries.length && !(buyer.country && a.allowedCountries.includes(buyer.country))) {
        throw new AppError('SBC Invest n’est pas proposé dans votre pays.', 403, 'COUNTRY_NOT_ALLOWED');
    }
};

// ---------------- start a purchase ----------------

/**
 * Starts a purchase: checks, reserves the parts for INVEST_RESERVATION_MINUTES, then opens the
 * Mobile Money payment or debits the SBC balance. Parts belong to the member only once
 * payment-service confirms (settle). `idempotencyKey` (one per tap) returns the same purchase.
 */
export const startPurchase = async (userId: string, accountIdRaw: string, body: Record<string, any>, signals: { ip?: string; ua?: string }) => {
    const key = String(body?.idempotencyKey ?? '').trim();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw new AppError('Clé de requête invalide.', 400, 'BAD_REQUEST');
    const uid = new Types.ObjectId(userId);
    const accountId = oid(accountIdRaw);

    const existing = await InvestPurchase.findOne({ userId: uid, idempotencyKey: key });
    if (existing) {
        if (!existing.accountId.equals(accountId)) throw new AppError('Clé de requête déjà utilisée pour un autre achat.', 409, 'IDEMPOTENCY_MISMATCH');
        return { purchase: presentPurchase(existing), sessionId: existing.paymentSessionId ?? null };
    }

    assertSalesOpen(userId);
    const a = await InvestAccount.findById(accountId);
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (a.status !== AccountStatus.SELLING || (a.endsAt && a.endsAt <= new Date())) throw new AppError('La vente de ce compte n’est pas ouverte.', 409, 'SALE_NOT_OPEN');
    if (a.userId && a.userId.equals(uid)) throw new AppError('Ce compte ne peut pas acheter ses propres parts.', 403, 'FORBIDDEN');

    const parts = Number(body?.parts);
    if (!Number.isInteger(parts) || parts < 1 || parts > a.maxPartsPerPurchase) {
        throw new AppError(`Choisissez entre 1 et ${fmt(a.maxPartsPerPurchase)} parts.`, 400, 'BAD_PARTS');
    }
    const method = Object.values(PayMethod).find((m) => m === body?.method) ?? null;
    if (!method) throw new AppError('Moyen de paiement inconnu.', 400, 'BAD_METHOD');
    if (!a.infoSheet || Number(body?.infoSheetVersion) !== a.infoSheet.version) {
        throw new AppError('La fiche d’information a changé : lisez-la et acceptez-la à nouveau.', 409, 'INFO_SHEET_CHANGED', { version: a.infoSheet?.version ?? null });
    }

    await assertBuyer(userId, a);
    const recent = await InvestPurchase.countDocuments({ userId: uid, createdAt: { $gt: new Date(Date.now() - 3_600_000) } });
    if (recent >= config.purchasesPerHour) throw new AppError('Trop d’achats en une heure. Réessayez plus tard.', 429, 'PURCHASE_LIMIT');
    const waiting = await InvestPurchase.findOne({ accountId, userId: uid, status: PurchaseStatus.PENDING });
    // Two taps at once: the first one's purchase was created after the key check above.
    if (waiting && waiting.idempotencyKey === key) return { purchase: presentPurchase(waiting, a.name), sessionId: waiting.paymentSessionId ?? null };
    if (waiting) throw new AppError('Un achat de ce compte attend déjà votre paiement.', 409, 'PURCHASE_PENDING', { purchaseId: String(waiting._id) });

    // The code is checked before anything is reserved (it is used once).
    if (method !== PayMethod.MOBILE_MONEY && config.balanceNeedsCode) {
        const code = String(body?.authCode ?? '').trim();
        if (!code) throw new AppError('Entrez le code de votre application d’authentification.', 403, 'AUTHENTICATOR_CODE_REQUIRED');
        try {
            await verifyMemberCode(userId, code);
        } catch (err) {
            // The same tap sent twice: the first one used the code, and its purchase is the answer.
            // It is recorded just after the code is accepted, hence the short second look.
            for (const wait of [0, 250]) {
                if (wait) await new Promise((r) => setTimeout(r, wait));
                const same = await InvestPurchase.findOne({ userId: uid, idempotencyKey: key });
                if (same) return { purchase: presentPurchase(same, a.name), sessionId: same.paymentSessionId ?? null };
            }
            throw err;
        }
    }

    const now = new Date();
    let p: IInvestPurchase;
    try {
        p = await InvestPurchase.create({
            accountId, userId: uid, parts, unitPrice: a.unitPrice, amount: parts * a.unitPrice, method,
            idempotencyKey: key, reservedUntil: new Date(now.getTime() + config.reservationMinutes * 60_000),
            infoSheetVersion: a.infoSheet.version, infoSheetAcceptedAt: now,
            ipHash: hashSignal(signals.ip), uaHash: hashSignal(signals.ua),
        });
    } catch (err: any) {
        if (err?.code === 11000) {
            const raced = await InvestPurchase.findOne({ userId: uid, idempotencyKey: key });
            if (raced) return { purchase: presentPurchase(raced), sessionId: raced.paymentSessionId ?? null };
            const other = await InvestPurchase.findOne({ accountId, userId: uid, status: PurchaseStatus.PENDING }).select('_id').lean();
            throw new AppError('Un achat de ce compte attend déjà votre paiement.', 409, 'PURCHASE_PENDING', { purchaseId: other ? String(other._id) : null });
        }
        throw err;
    }
    await reserve(p, a);
    await audit({ actor: { role: 'member', userId }, action: 'purchase.started', accountId, purchaseId: p._id, after: { parts, amount: p.amount, method } });

    if (method === PayMethod.MOBILE_MONEY) {
        try {
            const intent = await openPurchaseIntent({ userId, amount: p.amount, purchaseId: String(p._id), accountName: a.name, parts });
            await InvestPurchase.updateOne({ _id: p._id }, { $set: { paymentSessionId: intent.sessionId } });
            return { purchase: presentPurchase({ ...(p as any).toObject(), paymentSessionId: intent.sessionId }, a.name), sessionId: intent.sessionId };
        } catch (err) {
            await closeAndRelease(p._id, PurchaseStatus.FAILED, 'INTENT_FAILED');
            throw err;
        }
    }
    const after = await payFromBalance((await InvestPurchase.findById(p._id))!, a.name);
    return { purchase: presentPurchase(after, a.name), sessionId: null };
};

/** The debit of a purchase paid from the SBC balance or the Invest wallet: once per reference. */
export const debitPurchase = async (p: IInvestPurchase, accountName: string) => {
    const reference = p.balanceRef ?? `invest-purchase:${p._id}`;
    const base = { userId: String(p.userId), amount: p.amount, reference, description: `SBC Invest : ${partsLabel(p.parts)} de ${accountName}` };
    if (p.method === PayMethod.INVEST_WALLET) return walletSpend(base);
    return spendFromBalance({ ...base, metadata: { investPurchaseId: String(p._id), investAccountId: String(p.accountId) } });
};
/** Gives back whatever that debit took (nothing if it never happened). */
export const undoDebit = (p: IInvestPurchase, description: string) => {
    const q = { userId: String(p.userId), reference: p.balanceRef ?? `invest-purchase:${p._id}`, description };
    return p.method === PayMethod.INVEST_WALLET ? walletSpendRefund(q) : refundBalanceSpend(q);
};
/** The debit was refused for good: null = outcome unknown. */
export const debitRefusal = (p: IInvestPurchase, err: unknown): AppError | null => {
    if (err instanceof InsufficientBalanceError) return err;
    return p.method === PayMethod.INVEST_WALLET && isRefusal(err) ? err : null;
};

/**
 * Debits the SBC balance or the Invest wallet (exactly once per reference), then settles. Too
 * little money → FAILED, parts released. Unknown outcome (service unreachable) → stays PENDING;
 * the sweeper asks again with the same reference, or gives back whatever was taken.
 */
const payFromBalance = async (p: IInvestPurchase, accountName: string): Promise<IInvestPurchase> => {
    const reference = p.balanceRef ?? `invest-purchase:${p._id}`;
    await InvestPurchase.updateOne({ _id: p._id }, { $set: { balanceRef: reference, balanceAttemptAt: new Date() } });
    try {
        await debitPurchase(p, accountName);
    } catch (err) {
        const refused = debitRefusal(p, err);
        if (refused) {
            await closeAndRelease(p._id, PurchaseStatus.FAILED, refused.code ?? 'REFUSED');
            throw refused;
        }
        log.warn({ purchaseId: String(p._id), message: (err as Error).message }, 'payment outcome unknown: the sweeper will retry');
        return (await InvestPurchase.findById(p._id))!;
    }
    await settlePurchase({ purchaseId: p._id, status: 'SUCCEEDED', verifiedAmount: p.amount });
    return (await InvestPurchase.findById(p._id))!;
};

// ---------------- settlement ----------------

/** Why a late payment (reservation already released) cannot become parts. null = it can. */
const lateRefusal = (a: IInvestAccount | null) => {
    if (!a) return 'compte introuvable';
    if (a.status !== AccountStatus.SELLING && a.status !== AccountStatus.PAUSED) return 'la vente de ce compte est terminée';
    return null;
};

/**
 * Parts for a purchase whose reservation was already released (paid after the delay, or after
 * a cancel). Same limits as a new purchase; refused → the money goes back to the SBC balance.
 * The account counter is written before its marker: a crash in between counts the parts twice
 * (sells less, never more), and the recount puts it right.
 */
const creditLate = async (p: IInvestPurchase, a: IInvestAccount): Promise<string | null> => {
    if (!p.reservation?.convertedAt) {
        const acc = await InvestAccount.updateOne(
            { _id: a._id, status: { $in: [AccountStatus.SELLING, AccountStatus.PAUSED] }, $expr: { $lte: [{ $add: ['$soldParts', '$reservedParts', p.parts] }, '$totalParts'] } },
            { $inc: { soldParts: p.parts } },
        );
        if (acc.modifiedCount !== 1) return 'plus assez de parts disponibles';
        await InvestPurchase.updateOne({ _id: p._id }, { $set: { 'reservation.convertedAt': new Date() } });
    }
    await ensureHolding(a._id, p.userId);
    const h = await InvestHolding.updateOne(
        { accountId: a._id, userId: p.userId, applied: { $ne: p._id }, $expr: { $lte: [{ $add: ['$parts', '$reservedParts', p.parts] }, a.maxPartsPerMember] } },
        { $inc: { parts: p.parts }, $push: { applied: p._id } },
    );
    if (h.modifiedCount === 1) return null;
    if (await InvestHolding.exists({ accountId: a._id, userId: p.userId, applied: p._id })) return null; // already added (retry)
    // Over the member's cap: give the account's parts back, then refund.
    const undo = await InvestPurchase.updateOne({ _id: p._id, 'reservation.convertedAt': { $ne: null } }, { $set: { 'reservation.convertedAt': null } });
    if (undo.modifiedCount === 1) await InvestAccount.updateOne({ _id: a._id }, { $inc: { soldParts: -p.parts } });
    return 'maximum de parts par membre atteint';
};

/** A paid purchase within its reservation: the reserved parts become the member's. */
const creditReserved = async (p: IInvestPurchase) => {
    if (!p.reservation?.convertedAt) {
        // Marker first: reserved → sold keeps the account total unchanged, so even a crash here
        // can never let more parts be sold than exist.
        const m = await InvestPurchase.updateOne({ _id: p._id, 'reservation.convertedAt': null }, { $set: { 'reservation.convertedAt': new Date() } });
        if (m.modifiedCount === 1) {
            await InvestAccount.updateOne({ _id: p.accountId }, { $inc: { soldParts: p.parts, reservedParts: -p.parts } });
        }
    }
    await InvestHolding.updateOne(
        { accountId: p.accountId, userId: p.userId, applied: { $ne: p._id } },
        { $inc: { parts: p.parts, reservedParts: -p.parts }, $push: { applied: p._id } },
    );
};

/**
 * Settles a purchase from payment-service's VERIFIED outcome (the callback route re-reads the
 * intent; a balance payment settles right after its debit). Exactly once however often it is
 * called: a lease admits one settler, and every count is guarded by its own marker.
 */
export const settlePurchase = async (q: { purchaseId?: Types.ObjectId | string; sessionId?: string; status: string; verifiedAmount?: number }) => {
    const p = q.purchaseId ? await InvestPurchase.findById(q.purchaseId) : await InvestPurchase.findOne({ paymentSessionId: q.sessionId });
    if (!p) return { handled: false };
    if (p.status === PurchaseStatus.PAID || p.status === PurchaseStatus.REFUNDED) return { handled: true, alreadyProcessed: true };
    if (p.refund?.claimedAt) return { handled: true, outcome: 'refund_pending' };

    if (q.status !== 'SUCCEEDED') {
        // Only a final refusal closes the purchase; anything else (an ERROR the member can retry
        // on the same payment, an intermediate status) leaves the reservation to its timer.
        const to = q.status === 'CANCELED' ? PurchaseStatus.CANCELLED : q.status === 'EXPIRED' ? PurchaseStatus.EXPIRED : q.status === 'FAILED' ? PurchaseStatus.FAILED : null;
        if (!to) return { handled: true, outcome: 'ignored' };
        const closed = await closeAndRelease(p._id, to, q.status);
        return { handled: true, outcome: closed ? 'failed' : 'unchanged' };
    }
    if (q.verifiedAmount !== undefined && Math.round(q.verifiedAmount) !== Math.round(p.amount)) {
        await InvestPurchase.updateOne({ _id: p._id }, { $set: { providerStatus: `AMOUNT_MISMATCH:${q.verifiedAmount}` }, $addToSet: { flags: 'AMOUNT_MISMATCH' } });
        log.error({ purchaseId: String(p._id), paid: q.verifiedAmount, expected: p.amount }, 'amount mismatch: no parts, flagged for support');
        return { handled: true, outcome: 'amount_mismatch' };
    }

    const now = new Date();
    const claimed = await InvestPurchase.findOneAndUpdate(
        {
            _id: p._id,
            status: { $in: [PurchaseStatus.PENDING, PurchaseStatus.FAILED, PurchaseStatus.CANCELLED, PurchaseStatus.EXPIRED] },
            'refund.claimedAt': { $exists: false },
            $or: [{ settlingAt: null }, { settlingAt: { $lt: new Date(now.getTime() - SETTLEMENT_LEASE_MS) } }],
        },
        { $set: { settlingAt: now, providerStatus: 'SUCCEEDED' } },
        { new: true },
    );
    if (!claimed) return { handled: true, alreadyProcessed: true };

    const a = await InvestAccount.findById(claimed.accountId);
    // Account closed meanwhile: refunded even within the reservation (its last revenue is being shared).
    const over = !a || a.status === AccountStatus.CLOSING || a.status === AccountStatus.CLOSED;
    const held = !over && claimed.status === PurchaseStatus.PENDING && !claimed.reservation?.releasedAt && claimed.reservation?.holding && claimed.reservation?.account;
    if (held) {
        await creditReserved(claimed);
    } else {
        // Paid after the reservation was given back (or only half taken after a crash).
        if (claimed.status === PurchaseStatus.PENDING && !claimed.reservation?.releasedAt) {
            const r = await InvestPurchase.findOneAndUpdate({ _id: claimed._id, 'reservation.releasedAt': null }, { $set: { 'reservation.releasedAt': now } }, { new: true });
            if (r) await releaseCounts(r);
        }
        const why = lateRefusal(a) ?? (await creditLate(claimed, a!));
        if (why) {
            log.warn({ purchaseId: String(claimed._id), why }, 'late payment cannot become parts: refunding to the SBC balance');
            await audit({ actor: SYSTEM, action: 'purchase.late_refund', accountId: claimed.accountId, purchaseId: claimed._id, after: { amount: claimed.amount }, reason: why });
            await refundMoney(claimed, `Paiement arrivé trop tard : ${why}`);
            return { handled: true, outcome: 'refunded_late' };
        }
    }
    const done = await InvestPurchase.findOneAndUpdate(
        { _id: claimed._id, partsCreditedAt: null },
        { $set: { status: PurchaseStatus.PAID, partsCreditedAt: now, settledAt: now } },
        { new: true },
    );
    await InvestHolding.updateOne({ accountId: claimed.accountId, userId: claimed.userId, firstPaidAt: null }, { $set: { firstPaidAt: now } });
    if (done) {
        await purchaseEvent(done);
        await audit({ actor: SYSTEM, action: 'purchase.paid', accountId: claimed.accountId, purchaseId: claimed._id, after: { parts: claimed.parts, amount: claimed.amount, late: !held } });
        await pushMember(String(claimed.userId), 'SBC Invest : parts achetées',
            `Vos ${partsLabel(claimed.parts)} de ${a?.name ?? 'SBC Invest'} sont à vous.`, `invest-paid-${claimed._id}`);
    }
    return { handled: true, outcome: 'paid', purchaseId: String(claimed._id) };
};

/**
 * Gives the money back to the buyer's SBC balance. Both routes are exactly once per reference,
 * so a retry never pays twice; an unknown outcome is marked `refund.uncertain` and retried.
 */
export const refundMoney = async (p: IInvestPurchase, reason: string): Promise<boolean> => {
    const reference = `invest-refund:${p._id}`;
    await InvestPurchase.updateOne(
        { _id: p._id, 'refund.claimedAt': { $exists: false } },
        { $set: { refund: { reason, reference, claimedAt: new Date(), at: null, uncertain: false } } },
    );
    const description = `SBC Invest : remboursement de ${partsLabel(p.parts)}`;
    try {
        if (p.method !== PayMethod.MOBILE_MONEY) {
            await undoDebit(p, description);
        } else {
            await creditBalance({ userId: String(p.userId), amount: p.amount, description, reference, accountId: String(p.accountId) });
        }
    } catch (err) {
        await InvestPurchase.updateOne({ _id: p._id }, { $set: { 'refund.uncertain': true } });
        log.error({ purchaseId: String(p._id), message: (err as Error).message }, 'refund failed: the job retries with the same reference');
        return false;
    }
    await InvestPurchase.updateOne({ _id: p._id }, { $set: { status: PurchaseStatus.REFUNDED, settledAt: new Date(), 'refund.at': new Date(), 'refund.uncertain': false } });
    await pushMember(String(p.userId), 'SBC Invest : remboursement', `${fmt(p.amount)} F vous sont rendus sur ${p.method === PayMethod.INVEST_WALLET ? 'votre portefeuille Invest' : 'votre solde SBC'} : ${reason}.`, `invest-refund-${p._id}`);
    return true;
};

/** The member gives up a Mobile Money purchase: the parts go back on sale (a payment made anyway is handled late). */
export const cancelPurchase = async (userId: string, id: string) => {
    const p = await InvestPurchase.findOne({ _id: oid(id, 'Achat'), userId: new Types.ObjectId(userId) });
    if (!p) throw new AppError('Achat introuvable.', 404, 'NOT_FOUND');
    if (p.status !== PurchaseStatus.PENDING) return presentPurchase(p);
    if (p.method !== PayMethod.MOBILE_MONEY) throw new AppError('Un paiement depuis votre solde ne s’annule pas : il est en cours.', 409, 'NOT_CANCELLABLE');
    await closeAndRelease(p._id, PurchaseStatus.CANCELLED, 'MEMBER_CANCELLED');
    await audit({ actor: { role: 'member', userId } as Actor, action: 'purchase.cancelled', accountId: p.accountId, purchaseId: p._id });
    return presentPurchase((await InvestPurchase.findById(p._id))!);
};

// ---------------- member reads ----------------

export const listForMembers = async (userId: string) => {
    const rows = await InvestAccount.find({ status: { $in: [AccountStatus.SELLING, AccountStatus.PAUSED, AccountStatus.ACTIVE] } })
        .sort({ openedAt: -1 }).limit(50).lean();
    // Holders keep the menu entry of the app once the sales stop.
    const holder = !!(await InvestHolding.exists({ userId: new Types.ObjectId(userId), parts: { $gt: 0 } }));
    const trends = await Promise.all(rows.map((a) => trendOf(a._id).catch(() => null))); // a curve missing never hides an account
    return { salesOpen: salesOpenFor(userId), holder, accounts: rows.map((a, i) => ({ ...presentPublic(a as IInvestAccount), trend: trends[i] })) };
};

/** What one part earned at each distribution already paid (facts, never a promise). */
const paidHistory = async (accountId: Types.ObjectId) =>
    (await InvestDistribution.find({ accountId, status: DistributionStatus.PAID }).sort({ seq: -1 }).limit(12).select('from to totals.perPart totals.commissions').lean())
        .reverse().map((d) => ({ from: d.from, to: d.to, perPart: d.totals.perPart, commissions: d.totals.commissions }));

/** Early closure: what the member is given back. The amount is shown once an admin has approved it. */
const presentCloseRefund = (r: { amount: number; status: string; paidAt?: Date | null }) => {
    const status = r.status === 'none' ? 'none' : r.status === 'paid' ? 'paid' : 'waiting';
    return { status, amount: r.status === 'prepared' ? null : r.amount, paidAt: r.paidAt ?? null };
};

export const accountForMember = async (userId: string, id: string) => {
    const a = await InvestAccount.findOne({ _id: oid(id), status: { $ne: AccountStatus.DRAFT } }).lean();
    const mine = a && await InvestHolding.findOne({ accountId: a._id, userId: new Types.ObjectId(userId) }).select('parts reservedParts listedParts received').lean();
    // Over: only those who hold parts still see it.
    if (!a || ([AccountStatus.CLOSING, AccountStatus.CLOSED].includes(a.status) && !mine?.parts)) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    const myParts = mine?.parts ?? 0;
    const refund = a.closing?.kind === 'early' ? await InvestCloseRefund.findOne({ accountId: a._id, userId: new Types.ObjectId(userId) }).lean() : null;
    return {
        salesOpen: salesOpenFor(userId),
        account: presentPublic(a as IInvestAccount, true),
        history: await paidHistory(a._id),
        mine: { parts: myParts, reservedParts: mine?.reservedParts ?? 0, listedParts: mine?.listedParts ?? 0, received: mine?.received ?? 0, canStillBuy: Math.max(0, a.maxPartsPerMember - myParts - (mine?.reservedParts ?? 0)), closeRefund: refund ? presentCloseRefund(refund) : null },
    };
};

export const myHoldings = async (userId: string) => {
    const rows = await InvestHolding.find({ userId: new Types.ObjectId(userId), $or: [{ parts: { $gt: 0 } }, { reservedParts: { $gt: 0 } }] }).lean();
    const accounts = rows.length ? await InvestAccount.find({ _id: { $in: rows.map((r) => r.accountId) } }).lean() : [];
    const byId = new Map(accounts.map((a) => [String(a._id), a as IInvestAccount]));
    const costs = await costOf(new Types.ObjectId(userId));
    const refunds = rows.length ? await InvestCloseRefund.find({ userId: new Types.ObjectId(userId), accountId: { $in: rows.map((r) => r.accountId) } }).lean() : [];
    const refundOf = new Map(refunds.map((r) => [String(r.accountId), presentCloseRefund(r)]));
    return rows.map((r) => {
        const a = byId.get(String(r.accountId));
        return {
            accountId: String(r.accountId),
            accountName: a?.name ?? null,
            status: a?.status ?? null,
            parts: r.parts,
            reservedParts: r.reservedParts,
            sharePct: a ? Math.round((r.parts / a.totalParts) * 10_000) / 100 : null,
            /** What the parts held today cost them. */
            invested: r.parts > 0 ? costs.get(String(r.accountId))?.cost ?? (a ? r.parts * a.unitPrice : 0) : 0,
            received: r.received ?? 0,
            listedParts: r.listedParts ?? 0,
            endsAt: a?.endsAt ?? null,
            closeRefund: refundOf.get(String(r.accountId)) ?? null,
            firstPaidAt: r.firstPaidAt ?? null,
        };
    });
};

export const myPurchases = async (userId: string, q: Record<string, any>) => {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (q.before && Types.ObjectId.isValid(String(q.before))) filter._id = { $lt: new Types.ObjectId(String(q.before)) };
    const rows = await InvestPurchase.find(filter).sort({ _id: -1 }).limit(30).lean();
    const accounts = rows.length ? await InvestAccount.find({ _id: { $in: [...new Set(rows.map((r) => String(r.accountId)))].map((i) => new Types.ObjectId(i)) } }).select('name').lean() : [];
    const names = new Map(accounts.map((a) => [String(a._id), a.name]));
    return {
        purchases: rows.map((r) => presentPurchase(r, names.get(String(r.accountId)))),
        next: rows.length === 30 ? String(rows[rows.length - 1]._id) : null,
    };
};

export const myPurchase = async (userId: string, id: string) => {
    const p = await InvestPurchase.findOne({ _id: oid(id, 'Achat'), userId: new Types.ObjectId(userId) }).lean();
    if (!p) throw new AppError('Achat introuvable.', 404, 'NOT_FOUND');
    const a = await InvestAccount.findById(p.accountId).select('name').lean();
    return presentPurchase(p, a?.name);
};

// ---------------- admin reads ----------------

/** Purchases an admin should look at: a flag, or a refund not confirmed yet. */
export const TO_LOOK_AT = [{ flags: { $ne: [] } }, { 'refund.claimedAt': { $exists: true }, status: { $ne: PurchaseStatus.REFUNDED } }];

export const adminPurchases = async (q: Record<string, any>) => {
    const filter: Record<string, unknown> = {};
    if (q.accountId) filter.accountId = oid(q.accountId);
    if (q.userId) filter.userId = oid(q.userId, 'Membre');
    if (q.status && Object.values(PurchaseStatus).includes(q.status)) filter.status = q.status;
    if (q.flagged === 'true') filter.$or = TO_LOOK_AT;
    if (q.before && Types.ObjectId.isValid(String(q.before))) filter._id = { $lt: new Types.ObjectId(String(q.before)) };
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50));
    const rows = await InvestPurchase.find(filter).sort({ _id: -1 }).limit(limit).lean();
    const [names, accounts] = await Promise.all([memberNames(rows.map((r) => r.userId)), InvestAccount.find({ _id: { $in: rows.map((r) => r.accountId) } }).select('name').lean()]);
    const accountName = new Map(accounts.map((a) => [String(a._id), a.name]));
    return {
        purchases: rows.map((r) => ({ ...presentPurchase(r, accountName.get(String(r.accountId))), userId: String(r.userId), userName: names.get(String(r.userId)) ?? null, providerStatus: r.providerStatus ?? null, flags: r.flags, refund: r.refund ?? null })),
        next: rows.length === limit ? String(rows[rows.length - 1]._id) : null,
    };
};
