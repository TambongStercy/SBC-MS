import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { config } from '../config';
import { CounterCheck, InvestAccount, InvestHolding, InvestListing, InvestPurchase, InvestTrade, JobLock, PayMethod, PurchaseStatus } from '../database/models';
import { childLogger } from '../lib/logger';
import { timeJob } from '../utils/metrics';
import { nightlyCheck } from './checks.service';
import { getIntentState } from './clients';
import { prepareMonthly, resumeDistributions } from './distribution.service';
import { repairEvents, syncAll } from './earnings.service';
import { runLifecycle } from './lifecycle.service';
import { closeAndRelease, debitPurchase, debitRefusal, refundMoney, SETTLEMENT_LEASE_MS, settlePurchase, undoDebit } from './purchase.service';
import { listedIs, sweepResale } from './resale.service';

const log = childLogger('Jobs');
const OWNER = `${process.pid}-${randomUUID().slice(0, 8)}`;
const LEASE_SEC = 60;

/** Paid from the SBC balance or the Invest wallet: one debit, under our reference. */
const DEBITED = { $in: [PayMethod.BALANCE, PayMethod.INVEST_WALLET] };
const FINAL_OK = ['SUCCEEDED', 'CONFIRMED'];
const FINAL_KO = ['FAILED', 'CANCELED', 'EXPIRED'];

/** Leader lease in MongoDB: with several processes, one runs the jobs. */
export const holdLeadership = async (): Promise<boolean> => {
    const now = new Date();
    try {
        const r = await JobLock.findOneAndUpdate(
            { _id: 'jobs', $or: [{ until: { $lt: now } }, { owner: OWNER }] },
            { $set: { owner: OWNER, until: new Date(now.getTime() + LEASE_SEC * 1000) } },
            { upsert: true, new: true },
        );
        return r?.owner === OWNER;
    } catch (err: any) {
        if (err?.code === 11000) return false; // another process holds it
        throw err;
    }
};

/**
 * Reservations past their time. A Mobile Money purchase is first asked to payment-service: paid
 * → settled; refused → failed; otherwise expired (a payment arriving later is handled late).
 * Balance purchases are left to the balance sweeper.
 */
export const expireReservations = async (): Promise<number> => {
    const due = await InvestPurchase.find({
        status: PurchaseStatus.PENDING, method: PayMethod.MOBILE_MONEY, reservedUntil: { $lt: new Date() }, settlingAt: null,
    }).sort({ reservedUntil: 1 }).limit(200).select('_id paymentSessionId').lean();
    let n = 0;
    for (const p of due) {
        try {
            if (p.paymentSessionId) {
                const intent = await getIntentState(p.paymentSessionId);
                await InvestPurchase.updateOne({ _id: p._id }, { $set: { reconciledAt: new Date() } });
                if (intent && FINAL_OK.includes(intent.status)) {
                    await settlePurchase({ purchaseId: p._id, status: 'SUCCEEDED', verifiedAmount: intent.amount });
                    n++;
                    continue;
                }
                if (intent && FINAL_KO.includes(intent.status)) {
                    const to = intent.status === 'CANCELED' ? PurchaseStatus.CANCELLED : intent.status === 'EXPIRED' ? PurchaseStatus.EXPIRED : PurchaseStatus.FAILED;
                    if (await closeAndRelease(p._id, to, intent.status)) n++;
                    continue;
                }
            }
            if (await closeAndRelease(p._id, PurchaseStatus.EXPIRED, 'RESERVATION_EXPIRED')) n++;
        } catch (err: any) {
            // payment-service unreachable: keep the reservation, ask again next time.
            log.warn({ purchaseId: String(p._id), message: err?.message }, 'expiry check failed');
        }
    }
    return n;
};

/**
 * Balance payments whose outcome is unknown. Within the reservation, ask again with the same
 * reference (it finds the earlier debit or makes it). Past it, give back whatever was taken under
 * the reference and cancel: a member is never charged long after they tapped.
 */
