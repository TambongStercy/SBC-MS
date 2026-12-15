import { Types } from 'mongoose';
import { config } from '../config';
import {
    AccountStatus, DistributionStatus, IInvestAccount, IInvestDistribution, InvestAccount, InvestDistribution, InvestEarning, InvestHolding,
    InvestPartEvent, InvestPayout, InvestPurchase, InvestTrade, OPEN_DISTRIBUTION,
} from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { oid } from './accounts.service';
import { Actor, audit, SYSTEM } from './audit';
import { filleulStats, getBuyers, isRefusal, openFinanceCase, potDebit, pushMembers, sweepCommissions, walletCredits } from './clients';
import { partsDifferences, repairEvents, syncCommissions } from './earnings.service';
import { big, MICRO, round2, toMicro, toXaf, wholeFrancs } from './money';

const log = childLogger('Distribution');

const COMPUTE_TIMEOUT_MS = 10 * 60_000;
const PAY_LEASE_MS = 5 * 60_000;
const CREDIT_BATCH = 100;

/** Douala is UTC+1 all year. */
export const doualaMonthKey = (d: Date, shift = 0) => {
    const t = new Date(d.getTime() + 3_600_000);
    return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + shift, 1)).toISOString().slice(0, 7);
};
const doualaParts = (d: Date) => { const t = new Date(d.getTime() + 3_600_000); return { day: t.getUTCDate(), hour: t.getUTCHours() }; };

export const presentDistribution = (d: IInvestDistribution | Record<string, any>, accountName?: string | null) => ({
    _id: String(d._id), accountId: String(d.accountId), accountName: accountName ?? null, seq: d.seq, kind: d.kind, monthKey: d.monthKey ?? null,
    status: d.status, from: d.from, to: d.to, stale: d.stale, totals: d.totals, sbcCutPct: d.sbcCutPct, totalParts: d.totalParts, filleuls: d.filleuls ?? null,
    approvedBy: d.approvedBy ?? null, approvedAt: d.approvedAt ?? null, paidAt: d.paidAt ?? null, undeliverable: d.undeliverable ?? 0,
    blockedReason: d.blockedReason ?? null, createdAt: d.createdAt,
});

const assertPayoutsOn = () => {
    if (config.payoutMode === 'off') throw new AppError('Le partage des revenus est suspendu (INVEST_PAYOUT_MODE=off).', 423, 'PAYOUTS_OFF');
};

// ---------------- work it out ----------------

/** Gives back what an unfinished or cancelled distribution had claimed, then removes it. */
const discard = async (d: { _id: Types.ObjectId; accountId: Types.ObjectId }) => {
    await InvestEarning.updateMany({ distributionId: d._id, status: 'assigned' }, { $set: { status: 'pending', distributionId: null } });
    await InvestPayout.deleteMany({ distributionId: d._id });
    await InvestDistribution.deleteOne({ _id: d._id, status: DistributionStatus.COMPUTING });
};

/**
 * Works out a distribution: the commissions that have matured, shared per part among those who
 * held parts when each one arrived. Nothing is paid here. Returns null when there is nothing to
 * share. One open distribution per account (unique index), so two at once is impossible.
 *
 * per part = floor(commission × (100 − cut) % ÷ total parts), in micro-francs. Each holder gets
 * Σ per part × parts held at that instant, plus what was carried; whole francs are paid, the
 * rest is carried again. SBC gets all that remains: its cut, the unsold parts, the commissions
 * after the end date, and the crumbs of the divisions.
 */
