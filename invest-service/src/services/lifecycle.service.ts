import { Types } from 'mongoose';
import { config } from '../config';
import {
    AccountStatus, IInvestAccount, InvestAccount, InvestCloseRefund, InvestEarning, InvestHolding, InvestPartEvent, InvestPurchase, InvestTrade, PurchaseStatus,
} from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { endDate, oid, presentAdmin } from './accounts.service';
import { Actor, audit, SYSTEM } from './audit';
import { creditBalance, getBuyers, isRefusal, openFinanceCase, pushMembers } from './clients';
import { openDistribution, approveDistribution, prepareDistribution } from './distribution.service';
import { syncCommissions } from './earnings.service';
import { cancelListingsOf } from './resale.service';

const log = childLogger('Lifecycle');

const LIVE = [AccountStatus.SELLING, AccountStatus.PAUSED, AccountStatus.ACTIVE];

const startClosing = async (a: IInvestAccount, closing: NonNullable<IInvestAccount['closing']>, endsAt?: Date) => {
    const r = await InvestAccount.findOneAndUpdate(
        { _id: a._id, status: { $in: LIVE } }, { $set: { status: AccountStatus.CLOSING, closing, ...(endsAt ? { endsAt } : {}) } }, { new: true },
    );
    if (r) await cancelListingsOf(a._id, 'Compte terminé');
    return r;
};

/**
 * Closes an account before its term (admin, code + reason). From now on its commissions are
 * SBC's; those already earned are shared a last time, then each holder is given back the price of
 * their parts minus what they received, if positive (worked out and approved separately).
 */
export const closeEarly = async (actor: Actor, id: string, body: Record<string, any>) => {
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 20) throw new AppError('Indiquez la raison (20 caractères au moins).', 400, 'REASON_REQUIRED');
    const a = await InvestAccount.findById(oid(id));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    const now = new Date();
    const r = await startClosing(a, { kind: 'early', startedAt: now, by: actor.userId ?? null, reason }, now);
    if (!r) throw new AppError(`Impossible depuis l’état « ${a.status} ».`, 409, 'BAD_STATUS');
    await audit({ actor, action: 'account.closed_early', accountId: a._id, before: { status: a.status }, after: { status: r.status, endsAt: now }, reason });
    return presentAdmin(r);
};

/** Purchases or trades still being settled: the parts may still move. */
const settling = async (accountId: Types.ObjectId) =>
    Boolean(await InvestPurchase.exists({ accountId, $or: [{ status: PurchaseStatus.PENDING }, { 'refund.claimedAt': { $exists: true }, status: { $ne: PurchaseStatus.REFUNDED } }] }))
    || Boolean(await InvestTrade.exists({ accountId, status: { $in: ['pending', 'paid'] } }));

/** Early closure: price of the parts still held (never above their original price) − revenue received. */
const prepareRefunds = async (a: IInvestAccount) => {
    const rows = await InvestPartEvent.aggregate([
        { $match: { accountId: a._id } },
        { $group: { _id: '$userId', parts: { $sum: '$delta' }, cost: { $sum: '$cost' } } },
        { $match: { parts: { $gt: 0 } } },
    ]);
    const received = new Map((await InvestHolding.find({ accountId: a._id }).select('userId received').lean()).map((h) => [String(h.userId), h.received ?? 0]));
    for (let i = 0; i < rows.length; i += 500) {
        await InvestCloseRefund.bulkWrite(rows.slice(i, i + 500).map((r: any) => {
            const cost = Math.max(0, Math.min(r.cost, r.parts * a.unitPrice));
            const got = received.get(String(r._id)) ?? 0;
            const amount = Math.max(0, Math.floor(cost - got));
            return { updateOne: { filter: { accountId: a._id, userId: r._id }, update: { $setOnInsert: { parts: r.parts, cost, received: got, amount, status: amount > 0 ? 'prepared' : 'none', attempts: 0 } }, upsert: true } };
        }) as any, { ordered: false });
    }
    await InvestAccount.updateOne({ _id: a._id }, { $set: { 'closing.refundsPreparedAt': new Date() } });
    await audit({ actor: SYSTEM, action: 'closure.refunds_prepared', accountId: a._id, after: { holders: rows.length } });
};

