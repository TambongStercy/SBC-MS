import { Types } from 'mongoose';
import { config } from '../config';
import { IInvestAccount, InvestAccount, InvestDistribution, InvestHolding, InvestPayout, InvestPurchase, InvestTrade, InvestListing } from '../database/models';
import { AppError } from '../lib/errors';
import { oid } from './accounts.service';
import { audit } from './audit';
import { walletMovements, walletOf, walletToMain } from './clients';
import { costOf } from './earnings.service';
import { presentPurchase, myHoldings, salesOpenFor } from './purchase.service';
import { presentListing, presentTrade, resaleOpenFor } from './resale.service';

const uid = (s: string) => new Types.ObjectId(s);
const accountNames = async (ids: Types.ObjectId[]) => {
    const uniq = [...new Set(ids.map(String))].map((i) => new Types.ObjectId(i));
    return new Map((uniq.length ? await InvestAccount.find({ _id: { $in: uniq } }).select('name').lean() : []).map((a) => [String(a._id), a.name]));
};

/** The member's home: wallet, totals, what is open. */
export const summary = async (userId: string) => {
    const [wallet, holdings, received] = await Promise.all([
        walletOf(userId), myHoldings(userId),
        InvestHolding.aggregate([{ $match: { userId: uid(userId) } }, { $group: { _id: null, t: { $sum: '$received' } } }]),
    ]);
    const live = holdings.filter((h) => h.status !== 'closed');
    return {
        wallet: wallet.investBalance, mainBalance: wallet.balance,
        totals: {
            parts: live.reduce((s, h) => s + h.parts, 0), accounts: live.filter((h) => h.parts > 0).length,
            invested: live.reduce((s, h) => s + (h.invested ?? 0), 0), received: received[0]?.t ?? 0,
        },
        open: { sales: salesOpenFor(userId), transfers: config.transfersOpen, resale: resaleOpenFor(userId) },
        minTransfer: config.minTransfer,
    };
};

const LABELS: Record<string, string> = {
    'invest-dividends': 'Revenus de vos parts', 'invest-transfer': 'Transfert vers votre solde SBC', 'invest-spend': 'Achat de parts', 'invest-sale': 'Vente de parts', 'invest-refund': 'Remboursement',
};
export const movements = async (userId: string, q: Record<string, any>) => {
    const r = await walletMovements(userId, { before: q.before && Types.ObjectId.isValid(String(q.before)) ? String(q.before) : undefined, limit: 30 });
    return { movements: r.movements.map((m) => ({ _id: m._id, direction: m.direction, amount: m.amount, balanceAfter: m.balanceAfter, kind: m.source, label: LABELS[m.source] ?? 'SBC Invest', description: m.description, at: m.at })), next: r.next };
};

/** Invest wallet → SBC balance: one write in the ledger, once per `idempotencyKey`. */
export const transfer = async (userId: string, body: Record<string, any>) => {
    if (!config.transfersOpen) throw new AppError('Les transferts sont suspendus pour le moment. Réessayez plus tard.', 423, 'TRANSFERS_CLOSED');
    const key = String(body?.idempotencyKey ?? '').trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new AppError('Clé de requête invalide.', 400, 'BAD_REQUEST');
    const amount = Number(body?.amount);
    if (!Number.isSafeInteger(amount) || amount < config.minTransfer) throw new AppError(`Montant minimum : ${config.minTransfer.toLocaleString('fr-FR')} F, sans décimales.`, 400, 'BAD_AMOUNT', { min: config.minTransfer });
    const r = await walletToMain({ userId, amount, reference: `invest-transfer:${userId}:${key}` });
    if (!r.alreadyApplied) await audit({ actor: { role: 'member', userId }, action: 'wallet.transfer', after: { amount } });
    return { amount, wallet: r.investBalance, mainBalance: r.balance };
};

/** Monthly statements: one per account and distribution the member was part of. */
export const statements = async (userId: string, q: Record<string, any>) => {
    const filter: Record<string, unknown> = { userId: uid(userId), status: { $ne: 'pending' } };
    if (q.before && Types.ObjectId.isValid(String(q.before))) filter._id = { $lt: uid(String(q.before)) };
    if (q.accountId) filter.accountId = oid(q.accountId);
    const rows = await InvestPayout.find(filter).sort({ _id: -1 }).limit(30).lean();
    const [names, dists] = await Promise.all([
        accountNames(rows.map((r) => r.accountId)),
        InvestDistribution.find({ _id: { $in: rows.map((r) => r.distributionId) } }).select('from to kind monthKey paidAt status').lean(),
    ]);
    const byId = new Map(dists.map((d) => [String(d._id), d]));
    return {
        statements: rows.map((r) => {
            const d: any = byId.get(String(r.distributionId));
            return { _id: String(r._id), accountId: String(r.accountId), accountName: names.get(String(r.accountId)) ?? null, kind: d?.kind ?? null, monthKey: d?.monthKey ?? null, from: d?.from ?? null, to: d?.to ?? null, parts: r.parts, amount: r.amount, paidAt: r.paidAt ?? d?.paidAt ?? null };
        }).filter((s) => s.from),
        next: rows.length === 30 ? String(rows[rows.length - 1]._id) : null,
    };
};