export const prepareDistribution = async (accountId: Types.ObjectId, opts: { kind: 'monthly' | 'manual' | 'final'; monthKey?: string; actor: Actor; now?: Date }): Promise<IInvestDistribution | null> => {
    assertPayoutsOn();
    const now = opts.now ?? new Date();
    const a = await InvestAccount.findById(accountId);
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (!a.userId || !a.openedAt) throw new AppError('La vente de ce compte n’a jamais été ouverte.', 409, 'BAD_STATUS');
    if (a.payoutsBlocked?.at) throw new AppError('Les comptes de ce compte ne tombent pas juste : partage bloqué jusqu’à vérification.', 409, 'PAYOUTS_BLOCKED', { reasons: a.payoutsBlocked.reasons });
    await syncCommissions(accountId);
    await repairEvents(accountId);

    const last = await InvestDistribution.findOne({ accountId }).sort({ seq: -1 }).select('seq to').lean();
    let d: IInvestDistribution;
    try {
        d = await InvestDistribution.create({
            accountId, seq: (last?.seq ?? 0) + 1, kind: opts.kind, monthKey: opts.monthKey ?? null, status: DistributionStatus.COMPUTING,
            from: last?.to ?? a.openedAt, to: now, sbcCutPct: a.sbcCutPct, totalParts: a.totalParts, createdBy: opts.actor.userId ?? 'system',
        });
    } catch (err: any) {
        if (err?.code === 11000) throw new AppError('Un partage de ce compte est déjà en cours.', 409, 'DISTRIBUTION_OPEN');
        throw err;
    }
    try {
        // Parts changing hands right now: their instant is set, their history is not written yet.
        if (await InvestTrade.exists({ accountId, status: 'paid' }) || await InvestPurchase.exists({
            accountId, settlingAt: { $ne: null }, partsCreditedAt: null, 'refund.claimedAt': { $exists: false },
        })) throw new AppError('Des parts changent de mains en ce moment. Réessayez dans une minute.', 409, 'PARTS_MOVING');
        const off = await partsDifferences(accountId);
        if (off.length) throw new AppError(`Les parts ne tombent pas juste : ${off.join(' ; ')}. Réessayez dans quelques minutes.`, 409, 'PARTS_MISMATCH', { reasons: off });
        const done = await compute(d, a, now);
        if (!done) { await discard(d); return null; }
        await audit({ actor: opts.actor, action: 'distribution.prepared', accountId, after: { seq: done.seq, net: done.totals.net, holders: done.totals.holders, sbc: done.totals.sbc } });
        return done;
    } catch (err) {
        await discard(d);
        throw err;
    }
};

