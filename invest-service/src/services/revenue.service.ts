import { Types } from 'mongoose';
import { AccountStatus, DistributionStatus, InvestAccount, InvestDistribution, InvestEarning, InvestHolding, InvestPartEvent } from '../database/models';
import { AppError } from '../lib/errors';
import { oid } from './accounts.service';
import { big, toMicro, toXaf } from './money';

/**
 * How revenue built up over time, for the member app's charts. A commission counts on the day it
 * arrived, for the parts held at that instant: the very rule of the distribution, so somebody who
 * buys later sees nothing of what came before. Commissions not shared yet are included and also
 * given apart (`waiting`): support can still take them back.
 *
 * Read only. Nothing here decides a payment (distribution.service does).
 */
export type RevenuePeriod = '1m' | '3m' | '6m' | '1y' | 'all';
type Step = 'day' | 'week' | 'month';

const DAY = 86_400_000;
const DAYS: Record<Exclude<RevenuePeriod, 'all'>, number> = { '1m': 30, '3m': 91, '6m': 182, '1y': 365 };
/** Douala is UTC+1 all year: days and months start at local midnight. */
const TZ = 3_600_000;
const dayStart = (t: number) => Math.floor((t + TZ) / DAY) * DAY - TZ;
const monthStart = (t: number, shift = 0) => { const d = new Date(t + TZ); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + shift, 1) - TZ; };

/** One account's revenue of one part: instants, running totals (micro-francs), shared or not. */
interface Series { start: number; times: number[]; all: bigint[]; waiting: bigint[] }

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; series: Promise<Series> }>();

const build = async (accountId: Types.ObjectId): Promise<Series> => {
    const a = await InvestAccount.findById(accountId).select('openedAt createdAt endsAt sbcCutPct totalParts').lean();
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    const [rows, dists, late] = await Promise.all([
        InvestEarning.find({ accountId, kind: 'commission', status: { $in: ['pending', 'assigned', 'distributed'] } }).sort({ at: 1, _id: 1 }).select('at xaf status distributionId').lean(),
        InvestDistribution.find({ accountId, status: { $ne: DistributionStatus.COMPUTING } }).select('status micro.net sbcCutPct totalParts').lean(),
        InvestEarning.find({ accountId, kind: 'reversal', status: 'pending' }).select('xaf').lean(),
    ]);
    const byId = new Map(dists.map((d) => [String(d._id), d]));
    // What was taken back is spread over the commissions shared with it, as the distribution does.
    const gross = new Map<string, bigint>();
    const keyOf = (r: { distributionId?: unknown }) => (r.distributionId && byId.has(String(r.distributionId)) ? String(r.distributionId) : '');
    for (const r of rows) gross.set(keyOf(r), (gross.get(keyOf(r)) ?? 0n) + toMicro(r.xaf));
    const open = gross.get('') ?? 0n;
    const taken = late.reduce((s, r) => s + toMicro(r.xaf), 0n);
    const openNet = open > taken ? open - taken : 0n;

    const endsAt = a.endsAt ? new Date(a.endsAt).getTime() : Infinity;
    const s: Series = { start: new Date(a.openedAt ?? a.createdAt).getTime(), times: [], all: [0n], waiting: [0n] };
    for (const r of rows) {
        const k = keyOf(r);
        const d = k ? byId.get(k) : null;
        const at = new Date(r.at).getTime();
        const G = gross.get(k)!;
        const net = d ? big(d.micro?.net) : openNet;
        const keep = BigInt(Math.round((100 - (d?.sbcCutPct ?? a.sbcCutPct)) * 100));
        const perPart = at < endsAt && G > 0n ? ((toMicro(r.xaf) * net) / G * keep) / 10_000n / BigInt(d?.totalParts ?? a.totalParts) : 0n;
        s.times.push(at);
        s.all.push(s.all[s.all.length - 1] + perPart);
        s.waiting.push(s.waiting[s.waiting.length - 1] + (d?.status === DistributionStatus.PAID ? 0n : perPart));
    }
    return s;
};

/** Shared by every member looking at the account: worked out once a minute at most. */
const seriesOf = (accountId: Types.ObjectId): Promise<Series> => {
    const k = String(accountId);
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.series;
    const series = build(accountId);
    cache.set(k, { at: Date.now(), series });
    series.catch(() => { if (cache.get(k)?.series === series) cache.delete(k); });
    return series;
};
/** Tests only. */
export const clearRevenueCache = () => cache.clear();

/** Σ per part of the commissions that arrived before `t`. */
const until = (s: Series, sums: bigint[], t: number) => {
    let lo = 0, hi = s.times.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (s.times[mid] < t) lo = mid + 1; else hi = mid; }
    return sums[lo];
};

/** Parts held over time: `parts` from `at` on. */
interface Hold { at: number; parts: number }
interface Source { series: Series; holds: Hold[] }

