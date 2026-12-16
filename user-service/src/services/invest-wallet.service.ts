import axios from 'axios';
import { Types } from 'mongoose';
import config from '../config';
import ReferralModel from '../database/models/referral.model';
import SubscriptionModel from '../database/models/subscription.model';
import UserModel from '../database/models/user.model';
import WalletMovementModel, { WalletCurrency, WalletMovementDirection, WalletMovementStatus } from '../database/models/wallet-movement.model';
import { paymentService } from './clients/payment.service.client';
import { walletLedger, ledgerReference, MovementOutcome } from './wallet-ledger.service';
import { InvestAccountError } from './invest-account.service';
import logger from '../utils/logger';

const log = logger.getLogger('InvestWallet');

/**
 * SBC Invest (phase 2): the money side in user-service. invest-service decides who gets what;
 * every move happens here, through the wallet ledger, once per reference.
 *
 * - `users.investBalance` (ledger balance `INVEST`, references `inv:…`): a member's Invest
 *   wallet. On the SBC account behind an investment account it is the pot: commissions taken
 *   from its main balance, waiting to be paid to the holders.
 * - Commissions reach the SBC account's main balance like any member's and stay there until the
 *   distribution, so support's commission reversal works on them meanwhile.
 * - A member's Invest wallet goes to their main balance, or buys parts. Nothing else debits it.
 */

/** Crypto commissions are in USD; SBC shares them at the rate the packs use (500 F for 1 $). */
export const INVEST_XAF_PER_USD = 500;

const fail = (message: string, status: number, code: string) => new InvestAccountError(message, status, code);
const toId = (v: unknown, what = 'userId') => {
    if (!/^[a-f0-9]{24}$/i.test(String(v ?? ''))) throw fail(`${what} invalide.`, 400, 'BAD_REQUEST');
    return new Types.ObjectId(String(v));
};
const ref = (v: unknown) => {
    const s = String(v ?? '');
    if (!/^invest-[a-z]+:[A-Za-z0-9:_-]{8,150}$/.test(s)) throw fail('reference invalide.', 400, 'BAD_REQUEST');
    return s;
};
/** Members are paid and charged whole francs. */
const francs = (v: unknown) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) throw fail('Montant invalide.', 400, 'BAD_AMOUNT');
    return n;
};
const cents = (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw fail('Montant invalide.', 400, 'BAD_AMOUNT');
    return Math.round(n * 100) / 100;
};

/** Money leaves a member's Invest wallet only from an account in good standing. */
const MEMBER_GUARD = { 'frozen.at': null, 'ban.at': null, blocked: { $ne: true }, 'investAccount.accountId': null } as const;

const settle = (out: MovementOutcome, refused: () => InvestAccountError): { alreadyApplied: boolean } => {
    if (out.applied) return { alreadyApplied: false };
    if (out.reversed) throw fail('Cette opération a été annulée.', 409, 'REVERSED');
    if (out.alreadyApplied) return { alreadyApplied: true };
    if (out.pendingConflict) throw fail(`Mouvement ${out.reference} en cours de vérification.`, 409, 'LEDGER_PENDING');
    if (out.userNotFound) throw fail('Membre introuvable.', 404, 'USER_NOT_FOUND');
    throw refused();
};

/** Why a member's debit was refused: the account's state, else too little money. */
const memberRefusal = async (userId: Types.ObjectId) => {
    const u: any = await UserModel.findById(userId).select('frozen ban blocked investAccount').lean();
    if (!u) return fail('Membre introuvable.', 404, 'USER_NOT_FOUND');
    if (u.frozen?.at || u.ban?.at || u.blocked || u.investAccount?.accountId) {
        return fail('Votre compte est en cours de vérification : opération impossible pour le moment. Contactez le support depuis « Aide ».', 403, 'ACCOUNT_FROZEN');
    }
    return fail('Solde Invest insuffisant.', 409, 'INSUFFICIENT_INVEST_BALANCE');
};

// ---------------- the account's commissions ----------------

const investUserFilter = async (userId: Types.ObjectId) => {
    if (!(await UserModel.exists({ _id: userId, 'investAccount.accountId': { $exists: true } }))) {
        throw fail('Ce n’est pas un compte SBC Invest.', 404, 'NOT_INVEST_ACCOUNT');
    }
    return { userId, status: WalletMovementStatus.APPLIED, currency: { $in: ['XAF', 'USD'] }, source: { $in: ['commission', 'commission-reversal'] } };
};

/**
 * Applied commissions (and their reversals) of an investment account's SBC user, oldest first,
 * from `since` and past the cursor (`appliedAt`, then `_id`).
 */
