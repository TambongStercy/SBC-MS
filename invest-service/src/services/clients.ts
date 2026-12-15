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

/** Credits the member's SBC balance (refund of a Mobile Money purchase), once per reference. */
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
    _id: string; name: string; country?: string; unavailable: boolean; frozen: boolean; investAccount: boolean; createdAt?: string;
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

/** The member's authenticator-app code (user-service keeps its refusals: 400, 403 AUTHENTICATOR_REQUIRED, 429). */
export const verifyMemberCode = async (userId: string, code: string) => {
    try {
        const { data } = await user.post(`/users/internal/${encodeURIComponent(userId)}/authenticator/verify`, { code, action: 'invest_purchase' }, { timeout: 8_000 });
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
export const pushMember = async (userId: string, title: string, body: string, tag: string) => {
    try {
        await notification.post('/notifications/push/internal/send', { userId, category: 'money', title, body, url: '/invest', tag });
    } catch (err: any) {
        log.warn({ message: err?.message }, 'push failed');
    }
};