export const sweepBalancePayments = async (): Promise<number> => {
    const now = Date.now();
    const stuck = await InvestPurchase.find({
        status: PurchaseStatus.PENDING, method: DEBITED, settlingAt: null,
        $or: [{ balanceAttemptAt: { $lt: new Date(now - 2 * 60_000) } }, { balanceAttemptAt: null, createdAt: { $lt: new Date(now - 2 * 60_000) } }],
    }).limit(100);
    let n = 0;
    for (const p of stuck) {
        try {
            if (p.reservedUntil.getTime() > now + 60_000 && p.balanceRef) {
                // Same reference: payment-service returns the earlier debit if there was one.
                await InvestPurchase.updateOne({ _id: p._id }, { $set: { balanceAttemptAt: new Date() } });
                try {
                    await debitPurchase(p, (await InvestAccount.findById(p.accountId).select('name').lean())?.name ?? 'SBC Invest');
                } catch (err) {
                    const refused = debitRefusal(p, err);
                    if (refused) { await closeAndRelease(p._id, PurchaseStatus.FAILED, refused.code ?? 'REFUSED'); n++; }
                    continue;
                }
                await settlePurchase({ purchaseId: p._id, status: 'SUCCEEDED', verifiedAmount: p.amount });
            } else {
                await undoDebit(p, 'SBC Invest : paiement annulé');
                await closeAndRelease(p._id, PurchaseStatus.CANCELLED, 'BALANCE_TIMEOUT');
            }
            n++;
        } catch (err: any) {
            log.warn({ purchaseId: String(p._id), message: err?.message }, 'balance sweep failed');
        }
    }
    return n;
};

/**
 * Mobile Money purchases closed without a payment (expired, cancelled, failed) in the last
 * 72 h: a late success is still turned into parts, or refunded. payment-service also calls
 * back on a late success; this catches a lost callback. Also takes over a settlement whose
 * process died (lease run out).
 */
export const reconcileLate = async (): Promise<number> => {
    const now = Date.now();
    const rows = await InvestPurchase.find({
        method: PayMethod.MOBILE_MONEY,
        paymentSessionId: { $type: 'string' },
        'refund.claimedAt': { $exists: false },
        createdAt: { $gt: new Date(now - 72 * 3_600_000) },
        $and: [
            { $or: [
                { status: { $in: [PurchaseStatus.EXPIRED, PurchaseStatus.CANCELLED, PurchaseStatus.FAILED] } },
                { status: PurchaseStatus.PENDING, settlingAt: { $lt: new Date(now - SETTLEMENT_LEASE_MS) } },
            ] },
            { $or: [{ reconciledAt: null }, { reconciledAt: { $lt: new Date(now - 15 * 60_000) } }] },
        ],
    }).sort({ createdAt: 1 }).limit(100).select('_id paymentSessionId').lean();
    let n = 0;
    for (const p of rows) {
        try {
            const intent = await getIntentState(String(p.paymentSessionId));
            await InvestPurchase.updateOne({ _id: p._id }, { $set: { reconciledAt: new Date() } });
            if (intent && FINAL_OK.includes(intent.status)) {
                const r = await settlePurchase({ purchaseId: p._id, status: 'SUCCEEDED', verifiedAmount: intent.amount });
                if ('outcome' in r) n++;
            }
        } catch (err: any) {
            log.warn({ purchaseId: String(p._id), message: err?.message }, 'late reconcile failed');
        }
    }
    // Balance settlements whose process died after the debit: the debit is known, settle again.
    const deadBalance = await InvestPurchase.find({
        method: DEBITED, status: PurchaseStatus.PENDING, settlingAt: { $lt: new Date(now - SETTLEMENT_LEASE_MS) },
        'refund.claimedAt': { $exists: false },
    }).limit(50).select('_id amount').lean();
    for (const p of deadBalance) {
        try {
            await settlePurchase({ purchaseId: p._id, status: 'SUCCEEDED', verifiedAmount: p.amount });
            n++;
        } catch (err: any) {
            log.warn({ purchaseId: String(p._id), message: err?.message }, 'balance settlement takeover failed');
        }
    }
    return n;
};