export const statement = async (userId: string, id: string) => {
    const r = await InvestPayout.findOne({ _id: oid(id, 'Relevé'), userId: uid(userId) }).lean();
    const d = r && await InvestDistribution.findById(r.distributionId).lean();
    if (!r || !d || r.status === 'pending') throw new AppError('Relevé introuvable.', 404, 'NOT_FOUND');
    const a = await InvestAccount.findById(r.accountId).select('name').lean();
    const carriedIn = Number(BigInt(r.carryIn) / 10_000n) / 100, carriedOut = Number(BigInt(r.carryOut) / 10_000n) / 100;
    return {
        _id: String(r._id), accountId: String(r.accountId), accountName: a?.name ?? null, kind: d.kind, monthKey: d.monthKey ?? null, from: d.from, to: d.to, paidAt: r.paidAt ?? d.paidAt ?? null,
        mine: { parts: r.parts, amount: r.amount, carriedIn, carriedOut },
        account: {
            commissions: d.totals.commissions, commissionCount: d.totals.commissionCount, reversals: d.totals.reversals, net: d.totals.net, sbcCutPct: d.sbcCutPct, sbcCut: d.totals.sbcCut,
            totalParts: d.totalParts, perPart: d.totals.perPart, filleuls: d.filleuls ?? null,
        },
    };
};

/** For the support desk's member card, and user-service before an account is deleted. */
export const memberCard = async (userId: string) => {
    if (!/^[a-f0-9]{24}$/i.test(userId)) throw new AppError('Membre introuvable.', 404, 'NOT_FOUND');
    const me = uid(userId);
    const [holdings, purchases, payouts, trades, listings, received, costs] = await Promise.all([
        InvestHolding.find({ userId: me }).lean(),
        InvestPurchase.find({ userId: me }).sort({ _id: -1 }).limit(15).lean(),
        InvestPayout.find({ userId: me }).sort({ _id: -1 }).limit(12).lean(),
        InvestTrade.find({ $or: [{ buyerId: me }, { sellerId: me }] }).sort({ _id: -1 }).limit(10).lean(),
        InvestListing.find({ sellerId: me, status: 'open' }).limit(20).lean(),
        InvestHolding.aggregate([{ $match: { userId: me } }, { $group: { _id: null, t: { $sum: '$received' } } }]),
        costOf(me),
    ]);
    const names = await accountNames([...holdings, ...purchases, ...payouts, ...trades, ...listings].map((x: any) => x.accountId));
    const name = (id: unknown) => names.get(String(id)) ?? null;
    // Parts of an account that is over no longer count (they must not keep a member from leaving).
    const over = new Set((await InvestAccount.find({ _id: { $in: holdings.map((h) => h.accountId) }, status: 'closed' }).select('_id').lean()).map((a) => String(a._id)));
    const live = holdings.filter((h) => !over.has(String(h.accountId)));
    let wallet: number | null = null;
    try { wallet = (await walletOf(userId)).investBalance; } catch { /* shown as unknown */ }
    return {
        totals: {
            wallet, parts: live.reduce((s, h) => s + h.parts, 0), reservedParts: live.reduce((s, h) => s + h.reservedParts, 0),
            invested: [...costs.entries()].reduce((s, [id, c]) => s + (c.parts > 0 && !over.has(id) ? c.cost : 0), 0), received: received[0]?.t ?? 0,
        },
        holdings: holdings.filter((h) => h.parts || h.reservedParts).map((h) => ({ accountId: String(h.accountId), accountName: name(h.accountId), parts: h.parts, reservedParts: h.reservedParts, listedParts: h.listedParts ?? 0, received: h.received ?? 0, since: h.firstPaidAt ?? null })),
        purchases: purchases.map((p) => ({ ...presentPurchase(p, name(p.accountId) ?? undefined), providerStatus: p.providerStatus ?? null, flags: p.flags })),
        payouts: payouts.map((p) => ({ accountId: String(p.accountId), accountName: name(p.accountId), parts: p.parts, amount: p.amount, status: p.status, at: p.paidAt ?? p.createdAt })),
        trades: trades.map((t) => presentTrade(t, userId, name(t.accountId))),
        listings: listings.map((l) => presentListing(l, { accountName: name(l.accountId) })),
    };
};
export type { IInvestAccount };