const compute = async (d: IInvestDistribution, a: IInvestAccount, now: Date): Promise<IInvestDistribution | null> => {
    const accountId = a._id;
    await InvestEarning.updateMany(
        { accountId, kind: 'commission', status: 'pending', maturesAt: { $lte: now } }, { $set: { status: 'assigned', distributionId: d._id } },
    );
    const rows = await InvestEarning.find({ distributionId: d._id, kind: 'commission', status: 'assigned' }).sort({ at: 1, _id: 1 }).select('at xaf amount currency').lean();
    if (rows.length === 0) return null;
    const gross = { XAF: 0n, USD: 0n };
    const amounts = { XAF: 0, USD: 0 };
    for (const r of rows) { gross[r.currency] += toMicro(r.xaf); amounts[r.currency] = round2(amounts[r.currency] + r.amount); }

    // Late reversals: deducted as far as this distribution's commissions of the same currency go.
    const late = await InvestEarning.find({ accountId, kind: 'reversal', status: 'pending' }).sort({ at: 1, _id: 1 }).select('xaf amount currency').lean();
    const cut = { XAF: 0n, USD: 0n };
    let reversals = 0;
    for (const r of late) {
        const m = toMicro(r.xaf);
        if (cut[r.currency] + m > gross[r.currency]) continue;
        const c = await InvestEarning.updateOne({ _id: r._id, status: 'pending' }, { $set: { status: 'assigned', distributionId: d._id } });
        if (c.modifiedCount !== 1) continue;
        cut[r.currency] += m;
        amounts[r.currency] = round2(amounts[r.currency] - r.amount);
        reversals = round2(reversals + r.xaf);
    }
    const G = gross.XAF + gross.USD, R = cut.XAF + cut.USD, net = G - R;

    // Prefix sums of "per part", by instant. After the end date a commission is SBC's alone.
    const endsAt = a.endsAt ? new Date(a.endsAt).getTime() : Infinity;
    const total = BigInt(a.totalParts);
    const keep = BigInt(Math.round((100 - a.sbcCutPct) * 100)); // of 10,000
    const times: number[] = [];
    const before: bigint[] = [0n];
    let shared = 0n, afterEnd = 0n;
    for (const r of rows) {
        const m = (toMicro(r.xaf) * net) / G;
        const at = new Date(r.at).getTime();
        const open = at < endsAt;
        if (!open) afterEnd += m;
        const perPart = open ? (m * keep) / 10_000n / total : 0n;
        shared += open ? (m * keep) / 10_000n : 0n;
        times.push(at);
        before.push(before[before.length - 1] + perPart);
    }
    const all = before[before.length - 1];
    /** Σ per part of the commissions that arrived before `t` (a commission at `t` exactly is the new holder's). */
    const until = (t: number) => {
        let lo = 0, hi = times.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < t) lo = mid + 1; else hi = mid; }
        return before[lo];
    };

    const earned = new Map<string, { micro: bigint; parts: number }>();
    const events = InvestPartEvent.find({ accountId }).select('userId delta at').lean().cursor({ batchSize: 2000 });
    for await (const e of events) {
        const k = String(e.userId);
        const x = earned.get(k) ?? { micro: 0n, parts: 0 };
        x.micro += BigInt(e.delta) * (all - until(new Date(e.at).getTime()));
        if (new Date(e.at) <= now) x.parts += e.delta;
        earned.set(k, x);
    }

    let holders = 0n, paidTotal = 0, count = 0, batch: any[] = [];
    const flush = async () => { if (batch.length) await InvestPayout.insertMany(batch, { ordered: false }); batch = []; };
    const holdings = InvestHolding.find({ accountId }).select('userId carry').lean().cursor({ batchSize: 2000 });
    for await (const h of holdings) {
        const k = String(h.userId);
        const x = earned.get(k);
        if (!x) continue; // never held a part
        earned.delete(k);
        if (x.micro < 0n) throw new AppError('Historique des parts incohérent.', 500, 'PARTS_HISTORY');
        const carryIn = big(h.carry);
        if (x.micro === 0n && x.parts === 0) continue;
        const sum = carryIn + x.micro;
        const amount = wholeFrancs(sum);
        holders += x.micro;
        paidTotal += amount;
        if (amount > 0) count++;
        batch.push({
            distributionId: d._id, accountId, userId: h.userId, parts: x.parts, micro: String(x.micro), carryIn: String(carryIn), carryOut: String(sum - BigInt(amount) * MICRO),
            amount, status: amount > 0 ? 'pending' : 'none',
        });
        if (batch.length >= 1000) await flush();
    }
    await flush();
    if (earned.size) throw new AppError('Des parts sans détention ont été trouvées.', 500, 'PARTS_HISTORY');

    const sbc = net - holders;
    const sbcCarryIn = big(a.sbcCarry);
    const sbcAmount = wholeFrancs(sbcCarryIn + sbc);
    const sbcCut = net - afterEnd - shared;
    let filleuls: { signups: number; activated: number } | null = null;
    try { filleuls = await filleulStats({ userId: String(a.userId), from: new Date(d.from).toISOString(), to: new Date(d.to).toISOString() }); } catch { /* shown as unknown */ }

    return InvestDistribution.findOneAndUpdate({ _id: d._id, status: DistributionStatus.COMPUTING }, {
        $set: {
            status: DistributionStatus.COMPUTED, filleuls,
            totals: {
                commissions: toXaf(G), commissionCount: rows.length, reversals, net: toXaf(net), sweepXaf: amounts.XAF, sweepUsd: amounts.USD,
                sbc: sbcAmount, sbcCut: toXaf(sbcCut), sbcAfterEnd: toXaf(afterEnd), sbcUnsold: toXaf(sbc - sbcCut - afterEnd),
                holders: paidTotal, holderCount: count, perPart: toXaf(all),
            },
            micro: { net: String(net), holders: String(holders), sbc: String(sbc), sbcCarryIn: String(sbcCarryIn), sbcCarryOut: String(sbcCarryIn + sbc - BigInt(sbcAmount) * MICRO), perPart: String(all) },
        },
    }, { new: true });
};