export const investCommissions = async (input: { userId: string; since?: string; afterAt?: string; afterId?: string; limit?: number }) => {
    const filter: any = await investUserFilter(toId(input.userId));
    const limit = Math.min(1000, Math.max(1, Number(input.limit) || 500));
    if (input.afterAt && input.afterId) {
        const at = new Date(input.afterAt);
        filter.$or = [{ appliedAt: { $gt: at } }, { appliedAt: at, _id: { $gt: toId(input.afterId, 'afterId') } }];
    } else if (input.since) {
        filter.appliedAt = { $gte: new Date(input.since) };
    }
    const rows = await WalletMovementModel.find(filter).sort({ appliedAt: 1, _id: 1 }).limit(limit)
        .select('reference direction currency amount source appliedAt').lean();
    return rows.map((m: any) => ({
        id: String(m._id), reference: m.reference, kind: m.source === 'commission-reversal' || m.direction === 'DEBIT' ? 'reversal' : 'commission',
        currency: m.currency, amount: m.amount, at: m.appliedAt,
    }));
};

/** Totals since the account exists, for the nightly check of invest-service. */
export const investCommissionTotals = async (userIdRaw: string) => {
    const userId = toId(userIdRaw);
    const match = await investUserFilter(userId);
    const rows = await WalletMovementModel.aggregate([
        { $match: match },
        { $group: { _id: { c: '$currency', d: '$direction' }, n: { $sum: 1 }, total: { $sum: '$amount' } } },
    ]);
    const of = (c: string, d: string) => { const r = rows.find((x: any) => x._id.c === c && x._id.d === d); return { n: r?.n ?? 0, total: Math.round((r?.total ?? 0) * 100) / 100 }; };
    const u: any = await UserModel.findById(userId).select('balance usdBalance investBalance').lean();
    return {
        xaf: { credits: of('XAF', 'CREDIT'), debits: of('XAF', 'DEBIT') },
        usd: { credits: of('USD', 'CREDIT'), debits: of('USD', 'DEBIT') },
        balance: u?.balance ?? 0, usdBalance: u?.usdBalance ?? 0, pot: u?.investBalance ?? 0,
    };
};

/** New direct filleuls of the account over a period, and how many of them bought a pack in it. */
export const investFilleuls = async (input: { userId: string; from: string; to: string }) => {
    const userId = toId(input.userId);
    await investUserFilter(userId);
    const from = new Date(input.from), to = new Date(input.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw fail('Période invalide.', 400, 'BAD_REQUEST');
    const rows = await ReferralModel.find({ referrer: userId, referralLevel: 1, createdAt: { $lt: to } }).select('referredUser createdAt').lean();
    const paid = rows.length ? await SubscriptionModel.distinct('user', {
        user: { $in: rows.map((r: any) => r.referredUser) }, subscriptionType: { $in: ['CLASSIQUE', 'CIBLE'] }, createdAt: { $gte: from, $lt: to },
    }) : [];
    return { signups: rows.filter((r: any) => new Date(r.createdAt) >= from).length, activated: paid.length };
};

/**
 * Commissions → pot, in one write on the SBC account: the XAF main balance (or the USD one,
 * converted) goes down and its Invest balance goes up.
 */
export const investSweep = async (input: { userId: string; currency: string; amount: number; reference: string; description?: string }) => {
    const userId = toId(input.userId);
    await investUserFilter(userId);
    const currency = input.currency === 'USD' ? 'USD' : input.currency === 'XAF' ? 'XAF' : null;
    if (!currency) throw fail('currency invalide.', 400, 'BAD_REQUEST');
    const amount = cents(input.amount);
    const xaf = currency === 'USD' ? Math.round(amount * INVEST_XAF_PER_USD * 100) / 100 : amount;
    const out = await walletLedger.applyInc({
        userId, currency, delta: -amount, guard: { [currency === 'USD' ? 'usdBalance' : 'balance']: { $gte: amount } } as any,
        legs: [{ currency: 'INVEST', delta: xaf }], reference: ref(input.reference), source: 'invest-sweep',
        description: (input.description || 'SBC Invest : commissions à partager').slice(0, 200),
    });
    return { ...settle(out, () => fail('Les commissions du compte ne couvrent plus ce montant.', 409, 'INSUFFICIENT_COMMISSIONS')), xaf };
};

/** Pot → out: SBC's share, or the total paid to the holders (each of them credited on their own reference). */
export const investPotDebit = async (input: { userId: string; amount: number; reference: string; source: string; description?: string }) => {
    const userId = toId(input.userId);
    await investUserFilter(userId);
    const amount = francs(input.amount);
    if (!['invest-sbc-share', 'invest-dividends'].includes(input.source)) throw fail('source invalide.', 400, 'BAD_REQUEST');
    const out = await walletLedger.applyInc({
        userId, currency: 'INVEST', delta: -amount, guard: { investBalance: { $gte: amount } } as any,
        reference: ref(input.reference), source: input.source, description: (input.description || 'SBC Invest').slice(0, 200),
    });
    return settle(out, () => fail('La cagnotte du compte ne couvre pas ce montant.', 409, 'INSUFFICIENT_POT'));
};

// ---------------- members' Invest wallets ----------------

export interface InvestCredit { userId: string; amount: number; reference: string }

/** Credits Invest wallets, one by one, each once per reference. One failure never stops the others. */
export const investCreditBatch = async (input: { items: InvestCredit[]; source: string; description?: string }) => {
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 200) throw fail('items : 1 à 200 lignes.', 400, 'BAD_REQUEST');
    if (!['invest-dividends', 'invest-sale', 'invest-refund'].includes(input.source)) throw fail('source invalide.', 400, 'BAD_REQUEST');
    const results: { reference: string; ok: boolean; alreadyApplied?: boolean; code?: string }[] = new Array(input.items.length);
    let next = 0;
    const worker = async () => {
        for (let i = next++; i < input.items.length; i = next++) {
            const it = input.items[i];
            try {
                const out = await walletLedger.applyInc({
                    userId: toId(it.userId), currency: 'INVEST', delta: francs(it.amount), reference: ref(it.reference),
                    source: input.source, description: (input.description || 'SBC Invest').slice(0, 200),
                });
                results[i] = { reference: it.reference, ok: true, ...settle(out, () => fail('Crédit refusé.', 409, 'REFUSED')) };
            } catch (err: any) {
                results[i] = { reference: String(it?.reference), ok: false, code: err?.code ? String(err.code) : 'ERROR' };
                if (!(err instanceof InvestAccountError)) log.error(`Invest credit ${it?.reference} failed: ${err?.message ?? err}`);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(8, input.items.length) }, worker));
    return { results };
};