/** Refunds whose outcome was unknown: retry with the same reference. */
export const retryRefunds = async (): Promise<number> => {
    const due = await InvestPurchase.find({ 'refund.claimedAt': { $exists: true }, status: { $ne: PurchaseStatus.REFUNDED } }).limit(50);
    let n = 0;
    for (const p of due) if (await refundMoney(p, p.refund!.reason)) n++;
    return n;
};

/**
 * The counters against the purchases they come from. Any difference is recorded (and logged
 * as an error). It is repaired only when nothing moved on that account for 3 minutes, and by a
 * compare-and-set on the values read, so a sale landing meanwhile is never overwritten.
 */
export const recountCounters = async (): Promise<number> => {
    const accounts = await InvestAccount.find({}).select('_id soldParts reservedParts').lean();
    let off = 0;
    for (const a of accounts) {
        const [agg] = await InvestPurchase.aggregate([
            { $match: { accountId: a._id } },
            { $group: {
                _id: null,
                sold: { $sum: { $cond: [{ $gt: ['$reservation.convertedAt', null] }, '$parts', 0] } },
                reserved: { $sum: { $cond: [{ $and: [
                    { $eq: ['$reservation.account', true] }, { $lte: ['$reservation.releasedAt', null] }, { $lte: ['$reservation.convertedAt', null] },
                ] }, '$parts', 0] } },
                lastMove: { $max: '$updatedAt' },
            } },
        ]);
        const sold = agg?.sold ?? 0;
        const reserved = agg?.reserved ?? 0;
        await repairEvents(a._id);
        const holdingsOff = await recountHoldings(a._id);
        const accountOff = sold !== a.soldParts || reserved !== a.reservedParts;
        if (!accountOff && holdingsOff === 0) continue;
        off++;
        const quiet = !agg?.lastMove || Date.now() - new Date(agg.lastMove).getTime() > 3 * 60_000;
        let repaired = false;
        if (accountOff && quiet) {
            const r = await InvestAccount.updateOne(
                { _id: a._id, soldParts: a.soldParts, reservedParts: a.reservedParts },
                { $set: { soldParts: sold, reservedParts: reserved } },
            );
            repaired = r.modifiedCount === 1;
        }
        log.error({ accountId: String(a._id), counters: { sold: a.soldParts, reserved: a.reservedParts }, computed: { sold, reserved }, holdingsOff, repaired }, 'invest counters differ from purchases');
        await CounterCheck.create({ accountId: a._id, at: new Date(), counters: { soldParts: a.soldParts, reservedParts: a.reservedParts }, computed: { soldParts: sold, reservedParts: reserved }, holdingsOff, repaired });
    }
    return off;
};