// ---------------- approve, cancel ----------------

const load = async (id: string) => {
    const d = await InvestDistribution.findById(oid(id, 'Partage'));
    if (!d) throw new AppError('Partage introuvable.', 404, 'NOT_FOUND');
    return d;
};

export const approveDistribution = async (actor: Actor, id: string) => {
    assertPayoutsOn();
    const d = await load(id);
    if (d.status !== DistributionStatus.COMPUTED) throw new AppError('Ce partage n’attend pas de validation.', 409, 'BAD_STATUS');
    // A commission taken back since it was worked out makes it stale: look once more first.
    await syncCommissions(d.accountId);
    const a = await InvestAccount.findById(d.accountId).select('payoutsBlocked').lean();
    if (a?.payoutsBlocked?.at) throw new AppError('Les comptes de ce compte ne tombent pas juste : partage bloqué jusqu’à vérification.', 409, 'PAYOUTS_BLOCKED', { reasons: a.payoutsBlocked.reasons });
    const ok = await InvestDistribution.findOneAndUpdate(
        { _id: d._id, status: DistributionStatus.COMPUTED, stale: false },
        { $set: { status: DistributionStatus.APPROVED, approvedBy: actor.userId ?? 'system', approvedAt: new Date() } }, { new: true },
    );
    if (!ok) throw new AppError('Une commission a été reprise depuis le calcul : recalculez ce partage.', 409, 'DISTRIBUTION_STALE');
    await audit({ actor, action: 'distribution.approved', accountId: d.accountId, after: { seq: d.seq, holders: d.totals.holders, sbc: d.totals.sbc } });
    setImmediate(() => { payDistribution(ok._id).catch((err) => log.error({ id: String(ok._id), message: err?.message }, 'payment interrupted: the job resumes it')); });
    return ok;
};

/** Before approval only: the commissions go back to wait for the next one. */
export const cancelDistribution = async (actor: Actor, id: string) => {
    const d = await load(id);
    const c = await InvestDistribution.findOneAndUpdate({ _id: d._id, status: DistributionStatus.COMPUTED }, { $set: { status: DistributionStatus.COMPUTING, monthKey: null } }, { new: true });
    if (!c) throw new AppError('Seul un partage pas encore validé peut être annulé.', 409, 'BAD_STATUS');
    await discard(c);
    await audit({ actor, action: 'distribution.cancelled', accountId: d.accountId, after: { seq: d.seq } });
    return { cancelled: true };
};

/** Same period and kind, worked out again (after a commission was taken back, or more of them matured). */
export const recomputeDistribution = async (actor: Actor, id: string) => {
    const d = await load(id);
    const { kind, monthKey } = d;
    await cancelDistribution(actor, id);
    return prepareDistribution(d.accountId, { kind, monthKey: monthKey ?? undefined, actor });
};

export const retryDistribution = async (actor: Actor, id: string) => {
    assertPayoutsOn();
    const d = await load(id);
    if (d.status === DistributionStatus.PAID && d.undeliverable > 0) {
        await InvestPayout.updateMany({ distributionId: d._id, status: 'undeliverable' }, { $set: { status: 'pending', attempts: 0 } });
        await creditHolders(d);
        await InvestDistribution.updateOne({ _id: d._id }, { $set: { undeliverable: await InvestPayout.countDocuments({ distributionId: d._id, status: { $in: ['undeliverable', 'pending'] } }) } });
        await audit({ actor, action: 'distribution.retried', accountId: d.accountId, after: { seq: d.seq } });
        return load(id);
    }
    const r = await InvestDistribution.findOneAndUpdate({ _id: d._id, status: DistributionStatus.BLOCKED }, { $set: { status: DistributionStatus.PAYING, blockedReason: null, lease: null } }, { new: true });
    if (!r) throw new AppError('Ce partage n’est pas bloqué.', 409, 'BAD_STATUS');
    await audit({ actor, action: 'distribution.retried', accountId: d.accountId, after: { seq: d.seq } });
    await payDistribution(r._id);
    return load(id);
};

