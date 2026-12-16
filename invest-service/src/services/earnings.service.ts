import { Types } from 'mongoose';
import { config } from '../config';
import {
    DistributionStatus, IInvestAccount, IInvestEarning, InvestAccount, InvestDistribution, InvestEarning, InvestHolding, InvestPartEvent,
    InvestPurchase, InvestTrade, PurchaseStatus,
} from '../database/models';
import { childLogger } from '../lib/logger';
import { commissionRows, CommissionRow } from './clients';

const log = childLogger('Earnings');

/** Same rate as user-service's sweep: 500 F for 1 $. */
export const XAF_PER_USD = 500;
const DAY = 86_400_000;
/** Each sync reads this far behind its last position: a movement written late is not missed. */
const OVERLAP_MS = DAY;
const PAGE = 500;

/**
 * Copies an account's commissions (and their reversals) from the ledger, each movement once.
 * `full` starts again from the account's creation (the nightly money check).
 */
export const syncCommissions = async (accountId: Types.ObjectId, opts: { full?: boolean } = {}): Promise<number> => {
    const a = await InvestAccount.findById(accountId).select('userId syncCursorAt createdAt').lean();
    if (!a?.userId) return 0;
    const started = new Date();
    const since = opts.full || !a.syncCursorAt ? new Date(new Date(a.createdAt).getTime() - DAY) : new Date(new Date(a.syncCursorAt).getTime() - OVERLAP_MS);
    let after: CommissionRow | null = null;
    let added = 0;
    for (;;) {
        const rows: CommissionRow[] = await commissionRows({
            userId: String(a.userId), limit: PAGE, ...(after ? { afterAt: after.at, afterId: after.id } : { since: since.toISOString() }),
        });
        if (rows.length === 0) break;
        const known = new Set((await InvestEarning.find({ movementId: { $in: rows.map((r) => r.id) } }).select('movementId').lean()).map((e) => e.movementId));
        for (const r of rows) {
            if (known.has(r.id) || !(r.amount > 0)) continue;
            const at = new Date(r.at);
            try {
                await InvestEarning.create({
                    accountId, movementId: r.id, reference: r.reference, kind: r.kind, currency: r.currency, amount: r.amount,
                    xaf: Math.round(r.amount * (r.currency === 'USD' ? XAF_PER_USD : 1) * 100) / 100,
                    at, maturesAt: new Date(at.getTime() + config.maturityDays * DAY),
                    status: r.kind === 'reversal' ? 'new' : 'pending',
                });
                added++;
            } catch (err: any) {
                if (err?.code !== 11000) throw err; // another process copied it
            }
        }
        after = rows[rows.length - 1];
        if (rows.length < PAGE) break;
    }
    await placeReversals(accountId);
    await InvestAccount.updateOne({ _id: accountId }, { $set: { syncedAt: started, ...(after ? { syncCursorAt: new Date(after.at) } : {}) } });
    return added;
};

/**
 * Decides what each new reversal does. Its commission not shared yet: both cancel out. In a
 * distribution waiting for approval: that distribution becomes stale (worked out again). Already
 * approved or paid: the reversal is deducted from the next distribution; wallets are never debited.
 */
export const placeReversals = async (accountId: Types.ObjectId) => {
    const fresh = await InvestEarning.find({ accountId, kind: 'reversal', status: 'new' }).lean();
    for (const r of fresh) {
        const tx = r.reference.replace(/^commission-reversal:/, '');
        const c = await InvestEarning.findOne({ accountId, kind: 'commission', reference: `deposit:${tx}` }).lean();
        if (!c) { log.error({ accountId: String(accountId), reference: r.reference }, 'reversal without its commission'); continue; }
        if (c.status === 'pending' || c.status === 'reversed') {
            const cancelled = c.status === 'reversed' ? true
                : (await InvestEarning.updateOne({ _id: c._id, status: 'pending' }, { $set: { status: 'reversed' } })).modifiedCount === 1;
            if (cancelled) await InvestEarning.updateOne({ _id: r._id, status: 'new' }, { $set: { status: 'matched' } });
            continue; // claimed meanwhile: seen again at the next sync
        }
        if (c.status === 'assigned') {
            const stale = await InvestDistribution.updateOne(
                { _id: c.distributionId, status: { $in: [DistributionStatus.COMPUTING, DistributionStatus.COMPUTED] } }, { $set: { stale: true } },
            );
            if (stale.matchedCount === 1) continue;
        }
        await InvestEarning.updateOne({ _id: r._id, status: 'new' }, { $set: { status: 'pending' } });
    }
};

