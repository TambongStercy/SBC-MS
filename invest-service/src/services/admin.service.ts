import { Types } from 'mongoose';
import { config } from '../config';
import {
    AccountStatus, DistributionStatus, InvestAccount, InvestAudit, InvestCloseRefund, InvestDistribution, InvestHolding, InvestListing, InvestPurchase, InvestTrade, PurchaseStatus,
} from '../database/models';
import { adminDetail, oid } from './accounts.service';
import { lastChecks } from './checks.service';
import { filleulStats, memberNames } from './clients';
import { openDistribution, presentDistribution } from './distribution.service';
import { monthlyCommissions, pendingTotals } from './earnings.service';
import { round2 } from './money';
import { TO_LOOK_AT } from './purchase.service';
import { changeOf, modeOf, Switch } from './switches.service';

/** The module's home: the money in and out, and what waits for an admin. */
export const overview = async () => {
    const [accounts, sales, members, dists, waiting, refunds, trades, listings, stuck] = await Promise.all([
        InvestAccount.find({}).select('name status totalParts soldParts payoutsBlocked closing').lean(),
        InvestPurchase.aggregate([{ $match: { status: PurchaseStatus.PAID } }, { $group: { _id: null, amount: { $sum: '$amount' }, parts: { $sum: '$parts' }, n: { $sum: 1 } } }]),
        InvestHolding.aggregate([{ $match: { parts: { $gt: 0 } } }, { $group: { _id: '$userId' } }, { $count: 'n' }]),
        InvestDistribution.aggregate([{ $match: { status: DistributionStatus.PAID } }, { $group: { _id: null, commissions: { $sum: '$totals.commissions' }, holders: { $sum: '$totals.holders' }, sbc: { $sum: '$totals.sbc' }, n: { $sum: 1 } } }]),
        InvestDistribution.find({ status: { $in: [DistributionStatus.COMPUTED, DistributionStatus.BLOCKED, DistributionStatus.PAYING, DistributionStatus.APPROVED] } }).sort({ createdAt: 1 }).lean(),
        InvestCloseRefund.aggregate([{ $match: { status: { $in: ['prepared', 'approved'] } } }, { $group: { _id: '$accountId', amount: { $sum: '$amount' }, n: { $sum: 1 } } }]),
        InvestTrade.aggregate([{ $match: { status: 'completed' } }, { $group: { _id: null, amount: { $sum: '$amount' }, fees: { $sum: '$fee' }, n: { $sum: 1 } } }]),
        InvestListing.countDocuments({ status: 'open' }),
        InvestPurchase.countDocuments({ $or: TO_LOOK_AT }),
    ]);
    const name = (id: unknown) => accounts.find((a) => String(a._id) === String(id))?.name ?? null;
    return {
        totals: {
            accounts: accounts.filter((a) => a.status !== AccountStatus.DRAFT).length, investors: members[0]?.n ?? 0, partsSold: sales[0]?.parts ?? 0, purchases: sales[0]?.n ?? 0, collected: sales[0]?.amount ?? 0,
            commissions: round2(dists[0]?.commissions ?? 0), paidToMembers: dists[0]?.holders ?? 0, sbcShare: dists[0]?.sbc ?? 0, distributions: dists[0]?.n ?? 0,
            resales: trades[0]?.n ?? 0, resaleAmount: trades[0]?.amount ?? 0, resaleFees: trades[0]?.fees ?? 0, openListings: listings,
        },
        waiting: waiting.map((d) => presentDistribution(d, name(d.accountId))),
        refundsWaiting: refunds.map((r: any) => ({ accountId: String(r._id), accountName: name(r._id), amount: r.amount, holders: r.n })),
        blocked: accounts.filter((a) => a.payoutsBlocked?.at).map((a) => ({ accountId: String(a._id), accountName: a.name, at: a.payoutsBlocked!.at, reasons: a.payoutsBlocked!.reasons })),
        purchasesToLookAt: stuck,
        settings: await settings(),
    };
};

/** Who last opened or closed it for everyone, from the admin. */
const lastChange = async (what: Switch) => {
    const c = changeOf(what);
    return c && { at: c.at, byName: c.by ? (await memberNames([c.by])).get(c.by) ?? null : null };
};
/** The switches as the service reads them: sales and resale are an admin's, the others are in its .env. */
export const settings = async () => ({
    sales: modeOf('sales'), salesChange: await lastChange('sales'), resaleChange: await lastChange('resale'), allowlisted: config.sales.allowlist.size, payouts: config.payoutMode, maturityDays: config.maturityDays,
    transfers: config.transfersOpen, minTransfer: config.minTransfer,
    resale: { mode: modeOf('resale'), holdDays: config.resale.holdDays, feePct: config.resale.feePct, minPct: config.resale.minPct, maxPct: config.resale.maxPct },
});

export const accountPage = async (id: string) => {
    const base = await adminDetail(id);
    const accountId = new Types.ObjectId(base.account._id);
    const started = Boolean(base.account.openedAt);
    const [pending, monthly, open, checks, paid, filleuls] = await Promise.all([
        pendingTotals(accountId), monthlyCommissions(accountId), openDistribution(accountId), lastChecks(accountId),
        InvestDistribution.aggregate([{ $match: { accountId, status: DistributionStatus.PAID } }, { $group: { _id: null, commissions: { $sum: '$totals.commissions' }, holders: { $sum: '$totals.holders' }, sbc: { $sum: '$totals.sbc' }, n: { $sum: 1 } } }]),
        started && base.account.userId ? filleulStats({ userId: base.account.userId, from: new Date(base.account.openedAt!).toISOString(), to: new Date().toISOString() }).catch(() => null) : null,
    ]);
    return {
        ...base, salesMode: modeOf('sales'), pending, monthly, filleuls, openDistribution: open ? presentDistribution(open) : null, checks,
        distributed: { commissions: round2(paid[0]?.commissions ?? 0), holders: paid[0]?.holders ?? 0, sbc: paid[0]?.sbc ?? 0, count: paid[0]?.n ?? 0 },
    };
};

export const auditTrail = async (q: Record<string, any>) => {
    const filter: Record<string, unknown> = {};
    if (q.accountId) filter.accountId = oid(q.accountId);
    if (q.scope === 'admin') filter['actor.role'] = 'admin';
    if (q.before && Types.ObjectId.isValid(String(q.before))) filter._id = { $lt: new Types.ObjectId(String(q.before)) };
    const rows = await InvestAudit.find(filter).sort({ _id: -1 }).limit(50).lean();
    const names = await memberNames(rows.map((r) => r.actor?.userId));
    return { entries: rows.map((r) => ({ ...r, actor: { ...r.actor, name: names.get(String(r.actor?.userId)) ?? null } })), next: rows.length === 50 ? String(rows[49]._id) : null };
};