// ---------------- pay ----------------

const step = (id: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) =>
    InvestDistribution.updateOne({ _id: id }, { $set: { [`steps.${name}`]: new Date(), lease: new Date(), ...extra } });

/**
 * Pays an approved distribution. Every money move has its own reference in the ledger, so it can
 * stop anywhere and start again: sweep the commissions into the pot, take SBC's share, take the
 * holders' total, credit each holder. A refusal blocks it (an admin looks); no answer leaves
 * it to the job.
 */
export const payDistribution = async (id: Types.ObjectId): Promise<boolean> => {
    if (config.payoutMode === 'off') return false;
    const now = new Date();
    const d = await InvestDistribution.findOneAndUpdate(
        { _id: id, status: { $in: [DistributionStatus.APPROVED, DistributionStatus.PAYING] }, $or: [{ lease: null }, { lease: { $lt: new Date(now.getTime() - PAY_LEASE_MS) } }] },
        { $set: { status: DistributionStatus.PAYING, lease: now } }, { new: true },
    );
    if (!d) return false;
    const a = await InvestAccount.findById(d.accountId).select('name userId').lean();
    const key = String(d._id), userId = String(a!.userId), t = d.totals;
    try {
        if (!d.steps.sweptXaf) { if (t.sweepXaf > 0) await sweepCommissions({ userId, currency: 'XAF', amount: t.sweepXaf, reference: `invest-sweep:${key}:XAF` }); await step(d._id, 'sweptXaf'); }
        if (!d.steps.sweptUsd) { if (t.sweepUsd > 0) await sweepCommissions({ userId, currency: 'USD', amount: t.sweepUsd, reference: `invest-sweep:${key}:USD` }); await step(d._id, 'sweptUsd'); }
        if (!d.steps.sbcPaid) { if (t.sbc > 0) await potDebit({ userId, amount: t.sbc, reference: `invest-dist:${key}:sbc`, source: 'invest-sbc-share', description: `SBC Invest : part de SBC (${a!.name})` }); await step(d._id, 'sbcPaid'); }
        if (!d.steps.potPaid) { if (t.holders > 0) await potDebit({ userId, amount: t.holders, reference: `invest-dist:${key}:pot`, source: 'invest-dividends', description: `SBC Invest : revenus des parts (${a!.name})` }); await step(d._id, 'potPaid'); }
        if (!(await creditHolders(d))) { await InvestDistribution.updateOne({ _id: d._id }, { $set: { lease: null } }); return false; }
    } catch (err: any) {
        if (isRefusal(err)) {
            await InvestDistribution.updateOne({ _id: d._id }, { $set: { status: DistributionStatus.BLOCKED, blockedReason: `${err.code ?? ''} ${err.message}`.trim(), lease: null } });
            log.error({ id: key, code: err.code, message: err.message }, 'distribution blocked');
            await openFinanceCase({
                dedupKey: `invest-dist-blocked:${key}`, severity: 'critical', userId,
                summary: `SBC Invest : le partage n° ${d.seq} de « ${a!.name} » est bloqué (${err.message}). Vérifiez le compte, puis relancez-le depuis l’administration.`, amount: t.holders,
            });
        } else {
            await InvestDistribution.updateOne({ _id: d._id }, { $set: { lease: null } });
            log.warn({ id: key, message: err?.message }, 'distribution interrupted: the job resumes it');
        }
        return false;
    }
    await finish(d, a!.name);
    return true;
};