export const syncAll = async (): Promise<number> => {
    const rows = await InvestAccount.find({ userId: { $type: 'objectId' }, openedAt: { $ne: null } }).select('_id').lean();
    let n = 0;
    for (const a of rows) {
        try { n += await syncCommissions(a._id); } catch (err: any) { log.warn({ accountId: String(a._id), message: err?.message }, 'commission sync failed'); }
    }
    return n;
};

// ---------------- who held what, when ----------------

const addEvent = async (e: { accountId: Types.ObjectId; userId: Types.ObjectId; delta: number; cost: number; at: Date; ref: string }) => {
    try { await InvestPartEvent.create(e); } catch (err: any) { if (err?.code !== 11000) throw err; }
};

export const purchaseEvent = (p: { _id: Types.ObjectId; accountId: Types.ObjectId; userId: Types.ObjectId; parts: number; amount: number; partsCreditedAt?: Date | null; settledAt?: Date | null }) =>
    addEvent({ accountId: p.accountId, userId: p.userId, delta: p.parts, cost: p.amount, at: new Date(p.partsCreditedAt ?? p.settledAt ?? new Date()), ref: `purchase:${p._id}` });

export const tradeEvents = async (t: { _id: Types.ObjectId; accountId: Types.ObjectId; sellerId: Types.ObjectId; buyerId: Types.ObjectId; parts: number; amount: number; sellerCost?: number | null; executedAt?: Date | null }) => {
    const at = new Date(t.executedAt!);
    await addEvent({ accountId: t.accountId, userId: t.buyerId, delta: t.parts, cost: t.amount, at, ref: `trade:${t._id}:buy` });
    await addEvent({ accountId: t.accountId, userId: t.sellerId, delta: -t.parts, cost: -(t.sellerCost ?? 0), at, ref: `trade:${t._id}:sell` });
};

/** Writes the events a crash (or a purchase made before phase 2) left out. */
export const repairEvents = async (accountId: Types.ObjectId): Promise<number> => {
    const missing = await InvestPurchase.aggregate([
        { $match: { accountId, status: PurchaseStatus.PAID } },
        { $project: { accountId: 1, userId: 1, parts: 1, amount: 1, partsCreditedAt: 1, settledAt: 1, ref: { $concat: ['purchase:', { $toString: '$_id' }] } } },
        { $lookup: { from: 'invest_part_events', localField: 'ref', foreignField: 'ref', as: 'e' } },
        { $match: { e: { $size: 0 } } },
    ]);
    for (const p of missing) await purchaseEvent(p);
    const trades = await InvestTrade.aggregate([
        { $match: { accountId, status: 'completed' } },
        { $addFields: { ref: { $concat: ['trade:', { $toString: '$_id' }, ':sell'] } } },
        { $lookup: { from: 'invest_part_events', localField: 'ref', foreignField: 'ref', as: 'e' } },
        { $match: { e: { $size: 0 } } },
    ]);
    for (const t of trades) await tradeEvents(t);
    return missing.length + trades.length;
};