export const closeRefunds = async (id: string, q: Record<string, any>) => {
    const accountId = oid(id);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50)), page = Math.max(1, Number(q.page) || 1);
    const [rows, total, sums] = await Promise.all([
        InvestCloseRefund.find({ accountId }).sort({ amount: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        InvestCloseRefund.countDocuments({ accountId }),
        InvestCloseRefund.aggregate([{ $match: { accountId } }, { $group: { _id: '$status', n: { $sum: 1 }, amount: { $sum: '$amount' } } }]),
    ]);
    let names = new Map<string, string>();
    try { names = new Map((await getBuyers(rows.map((r) => String(r.userId)))).map((u) => [u._id, u.name])); } catch { /* names are a convenience */ }
    return {
        total, page, limit, byStatus: Object.fromEntries(sums.map((s: any) => [s._id, { count: s.n, amount: s.amount }])),
        refunds: rows.map((r) => ({ userId: String(r.userId), name: names.get(String(r.userId)) ?? null, parts: r.parts, cost: r.cost, received: r.received, amount: r.amount, status: r.status, lastError: r.lastError ?? null, paidAt: r.paidAt ?? null })),
    };
};

export const approveRefunds = async (actor: Actor, id: string) => {
    const a = await InvestAccount.findOneAndUpdate(
        { _id: oid(id), status: AccountStatus.CLOSING, 'closing.kind': 'early', 'closing.refundsPreparedAt': { $ne: null }, 'closing.refundsApprovedAt': null },
        { $set: { 'closing.refundsApprovedAt': new Date() } }, { new: true },
    );
    if (!a) throw new AppError('Aucun remboursement à valider pour ce compte.', 409, 'BAD_STATUS');
    const r = await InvestCloseRefund.updateMany({ accountId: a._id, status: 'prepared' }, { $set: { status: 'approved' } });
    await audit({ actor, action: 'closure.refunds_approved', accountId: a._id, after: { holders: r.modifiedCount } });
    setImmediate(() => { payRefunds(a._id).catch((err) => log.error({ message: err?.message }, 'closure refunds interrupted: the job resumes them')); });
    return presentAdmin(a);
};

const payRefunds = async (accountId: Types.ObjectId) => {
    const a = (await InvestAccount.findById(accountId).select('name').lean())!;
    // Approved by the admin: rows left « prepared » by a crash in between follow.
    await InvestCloseRefund.updateMany({ accountId, status: 'prepared' }, { $set: { status: 'approved' } });
    const rows = await InvestCloseRefund.find({ accountId, status: 'approved' }).limit(200).lean();
    for (const r of rows) {
        try {
            await creditBalance({ userId: String(r.userId), amount: r.amount, reference: `invest-close:${accountId}:${r.userId}`, accountId: String(accountId), description: `SBC Invest : remboursement de vos parts de ${a.name}` });
            await InvestCloseRefund.updateOne({ _id: r._id, status: 'approved' }, { $set: { status: 'paid', paidAt: new Date(), lastError: null } });
        } catch (err: any) {
            await InvestCloseRefund.updateOne({ _id: r._id }, { $set: { lastError: String(err?.message).slice(0, 200) }, $inc: { attempts: 1 } });
            if (isRefusal(err) && r.attempts >= 5) {
                await openFinanceCase({ dedupKey: `invest-close:${accountId}:${r.userId}`, severity: 'critical', userId: String(r.userId), amount: r.amount, summary: `SBC Invest : le remboursement de ${r.amount} F (fermeture de « ${a.name} ») est refusé : ${err.message}` });
            }
        }
    }
};

/** One step of a closing account. Returns true when it moved. */
const advance = async (a: IInvestAccount, now: Date): Promise<boolean> => {
    if (await openDistribution(a._id)) return false; // being shared (or waiting for an admin)
    await cancelListingsOf(a._id, 'Compte terminé'); // those a purchase was holding
    if (await settling(a._id)) return false;
    await syncCommissions(a._id);
    const endsAt = a.endsAt ?? now;
    if (await InvestEarning.exists({ accountId: a._id, kind: 'commission', status: 'pending', at: { $lt: endsAt }, maturesAt: { $gt: now } })) return false;
    if (await InvestEarning.exists({ accountId: a._id, kind: 'commission', status: 'pending', at: { $lt: endsAt } })) {
        if (config.payoutMode === 'off' || a.payoutsBlocked?.at) return false;
        const d = await prepareDistribution(a._id, { kind: 'final', actor: SYSTEM, now });
        if (d && config.payoutMode === 'auto') await approveDistribution(SYSTEM, String(d._id));
        return Boolean(d);
    }
    if (a.closing?.kind === 'early') {
        if (!a.closing.refundsPreparedAt) { await prepareRefunds(a); return true; }
        if (!a.closing.refundsApprovedAt) return false;
        if (await InvestCloseRefund.exists({ accountId: a._id, status: { $in: ['prepared', 'approved'] } })) { await payRefunds(a._id); return true; }
    }
    const closed = await InvestAccount.updateOne({ _id: a._id, status: AccountStatus.CLOSING }, { $set: { status: AccountStatus.CLOSED, 'closing.closedAt': now } });
    if (closed.modifiedCount !== 1) return false;
    await audit({ actor: SYSTEM, action: 'account.closed', accountId: a._id });
    const ids = (await InvestHolding.find({ accountId: a._id, parts: { $gt: 0 } }).select('userId').lean()).map((h) => String(h.userId));
    await pushMembers(ids, 'SBC Invest : compte terminé', `${a.name} est arrivé à sa fin. Vos relevés restent disponibles.`, `invest-closed-${a._id}`);
    return true;
};

/** Accounts at their term, then every closing account one step further. */
export const runLifecycle = async (now = new Date()): Promise<number> => {
    // Opened before phase 2: the end date is written once.
    for (const a of await InvestAccount.find({ openedAt: { $ne: null }, endsAt: null }).select('openedAt durationMonths').lean()) {
        await InvestAccount.updateOne({ _id: a._id, endsAt: null }, { $set: { endsAt: endDate(new Date(a.openedAt!), a.durationMonths) } });
    }
    let n = 0;
    for (const a of await InvestAccount.find({ status: { $in: LIVE }, endsAt: { $ne: null, $lte: now } })) {
        if (await startClosing(a, { kind: 'term', startedAt: now })) { n++; await audit({ actor: SYSTEM, action: 'account.term_reached', accountId: a._id }); }
    }
    for (const a of await InvestAccount.find({ status: AccountStatus.CLOSING })) {
        try { if (await advance(a, now)) n++; } catch (err: any) { log.warn({ accountId: String(a._id), message: err?.message }, 'closing step failed'); }
    }
    return n;
};