/** Holdings of one account against its purchases; repairs under the same rules. Returns how many differ. */
const recountHoldings = async (accountId: Types.ObjectId): Promise<number> => {
    const rows = await InvestPurchase.aggregate([
        { $match: { accountId } },
        { $group: {
            _id: '$userId',
            parts: { $sum: { $cond: [{ $eq: ['$status', PurchaseStatus.PAID] }, '$parts', 0] } },
            reserved: { $sum: { $cond: [{ $and: [
                { $eq: ['$reservation.holding', true] }, { $lte: ['$reservation.releasedAt', null] }, { $lte: ['$reservation.convertedAt', null] },
            ] }, '$parts', 0] } },
            lastMove: { $max: '$updatedAt' },
        } },
    ]);
    const expected = new Map(rows.map((r: any) => [String(r._id), r]));
    // Resales: a trade is in `applied` (moved) or `holds` (reserved) in the same write as its count.
    const trades = await InvestTrade.find({ accountId, status: { $ne: 'failed' } }).select('listingId buyerId sellerId parts').lean();
    const waiting = await InvestTrade.find({ accountId, status: 'failed', releasedAt: null }).select('buyerId parts').lean();
    const listings = await InvestListing.find({ accountId, releasedAt: null }).select('sellerId parts').lean();
    const by = <T>(list: T[], key: (x: T) => unknown) => list.reduce((m, x) => m.set(String(key(x)), [...(m.get(String(key(x))) ?? []), x]), new Map<string, T[]>());
    const bought = by([...trades, ...waiting as any[]], (t) => t.buyerId), sold = by(trades, (t) => t.sellerId), listed = by(listings, (l) => l.sellerId);
    let off = 0;
    const cursor = InvestHolding.find({ accountId }).select('userId parts reservedParts listedParts updatedAt +applied +holds').lean().cursor();
    for await (const h of cursor) {
        const k = String(h.userId);
        const e: any = expected.get(k);
        const applied = new Set((h.applied ?? []).map(String)), holds = new Set((h.holds ?? []).map(String));
        const b = bought.get(k) ?? [], s = sold.get(k) ?? [], l = listed.get(k) ?? [];
        const sum = (x: { parts: number }[]) => x.reduce((n, t) => n + t.parts, 0);
        const parts = (e?.parts ?? 0) + sum(b.filter((t) => applied.has(String(t._id)))) - sum(s.filter((t) => applied.has(String(t._id))));
        const reserved = (e?.reserved ?? 0) + sum(b.filter((t) => holds.has(String(t._id))));
        const onSale = sum(l.filter((x) => holds.has(String(x._id)))) - sum(s.filter((t) => applied.has(String(t._id)) && l.some((x) => holds.has(String(x._id)) && x._id.equals(t.listingId))));
        if (parts === h.parts && reserved === h.reservedParts && onSale === (h.listedParts ?? 0)) continue;
        off++;
        const last = Math.max(e?.lastMove ? new Date(e.lastMove).getTime() : 0, new Date(h.updatedAt ?? 0).getTime());
        if (Date.now() - last > 3 * 60_000) {
            await InvestHolding.updateOne({ _id: h._id, parts: h.parts, reservedParts: h.reservedParts, listedParts: listedIs(h.listedParts ?? 0) }, { $set: { parts, reservedParts: reserved, listedParts: onSale } });
        }
    }
    return off;
};

// ---------------- scheduler ----------------

const timers: NodeJS.Timeout[] = [];

const every = (name: string, ms: number, fn: () => Promise<number>) => {
    let running = false;
    timers.push(setInterval(async () => {
        if (running) return;
        running = true;
        try {
            if (!(await holdLeadership())) return;
            await timeJob(name, fn);
        } catch (err: any) {
            log.error({ job: name, message: err?.message }, 'job failed');
        } finally {
            running = false;
        }
    }, ms));
};

export const startJobs = () => {
    if (config.jobsDisabled) { log.warn('INVEST_JOBS_DISABLED: no background job'); return; }
    every('invest_expire_reservations', 30_000, expireReservations);
    every('invest_balance_sweep', 60_000, sweepBalancePayments);
    every('invest_reconcile_late', 5 * 60_000, reconcileLate);
    every('invest_refund_retry', 5 * 60_000, retryRefunds);
    every('invest_recount', 10 * 60_000, recountCounters);
    every('invest_resale_sweep', 60_000, sweepResale);
    every('invest_sync_commissions', 5 * 60_000, syncAll);
    every('invest_pay_distributions', 30_000, resumeDistributions);
    every('invest_monthly', 60 * 60_000, prepareMonthly);
    every('invest_lifecycle', 5 * 60_000, runLifecycle);
    every('invest_money_check', 15 * 60_000, nightlyCheck);
};

export const stopJobs = () => { while (timers.length) clearInterval(timers.pop()!); };