const between = (src: Source, sums: 'all' | 'waiting', from: number, to: number): bigint => {
    let total = 0n;
    src.holds.forEach((h, i) => {
        const a = Math.max(from, h.at), b = Math.min(to, src.holds[i + 1]?.at ?? Infinity);
        if (h.parts > 0 && b > a) total += BigInt(h.parts) * (until(src.series, src.series[sums], b) - until(src.series, src.series[sums], a));
    });
    return total;
};

const parsePeriod = (v: unknown): RevenuePeriod => {
    const p = String(v ?? '3m');
    if (p !== 'all' && !(p in DAYS)) throw new AppError('Période inconnue.', 400, 'BAD_REQUEST');
    return p as RevenuePeriod;
};

/** The start of every step of the period, oldest first. */
const steps = (period: RevenuePeriod, oldest: number, now: number): { step: Step; edges: number[] } => {
    const today = dayStart(now);
    const first = period === 'all' ? dayStart(Math.min(oldest, now)) : today - (DAYS[period] - 1) * DAY;
    const days = Math.round((today - first) / DAY) + 1;
    const step: Step = days <= 45 ? 'day' : days <= 200 ? 'week' : 'month';
    const edges: number[] = [];
    if (step === 'month') for (let i = 0, t = monthStart(first); t <= now; t = monthStart(first, ++i)) edges.push(Math.max(t, first));
    // Weeks are counted back from today, so the last one is always whole.
    else if (step === 'week') { for (let t = today + DAY - 7 * DAY; t > first - 7 * DAY; t -= 7 * DAY) edges.unshift(Math.max(t, first)); }
    else for (let t = first; t <= today; t += DAY) edges.push(t);
    return { step, edges };
};

const chart = (sources: Source[], period: RevenuePeriod, oldest: number, now: number) => {
    const { step, edges } = steps(period, oldest, now);
    const end = now + 1;
    const sum = (k: 'all' | 'waiting', a: number, b: number) => sources.reduce((s, src) => s + between(src, k, a, b), 0n);
    let running = 0n;
    const points = edges.map((t, i) => {
        const micro = sum('all', t, edges[i + 1] ?? end);
        running += micro;
        return { at: new Date(t).toISOString(), amount: toXaf(micro), total: toXaf(running) };
    });
    const from = edges[0];
    // The same length of time just before, when the member (or the account) was already there for all of it.
    const length = now - from;
    const previous = period === 'all' || from - length < oldest ? null : toXaf(sum('all', from - length, from));
    return { period, step, from: new Date(from).toISOString(), to: new Date(now).toISOString(), points, total: toXaf(running), previous, waiting: toXaf(sum('waiting', 0, end)) };
};

/** The member's revenue, over all their parts or one account's. */
export const myRevenue = async (userId: string, q: Record<string, any>) => {
    const period = parsePeriod(q.period);
    const now = Date.now();
    const me = new Types.ObjectId(userId);
    const events = await InvestPartEvent.find({ userId: me, ...(q.accountId ? { accountId: oid(q.accountId) } : {}) }).sort({ at: 1, _id: 1 }).select('accountId delta at').lean();
    const holds = new Map<string, Hold[]>();
    for (const e of events) {
        const k = String(e.accountId);
        const list = holds.get(k) ?? [];
        list.push({ at: new Date(e.at).getTime(), parts: (list[list.length - 1]?.parts ?? 0) + e.delta });
        holds.set(k, list);
    }
    const sources = await Promise.all([...holds].map(async ([id, list]) => ({ series: await seriesOf(new Types.ObjectId(id)), holds: list })));
    return chart(sources, period, events.length ? new Date(events[0].at).getTime() : now, now);
};

/** What one part of an account brought in, since its sale opened. */
export const partRevenue = async (userId: string, id: string, q: Record<string, any>) => {
    const period = parsePeriod(q.period);
    const a = await InvestAccount.findOne({ _id: oid(id), status: { $ne: AccountStatus.DRAFT } }).select('status').lean();
    const over = a && [AccountStatus.CLOSING, AccountStatus.CLOSED].includes(a.status);
    // Same rule as the account's page: once over, only those who hold parts still see it.
    if (!a || (over && !(await InvestHolding.exists({ accountId: a._id, userId: new Types.ObjectId(userId), parts: { $gt: 0 } })))) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    const series = await seriesOf(a._id);
    return chart([{ series, holds: [{ at: series.start, parts: 1 }] }], period, series.start, Date.now());
};

/** For the lists: one part over the last 30 days, and the curve of its last 12 weeks. */
export const trendOf = async (accountId: Types.ObjectId) => {
    const series = await seriesOf(accountId);
    const now = Date.now();
    const src = [{ series, holds: [{ at: series.start, parts: 1 }] }];
    const weeks = Array.from({ length: 12 }, (_, i) => now - (11 - i) * 7 * DAY + 1);
    return { last30: toXaf(between(src[0], 'all', now - 30 * DAY, now + 1)), points: weeks.map((t) => toXaf(between(src[0], 'all', 0, t))) };
};