/** Credits the holders still pending. True when none is left. */
const creditHolders = async (d: IInvestDistribution): Promise<boolean> => {
    const key = String(d._id);
    const name = (await InvestAccount.findById(d.accountId).select('name').lean())?.name ?? '';
    let after: Types.ObjectId | null = null;
    for (;;) {
        const rows: any[] = await InvestPayout.find({ distributionId: d._id, status: 'pending', ...(after ? { _id: { $gt: after } } : {}) }).sort({ _id: 1 }).limit(CREDIT_BATCH).lean();
        if (rows.length === 0) break;
        after = rows[rows.length - 1]._id;
        await InvestDistribution.updateOne({ _id: d._id }, { $set: { lease: new Date() } });
        const { results } = await walletCredits({
            items: rows.map((r) => ({ userId: String(r.userId), amount: r.amount, reference: `invest-dist:${key}:${r.userId}` })),
            source: 'invest-dividends', description: `Revenus de vos parts : ${name}`,
        });
        const now = new Date();
        await InvestPayout.bulkWrite(rows.map((r, i) => {
            const x = results[i];
            const gone = !x.ok && x.code === 'USER_NOT_FOUND';
            return { updateOne: { filter: { _id: r._id, status: 'pending' }, update: x.ok
                ? { $set: { status: 'paid', paidAt: now, lastError: null } }
                : { $set: { lastError: x.code ?? 'ERROR', ...(gone ? { status: 'undeliverable' } : {}) }, $inc: { attempts: 1 } } } };
        }) as any);
    }
    const left = await InvestPayout.find({ distributionId: d._id, status: 'pending' }).select('attempts').limit(1).lean();
    if (left.length && (left[0] as any).attempts >= 20) {
        await openFinanceCase({ dedupKey: `invest-dist-stuck:${key}`, severity: 'critical', summary: `SBC Invest : des revenus du partage n° ${d.seq} (« ${name} ») ne sont pas crédités après 20 essais.` });
    }
    return left.length === 0;
};

/** Fractions carried, earnings closed, statement out. Each write is safe to repeat. */
const finish = async (d: IInvestDistribution, accountName: string) => {
    if (!d.steps.carried) {
        let ops: any[] = [];
        const flush = async () => { if (ops.length) await InvestHolding.bulkWrite(ops, { ordered: false }); ops = []; };
        const cursor = InvestPayout.find({ distributionId: d._id }).select('userId carryOut amount').lean().cursor({ batchSize: 1000 });
        for await (const p of cursor) {
            ops.push({ updateOne: {
                filter: { accountId: d.accountId, userId: p.userId, carryDist: { $ne: d._id } },
                update: { $set: { carry: p.carryOut, carryDist: d._id }, $inc: { received: p.amount } },
            } });
            if (ops.length >= 500) await flush();
        }
        await flush();
        await InvestAccount.updateOne({ _id: d.accountId, sbcCarryDist: { $ne: d._id } }, { $set: { sbcCarry: d.micro.sbcCarryOut, sbcCarryDist: d._id } });
        await step(d._id, 'carried');
    }
    await InvestEarning.updateMany({ distributionId: d._id, status: 'assigned' }, { $set: { status: 'distributed' } });
    const undeliverable = await InvestPayout.countDocuments({ distributionId: d._id, status: 'undeliverable' });
    const done = await InvestDistribution.findOneAndUpdate(
        { _id: d._id, status: DistributionStatus.PAYING }, { $set: { status: DistributionStatus.PAID, paidAt: new Date(), undeliverable, lease: null } }, { new: true },
    );
    if (!done) return;
    await audit({ actor: SYSTEM, action: 'distribution.paid', accountId: d.accountId, after: { seq: d.seq, holders: d.totals.holders, holderCount: d.totals.holderCount, undeliverable } });
    if (undeliverable) log.error({ id: String(d._id), undeliverable }, 'some holders no longer exist');
    let ids: string[] = [];
    const push = () => pushMembers(ids, 'SBC Invest : vos revenus sont arrivés', `Les revenus de vos parts de ${accountName} sont sur votre portefeuille Invest.`, `invest-dist-${d._id}`, '/invest/portefeuille');
    const paid = InvestPayout.find({ distributionId: d._id, status: 'paid' }).select('userId').lean().cursor({ batchSize: 1000 });
    for await (const p of paid) { ids.push(String(p.userId)); if (ids.length === 200) { await push(); ids = []; } }
    if (ids.length) await push();
    await step(d._id, 'notified', { lease: null });
};