/** Pays from a member's Invest wallet (parts). */
export const investSpend = async (input: { userId: string; amount: number; reference: string; description?: string }) => {
    const userId = toId(input.userId);
    const amount = francs(input.amount);
    const out = await walletLedger.applyInc({
        userId, currency: 'INVEST', delta: -amount, guard: { investBalance: { $gte: amount }, ...MEMBER_GUARD } as any,
        reference: ref(input.reference), source: 'invest-spend', description: (input.description || 'SBC Invest : achat de parts').slice(0, 200),
    });
    const refused = out.guardFailed ? await memberRefusal(userId) : fail('Paiement refusé.', 409, 'REFUSED');
    return settle(out, () => refused);
};

/**
 * Gives back what `investSpend` took under this reference, if it took anything (same reference,
 * opposite direction: the ledger then refuses a late replay of the spend).
 */
export const investSpendRefund = async (input: { userId: string; reference: string; description?: string }) => {
    const userId = toId(input.userId);
    const reference = ref(input.reference);
    const debit: any = await WalletMovementModel.findOne({
        reference: ledgerReference('INVEST', reference), direction: WalletMovementDirection.DEBIT, userId,
    }).lean();
    if (!debit) return { refunded: false, amount: 0 };
    if (debit.status !== WalletMovementStatus.APPLIED) throw fail('Paiement en cours de vérification.', 409, 'LEDGER_PENDING');
    const out = await walletLedger.applyInc({
        userId, currency: 'INVEST', delta: debit.amount, reference, source: 'invest-refund', description: (input.description || 'SBC Invest : remboursement').slice(0, 200),
    });
    // The opposite direction exists by construction: `reversed` here means « credited already ».
    if (out.applied || out.alreadyApplied) return { refunded: true, amount: debit.amount };
    settle(out, () => fail('Remboursement refusé.', 409, 'REFUSED'));
    return { refunded: true, amount: debit.amount };
};