/** Parts per member from the events against the holdings and the account. Empty = all agree. */
export const partsDifferences = async (accountId: Types.ObjectId): Promise<string[]> => {
    const [off] = await InvestPartEvent.aggregate([
        { $match: { accountId } },
        { $group: { _id: '$userId', parts: { $sum: '$delta' } } },
        { $lookup: { from: 'invest_holdings', let: { u: '$_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$accountId', accountId] }, { $eq: ['$userId', '$$u'] }] } } }, { $project: { parts: 1 } }], as: 'h' } },
        { $group: {
            _id: null, total: { $sum: '$parts' },
            off: { $sum: { $cond: [{ $eq: ['$parts', { $ifNull: [{ $first: '$h.parts' }, 0] }] }, 0, 1] } },
            negative: { $sum: { $cond: [{ $lt: ['$parts', 0] }, 1, 0] } },
        } },
    ]);
    const [held] = await InvestHolding.aggregate([{ $match: { accountId } }, { $group: { _id: null, parts: { $sum: '$parts' } } }]);
    const a = await InvestAccount.findById(accountId).select('soldParts totalParts').lean();
    const total = off?.total ?? 0, parts = held?.parts ?? 0, sold = a?.soldParts ?? 0;
    const out: string[] = [];
    if (off?.off) out.push(`${off.off} membre(s) dont les parts ne correspondent pas à leur historique`);
    if (off?.negative) out.push(`${off.negative} membre(s) avec un historique négatif`);
    if (total !== parts) out.push(`historique ${total} parts, détentions ${parts}`);
    if (parts !== sold) out.push(`détentions ${parts} parts, compteur du compte ${sold}`);
    if (a && sold > a.totalParts) out.push(`${sold} parts vendues pour ${a.totalParts} émises`);
    return out;
};

/** What the parts a member holds today cost them, per account (early closure, « investi »). */
export const costOf = async (userId: Types.ObjectId): Promise<Map<string, { parts: number; cost: number }>> => {
    const rows = await InvestPartEvent.aggregate([{ $match: { userId } }, { $group: { _id: '$accountId', parts: { $sum: '$delta' }, cost: { $sum: '$cost' } } }]);
    return new Map(rows.map((r: any) => [String(r._id), { parts: r.parts, cost: r.cost }]));
};

/** Commissions not shared yet, for the screens. */
export const pendingTotals = async (accountId: Types.ObjectId, now = new Date()) => {
    const rows = await InvestEarning.aggregate([
        { $match: { accountId, status: { $in: ['pending', 'assigned', 'new'] } } },
        { $group: { _id: { k: '$kind', m: { $lte: ['$maturesAt', now] }, s: '$status' }, xaf: { $sum: '$xaf' }, n: { $sum: 1 } } },
    ]);
    const sum = (f: (r: any) => boolean) => Math.round(rows.filter(f).reduce((s: number, r: any) => s + r.xaf, 0) * 100) / 100;
    return {
        ready: sum((r) => r._id.k === 'commission' && r._id.s === 'pending' && r._id.m),
        waiting: sum((r) => r._id.k === 'commission' && r._id.s === 'pending' && !r._id.m),
        inDistribution: sum((r) => r._id.k === 'commission' && r._id.s === 'assigned'),
        toDeduct: sum((r) => r._id.k === 'reversal' && r._id.s !== 'assigned'),
    };
};

/** Commissions earned per Douala month, for the charts of the account page. */
export const monthlyCommissions = async (accountId: Types.ObjectId, months = 12) => {
    const from = new Date(Date.now() - months * 31 * DAY);
    const rows = await InvestEarning.aggregate([
        { $match: { accountId, kind: 'commission', status: { $ne: 'reversed' }, at: { $gte: from } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$at', timezone: 'Africa/Douala' } }, xaf: { $sum: '$xaf' }, n: { $sum: 1 } } },
        { $sort: { _id: 1 } },
    ]);
    return rows.map((r: any) => ({ month: r._id, commissions: Math.round(r.xaf), count: r.n }));
};

export type Earning = IInvestEarning;
export type Account = IInvestAccount;
