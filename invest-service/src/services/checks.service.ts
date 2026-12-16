import { Types } from 'mongoose';
import { DistributionStatus, InvestAccount, InvestDistribution, InvestEarning, InvestHolding, InvestPayout, MoneyCheck } from '../database/models';
import { childLogger } from '../lib/logger';
import { commissionTotals, openFinanceCase } from './clients';
import { partsDifferences, repairEvents, syncCommissions } from './earnings.service';
import { big, round2, toMicro } from './money';

const log = childLogger('Checks');
const close = (a: number, b: number) => Math.abs(a - b) < 0.011;

/** One reading of an account's books. Empty `reasons` = everything adds up. */
const read = async (accountId: Types.ObjectId, full: boolean) => {
    await syncCommissions(accountId, { full });
    await repairEvents(accountId);
    const a = (await InvestAccount.findById(accountId).lean())!;
    const [ledger, earnings, carries, received, paid, moving, parts] = await Promise.all([
        commissionTotals(String(a.userId)),
        InvestEarning.aggregate([{ $match: { accountId } }, { $group: { _id: { c: '$currency', k: '$kind', s: '$status' }, total: { $sum: '$amount' }, n: { $sum: 1 } } }]),
        InvestHolding.find({ accountId, carry: { $ne: '0' } }).select('carry').lean(),
        InvestHolding.aggregate([{ $match: { accountId } }, { $group: { _id: null, t: { $sum: '$received' } } }]),
        InvestPayout.aggregate([{ $match: { accountId } }, { $lookup: { from: 'invest_distributions', localField: 'distributionId', foreignField: '_id', as: 'd' } },
            { $match: { 'd.status': DistributionStatus.PAID } }, { $group: { _id: null, t: { $sum: '$amount' } } }]),
        InvestDistribution.exists({ accountId, status: { $in: [DistributionStatus.APPROVED, DistributionStatus.PAYING, DistributionStatus.BLOCKED] } }),
        partsDifferences(accountId),
    ]);
    const reasons: string[] = [...parts];
    const sum = (c: string, k: string, s?: string[]) => round2(earnings.filter((e: any) => e._id.c === c && e._id.k === k && (!s || s.includes(e._id.s))).reduce((t: number, e: any) => t + e.total, 0));
    for (const [c, l] of [['XAF', ledger.xaf], ['USD', ledger.usd]] as const) {
        const got = sum(c, 'commission'), back = sum(c, 'reversal');
        if (!close(got, l.credits.total)) reasons.push(`commissions ${c} : ${l.credits.total} au registre, ${got} reprises ici`);
        if (!close(back, l.debits.total)) reasons.push(`reprises ${c} : ${l.debits.total} au registre, ${back} ici`);
    }
    const pot = ledger.pot;
    const carried = carries.reduce((s, h) => s + big(h.carry), 0n) + big(a.sbcCarry);
    if (!moving) {
        // Not being paid right now: the pot holds exactly the fractions carried, and the main
        // balance covers every commission not shared yet.
        const potMicro = toMicro(pot);
        const diff = potMicro > carried ? potMicro - carried : carried - potMicro;
        if (diff > 11_000n) reasons.push(`cagnotte ${pot} F, reports ${Number(carried / 10_000n) / 100} F`);
        for (const [c, bal] of [['XAF', ledger.balance], ['USD', ledger.usdBalance]] as const) {
            const due = round2(sum(c, 'commission', ['pending', 'assigned']) - sum(c, 'reversal', ['pending', 'assigned', 'new']));
            // A reversal still `new` may cancel a commission of the same list: never asks for more than the truth.
            if (bal + 0.011 < due) reasons.push(`solde ${c} ${bal}, commissions à partager ${due}`);
        }
        const r = received[0]?.t ?? 0, p = paid[0]?.t ?? 0;
        if (!close(r, p)) reasons.push(`revenus versés ${p} F, reçus par les membres ${r} F`);
    }
    return { reasons, figures: { ledger, pot, carried: String(carried), received: received[0]?.t ?? 0, paid: paid[0]?.t ?? 0, sold: a.soldParts, distributing: Boolean(moving) }, account: a };
};

/**
 * The two equalities, per account: commissions = paid to holders + SBC's share + what waits; and
 * parts sold = Σ holdings = their history. Off twice in a row → nothing more is paid for this
 * account, and finance gets a case. It unblocks itself when the sums agree again.
 */
export const checkAccount = async (accountId: Types.ObjectId, opts: { full?: boolean } = {}) => {
    let r = await read(accountId, Boolean(opts.full));
    if (r.reasons.length) { await new Promise((ok) => setTimeout(ok, 1500)); r = await read(accountId, true); }
    const ok = r.reasons.length === 0;
    await MoneyCheck.create({ accountId, at: new Date(), ok, reasons: r.reasons, figures: r.figures });
    if (ok) {
        await InvestAccount.updateOne({ _id: accountId, payoutsBlocked: { $ne: null } }, { $set: { payoutsBlocked: null } });
    } else {
        await InvestAccount.updateOne({ _id: accountId }, { $set: { payoutsBlocked: { at: new Date(), reasons: r.reasons } } });
        log.error({ accountId: String(accountId), reasons: r.reasons }, 'invest books do not add up: payouts blocked');
        await openFinanceCase({
            dedupKey: `invest-books:${accountId}`, severity: 'critical', userId: r.account.userId ? String(r.account.userId) : null,
            summary: `SBC Invest : les comptes de « ${r.account.name} » ne tombent pas juste (${r.reasons.join(' ; ')}). Le partage est bloqué jusqu’à ce qu’ils tombent juste.`, details: { reasons: r.reasons },
        });
    }
    return { ok, reasons: r.reasons, figures: r.figures };
};

/** Every account that ever sold a part. Returns how many are off. */
export const checkAll = async (): Promise<number> => {
    const rows = await InvestAccount.find({ userId: { $type: 'objectId' }, openedAt: { $ne: null } }).select('_id').lean();
    let off = 0;
    for (const a of rows) {
        try { if (!(await checkAccount(a._id, { full: true })).ok) off++; } catch (err: any) { log.warn({ accountId: String(a._id), message: err?.message }, 'money check not done'); }
    }
    return off;
};

/** Once a night, after 02:30 (Douala), whatever the restarts. */
let lastNight = '';
export const nightlyCheck = async (now = new Date()): Promise<number> => {
    const t = new Date(now.getTime() + 3_600_000);
    const day = t.toISOString().slice(0, 10);
    if (lastNight === day || t.getUTCHours() < 2 || (t.getUTCHours() === 2 && t.getUTCMinutes() < 30)) return 0;
    const start = new Date(`${day}T00:00:00.000Z`).getTime() - 3_600_000 + 2.5 * 3_600_000;
    if (await MoneyCheck.exists({ at: { $gte: new Date(start) }, 'figures.nightly': true })) { lastNight = day; return 0; }
    const off = await checkAll();
    await MoneyCheck.create({ accountId: new Types.ObjectId('000000000000000000000000'), at: new Date(), ok: off === 0, reasons: [], figures: { nightly: true, off } });
    lastNight = day;
    return off;
};

export const lastChecks = async (accountId: Types.ObjectId) => MoneyCheck.find({ accountId }).sort({ at: -1 }).limit(10).select('-figures').lean();