/** Invest wallet → main balance, in one write. The money is then withdrawn like any other. */
export const investToMain = async (input: { userId: string; amount: number; reference: string }) => {
    const userId = toId(input.userId);
    const amount = francs(input.amount);
    const reference = ref(input.reference);
    const out = await walletLedger.applyInc({
        userId, currency: 'XAF', delta: amount, guard: { investBalance: { $gte: amount }, ...MEMBER_GUARD } as any,
        legs: [{ currency: 'INVEST', delta: -amount, description: 'Transfert vers le solde principal' }],
        reference, source: 'invest-transfer', description: 'Transfert du portefeuille Invest',
    });
    const refused = out.guardFailed ? await memberRefusal(userId) : fail('Transfert refusé.', 409, 'REFUSED');
    const r = settle(out, () => refused);
    if (!r.alreadyApplied) {
        // The history line of the member's transactions. The money has moved: a failure here is only logged.
        paymentService.recordActivationTransaction({
            userId: String(userId), type: 'invest_transfer_out', amount,
            description: `Transfert de ${amount} XAF du portefeuille Invest vers le solde principal`, metadata: { reference },
        } as any).catch((err: any) => log.error(`Invest transfer ${reference} not recorded in payment-service: ${err?.message}`));
    }
    const u: any = await UserModel.findById(userId).select('balance investBalance').lean();
    return { ...r, balance: u?.balance ?? 0, investBalance: u?.investBalance ?? 0 };
};

/** A member's Invest wallet, or an account's pot. */
export const investWallet = async (userIdRaw: string) => {
    const u: any = await UserModel.findById(toId(userIdRaw)).select('investBalance balance').lean();
    if (!u) throw fail('Membre introuvable.', 404, 'USER_NOT_FOUND');
    return { investBalance: u.investBalance ?? 0, balance: u.balance ?? 0 };
};

export const investWalletMovements = async (input: { userId: string; before?: string; limit?: number }) => {
    const limit = Math.min(100, Math.max(1, Number(input.limit) || 30));
    const filter: any = { userId: toId(input.userId), currency: 'INVEST' as WalletCurrency, status: WalletMovementStatus.APPLIED, amount: { $gt: 0 } };
    if (input.before) filter._id = { $lt: toId(input.before, 'before') };
    const rows = await WalletMovementModel.find(filter).sort({ _id: -1 }).limit(limit)
        .select('direction amount balanceAfter source description appliedAt reference').lean();
    return {
        movements: rows.map((m: any) => ({
            _id: String(m._id), direction: m.direction, amount: m.amount, balanceAfter: m.balanceAfter ?? null, source: m.source,
            description: m.description ?? null, at: m.appliedAt, reference: String(m.reference).replace(/^inv:/, ''),
        })),
        next: rows.length === limit ? String(rows[rows.length - 1]._id) : null,
    };
};

// ---------------- guards used by the rest of user-service ----------------

/** The SBC accounts behind investment accounts (a handful): left out of boards, bonuses and dormancy. */
export const investAccountUserIds = async (): Promise<Types.ObjectId[]> => {
    const rows = await UserModel.find({ 'investAccount.accountId': { $exists: true } }).select('_id').lean();
    return rows.map((u: any) => u._id);
};

/**
 * Before an account is deleted: refuses one that holds an Invest balance or parts (the money
 * would be lost to the member), and the SBC accounts behind investment accounts.
 */
export const assertNoInvestStake = async (userIdRaw: string | Types.ObjectId) => {
    const userId = String(userIdRaw);
    const u: any = await UserModel.findById(userId).select('investBalance investAccount').lean();
    if (!u) return;
    const refuse = (message: string, status = 409, code = 'INVEST_STAKE') => Object.assign(new Error(message), { status, statusCode: status, code });
    if (u.investAccount?.accountId) throw refuse('Ce compte porte un compte SBC Invest : il ne peut pas être supprimé.', 409, 'INVEST_ACCOUNT');
    if ((u.investBalance ?? 0) >= 1) throw refuse('Il reste de l’argent dans le portefeuille Invest : transférez-le avant de supprimer le compte.');
    const base = (process.env.INVEST_SERVICE_URL || '').replace(/\/+$/, '').replace(/\/api$/, '');
    if (!base) return;
    let parts = 0;
    try {
        const { data } = await axios.get(`${base}/api/invest/internal/members/${userId}`, {
            timeout: 5000, headers: { Authorization: `Bearer ${config.services.serviceSecret}`, 'x-service-name': 'user-service' },
        });
        parts = Number(data?.data?.totals?.parts ?? 0) + Number(data?.data?.totals?.reservedParts ?? 0);
    } catch (err: any) {
        log.error(`Invest stake of ${userId} unknown: ${err?.message}`);
        throw refuse('Vérification impossible pour le moment. Réessayez dans quelques minutes.', 503, 'INVEST_UNAVAILABLE');
    }
    if (parts > 0) throw refuse('Ce membre détient des parts SBC Invest : le compte ne peut pas être supprimé tant qu’il les détient.');
};
