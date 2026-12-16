import axios, { AxiosInstance } from 'axios';
import { config } from '../config';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';

const log = childLogger('Clients');

const make = (baseURL: string, timeout = 10_000): AxiosInstance => axios.create({
    baseURL,
    timeout,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.serviceSecret}`, 'X-Service-Name': 'invest-service' },
});
const payment = make(config.services.payment);
const user = make(config.services.user);
const notification = make(config.services.notification, 5_000);
const support = config.services.support ? make(config.services.support, 5_000) : null;

const UNREACHABLE = (what: string) => new AppError(`${what} est momentanément indisponible. Réessayez dans un instant.`, 503, 'SERVICE_UNAVAILABLE');

// ---------------- payment-service ----------------

/**
 * Mobile Money payment of a purchase. payment-service POSTs the result to our internal route
 * (callbackPath, with the service secret); the route re-reads the intent before believing it.
 */
export const openPurchaseIntent = async (args: { userId: string; amount: number; purchaseId: string; accountName: string; parts: number }) => {
    try {
        const { data } = await payment.post('/payments/intents', {
            userId: args.userId,
            amount: args.amount,
            currency: 'XAF',
            paymentType: 'INVEST_PARTS',
            metadata: {
                investPurchaseId: args.purchaseId,
                eventTitle: `SBC Invest : ${args.parts} part${args.parts > 1 ? 's' : ''} de ${args.accountName}`,
                userId: args.userId,
                originatingService: 'invest-service',
                callbackPath: `${config.selfBaseUrl}/api/invest/internal/payment-confirmation`,
            },
        });
        if (!data?.success || !data.data?.sessionId) throw new AppError(data?.message || 'Le paiement n’a pas pu être ouvert.', 502, 'INTENT_FAILED');
        return data.data as { sessionId: string };
    } catch (err: any) {
        if (err instanceof AppError) throw err;
        const status = err?.response?.status;
        if (status === 429) throw new AppError(err.response?.data?.message || 'Trop de paiements ouverts. Réessayez dans quelques minutes.', 429, 'TOO_MANY_PAYMENTS');
        log.error({ message: err?.message, status }, 'payment intent failed');
        throw new AppError(err?.response?.data?.message || 'Le service de paiement est injoignable.', status && status < 500 ? status : 502, 'INTENT_FAILED');
    }
};

export interface IntentState { sessionId: string; status: string; amount: number; currency: string; paymentType: string; metadata?: Record<string, any> }

/** The real state of a payment (null = unknown session); throws when payment-service cannot answer. */
export const getIntentState = async (sessionId: string): Promise<IntentState | null> => {
    try {
        const { data } = await payment.get(`/internal/intents/${encodeURIComponent(sessionId)}`);
        return data?.data ?? null;
    } catch (err: any) {
        if (err?.response?.status === 404) return null;
        throw new AppError(`payment-service intent lookup failed: ${err?.message}`, 502);
    }
};

export class InsufficientBalanceError extends AppError {
    constructor() { super('Solde SBC insuffisant.', 409, 'INSUFFICIENT_BALANCE'); }
}

/**
 * Pays from the member's SBC balance: exactly once per reference (payment-service), refused beyond
 * balance − debt − reserved (409 → InsufficientBalanceError). Any other failure: outcome UNKNOWN,
 * a retry with the same reference is safe.
 */
export const spendFromBalance = async (args: { userId: string; amount: number; reference: string; description: string; metadata?: Record<string, unknown> }) => {
    try {
        const { data } = await payment.post('/internal/balance-spend', args, { timeout: 15_000 });
        if (!data?.success) throw new AppError(data?.message || 'Paiement par solde refusé.', 502);
        return data.data as { transactionId: string };
    } catch (err: any) {
        if (err instanceof AppError) throw err;
        if (err?.response?.status === 409) throw new InsufficientBalanceError();
        throw new AppError(err?.response?.data?.message || 'Le service de paiement est injoignable.', err?.response?.status || 502);
    }
};

/** Gives back a balance payment, at most once per reference. */
export const refundBalanceSpend = async (args: { userId: string; reference: string; description: string }) => {
    try {
        const { data } = await payment.post('/internal/balance-refund', args, { timeout: 15_000 });
        if (!data?.success) throw new AppError(data?.message || 'Remboursement refusé.', 502);
        return data.data;
    } catch (err: any) {
        if (err instanceof AppError) throw err;
        throw new AppError(err?.response?.data?.message || 'Le service de paiement est injoignable.', err?.response?.status || 502);
    }
};

/** Credits the member's SBC balance (refund of a Mobile Money purchase, early closure), once per reference. */
export const creditBalance = async (args: { userId: string; amount: number; description: string; reference: string; accountId: string }) => {
    try {
        const { data } = await payment.post('/internal/deposit', {
            userId: args.userId,
            amount: args.amount,
            currency: 'XAF',
            description: args.description,
            metadata: { reference: args.reference, source: 'invest-service', kind: 'refund', investAccountId: args.accountId },
        }, { timeout: 15_000 });
        if (!data?.success || !data.data?.transactionId) throw new AppError(data?.message || 'Remboursement refusé.', 502);
        return data.data as { transactionId: string };
    } catch (err: any) {
        if (err instanceof AppError) throw err;
        throw new AppError(err?.response?.data?.message || 'Le service de paiement est injoignable.', err?.response?.status || 502);
    }
};

// ---------------- user-service ----------------

export interface InvestBuyer {
    _id: string; name: string; country?: string; unavailable: boolean; frozen: boolean; investAccount: boolean; managesInvest?: boolean; createdAt?: string;
}

export const getBuyers = async (userIds: string[]): Promise<InvestBuyer[]> => {
    if (userIds.length === 0) return [];
    try {
        const { data } = await user.post('/users/internal/invest/buyers', { userIds });
        return (data?.data as InvestBuyer[] | undefined) ?? [];
    } catch (err: any) {
        log.warn({ message: err?.message }, 'buyer lookup failed');
        throw UNREACHABLE('La vérification de votre compte');
    }
};

/** Names for the admin lists: a convenience, so empty when user-service does not answer. */
export const memberNames = async (ids: unknown[]): Promise<Map<string, string>> => {
    try {
        return new Map((await getBuyers([...new Set(ids.filter(Boolean).map(String))])).map((u) => [u._id, u.name]));
    } catch {
        return new Map();
    }
};

export const getBuyer = async (userId: string): Promise<InvestBuyer | null> => (await getBuyers([userId]))[0] ?? null;

/** Creates (or finds, on a retry) the SBC account of an investment account. */
export const createAccountUser = async (args: { accountId: string; name: string; referralCode?: string | null }) => {
    try {
        const { data } = await user.post('/users/internal/invest/accounts', { accountId: args.accountId, name: args.name, referralCode: args.referralCode || undefined });
        return data.data as { userId: string; referralCode: string; name: string };
    } catch (err: any) {
        const status = err?.response?.status;
        if (status && status < 500) throw new AppError(err.response?.data?.message || 'Création refusée.', status, err.response?.data?.code);
        log.error({ message: err?.message }, 'invest account user creation failed');
        throw UNREACHABLE('La création du compte SBC');
    }
};

export interface CommissionRow { id: string; reference: string; kind: 'commission' | 'reversal'; currency: 'XAF' | 'USD'; amount: number; at: string }

/** A refusal of user-service's Invest routes keeps its status and code; no answer = outcome unknown (retry with the same reference). */
const investCall = async <T>(path: string, body: unknown, timeout = 15_000): Promise<T> => {
    try {
        const { data } = await user.post(`/users/internal/invest${path}`, body, { timeout });
        return data.data as T;
    } catch (err: any) {
        const status = err?.response?.status;
        if (status && status < 500) throw new AppError(err.response?.data?.message || 'Opération refusée.', status, err.response?.data?.code || 'REFUSED');
        log.error({ path, message: err?.message, status }, 'user-service invest call failed');
        throw UNREACHABLE('Le portefeuille Invest');
    }
};
const investGet = async <T>(path: string, params?: Record<string, unknown>): Promise<T> => {
    try {
        const { data } = await user.get(`/users/internal/invest${path}`, { params });
        return data.data as T;
    } catch (err: any) {
        const status = err?.response?.status;
        if (status && status < 500) throw new AppError(err.response?.data?.message || 'Lecture refusée.', status, err.response?.data?.code || 'REFUSED');
        throw UNREACHABLE('Le portefeuille Invest');
    }
};

/** Is this refusal final (the money did not and will not move under this reference)? */
export const isRefusal = (err: unknown): err is AppError =>
    err instanceof AppError && err.statusCode < 500 && err.code !== 'LEDGER_PENDING';

export const commissionRows = (b: { userId: string; since?: string; afterAt?: string; afterId?: string; limit?: number }) => investCall<CommissionRow[]>('/commissions', b, 30_000);
export interface CommissionTotals {
    xaf: { credits: { n: number; total: number }; debits: { n: number; total: number } };
    usd: { credits: { n: number; total: number }; debits: { n: number; total: number } };
    balance: number; usdBalance: number; pot: number;
}
export const commissionTotals = (userId: string) => investCall<CommissionTotals>('/commission-totals', { userId });
export const filleulStats = (b: { userId: string; from: string; to: string }) => investCall<{ signups: number; activated: number }>('/filleuls', b);
export const sweepCommissions = (b: { userId: string; currency: 'XAF' | 'USD'; amount: number; reference: string }) => investCall<{ alreadyApplied: boolean; xaf: number }>('/sweep', b);
export const potDebit = (b: { userId: string; amount: number; reference: string; source: 'invest-sbc-share' | 'invest-dividends'; description: string }) => investCall<{ alreadyApplied: boolean }>('/pot-debit', b);
export const walletCredits = (b: { items: { userId: string; amount: number; reference: string }[]; source: 'invest-dividends' | 'invest-sale' | 'invest-refund'; description: string }) =>
    investCall<{ results: { reference: string; ok: boolean; alreadyApplied?: boolean; code?: string }[] }>('/wallet/credits', b, 60_000);
export const walletSpend = (b: { userId: string; amount: number; reference: string; description: string }) => investCall<{ alreadyApplied: boolean }>('/wallet/spend', b);
export const walletSpendRefund = (b: { userId: string; reference: string; description: string }) => investCall<{ refunded: boolean; amount: number }>('/wallet/spend-refund', b);
export const walletToMain = (b: { userId: string; amount: number; reference: string }) => investCall<{ alreadyApplied: boolean; balance: number; investBalance: number }>('/wallet/to-main', b);
export const walletOf = (userId: string) => investGet<{ investBalance: number; balance: number }>(`/wallet/${encodeURIComponent(userId)}`);
export const walletMovements = (userId: string, q: { before?: string; limit?: number }) => investGet<{ movements: any[]; next: string | null }>(`/wallet/${encodeURIComponent(userId)}/movements`, q);

/** The member's authenticator-app code (user-service keeps its refusals: 400, 403 AUTHENTICATOR_REQUIRED, 429). */
export const verifyMemberCode = async (userId: string, code: string, action = 'invest_purchase') => {
    try {
        const { data } = await user.post(`/users/internal/${encodeURIComponent(userId)}/authenticator/verify`, { code, action }, { timeout: 8_000 });
        if (!data?.success || !data?.data?.ok) throw new AppError(data?.message || 'Code refusé.', 400, 'AUTH_CODE_INVALID');
    } catch (err: any) {
        if (err instanceof AppError) throw err;
        const status = err?.response?.status;
        if (status && status < 500) {
            throw new AppError(err.response?.data?.message || 'Code refusé.', status, err.response?.data?.code || (status === 403 ? 'AUTHENTICATOR_REQUIRED' : 'AUTH_CODE_INVALID'));
        }
        throw UNREACHABLE('La vérification du code');
    }
};

/** The admin's own authenticator code (one code opens a 10-minute window on the admin session). */
export const adminStepUp = async (input: { userId: string; sid: string; code?: string; backupCode?: string; action: string; ip?: string; userAgent?: string }) => {
    try {
        const { data } = await user.post('/users/internal/admin-step-up', input, { timeout: 8_000 });
        return data?.data;
    } catch (err: any) {
        const status = err?.response?.status;
        if (status && status < 500) throw new AppError(err.response?.data?.message || 'Code requis.', status, err.response?.data?.code);
        throw new AppError('La vérification du code est momentanément indisponible. Réessayez dans quelques minutes.', 503, 'STEP_UP_UNAVAILABLE');
    }
};

// ---------------- notification-service ----------------

/** Push only, best effort: never fails the caller. */
export const pushMember = async (userId: string, title: string, body: string, tag: string, url = '/invest') => {
    try {
        await notification.post('/notifications/push/internal/send', { userId, category: 'invest', title, body, url, tag });
    } catch (err: any) {
        log.warn({ message: err?.message }, 'push failed');
    }
};

/** The same push to many members (a distribution paid): batches of 200, best effort, no amounts. */
export const pushMembers = async (userIds: string[], title: string, body: string, tag: string, url = '/invest') => {
    for (let i = 0; i < userIds.length; i += 200) {
        try {
            await notification.post('/notifications/push/internal/send', { userIds: userIds.slice(i, i + 200), category: 'invest', title, body, url, tag }, { timeout: 30_000 });
        } catch (err: any) {
            log.warn({ message: err?.message }, 'push batch failed');
        }
    }
};

// ---------------- support-service ----------------

/**
 * A case for the finance team (« Finance », type ledger_mismatch), one per dedupKey. Best
 * effort: the check that found the problem runs again and says it again.
 */
export const openFinanceCase = async (c: { dedupKey: string; severity: 'warning' | 'critical'; summary: string; userId?: string | null; amount?: number; details?: Record<string, unknown> }) => {
    if (!support) { log.error({ dedupKey: c.dedupKey, summary: c.summary }, 'finance case (SUPPORT_SERVICE_URL not set)'); return; }
    try {
        await support.post('/support/internal/cases', {
            type: 'ledger_mismatch', dedupKey: c.dedupKey, severity: c.severity, summary: c.summary, subject: { userId: c.userId ?? undefined }, amount: c.amount, details: c.details,
        });
    } catch (err: any) {
        log.error({ dedupKey: c.dedupKey, message: err?.message }, 'finance case not sent');
    }
};