// ---------------- jobs ----------------

/** Approved or interrupted payments; a computation whose process died is undone. */
export const resumeDistributions = async (): Promise<number> => {
    const dead = await InvestDistribution.find({ status: DistributionStatus.COMPUTING, updatedAt: { $lt: new Date(Date.now() - COMPUTE_TIMEOUT_MS) } }).select('_id accountId').lean();
    for (const d of dead) await discard(d);
    const due = await InvestDistribution.find({ status: { $in: [DistributionStatus.APPROVED, DistributionStatus.PAYING] } }).select('_id').limit(20).lean();
    let n = 0;
    for (const d of due) if (await payDistribution(d._id)) n++;
    return n + dead.length;
};

/**
 * The monthly distribution, from the 1st at 06:00 (Douala) to the 5th: one per account and
 * month. Nothing to share that month: noted, not asked again. `auto` pays at once.
 */
export const prepareMonthly = async (now = new Date()): Promise<number> => {
    if (config.payoutMode === 'off') return 0;
    const { day, hour } = doualaParts(now);
    if (day > 5 || (day === 1 && hour < 6)) return 0;
    const monthKey = doualaMonthKey(now, -1);
    const accounts = await InvestAccount.find({ status: { $in: [AccountStatus.SELLING, AccountStatus.PAUSED, AccountStatus.ACTIVE] }, lastMonthKey: { $ne: monthKey } }).select('_id name').lean();
    let n = 0;
    for (const a of accounts) {
        try {
            const d = await prepareDistribution(a._id, { kind: 'monthly', monthKey, actor: SYSTEM, now });
            await InvestAccount.updateOne({ _id: a._id }, { $set: { lastMonthKey: monthKey } });
            if (d) { n++; if (config.payoutMode === 'auto') await approveDistribution(SYSTEM, String(d._id)); }
        } catch (err: any) {
            log.warn({ accountId: String(a._id), message: err?.message }, 'monthly distribution not prepared');
        }
    }
    return n;
};

// ---------------- reads ----------------

export const listDistributions = async (accountIdRaw: string) => {
    const accountId = oid(accountIdRaw);
    const rows = await InvestDistribution.find({ accountId }).sort({ seq: -1 }).limit(120).lean();
    return rows.map((d) => presentDistribution(d));
};

export const distributionDetail = async (id: string, q: Record<string, any>) => {
    const d = await load(id);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50));
    const page = Math.max(1, Number(q.page) || 1);
    const [rows, total, a] = await Promise.all([
        InvestPayout.find({ distributionId: d._id }).sort({ amount: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        InvestPayout.countDocuments({ distributionId: d._id }),
        InvestAccount.findById(d.accountId).select('name').lean(),
    ]);
    let names = new Map<string, string>();
    try { names = new Map((await getBuyers(rows.map((r) => String(r.userId)))).map((u) => [u._id, u.name])); } catch { /* names are a convenience */ }
    return {
        distribution: presentDistribution(d, a?.name), total, page, limit,
        payouts: rows.map((r) => ({ userId: String(r.userId), name: names.get(String(r.userId)) ?? null, parts: r.parts, amount: r.amount, status: r.status, lastError: r.lastError ?? null, paidAt: r.paidAt ?? null })),
    };
};

export const openDistribution = (accountId: Types.ObjectId) => InvestDistribution.findOne({ accountId, status: { $in: OPEN_DISTRIBUTION } }).lean();
