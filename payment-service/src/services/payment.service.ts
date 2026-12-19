import crypto, { createHmac } from 'crypto';
import { pushWithdrawalResult } from './withdrawal-push';
import { Types, Aggregate } from 'mongoose';
import transactionRepository, { CreateTransactionInput } from '../database/repositories/transaction.repository';
import paymentIntentRepository, { CreatePaymentIntentInput, UpdatePaymentIntentInput } from '../database/repositories/paymentIntent.repository';
import { TransactionStatus, TransactionType, Currency, ITransaction } from '../database/models/transaction.model';
import PaymentIntentModel from '../database/models/PaymentIntent';
import TransactionModel from '../database/models/transaction.model';
import pendingPayoutWebhookModel from '../database/models/pending-payout-webhook.model';
import { LedgerCheck, userServiceClient, UserDetails, UserDetailsWithMomo, WithdrawalBanCheck } from './clients/user.service.client';
import { productServiceClient } from './clients/product.service.client';
import notificationService, { DeliveryChannel } from './clients/notification.service.client';
import logger from '../utils/logger';
import axios from 'axios';
import https from 'https';

// Force IPv4 for CinetPay — their IP whitelist only supports IPv4 addresses
const ipv4Agent = new https.Agent({ family: 4 });
import { IPaymentIntent, PaymentStatus, PaymentGateway } from '../database/interfaces/IPaymentIntent';
import config from '../config'; // Import central config
import { AppError } from '../utils/errors'; // Corrected AppError import path
import { PaginationOptions } from '../types/pagination'; // Corrected Import Path
import { countryCodeToDialingPrefix, momoOperatorToCinetpayPaymentMethod, momoOperatorToCountryCode, getPrefixFromOperator, momoOperatorToCurrency } from '../utils/operatorMaps'; // NEW: Import all necessary maps and helper
import { CRYPTO_SUBSCRIPTION_PRICING } from '../config/crypto-pricing';
import nowPaymentsService from './nowpayments.service';
import { cinetpayPayoutService, PayoutRequest as CinetPayPayoutRequest, PayoutResult as CinetPayPayoutResult, PayoutStatus as CinetPayPayoutStatus } from './cinetpay-payout.service'; // NEW: Import cinetpayPayoutService and PayoutRequest type
import { feexPayPayoutService, PayoutRequest as FeexPayPayoutRequest, PayoutResult as FeexPayPayoutResult, PayoutStatus as FeexPayPayoutStatus } from './feexpay-payout.service'; // NEW: Import feexPayPayoutService and its types
import { withdrawalMonitor } from '../utils/withdrawal-monitor';
import { moneyFusionService, getMoneyFusionPayinCurrency, moneyFusionPayinGross } from './moneyfusion.service';
import { currencyService } from './currency.service';
import { ssoWebhookService } from './sso-webhook.service';
import { buildCinetPayPayer } from '../utils/cinetpay-payer';
import { checkCallbackUrl, callbackAllowlistEnforced } from '../utils/callback-allowlist';
import * as sandbox from './sandbox.service';
import {
    reserveForWithdrawal, completeWithdrawal, endWithdrawal, transitionWithdrawal, releaseWithdrawalReservation,
    OPEN_WITHDRAWAL_STATUSES, COMPLETABLE_STATUSES,
} from './withdrawal-lifecycle';
import { openSupportCase } from './clients/support.service.client';
import { CurrencyConverter } from '../config/crypto-pricing';
import { cryptoAllowedFor, NO_CRYPTO_MESSAGE } from '../utils/crypto-allowed';
import { askRisk, identityCheckMinXaf, riskEnforceTimeoutMs, riskEvent, riskFailOpen, riskMode } from './clients/risk.service.client';
import { failureFromError, failureFromProviderResult } from '../utils/payment-failure';
import { checkPayinNumber, numberCheckMode } from '../utils/payin-number';
import { memberFailureText } from '../utils/member-failure-text';

const host = 'https://sniperbuisnesscenter.com';

const log = logger.getLogger('PaymentService');

/** MONEYFUSION_PAYIN_TRUST_WEBHOOK_SINCE as a date, or null when unset or not a date. */
export function moneyFusionTrustWebhookSince(): Date | null {
    const raw = (process.env.MONEYFUSION_PAYIN_TRUST_WEBHOOK_SINCE || '').trim();
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** What a withdrawal attempt is about, for the no-referral rule's case (optional). */
export interface WithdrawalAttempt {
    amount?: number; currency?: string; amountXaf?: number; transactionId?: string; dryRun?: boolean;
    /** What the member receives, in XAF before fees, when known: the identity check starts at 50,000 F. */
    netXaf?: number;
}

/** What a stored withdrawal pays out, in XAF before fees (XAF rows hold amount + fee, USD rows the amount alone). */
const netXafOf = (t: { amount: number; fee?: number; currency: unknown }): number =>
    String(t.currency) === 'USD' ? CurrencyConverter.usdToXafWithdrawal(t.amount) : t.amount - (t.fee || 0);

/** NO_REFERRAL_BAN=off|log|enforce (default off), the same variable as user-service's. */
export const noReferralBanMode = (): 'off' | 'log' | 'enforce' => {
    const m = String(process.env.NO_REFERRAL_BAN || 'off').trim().toLowerCase();
    return m === 'log' || m === 'enforce' ? m : 'off';
};

/** Member app contract: 403 `{ success:false, code:'ACCOUNT_BANNED', message }` (controllers pass `code` through). */
export const ACCOUNT_BANNED_MEMBER_MESSAGE = 'Votre compte a été suspendu par mesure de sécurité : ce retrait ne peut pas être effectué. Pour en savoir plus, contactez le support SBC avec « Signaler un problème » depuis la page de connexion.';
function accountBannedError(audience: 'member' | 'admin'): AppError {
    return Object.assign(new AppError(audience === 'admin'
        ? 'Compte suspendu (règle « retrait sans filleul ») : rien ne peut sortir de ce compte tant que le support n’a pas levé la suspension.'
        : ACCOUNT_BANNED_MEMBER_MESSAGE, 403), { code: 'ACCOUNT_BANNED' });
}
function banReasonsText(r: WithdrawalBanCheck): string {
    const parts: string[] = [];
    const d = r.details;
    if (r.reasons.includes('unexplained_balance') && d) {
        const bad = (d.balances ?? []).filter((c) => c.unexplained);
        const list = bad.length ? bad : [{ currency: d.currency, a: d.a, b: d.b }];
        parts.push(`solde non justifié par les mouvements (${list.map((c) => `${c.currency} : solde ${c.a}, mouvements ${c.b ?? '—'}`).join(' ; ')})`);
    }
    if (r.reasons.includes('commission_without_referrals') && d) {
        parts.push(`commissions de parrainage reçues sans filleul (${d.commissionCredits} XAF${d.commissionCreditsUsd ? `, ${d.commissionCreditsUsd} USD` : ''})`);
    }
    return parts.join(' et ') || 'compte déjà suspendu';
}

// Mapping of country codes to dialing codes
const countryDialingCodes: { [key: string]: string } = {
    'BJ': '229', // Benin
    'CI': '225', // Côte d'Ivoire
    'SN': '221', // Senegal
    'CG': '242', // Congo Brazzaville
    'TG': '228', // Togo
    'CM': '237', // Cameroon
    'BF': '226', // Burkina Faso
    'GN': '224', // Guinea
    'ML': '223', // Mali
    'NE': '227', // Niger
    'GA': '241', // Gabon
    'CD': '243', // DRC
    'KE': '254', // Kenya
    // Add other supported countries and their dialing codes
};

// Interface for generic payment intent creation data (replacing subscription specific)
interface GenericPaymentIntentInput {
    userId: string;
    amount: number;
    currency: string;
    paymentType: string; // e.g., 'SUBSCRIPTION', 'AD_PURCHASE', 'TOMBOLA_TICKET'
    metadata?: Record<string, any>; // Include service-specific details
}

interface PaymentDetails {
    amount: number;
    currency: string;
    phoneNumber: string;
    countryCode: string;
}

// Define a type for enriched transaction data including user name
// Re-define explicitly instead of extending to avoid lean() type issues
interface EnrichedPaymentIntent {
    // Fields from IPaymentIntent (ensure these match IPaymentIntent)
    _id: Types.ObjectId | string; // Use union type for flexibility
    sessionId: string;
    userId: string;
    paymentType?: string;
    subscriptionType?: string;
    subscriptionPlan?: string;
    amount?: number;
    currency?: string;
    phoneNumber?: string;
    countryCode?: string;
    status: PaymentStatus;
    gateway: PaymentGateway;
    gatewayPaymentId?: string;
    gatewayCheckoutUrl?: string;
    gatewayRawResponse?: object;
    paidAmount?: number;
    paidCurrency?: string;
    webhookHistory: { timestamp: Date; status: PaymentStatus; providerData?: any }[];
    metadata?: Record<string, any>;
    createdAt: Date;
    updatedAt: Date;
    // Enriched fields
    userName?: string;
    userPhoneNumber?: string;
}

// Define structure for the service method response
interface AdminTransactionListResponse {
    transactions: EnrichedPaymentIntent[];
    pagination: {
        currentPage: number;
        totalPages: number;
        totalCount: number;
        limit: number;
    };
}

// Define structure for the account transaction service method response
interface AdminAccountTransactionListResponse {
    transactions: EnrichedAccountTransaction[]; // Use specific type
    pagination: {
        currentPage: number;
        totalPages: number;
        totalCount: number;
        limit: number;
    };
}

// Define enriched type for account transactions as a PLAIN interface
interface EnrichedAccountTransaction {
    // Explicitly list fields needed from the lean ITransaction object
    _id: Types.ObjectId;
    transactionId: string;
    userId: Types.ObjectId | string; // Keep union for mapping phase
    type: TransactionType;
    amount: number;
    currency: Currency;
    fee: number;
    status: TransactionStatus;
    description: string;
    metadata?: Record<string, any>;
    reference?: string;
    serviceProvider?: string;
    paymentMethod?: string;
    externalTransactionId?: string;
    createdAt: Date;
    updatedAt: Date;
    // Enriched fields added later
    userName?: string;
    userPhoneNumber?: string;
}

// Placeholder for TransactionServiceClient - this would be in a separate client file and properly implemented
// For now, this stub allows us to write the calling code in PaymentService.
const transactionServiceClient = {
    async processPayoutWebhookFeedback(
        internalTransactionId: string,
        finalStatus: TransactionStatus, // Use your internal status enum
        providerStatusMessage: string,  // e.g., CinetPay's cpm_error_message
        providerRawStatus: string,      // e.g., CinetPay's cpm_trans_status or equivalent
        providerName: 'cinetpay' | 'feexpay', // To identify the provider
        fullProviderPayload: any
    ): Promise<void> {
        log.info(`[TransactionServiceClient STUB] Forwarding payout webhook feedback for tx: ${internalTransactionId}, finalStatus: ${finalStatus}, provider: ${providerName}, message: "${providerStatusMessage}", rawStatus: "${providerRawStatus}"`);
        log.debug(`[TransactionServiceClient STUB] Full payload for ${internalTransactionId}:`, fullProviderPayload);
        // In a real scenario, this client would make an HTTP POST request
        // to an endpoint in the TransactionService, e.g., /internal/transactions/payout-webhook-feedback
        // await axios.post(`${config.transactionServiceBaseUrl}/internal/transactions/payout-webhook-feedback`, { ... });
        // Simulate async operation
        await new Promise(resolve => setTimeout(resolve, 50)); // Brief delay
        // In a real client, you'd handle responses and errors from TransactionService.
        log.info(`[TransactionServiceClient STUB] Successfully forwarded feedback for ${internalTransactionId}`);
    }
};
// End Placeholder

/** Security plan Phase 10: reuse of open payments and the per-member limit. */
const INTENT_REUSE_MS = 30 * 60 * 1000;
const INTENT_WINDOW_MS = 10 * 60 * 1000;
const MAX_NEW_INTENTS = 5;
const SUBMIT_CLOSED_STATUSES: string[] = [PaymentStatus.SUCCEEDED, PaymentStatus.CONFIRMED, PaymentStatus.PROCESSING, PaymentStatus.PARTIALLY_PAID];

/**
 * Identifies "the same payment" (same member, amount, currency, type and the
 * same metadata from the creating service), so a second tap reuses it.
 */
function intentFunnelKey(data: { userId: string; amount: number; currency: string; paymentType: string; metadata?: Record<string, any> }): string {
    const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical)
        : v && typeof v === 'object' && !(v instanceof Date) ? Object.keys(v).sort().filter(k => k !== 'funnelKey' && k !== 'reuseCount' && k !== 'clientSource').reduce((o: any, k) => { o[k] = canonical(v[k]); return o; }, {})
        : v;
    return crypto.createHash('sha256').update(JSON.stringify([data.userId, data.amount, data.currency, data.paymentType, canonical(data.metadata || {})])).digest('hex').slice(0, 32);
}

/** web / app from the member's X-SBC-Client; anything else (an older service, a script) is unknown. */
export const clientSourceOf = (v: unknown): 'web' | 'app' | 'api' | 'unknown' =>
    v === 'web' || v === 'app' || v === 'api' ? v : 'unknown';

class PaymentService {
    constructor() {
        // Constructor is now empty or can be used for dependency injection
    }

    /**
     * Check if FeexPay withdrawals are currently enabled
     */
    public isFeexPayWithdrawalsEnabled(): boolean {
        return config.feexpay.withdrawalsEnabled;
    }

    /**
     * Check if CinetPay withdrawals are currently enabled
     */
    public isCinetPayWithdrawalsEnabled(): boolean {
        return config.cinetpay.withdrawalsEnabled;
    }

    /**
     * Check if NowPayments withdrawals are currently enabled
     */
    public isNowPaymentsWithdrawalsEnabled(): boolean {
        return config.nowpayments.withdrawalsEnabled;
    }

    /**
     * Get withdrawal service status for admin monitoring
     */
    public getWithdrawalServiceStatus() {
        return {
            feexpayWithdrawalsEnabled: config.feexpay.withdrawalsEnabled,
            lygosEnabled: true, // Lygos is always enabled
            cinetpayWithdrawalsEnabled: config.cinetpay.withdrawalsEnabled,
            nowpaymentsWithdrawalsEnabled: config.nowpayments.withdrawalsEnabled,
            lastChecked: new Date().toISOString()
        };
    }

    /**
     * Process a deposit for a user
     */
    async processDeposit(
        userId: string | Types.ObjectId,
        amount: number,
        currency: Currency,
        paymentDetails: {
            provider: string;
            transactionId: string;
            status?: string; // Optional: status from payment provider
            metadata?: Record<string, any>;
        },
        description: string
    ) {
        let userEmail: string | undefined;
        let userName: string | undefined; // Added for notification
        // Commissions are announced by push and in the app inbox, never by email
        // (Rufus, 2026-10-12): every referral purchase sent each of up to three
        // parrains an email, on the mail server the OTP codes depend on.
        const isCommission = paymentDetails.metadata?.commissionLevel !== undefined;
        try {
            log.info(`Processing deposit of ${amount} ${currency} for user ${userId}`);

            // Fetch user details to get email and name *before* proceeding with transaction
            if (!isCommission) {
                try {
                    const userDetails = await userServiceClient.getUserDetails(userId.toString());
                    if (!userDetails?.email) {
                        log.warn(`Could not find email for user ${userId}. Deposit processed, but notification cannot be sent.`);
                    } else {
                        userEmail = userDetails.email;
                        userName = userDetails.name; // Get user's name
                        log.debug(`Found email ${userEmail} and name ${userName} for user ${userId}`);
                    }
                } catch (userError: any) {
                    log.error(`Failed to fetch user details for ${userId} during deposit: ${userError.message}`);
                    log.warn(`Continuing deposit for ${userId} despite failing to fetch user details for notification.`);
                }
            }

            // Create a transaction record
            const transaction = await transactionRepository.create({
                userId,
                type: TransactionType.DEPOSIT,
                amount,
                currency,
                description: description,
                paymentProvider: {
                    provider: paymentDetails.provider,
                    transactionId: paymentDetails.transactionId,
                    status: paymentDetails.status || 'completed', // Use status from paymentDetails or default
                    metadata: paymentDetails.metadata
                },
            });

            // Update transaction status to completed
            await transactionRepository.updateStatus(transaction.transactionId, TransactionStatus.COMPLETED);

            // Update user balance based on currency
            // Ledger reference = this deposit: a retried call cannot credit twice.
            const depositMovement = { reference: `deposit:${transaction.transactionId}`, source: isCommission ? 'commission' : 'deposit' };
            if (currency === Currency.USD) {
                await userServiceClient.updateUserUsdBalance(userId.toString(), amount, depositMovement);
                log.info(`Updated USD balance for user ${userId} by ${amount} USD`);
            } else {
                await userServiceClient.updateUserBalance(userId.toString(), amount, depositMovement);
                log.info(`Updated XAF balance for user ${userId} by ${amount} ${currency}`);
            }

            // Send notification only if email was found
            if (isCommission) {
                log.debug(`Commission deposit ${transaction.transactionId}: no email (push and in-app only)`);
            } else if (userEmail) {
                const notificationSent = await notificationService.sendTransactionSuccessEmail({
                    email: userEmail,
                    name: userName || 'Customer', // Use fetched name or default
                    transactionType: 'deposit',
                    transactionId: transaction.transactionId,
                    amount,
                    currency,
                    date: transaction.createdAt.toISOString()
                });
                if (!notificationSent) {
                    log.warn(`Failed to send deposit notification email to ${userEmail} for transaction ${transaction.transactionId}`);
                }
            } else {
                log.warn(`Skipping deposit notification for transaction ${transaction.transactionId} as user email was not available.`);
            }

            return transaction;
        } catch (error: any) {
            log.error(`Error processing deposit: ${error.message}`, error);
            throw error;
        }
    }

    /**
     * Pays from the member's main balance (SBC Ads Network campaigns, Rufus
     * 2026-10-17: « payer ou compléter la campagne avec son solde SBC »).
     *
     * The debit is one conditional update in user-service — the balance net of
     * debt must cover it — so two payments landing together cannot overdraw.
     * The wallet history gets a PAYMENT line (positive amount: the wallet adds
     * the minus sign). `reference` identifies one reservation; the caller sends
     * it once per reservation, and a retry with it returns the first payment.
     */
    async spendFromBalance(args: {
        userId: string;
        amount: number;
        description: string;
        reference: string;
        metadata?: Record<string, any>;
    }): Promise<ITransaction> {
        if (!(args.amount > 0)) throw new AppError('Amount must be positive.', 400);
        const existing = await TransactionModel.findOne({
            type: TransactionType.PAYMENT, 'metadata.balanceSpendRef': args.reference, deleted: { $ne: true },
        });
        if (existing) return existing;

        if (!(await userServiceClient.spendBalance(args.userId, args.amount, { reference: `spend:${args.reference}`, source: 'balance-spend' }))) {
            throw new AppError('Solde SBC insuffisant.', 409);
        }
        try {
            const tx = await transactionRepository.create({
                userId: new Types.ObjectId(args.userId),
                type: TransactionType.PAYMENT,
                amount: args.amount,
                fee: 0,
                currency: Currency.XAF,
                status: TransactionStatus.COMPLETED,
                description: args.description,
                metadata: { ...(args.metadata || {}), balanceSpendRef: args.reference },
            });
            log.info(`Balance payment ${tx.transactionId}: ${args.amount} XAF from user ${args.userId} (${args.reference})`);
            return tx;
        } catch (err: any) {
            // The money left the balance but nothing records it: put it back.
            // Undo under the SAME reference (credit direction): a retry with this
            // reference is then refused by user-service instead of passing as paid.
            await userServiceClient.updateUserBalance(args.userId, args.amount, { reference: `spend:${args.reference}`, source: 'balance-spend-undo' }).catch((e: any) =>
                log.error(`CRITICAL: balance payment ${args.reference} debited ${args.amount} XAF from ${args.userId}, `
                    + `was not recorded, and could not be put back: ${e.message}`));
            throw err;
        }
    }

    /**
     * Gives back a balance payment (the campaign was cancelled, or its mobile
     * money part failed or never came). Never more than was taken for that
     * reference, and never twice: the refund is written as PENDING before the
     * credit, so a crash between the two leaves a PENDING line to check by hand
     * rather than a second credit on retry.
     */
    async refundBalanceSpend(args: { userId: string; reference: string; description: string }): Promise<ITransaction | null> {
        const spent = await TransactionModel.findOne({
            type: TransactionType.PAYMENT, 'metadata.balanceSpendRef': args.reference, deleted: { $ne: true },
        });
        if (!spent) return null; // nothing was taken under this reference

        const earlier: ITransaction | null = await TransactionModel.findOne({ type: TransactionType.REFUND, 'metadata.balanceRefundRef': args.reference });
        if (earlier?.status === TransactionStatus.COMPLETED) return earlier;
        if (earlier?.status === TransactionStatus.PENDING) {
            log.error(`Balance refund ${earlier.transactionId} (${args.reference}) is PENDING from an earlier attempt; check it by hand before crediting`);
            return earlier;
        }
        let refund: ITransaction | null = earlier; // a FAILED attempt is retried on the same line
        if (!refund) {
            refund = await transactionRepository.create({
                userId: spent.userId,
                type: TransactionType.REFUND,
                amount: Math.abs(spent.amount),
                fee: 0,
                currency: Currency.XAF,
                status: TransactionStatus.PENDING,
                description: args.description,
                metadata: { balanceRefundRef: args.reference, refundOf: spent.transactionId },
            });
        }
        const refundId = refund.transactionId;
        await transactionRepository.updateStatus(refundId, TransactionStatus.PENDING);
        try {
            await userServiceClient.updateUserBalance(String(spent.userId), Math.abs(spent.amount), { reference: `balance-refund:${args.reference}`, source: 'balance-refund' });
        } catch (err) {
            await transactionRepository.updateStatus(refundId, TransactionStatus.FAILED);
            throw err;
        }
        await transactionRepository.updateStatus(refundId, TransactionStatus.COMPLETED);
        log.info(`Balance refund ${refundId}: ${Math.abs(spent.amount)} XAF back to ${spent.userId} (${args.reference})`);
        return (await transactionRepository.findByTransactionId(refundId)) ?? refund;
    }

    /**
     * Process an internally triggered withdrawal (e.g., commission payout failure reversal, fee)
     * Ensures transaction is logged and balance is updated.
     */
    async processInternalWithdrawal(
        userId: string | Types.ObjectId,
        amount: number, // Amount should be positive, function will negate for balance update
        currency: Currency,
        description: string,
        metadata?: Record<string, any>,
        ipAddress?: string, // Usually null for internal actions
        deviceInfo?: string // Usually null for internal actions
    ) {
        if (amount <= 0) {
            log.error(`Internal withdrawal amount must be positive. Received: ${amount}`);
            throw new Error('Withdrawal amount must be positive.');
        }
        const negativeAmount = -Math.abs(amount);

        try {
            log.info(`Processing internal withdrawal of ${amount} ${currency} for user ${userId}. Reason: ${description}`);

            // STRICT BALANCE CHECK: Prevent internal withdrawals that create debt
            // Only allow if explicitly marked as an admin correction/reversal
            const isAdminCorrection = metadata?.adminCorrection === true || metadata?.isReversal === true;

            if (!isAdminCorrection) {
                const userBalance = await userServiceClient.getBalance(userId.toString());

                if (typeof userBalance !== 'number') {
                    log.error(`Failed to retrieve balance for user ${userId} during internal withdrawal. Balance: ${userBalance}`);
                    throw new Error('Unable to verify user balance for internal withdrawal.');
                }

                if (userBalance < amount) {
                    log.warn(`User ${userId} has insufficient balance (${userBalance} ${currency}) for internal withdrawal of ${amount} ${currency}. Reason: ${description}`);
                    throw new Error(`Insufficient balance for internal withdrawal. User has ${userBalance} ${currency}, but ${amount} ${currency} required. Reason: ${description}`);
                }

                log.info(`Balance check passed for internal withdrawal: User ${userId} has ${userBalance} ${currency} >= ${amount} ${currency} required`);
            } else {
                log.warn(`ADMIN CORRECTION: Bypassing balance check for internal withdrawal. User: ${userId}, Amount: ${amount} ${currency}, Reason: ${description}`);
            }

            // Create a transaction record
            const transaction = await transactionRepository.create({
                userId,
                type: TransactionType.WITHDRAWAL, // Log as standard withdrawal
                amount: negativeAmount, // Store the actual change
                currency,
                description: `Internal Withdrawal: ${description}`,
                metadata: {
                    ...metadata,
                    internalReason: description // Store reason separately if needed
                },
                ipAddress,
                deviceInfo
            });

            // Update transaction status to completed immediately
            await transactionRepository.updateStatus(transaction.transactionId, TransactionStatus.COMPLETED);

            // Update user balance (apply the negative amount)
            await userServiceClient.updateUserBalance(userId.toString(), negativeAmount);

            // Optional: Send notification (might not be needed for all internal withdrawals)
            // await notificationService.sendTransactionNotification(...);

            log.info(`Completed internal withdrawal for user ${userId}. Transaction ID: ${transaction.transactionId}`);
            return transaction;
        } catch (error) {
            log.error(`Error processing internal withdrawal for user ${userId}: ${error}`);
            throw error;
        }
    }

    /**
     * Credits a member under a fixed ledger reference. 'applied' (including a
     * replay already applied), 'refused' (user-service answered 400/404: nothing
     * moved), or 'unknown' after 3 unclear failures (network, 5xx, pending row).
     */
    private async creditWithRetry(userId: string, amount: number, reference: string, source: string): Promise<'applied' | 'refused' | 'unknown'> {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await userServiceClient.updateUserBalance(userId, amount, { reference, source });
                return 'applied';
            } catch (error: any) {
                if (error instanceof AppError && (error.statusCode === 400 || error.statusCode === 404)) return 'refused';
                log.warn(`Credit ${reference} attempt ${attempt + 1} unclear: ${error.message}`);
                await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
            }
        }
        return 'unknown';
    }

    /**
     * The withdrawal already created under this Idempotency-Key, shaped like an
     * initiation response; null when there is none (or no key).
     */
    private async findWithdrawalByIdempotencyKey(userId: string | Types.ObjectId, idempotencyKey?: string) {
        if (!idempotencyKey) return null;
        const existing = await TransactionModel.findOne({
            userId: new Types.ObjectId(userId.toString()), idempotencyKey, type: TransactionType.WITHDRAWAL,
        }).lean<ITransaction>();
        if (!existing) return null;
        log.info(`Withdrawal request replayed with idempotency key for user ${userId}: returning ${existing.transactionId} (${existing.status})`);
        return {
            transactionId: existing.transactionId,
            amount: existing.amount,
            fee: existing.fee,
            total: existing.metadata?.netAmountRequested,
            status: existing.status,
            expiresAt: existing.verificationExpiry,
            message: 'Cette demande de retrait a déjà été enregistrée.',
            idempotentReplay: true,
        };
    }

    /**
     * Reserves a freshly created withdrawal's amount, or ends it as FAILED and
     * throws when the available balance does not cover it (or user-service is
     * unreachable: fail closed).
     */
    private async reserveOrFail(tx: ITransaction): Promise<void> {
        let reserved = false;
        try {
            reserved = await reserveForWithdrawal(tx);
        } catch (error: any) {
            await transitionWithdrawal(tx.transactionId, OPEN_WITHDRAWAL_STATUSES, TransactionStatus.FAILED, {
                'metadata.failureReason': `Reservation unavailable: ${error.message}`,
            });
            // The reserve may have landed in user-service before the error: undo it
            // (idempotent). If that cannot be confirmed either, mark it for the daily
            // reconciliation, which retries the release.
            try {
                const out = await userServiceClient.releaseWithdrawalFunds(tx.transactionId, 'reservation outcome unknown at request');
                await TransactionModel.updateOne({ transactionId: tx.transactionId }, { $set: {
                    'metadata.reservation.state': out === 'conflict' ? 'unknown' : out === 'not_reserved' ? 'none' : 'released',
                } });
            } catch {
                await TransactionModel.updateOne({ transactionId: tx.transactionId }, { $set: { 'metadata.reservation.state': 'unknown' } });
            }
            throw error instanceof AppError ? error : new AppError('Les retraits sont momentanément indisponibles. Réessayez dans quelques minutes.', 503);
        }
        if (!reserved) {
            await transitionWithdrawal(tx.transactionId, OPEN_WITHDRAWAL_STATUSES, TransactionStatus.FAILED, {
                'metadata.failureReason': 'Insufficient available balance (reservation refused)',
                'metadata.reservation.state': 'refused',
            });
            throw new AppError('Solde disponible insuffisant pour ce retrait (frais compris). Un retrait en cours peut bloquer une partie de votre solde.', 400);
        }
    }

    /**
     * Refuses the withdrawal while the member's email or phone number changed
     * less than WITHDRAWAL_LOCK_HOURS_AFTER_CONTACT_CHANGE (48 h) ago
     * (user-service utils/withdrawal-lock.ts, Rufus 2026-10-22). Called on
     * every path that starts or releases a payout from a member's balance.
     * Fails closed: if user-service cannot answer, nothing is paid.
     */
    /**
     * Security plan Phase 3 (Sterling, 2026-11-20): a member withdraws only once
     * their authenticator app is set up, and confirms each withdrawal with its
     * code instead of an e-mailed one. MEMBER_AUTHENTICATOR_REQUIRED=false goes
     * back to the e-mailed code. Fails closed when user-service cannot answer.
     * Admin paths (approval, admin-initiated) do not call it.
     */
    public async assertMemberAuthenticator(userId: string | Types.ObjectId): Promise<void> {
        if (!config.memberAuthenticatorRequired) return;
        let enabled: boolean;
        try {
            enabled = await userServiceClient.isAuthenticatorEnabled(userId.toString());
        } catch (error: any) {
            log.error(`Authenticator check failed for user ${userId}: ${error.message}`);
            throw new AppError('Les retraits sont momentanément indisponibles. Veuillez réessayer dans quelques minutes.', 503);
        }
        if (!enabled) {
            log.warn(`Withdrawal refused for user ${userId}: no authenticator app set up.`);
            const refusal = new AppError('Pour retirer, configurez d’abord l’application d’authentification (Google Authenticator, Microsoft Authenticator ou 2FAS) depuis votre profil (si vous ne voyez pas cette option, rechargez la page).', 403);
            (refusal as any).code = 'AUTHENTICATOR_REQUIRED';
            throw refusal;
        }
    }

    /**
     * Security plan Phase 2: before money leaves a member's balance, A
     * (users.balance), B (opening + recorded movements) and C (Blnk) must agree
     * within 1 XAF / 0.01 USD, with nothing waiting to be synced.
     * LEDGER_TRIPLE_CHECK: `off` (default), `log` (case on a difference, never
     * refuses: the plan's shadow weeks), `enforce` (refuses, and refuses when the
     * ledger cannot answer: never paid blind).
     */
    public async assertLedgerAgrees(userId: string | Types.ObjectId, audience: 'member' | 'admin' = 'member'): Promise<void> {
        const mode = String(process.env.LEDGER_TRIPLE_CHECK || 'off').toLowerCase();
        if (mode !== 'log' && mode !== 'enforce') return;
        const uid = userId.toString();
        let checks: LedgerCheck[];
        try {
            checks = await Promise.all([userServiceClient.getLedgerCheck(uid, 'XAF'), userServiceClient.getLedgerCheck(uid, 'USD')]);
        } catch (error: any) {
            log.error(`Ledger triple check unavailable for user ${uid}: ${error.message}`);
            if (mode === 'enforce') throw new AppError('Les retraits sont momentanément indisponibles (vérification des soldes). Réessayez dans quelques minutes.', 503);
            return;
        }
        if (checks.some(c => !c.enabled)) return; // Blnk not configured
        const bad = checks.filter(c => !c.agree);
        if (!bad.length) return;
        const pendingOnly = bad.every(c => c.reason === 'sync_pending');
        for (const c of bad) {
            log.warn(`Ledger triple check (${mode}) user ${uid} ${c.currency}: A ${c.a} B ${c.b} C ${c.c} (${c.reason}, pending ${c.pendingSync})`);
            if (c.reason !== 'sync_pending') {
                void openSupportCase({
                    type: 'ledger_mismatch', dedupKey: `ledger:triple:${uid}:${c.currency}:${c.a}:${c.b}:${c.c}`, severity: 'critical',
                    subject: { userId: uid },
                    summary: `Retrait ${mode === 'enforce' ? 'bloqué' : 'à surveiller'} : les trois soldes ne concordent pas (${c.currency}) : A ${c.a}, B ${c.b}, C ${c.c ?? '—'} (${c.reason}).`,
                    details: { ...c, audience, mode },
                });
                // Phase 4: the fraud engine scores the member (30 points, 30 days); same key = once per difference
                riskEvent('balance_mismatch', uid, { currency: c.currency, key: `${uid}:${c.currency}:${c.a}:${c.b}:${c.c}` });
            }
        }
        if (mode !== 'enforce') return;
        if (pendingOnly) throw new AppError('Votre solde est en cours de mise à jour. Réessayez dans une minute.', 409);
        throw new AppError(audience === 'admin'
            ? 'Retrait bloqué : les soldes de ce membre ne concordent pas (dossier ouvert pour la finance).'
            : 'Votre retrait est en cours de vérification. Le support vous contactera si nécessaire.', 409);
    }

    /**
     * SBC, 2026-12-17: the fraud engine's hold, and so the ID + selfie it asks for, only
     * concerns a withdrawal of at least IDENTITY_CHECK_MIN_WITHDRAWAL_XAF (50,000 F by
     * default; 0 = every account), and accounts that already completed one that large.
     * The amount is what the member received, before fees: XAF rows hold amount + fee, USD
     * (crypto) rows the amount alone. Admin direct payouts carry the admin's id: not counted.
     * A failed read counts as concerned, so the hold is kept.
     */
    private async identityCheckApplies(userId: string | Types.ObjectId, netXaf?: number): Promise<boolean> {
        const min = identityCheckMinXaf();
        if (min <= 0 || this.reachesIdentityCheck(netXaf)) return true;
        try {
            return !!(await TransactionModel.exists({
                userId: new Types.ObjectId(userId.toString()),
                type: TransactionType.WITHDRAWAL,
                status: TransactionStatus.COMPLETED,
                deleted: { $ne: true },
                'metadata.adminDirectPayout': { $ne: true },
                $or: [
                    // Half a franc of tolerance: fees are stored with decimals.
                    { currency: Currency.XAF, amount: { $gte: min }, $expr: { $gte: [{ $subtract: ['$amount', { $ifNull: ['$fee', 0] }] }, min - 0.5] } },
                    { currency: Currency.USD, amount: { $gte: min / CurrencyConverter.usdToXafWithdrawal(1) } },
                ],
            }));
        } catch (error: any) {
            log.error(`Past withdrawals of user ${userId} could not be read, hold kept: ${error.message}`);
            return true;
        }
    }

    /** This withdrawal alone is large enough for the identity check (half a franc of tolerance). */
    private reachesIdentityCheck(netXaf?: number): boolean {
        return netXaf != null && netXaf >= identityCheckMinXaf() - 0.5;
    }

    /**
     * Security plan Phase 4: the fraud engine's answer before money leaves a
     * member's balance (RISK_MODE, see clients/risk.service.client.ts).
     *   silent   logged only, never refuses.
     *   enforce  `hold` refuses (member and admin paths alike) until support
     *            releases the member; no answer refuses too, unless RISK_FAIL_OPEN.
     *            Only for accounts identityCheckApplies() covers.
     * Called last in assertWithdrawalsNotLocked, so nothing has moved yet.
     */
    private async logRiskDecision(userId: string | Types.ObjectId, audience: 'member' | 'admin', netXaf?: number): Promise<void> {
        const mode = riskMode();
        if (mode === 'off') return;
        const action = audience === 'admin' ? 'withdrawal_admin' : 'withdrawal';
        if (mode === 'silent') {
            const a = await askRisk({ userId: userId.toString(), action });
            if (a && a.decision !== 'allow') {
                log.warn(`Risk (silent) user ${userId}: would ${a.decision} (score ${a.score}: ${a.reasons.map(r => r.rule).join(', ')}) [${audience}]`);
            }
            return;
        }
        if (!(await this.identityCheckApplies(userId, netXaf))) {
            // Asked without `enforced`: kept in decisionlogs, but no « retrait refusé » case.
            const seen = await askRisk({ userId: userId.toString(), action });
            if (seen?.decision === 'hold') log.warn(`Risk hold not applied to user ${userId}: no withdrawal of ${identityCheckMinXaf()} F or more, past or asked for (score ${seen.score}) [${audience}]`);
            return;
        }
        const a = await askRisk({ userId: userId.toString(), action, enforced: true }, riskEnforceTimeoutMs());
        if (!a) {
            if (riskFailOpen()) { log.warn(`Risk unavailable for user ${userId}: allowed (RISK_FAIL_OPEN) [${audience}]`); return; }
            log.error(`Risk unavailable for user ${userId}: withdrawal refused (never paid blind) [${audience}]`);
            throw new AppError('Les retraits sont momentanément indisponibles (vérification de sécurité). Réessayez dans quelques minutes.', 503);
        }
        if (a.decision !== 'hold') return;
        log.warn(`Risk HOLD user ${userId}: withdrawal refused (score ${a.score}: ${a.reasons.map(r => r.rule).join(', ')}) [${audience}]`);
        if (audience === 'admin') {
            throw new AppError(`Retrait bloqué par le moteur de fraude (score ${a.score} : ${a.reasons.map(r => r.detail).slice(0, 2).join(' ; ')}). Un responsable financier peut le libérer depuis le support (fiche du membre → Risque).`, 403);
        }
        // RISK_HOLD: the member app offers the identity check (KYC level 3) from this refusal.
        throw Object.assign(new AppError('Votre retrait est bloqué le temps d’une vérification de sécurité. Envoyez votre pièce d’identité et un selfie depuis « Aide » : le support SBC examinera votre compte.', 403), { code: 'RISK_HOLD' });
    }

    /**
     * No-referral withdrawal rule (Sterling / Rufus 2026-11-23, user-service account-ban.service):
     * a member with no filleul who asks for a withdrawal while holding money the ledger cannot
     * explain (A > B, or referral commissions) is suspended on the spot and support is alerted.
     * NO_REFERRAL_BAN (same variable as user-service): off = not asked; log = asked, a would-be ban
     * opens a warning case, nothing refused, user-service down = go on; enforce = user-service bans,
     * this refuses 403 ACCOUNT_BANNED and files a critical case, user-service down = 503 (never paid blind).
     * `dryRun` (failure drills): asked, never bans, never files a case.
     */
    private async assertNoReferralRule(userId: string | Types.ObjectId, attempt: WithdrawalAttempt = {}): Promise<void> {
        const mode = noReferralBanMode();
        if (mode === 'off') return;
        const uid = userId.toString();
        let r: WithdrawalBanCheck;
        try {
            r = await userServiceClient.withdrawalBanCheck(uid, {
                amount: attempt.amount, currency: attempt.currency, transactionId: attempt.transactionId, dryRun: attempt.dryRun === true,
            });
        } catch (error: any) {
            log.error(`No-referral ban check unavailable for user ${uid} (${mode}): ${error.message}`);
            if (mode === 'enforce') throw new AppError('Les retraits sont momentanément indisponibles (vérification de sécurité). Réessayez dans quelques minutes.', 503);
            return;
        }
        if (attempt.dryRun) return;
        const amountText = attempt.amount != null ? ` Retrait demandé : ${attempt.amount} ${attempt.currency ?? ''}`.trimEnd() + '.' : '';
        if (r.banned) {
            const banAt = r.ban?.at ?? 'unknown';
            log.warn(`Withdrawal refused for user ${uid}: account banned by the no-referral rule (${r.reasons.join(', ') || 'already banned'})`);
            void openSupportCase({
                type: 'no_referral_withdrawal_ban', dedupKey: `noref-ban:${uid}:${banAt}`, severity: 'critical',
                subject: { userId: uid, ...(attempt.transactionId ? { transactionId: attempt.transactionId } : {}) },
                summary: `Compte suspendu automatiquement : retrait demandé sans aucun filleul, ${banReasonsText(r)}.${amountText} À examiner : lever la suspension depuis la fiche du membre si l’argent est légitime.`,
                details: { reasons: r.reasons, evaluation: r.details, ban: r.ban, attempt: { amount: attempt.amount ?? null, currency: attempt.currency ?? null, transactionId: attempt.transactionId ?? null }, mode },
                ...(attempt.amountXaf != null ? { amount: attempt.amountXaf } : {}),
            });
            if (r.reasons.includes('unexplained_balance') && r.details) {
                riskEvent('balance_mismatch', uid, { currency: r.details.currency, key: `${uid}:${r.details.currency}:${r.details.a}:${r.details.b}:noref` });
            }
            throw accountBannedError('member');
        }
        if (r.suspicious) {
            // log mode: what enforce would have done, for the shadow period (no alert to anyone's phone).
            log.warn(`No-referral rule (log) user ${uid}: WOULD BAN (${r.reasons.join(', ')})`);
            void openSupportCase({
                type: 'no_referral_withdrawal_ban', dedupKey: `noref-ban:log:${uid}:${new Date().toISOString().slice(0, 10)}`, severity: 'warning',
                subject: { userId: uid },
                summary: `Mode observation : ce compte aurait été suspendu (retrait sans aucun filleul, ${banReasonsText(r)}).${amountText} Rien n’a été bloqué.`,
                details: { reasons: r.reasons, evaluation: r.details, attempt: { amount: attempt.amount ?? null, currency: attempt.currency ?? null }, mode },
                ...(attempt.amountXaf != null ? { amount: attempt.amountXaf } : {}),
            });
        }
    }

    public async assertWithdrawalsNotLocked(userId: string | Types.ObjectId, audience: 'member' | 'admin' = 'member', attempt: WithdrawalAttempt = {}): Promise<void> {
        let lock;
        try {
            lock = await userServiceClient.getWithdrawalLock(userId.toString());
        } catch (error: any) {
            log.error(`Withdrawal lock check failed for user ${userId}: ${error.message}`);
            throw new AppError('Les retraits sont momentanément indisponibles. Veuillez réessayer dans quelques minutes.', 503);
        }
        // Account suspended (user-service account-ban.service): nothing leaves, member or admin path.
        if (lock.locked && lock.reason === 'account_banned') {
            log.warn(`Withdrawal refused for user ${userId}: account banned (${audience})`);
            throw accountBannedError(audience);
        }
        if (!lock.locked || !lock.until) {
            // Before the ledger and fraud checks: the money must not move, whatever they say.
            if (audience === 'member') await this.assertNoReferralRule(userId, attempt);
            await this.assertLedgerAgrees(userId, audience);
            await this.logRiskDecision(userId, audience, attempt.netXaf);
            return;
        }

        // SBC Invest: the account's commissions belong to the holders of its parts (invest-service
        // shares them); nothing leaves it by withdrawal or transfer, member or admin path.
        if (lock.reason === 'invest_account') {
            log.warn(`Withdrawal refused for user ${userId}: SBC Invest account (${audience})`);
            throw new AppError(audience === 'admin'
                ? 'Compte SBC Invest : son argent revient aux détenteurs de parts et est partagé par SBC Invest. Aucun retrait ni transfert.'
                : 'Ce compte ne peut ni retirer ni transférer.', 403);
        }

        // Security plan Phase 5: money frozen by support, until an approved unfreeze (no end date to show).
        if (lock.reason === 'account_frozen') {
            log.warn(`Withdrawal refused for user ${userId}: money frozen by support (${audience})`);
            throw new AppError(audience === 'admin'
                ? 'L’argent de ce membre est gelé par le support (vérification en cours). Rien ne peut sortir avant le dégel.'
                : 'Les retraits de votre compte sont suspendus pendant une vérification. Contactez le support depuis « Aide ».', 403);
        }

        const until = new Date(lock.until);
        // Security plan Phase 7: an account unused for months has just come back.
        if (lock.reason === 'dormant_reactivation') {
            log.warn(`Withdrawal refused for user ${userId}: held until ${lock.until} after a dormant account came back (${audience})`);
            if (audience === 'admin') {
                const when = until.toLocaleString('fr-FR', { timeZone: 'Africa/Douala', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
                throw new AppError(`Retraits bloqués pour ce membre jusqu'au ${when} (heure de Douala) : le compte, inactif depuis des mois, vient d'être réutilisé.`, 403);
            }
            const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
            const h = Math.floor(minutes / 60);
            const m = minutes % 60;
            const remaining = h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
            throw new AppError(`Pour protéger votre compte, inutilisé depuis longtemps, les retraits sont bloqués quelques jours après votre retour. Vous pourrez retirer à nouveau dans ${remaining}.`, 403);
        }
        const what = lock.reason === 'email_change' ? "de l'adresse e-mail"
            : lock.reason === 'phone_change' ? 'du numéro de téléphone'
            : lock.reason === 'momo_change' ? 'du numéro Mobile Money'
            : lock.reason === 'crypto_change' ? 'du portefeuille crypto'
            : lock.reason === 'authenticator_reset' || lock.reason === 'authenticator_setup' ? 'de l’application d’authentification'
            : "de l'adresse e-mail ou du numéro de téléphone";
        log.warn(`Withdrawal refused for user ${userId}: locked until ${lock.until} after ${lock.reason ?? 'contact change'} (${audience})`);

        if (audience === 'admin') {
            const when = until.toLocaleString('fr-FR', { timeZone: 'Africa/Douala', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
            throw new AppError(`Retraits bloqués pour ce membre jusqu'au ${when} (heure de Douala), après le changement ${what} du compte.`, 403);
        }
        const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        const remaining = h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
        throw new AppError(`Pour protéger votre compte, les retraits sont bloqués après un changement ${what}. Vous pourrez retirer à nouveau dans ${remaining}.`, 403);
    }

    /**
     * Initiate a withdrawal for a user.
     * The 'amount' in the request is considered the NET amount the user wants to receive
     * in the TARGET CURRENCY (derived from their MoMo operator).
     * Implements soft lock and daily limits.
     * User's balance is debited in XAF upon successful external payout.
     */
    public async initiateWithdrawal(
        userId: string | Types.ObjectId,
        netAmountDesired: number, // Renamed 'amount' to 'netAmountDesired' for clarity (this is in the target currency)
        // Removed `currency` from input, as it will be derived from momoOperator
        ipAddress?: string,
        deviceInfo?: string,
        idempotencyKey?: string,
    ) {
        log.info(`Initiating withdrawal request for user ${userId}: NET ${netAmountDesired} (target currency will be derived)`);

        // A repeated request (same Idempotency-Key) returns the first one, whatever happened since.
        const replay = await this.findWithdrawalByIdempotencyKey(userId, idempotencyKey);
        if (replay) return replay;

        // --- GLOBAL WITHDRAWAL CONTROL CHECK ---
        if (!config.withdrawalsEnabled) {
            log.warn(`Withdrawal initiation blocked for user ${userId}: Global withdrawals are currently disabled.`);
            throw new AppError('Withdrawals are currently unavailable. Please try again later or contact support.', 503);
        }
        // --- End Global Withdrawal Control Check ---

        await this.assertWithdrawalsNotLocked(userId, 'member', { amount: netAmountDesired, currency: 'net (devise Mobile Money)' });
        await this.assertMemberAuthenticator(userId);

        // --- Daily Withdrawal Limit Check ---
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0); // Start of today in UTC
        const tomorrow = new Date(today);
        tomorrow.setUTCDate(today.getUTCDate() + 1); // Start of tomorrow in UTC

        const dailyWithdrawalsCount = await TransactionModel.countDocuments({
            userId: new Types.ObjectId(userId.toString()),
            type: TransactionType.WITHDRAWAL,
            // pending_admin_approval counts too: it was left out, so approved-later
            // requests did not count towards the limit (support phase 2).
            status: { $in: [TransactionStatus.COMPLETED, TransactionStatus.PENDING, TransactionStatus.PROCESSING, TransactionStatus.PENDING_OTP_VERIFICATION, TransactionStatus.PENDING_ADMIN_APPROVAL] },
            createdAt: { $gte: today, $lt: tomorrow }
        });

        const DAILY_WITHDRAWAL_LIMIT = 3;
        if (dailyWithdrawalsCount >= DAILY_WITHDRAWAL_LIMIT) {
            log.warn(`User ${userId} has reached daily withdrawal limit of ${DAILY_WITHDRAWAL_LIMIT} (${dailyWithdrawalsCount} withdrawals today).`);
            throw new AppError(`Daily withdrawal limit of ${DAILY_WITHDRAWAL_LIMIT} transactions reached. Please try again tomorrow.`, 429); // 429 Too Many Requests
        }
        // --- End Daily Withdrawal Limit Check ---

        // --- Soft Lock / Check for existing PENDING_OTP_VERIFICATION, PENDING, or PROCESSING withdrawal ---
        // pending_admin_approval is an active withdrawal too: before support phase 2 it
        // was not in this list, so a member could stack a second request behind it.
        const existingActiveWithdrawal = await transactionRepository.findOneByFilters({
            userId: new Types.ObjectId(userId.toString()),
            type: TransactionType.WITHDRAWAL,
            status: { $in: [TransactionStatus.PENDING_OTP_VERIFICATION, TransactionStatus.PENDING_ADMIN_APPROVAL, TransactionStatus.PENDING, TransactionStatus.PROCESSING] },
        });

        if (existingActiveWithdrawal) {
            log.warn(`User ${userId} has an existing active withdrawal (Tx ID: ${existingActiveWithdrawal.transactionId}, Status: ${existingActiveWithdrawal.status}).`);

            let message = '';
            let otpExpiresAt = existingActiveWithdrawal.verificationExpiry; // Default to existing expiry

            // Customize message based on withdrawal status
            if (existingActiveWithdrawal.status === TransactionStatus.PENDING_OTP_VERIFICATION) {
                log.info(`Re-sending OTP for existing PENDING_OTP_VERIFICATION withdrawal (Tx ID: ${existingActiveWithdrawal.transactionId}).`);
                const { verificationExpiry } = await this.sendWithdrawalOTP(existingActiveWithdrawal.transactionId);
                otpExpiresAt = verificationExpiry; // Use the new expiry from re-send
                message = config.memberAuthenticatorRequired
                    ? `Vous avez déjà une demande de retrait en attente (ID : ${existingActiveWithdrawal.transactionId}). Confirmez-la avec le code de votre application d’authentification, ou annulez-la avant d’en faire une nouvelle.`
                    : `You have an ongoing withdrawal request (ID: ${existingActiveWithdrawal.transactionId}) awaiting OTP verification. Please complete or cancel it before initiating a new one. An OTP has been re-sent to your registered contact for this existing request.`;
            } else if (existingActiveWithdrawal.status === TransactionStatus.PENDING_ADMIN_APPROVAL) {
                message = `You have an ongoing withdrawal request (ID: ${existingActiveWithdrawal.transactionId}) awaiting approval. Please wait for it to be processed before initiating a new withdrawal.`;
            } else if (existingActiveWithdrawal.status === TransactionStatus.PENDING || existingActiveWithdrawal.status === TransactionStatus.PROCESSING) {
                message = `You have an ongoing withdrawal request (ID: ${existingActiveWithdrawal.transactionId}) that is currently being processed. Please be patient and wait for it to complete before initiating a new withdrawal. Processing typically takes a few minutes.`;
            } else {
                // Fallback for any other status
                message = `You have an ongoing withdrawal request (ID: ${existingActiveWithdrawal.transactionId}) that is currently ${existingActiveWithdrawal.status.replace(/_/g, ' ')}. Please complete or cancel it before initiating a new one.`;
            }

            return {
                transactionId: existingActiveWithdrawal.transactionId,
                amount: existingActiveWithdrawal.amount, // This is the gross amount stored in XAF
                fee: existingActiveWithdrawal.fee, // Fee stored in XAF
                // total: This should ideally represent the net amount in the *payout* currency.
                // Assuming `netAmountRequested` in metadata stores this.
                total: existingActiveWithdrawal.metadata?.netAmountRequested, // Net amount in target currency
                status: existingActiveWithdrawal.status,
                expiresAt: otpExpiresAt,
                message: message
            };
        }
        // --- End Soft Lock ---
        try {
            // Fetch user's MoMo details from user-service
            const userMomoDetails = await userServiceClient.getUserDetailsWithMomo(userId.toString());

            // Check for essential MoMo details
            if (!userMomoDetails || !userMomoDetails.momoNumber || !userMomoDetails.momoOperator) {
                log.error(`User ${userId} has no registered Mobile Money number or operator for withdrawal.`);
                throw new AppError('Your account does not have registered Mobile Money details for withdrawals. Please update your profile.', 400);
            }

            const fullMomoNumber = userMomoDetails.momoNumber;
            const momoOperator = userMomoDetails.momoOperator;

            // NEW: Derive countryCode and TARGET CURRENCY from momoOperator using the utility maps
            const countryCode = momoOperatorToCountryCode[momoOperator];
            const targetPayoutCurrency = momoOperatorToCurrency[momoOperator] as Currency; // Determine payout currency

            if (!countryCode) {
                log.error(`No country code found for momoOperator: ${momoOperator}. User ID: ${userId}`);
                throw new AppError(`Unsupported Mobile Money operator: ${momoOperator} or missing country mapping for it. Please contact support.`, 400);
            }
            if (!targetPayoutCurrency) {
                log.error(`No target payout currency found for momoOperator: ${momoOperator}. User ID: ${userId}`);
                throw new AppError(`Unsupported Mobile Money operator: ${momoOperator} or missing currency mapping for it. Please contact support.`, 400);
            }

            // --- FEEXPAY WITHDRAWALS CONTROL ---
            // Check if FeexPay withdrawals are enabled via configuration
            let selectedGateway: PaymentGateway;
            const originalGateway = this.selectGateway(countryCode, undefined, true, undefined, momoOperator);

            if (originalGateway === PaymentGateway.FEEXPAY && !config.feexpay.withdrawalsEnabled) {
                log.error(`FeexPay withdrawals are currently disabled. Country: ${countryCode}, User: ${userId}`);

                // Track the blocked attempt
                withdrawalMonitor.logBlockedAttempt({
                    userId: userId.toString(),
                    amount: netAmountDesired,
                    countryCode: countryCode,
                    timestamp: new Date(),
                    reason: 'FeexPay withdrawals disabled'
                });

                throw new AppError('Withdrawals are temporarily unavailable for your region. Please contact support for assistance.', 503);
            }

            // --- CINETPAY WITHDRAWALS CONTROL ---
            if (originalGateway === PaymentGateway.CINETPAY && !config.cinetpay.withdrawalsEnabled) {
                log.error(`CinetPay withdrawals are currently disabled. Country: ${countryCode}, User: ${userId}`);

                // Track the blocked attempt
                withdrawalMonitor.logBlockedAttempt({
                    userId: userId.toString(),
                    amount: netAmountDesired,
                    countryCode: countryCode,
                    timestamp: new Date(),
                    reason: 'CinetPay withdrawals disabled'
                });

                throw new AppError('Withdrawals are temporarily unavailable for your region. Please contact support for assistance.', 503);
            }

            selectedGateway = originalGateway;

            // Determine which payout service to use based on country code using the same logic as payments
            let payoutService;
            let payoutNotificationUrl: string;
            let providerName: 'CinetPay' | 'FeexPay' | 'MoneyFusion';

            if (selectedGateway === PaymentGateway.CINETPAY) {

                // CinetPay maintains a separate merchant balance per country (CI in XOF,
                // CM in XAF, etc.). Without the countryCode arg, getBalance falls back
                // to Object.keys(config.cinetpay.countries)[0] — so every withdrawal
                // checked the same arbitrary country's balance and CI got blocked when
                // CM was dry. Pass the user's actual country so the right account is
                // queried.
                const cinetpayBalance = await cinetpayPayoutService.getBalance(countryCode);
                if (netAmountDesired > cinetpayBalance.available) {
                    log.warn(`CinetPay balance shortfall for ${countryCode}: requested ${netAmountDesired}, available ${cinetpayBalance.available}. Withdrawal blocked for user ${userId}.`);
                    throw new AppError('Withdrawals unavailable for now', 400);
                }

                payoutService = cinetpayPayoutService;
                providerName = 'CinetPay';
                payoutNotificationUrl = `${config.selfBaseUrl}/api/payouts/webhooks/cinetpay`;
                log.info(`Using CinetPay for payout to ${countryCode} based on gateway selection.`);
            } else if (selectedGateway === PaymentGateway.FEEXPAY) {
                payoutService = feexPayPayoutService;
                providerName = 'FeexPay';
                payoutNotificationUrl = `${config.selfBaseUrl}/api/payouts/webhooks/feexpay`;
                log.info(`Using FeexPay for payout to ${countryCode} based on gateway selection.`);
            } else if (selectedGateway === PaymentGateway.MONEYFUSION) {
                providerName = 'MoneyFusion';
                payoutNotificationUrl = `${config.selfBaseUrl}/api/payments/webhooks/moneyfusion/payout`;
                log.info(`Using MoneyFusion for payout to ${countryCode} based on gateway selection.`);
            } else {
                log.error(`Unsupported gateway selected for withdrawal: ${selectedGateway} for country ${countryCode}`);
                throw new AppError(`Unsupported country for withdrawals: ${countryCode}`, 400);
            }

            // Derive the specific payment method slug for CinetPay OR ensure it's not explicitly passed to FeexPay
            let methodForFeeCalculation: string;
            if (providerName === 'CinetPay') {
                const cinetpayMethod = momoOperatorToCinetpayPaymentMethod[momoOperator];
                if (!cinetpayMethod) {
                    log.error(`No CinetPay payment method found for operator ${momoOperator} in country ${countryCode}. User ID: ${userId}`);
                    throw new AppError(`Unsupported Mobile Money operator: ${momoOperator} for withdrawal.`, 400);
                }
                methodForFeeCalculation = cinetpayMethod;
            } else {
                // For FeexPay, we might not use a 'method' string for fee calculation, or use a generic one
                methodForFeeCalculation = momoOperator; // Use the momoOperator directly for fee calculation
            }

            // Construct withdrawalDetails object internally
            const withdrawalDetails = {
                method: methodForFeeCalculation, // Use for fee calculation
                accountInfo: {
                    fullMomoNumber: fullMomoNumber,
                    momoOperator: momoOperator,
                    countryCode: countryCode,
                }
            };

            let grossAmountToDebitInXAF: number;
            let feeInXAF: number;

            // Perform currency conversion if target payout currency is not XAF
            if (targetPayoutCurrency !== Currency.XAF) {
                log.info(`Converting NET amount from ${targetPayoutCurrency} to XAF for balance debit.`);
                const netAmountInXAF = await this.convertCurrency(netAmountDesired, targetPayoutCurrency, Currency.XAF);
                feeInXAF = this.calculateWithdrawalFee(netAmountInXAF, Currency.XAF, withdrawalDetails.method);
                grossAmountToDebitInXAF = netAmountInXAF + feeInXAF;
                log.info(`Converted NET ${netAmountDesired} ${targetPayoutCurrency} to ${netAmountInXAF} XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            } else {
                // If target currency is XAF, no conversion needed for initial calculation
                feeInXAF = this.calculateWithdrawalFee(netAmountDesired, Currency.XAF, withdrawalDetails.method);
                grossAmountToDebitInXAF = netAmountDesired + feeInXAF;
                log.info(`Target currency is XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            }

            // Check if user has sufficient balance (important to do upfront) against the GROSS amount in XAF
            const userBalance = await userServiceClient.getBalance(userId.toString());

            // Explicit debt/negative balance prevention
            if (userBalance < 0) {
                log.warn(`User ${userId} has negative balance (debt): ${userBalance} XAF. Blocking withdrawal.`);
                throw new AppError('Withdrawal not permitted: Your account has a negative balance. Please contact support to resolve this issue.', 400);
            }

            if (userBalance === 0) {
                log.warn(`User ${userId} has zero balance. Blocking withdrawal.`);
                throw new AppError('Withdrawal not permitted: Your account balance is zero.', 400);
            }

            if (userBalance < grossAmountToDebitInXAF) {
                log.warn(`User ${userId} has insufficient balance for withdrawal. Balance: ${userBalance} XAF, Required: ${grossAmountToDebitInXAF} XAF`);
                throw new AppError('Insufficient balance for this withdrawal amount including fees.', 400);
            }

            // The amount in XAF is only known here (the operator gives the currency): a large one is
            // asked about again, before anything is recorded or reserved.
            const netXaf = grossAmountToDebitInXAF - feeInXAF;
            if (this.reachesIdentityCheck(netXaf)) await this.logRiskDecision(userId, 'member', netXaf);

            let withdrawalTransaction: ITransaction;
            try {
                withdrawalTransaction = await transactionRepository.create({
                    userId: new Types.ObjectId(userId.toString()), // Ensure ObjectId
                    type: TransactionType.WITHDRAWAL,
                    amount: grossAmountToDebitInXAF, // Store the GROSS amount in XAF that will be debited
                    fee: feeInXAF, // Fee stored in XAF
                    currency: Currency.XAF, // Transaction currency is always XAF for balance debits
                    status: TransactionStatus.PENDING_OTP_VERIFICATION,
                    description: `Demande de retrait pour NET ${netAmountDesired} ${targetPayoutCurrency}. Débit brut: ${grossAmountToDebitInXAF} FCFA.`,
                    metadata: {
                        method: withdrawalDetails.method,
                        accountInfo: withdrawalDetails.accountInfo, // Store derived account info
                        netAmountRequested: netAmountDesired, // Store the net amount explicitly in its original currency
                        payoutCurrency: targetPayoutCurrency, // Store the target payout currency
                        selectedPayoutService: providerName, // Store which service was selected
                        reservation: { amount: grossAmountToDebitInXAF, currency: 'XAF', state: 'requested' },
                    },
                    ipAddress,
                    deviceInfo,
                    idempotencyKey,
                });
            } catch (createError: any) {
                const replayed = createError?.code === 11000 ? await this.findWithdrawalByIdempotencyKey(userId, idempotencyKey) : null;
                if (replayed) return replayed;
                throw createError;
            }

            // Hold the gross amount now (atomic in user-service: balance - debt -
            // reserved must cover it), so no second withdrawal, payment or transfer
            // can use it while this one is in flight. Refused → the request ends here.
            await this.reserveOrFail(withdrawalTransaction);

            // Send OTP for verification, linking it to the newly created transaction
            const { verificationCode, verificationExpiry } = await this.sendWithdrawalOTP(withdrawalTransaction.transactionId);

            // Update the transaction with OTP details
            const updatedTransaction = await transactionRepository.update(
                withdrawalTransaction._id,
                {
                    verificationCode,
                    verificationExpiry
                }
            );

            if (!updatedTransaction) {
                log.error(`Failed to update transaction ${withdrawalTransaction.transactionId} with OTP details after creation.`);
                throw new AppError('Failed to process withdrawal request.', 500);
            }

            return {
                transactionId: updatedTransaction.transactionId,
                amount: updatedTransaction.amount, // This is the gross amount debited in XAF
                fee: updatedTransaction.fee, // Fee in XAF
                total: netAmountDesired, // Display the NET amount the user requested (in target payout currency)
                status: updatedTransaction.status,
                expiresAt: updatedTransaction.verificationExpiry,
                message: config.memberAuthenticatorRequired ? "Confirmez le retrait avec le code de votre application d’authentification." : "Withdrawal initiation successful. Please check your registered contact for an OTP."
            };
        } catch (error: any) {
            log.error(`Error initiating withdrawal for user ${userId}: ${error.message}`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to initiate withdrawal: ${error.message}`, 500);
        }
    }

    /**
     * Verify and process a withdrawal.
     * Now operates directly on the Transaction model.
     * Removed balance debit here.
     */
    async verifyWithdrawal(transactionId: string, verificationCode: string, requesterId?: string) {
        log.info(`Verifying withdrawal transaction ${transactionId}`);

        try {
            // --- GLOBAL WITHDRAWAL CONTROL CHECK ---
            if (!config.withdrawalsEnabled) {
                log.warn(`Withdrawal OTP verification blocked for transaction ${transactionId}: Global withdrawals are currently disabled.`);
                throw new AppError('Withdrawals are currently unavailable. Please try again later or contact support.', 503);
            }
            // --- End Global Withdrawal Control Check ---

            const transaction = await transactionRepository.findByTransactionId(transactionId, { select: '+verificationCode +verificationExpiry' });

            if (!transaction) {
                throw new AppError('Withdrawal transaction not found.', 404);
            }

            if (transaction.type !== TransactionType.WITHDRAWAL) {
                throw new AppError('Transaction is not a withdrawal type.', 400);
            }

            if (requesterId && transaction.userId.toString() !== requesterId.toString()) {
                log.warn(`User ${requesterId} tried to confirm withdrawal ${transactionId} of user ${transaction.userId}.`);
                throw new AppError('Withdrawal transaction not found.', 404);
            }

            if (transaction.status !== TransactionStatus.PENDING_OTP_VERIFICATION) {
                log.warn(`Transaction ${transactionId} is not in PENDING_OTP_VERIFICATION status. Current status: ${transaction.status}`);
                throw new AppError(`Withdrawal transaction is not awaiting OTP verification. Current status: ${transaction.status}.`, 400);
            }

            await this.assertWithdrawalsNotLocked(transaction.userId, 'member', { amount: transaction.amount, currency: String(transaction.currency), transactionId: transaction.transactionId, netXaf: netXafOf(transaction), ...(String(transaction.currency) === 'XAF' ? { amountXaf: transaction.amount } : {}) });

            // Check OTP and expiry
            if (!transaction.verificationCode || !transaction.verificationExpiry) {
                log.error(`Transaction ${transactionId} missing OTP details for verification.`);
                throw new AppError('Internal error: Missing OTP details for verification.', 500);
            }

            if (transaction.verificationExpiry < new Date()) {
                // OTP Expired
                await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': 'OTP Expired' }, reason: 'verification_failed' });
                throw new AppError('Verification code expired. Please re-initiate withdrawal.', 400);
            }

            if (config.memberAuthenticatorRequired) {
                // The code comes from the member's authenticator app (or is a backup
                // code); user-service checks it, once, with its own lockouts.
                await userServiceClient.verifyAuthenticatorCode(transaction.userId.toString(), String(verificationCode));
            } else if (transaction.verificationCode !== verificationCode) {
                // Invalid OTP
                throw new AppError('Invalid verification code.', 400);
            }

            // OTP is valid and not expired. Proceed with processing.
            log.info(`OTP for transaction ${transactionId} verified successfully.`);

            // Get withdrawal details from transaction metadata
            const { userId, amount, fee, currency, metadata } = transaction; // amount here is already in XAF

            // ===== BALANCE VALIDATION BEFORE PROCESSING WITHDRAWAL =====
            // Check if this is a crypto withdrawal to determine which balance to check
            const isCryptoWithdrawal = metadata?.cryptoWithdrawal;

            if (isCryptoWithdrawal) {
                // For crypto withdrawals, check USD balance
                const usdAmount = metadata?.usdAmount;
                if (!usdAmount) {
                    log.error(`Transaction ${transactionId} missing USD amount for crypto withdrawal`);
                    await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': 'Missing USD amount for crypto withdrawal' }, reason: 'verification_failed' });
                    throw new AppError('Invalid crypto withdrawal transaction data.', 500);
                }

                const userUsdBalance = await userServiceClient.getUsdBalance(userId.toString());

                // Check if user has sufficient USD balance (amount already includes fees from initiation)
                if (userUsdBalance < usdAmount) {
                    log.warn(`User ${userId} has insufficient USD balance for crypto withdrawal. Required: ${usdAmount} USD, Available: ${userUsdBalance} USD`);
                    await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': `Insufficient USD balance. Required: ${usdAmount} USD, Available: ${userUsdBalance} USD` }, reason: 'verification_failed' });
                    throw new AppError(`Insufficient USD balance for crypto withdrawal. Available: ${userUsdBalance} USD, Required: ${usdAmount} USD`, 400);
                }

                if (userUsdBalance <= 0) {
                    log.warn(`User ${userId} has zero or negative USD balance: ${userUsdBalance} USD`);
                    await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': 'Insufficient USD balance (zero or negative)' }, reason: 'verification_failed' });
                    throw new AppError('Your USD balance is zero or negative. Cannot process crypto withdrawal.', 400);
                }

                log.info(`USD balance check passed for user ${userId}: ${userUsdBalance} USD >= ${usdAmount} USD`);
            } else {
                // For mobile money withdrawals, check XAF balance
                const userXafBalance = await userServiceClient.getBalance(userId.toString());

                // amount is the gross amount (amount + fee) in XAF that was debited during initiation
                // We need to ensure user still has sufficient balance before processing
                if (userXafBalance < amount) {
                    log.warn(`User ${userId} has insufficient XAF balance for mobile money withdrawal. Required: ${amount} XAF, Available: ${userXafBalance} XAF`);
                    await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': `Insufficient XAF balance. Required: ${amount} XAF, Available: ${userXafBalance} XAF` }, reason: 'verification_failed' });
                    throw new AppError(`Insufficient XAF balance for mobile money withdrawal. Available: ${userXafBalance} XAF, Required: ${amount} XAF`, 400);
                }

                if (userXafBalance <= 0) {
                    log.warn(`User ${userId} has zero or negative XAF balance: ${userXafBalance} XAF`);
                    await endWithdrawal(transactionId, { from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED, set: { 'metadata.failureReason': 'Insufficient XAF balance (zero or negative)' }, reason: 'verification_failed' });
                    throw new AppError('Your XAF balance is zero or negative. Cannot process mobile money withdrawal.', 400);
                }

                log.info(`XAF balance check passed for user ${userId}: ${userXafBalance} XAF >= ${amount} XAF`);
            }
            // ===== END BALANCE VALIDATION =====

            // NEW FLOW: After OTP verification, set status to PENDING_ADMIN_APPROVAL
            // Update transaction status to PENDING_ADMIN_APPROVAL (awaiting admin approval)
            // Clear OTP fields now that verification is complete
            // A request created before reservations existed holds its amount now.
            if (metadata?.reservation?.state !== 'held') {
                const held = await reserveForWithdrawal(transaction);
                if (!held) {
                    await endWithdrawal(transactionId, {
                        from: [TransactionStatus.PENDING_OTP_VERIFICATION], to: TransactionStatus.FAILED,
                        set: { 'metadata.failureReason': 'Insufficient available balance (reservation refused at verification)' },
                        reason: 'insufficient_at_verification',
                    });
                    throw new AppError('Solde disponible insuffisant pour ce retrait (frais compris).', 400);
                }
            }

            // One conditional write: a code submitted twice (or racing a cancellation) moves it once.
            const updatedTransaction = await transitionWithdrawal(
                transactionId,
                [TransactionStatus.PENDING_OTP_VERIFICATION],
                TransactionStatus.PENDING_ADMIN_APPROVAL,
                {
                    'metadata.statusDetails': 'OTP verified, awaiting admin approval',
                    'metadata.withdrawalType': isCryptoWithdrawal ? 'crypto' : 'mobile_money',
                },
                { verificationCode: '', verificationExpiry: '' },
            );

            if (!updatedTransaction) {
                log.warn(`Withdrawal ${transactionId} changed state during OTP verification; not moved to approval.`);
                throw new AppError('Cette demande de retrait a déjà été traitée.', 409);
            }

            // NEW FLOW: No automatic processing - just notify user and return
            // Send notification to user that withdrawal is awaiting admin approval
            try {
                await notificationService.sendTransactionNotification(
                    userId.toString(),
                    'withdrawal_pending_approval',
                    {
                        transactionId: updatedTransaction.transactionId,
                        amount: updatedTransaction.amount,
                        currency: updatedTransaction.currency,
                        status: 'pending_admin_approval'
                    }
                );
            } catch (notifError: any) {
                log.error(`Failed to send pending approval notification for ${transactionId}:`, notifError);
            }

            log.info(`[WITHDRAWAL-TRACE] ${transactionId}: OTP verified -> PENDING_ADMIN_APPROVAL`);
            log.info(`Withdrawal ${transactionId} verified and set to PENDING_ADMIN_APPROVAL status`);

            return {
                success: true,
                transaction: {
                    transactionId: updatedTransaction.transactionId,
                    amount: updatedTransaction.amount,
                    fee: updatedTransaction.fee,
                    total: updatedTransaction.amount - updatedTransaction.fee,
                    status: updatedTransaction.status,
                    message: "Withdrawal verified successfully. Your request is now awaiting admin approval. You will be notified once it is processed."
                }
            };

            /* OLD AUTOMATIC PROCESSING LOGIC - NOW HANDLED BY ADMIN APPROVAL
            // isCryptoWithdrawal already declared earlier in balance validation section

            if (isCryptoWithdrawal) {
                // Handle crypto withdrawal verification (single transaction flow like momo)
                log.info(`Processing crypto withdrawal verification for transaction ${updatedTransaction.transactionId}`);

                // Check if NowPayments withdrawals are enabled
                if (!config.nowpayments.withdrawalsEnabled) {
                    log.warn(`NowPayments (crypto) withdrawals are currently disabled. Cannot process crypto withdrawal ${updatedTransaction.transactionId}.`);
                    await transactionRepository.update(updatedTransaction._id, {
                        status: TransactionStatus.FAILED,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            failureReason: 'Crypto withdrawals are currently disabled.',
                            statusDetails: 'NowPayments withdrawals are temporarily unavailable.'
                        }
                    });
                    throw new AppError('Crypto withdrawals are currently disabled. Please try again later or contact support.', 503);
                }
            */

                // const cryptoAddress = updatedTransaction.metadata?.cryptoAddress;
                // const cryptoCurrency = updatedTransaction.metadata?.cryptoCurrency;
                // const usdAmount = updatedTransaction.metadata?.usdAmount;
            // END OF COMMENTED OLD LOGIC */

        } catch (error: any) {
            log.error(`Error verifying withdrawal transaction ${transactionId}: ${error.message}`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to verify withdrawal: ${error.message}`, 500);
        }
    }

    /* REMOVED OLD AUTO-PROCESSING LOGIC - KEPT FOR REFERENCE
                if (!cryptoAddress || !cryptoCurrency || !usdAmount) {
                    log.error(`Transaction ${updatedTransaction.transactionId} missing crypto withdrawal details.`);
                    await transactionRepository.update(updatedTransaction._id, {
                        status: TransactionStatus.FAILED,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            failureReason: 'Missing crypto withdrawal details.',
                            statusDetails: 'Crypto payout could not be initiated due to incomplete crypto info in transaction record.'
                        }
                    });
                    throw new AppError('Incomplete crypto withdrawal details in transaction record. Cannot proceed with payout.', 500);
                }

                // Removed: Excess crypto withdrawal initiated email notification
                log.debug(`Crypto withdrawal transaction ${transactionId} created. Email notification will be sent on completion.`);

                // Update transaction to PROCESSING before initiating payout (like momo)
                await transactionRepository.update(updatedTransaction._id, {
                    status: TransactionStatus.PROCESSING,
                    metadata: {
                        ...(updatedTransaction.metadata || {}),
                        payoutInitiatedAt: new Date(),
                        serviceProvider: 'nowpayments'
                    }
                });

                // Deduct amount from user balance since payout is being initiated
                await userServiceClient.updateUserBalance(userId.toString(), -usdAmount);
                log.info(`Deducted ${usdAmount} USD from user ${userId} balance for crypto withdrawal`);

                // Initiate NOWPayments payout directly (no second transaction - like momo)
                try {
                    // Authenticate with NOWPayments mass payouts API
                    const baseUrl = config.nowpayments.sandbox
                        ? 'https://api.sandbox.nowpayments.io/v1'
                        : 'https://api.nowpayments.io/v1';

                    if (!config.nowpayments.email || !config.nowpayments.password) {
                        throw new Error('NOWPayments mass payouts requires NOWPAYMENTS_EMAIL and NOWPAYMENTS_PASSWORD environment variables');
                    }

                    const authResponse = await axios.post(`${baseUrl}/auth`, {
                        email: config.nowpayments.email,
                        password: config.nowpayments.password
                    }, {
                        headers: {
                            'x-api-key': config.nowpayments.apiKey,
                            'Content-Type': 'application/json'
                        }
                    });

                    const token = authResponse.data.token;
                    if (!token) {
                        throw new Error('No token received from NOWPayments authentication');
                    }

                    log.info('Successfully authenticated with NOWPayments mass payouts API');

                    // Create payout request according to NOWPayments docs
                    const payoutData = {
                        ipn_callback_url: `${config.selfBaseUrl}/api/payments/webhooks/nowpayments/payout`,
                        withdrawals: [{
                            address: cryptoAddress,
                            currency: cryptoCurrency.toLowerCase(),
                            amount: usdAmount,
                            ipn_callback_url: `${config.selfBaseUrl}/api/payments/webhooks/nowpayments/payout`
                        }]
                    };

                    const payoutResponse = await axios.post(`${baseUrl}/payout`, payoutData, {
                        headers: {
                            'x-api-key': config.nowpayments.apiKey,
                            'Authorization': `Bearer ${token}`,
                            'Content-Type': 'application/json'
                        },
                        timeout: config.nowpayments.timeoutMs
                    });

                    const responseData = payoutResponse.data;
                    const withdrawal = responseData.withdrawals?.[0];

                    if (!withdrawal) {
                        throw new Error('No withdrawal response received from NOWPayments');
                    }

                    // Update the same transaction with payout details (like momo webhooks do)
                    await transactionRepository.update(updatedTransaction._id, {
                        externalTransactionId: withdrawal.id,
                        status: TransactionStatus.PROCESSING,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            payoutResponse: responseData,
                            withdrawalId: withdrawal.withdrawal_id,
                            batchWithdrawalId: responseData.batch_withdrawal_id,
                            payoutCreatedAt: new Date(),
                            payoutInitiationStatus: 'success',
                            payoutMessage: 'Crypto payout initiated successfully with NOWPayments'
                        }
                    });

                    log.info(`NOWPayments payout created successfully for transaction ${updatedTransaction.transactionId}. Withdrawal ID: ${withdrawal.withdrawal_id}`);

                } catch (payoutError: any) {
                    // Enhanced error logging for all types of errors
                    log.error(`NOWPayments payout failed for transaction ${updatedTransaction.transactionId}:`, {
                        error: payoutError.message,
                        code: payoutError.code,
                        errno: payoutError.errno,
                        syscall: payoutError.syscall,
                        hostname: payoutError.hostname,
                        status: payoutError.response?.status,
                        statusText: payoutError.response?.statusText,
                        data: payoutError.response?.data,
                        headers: payoutError.config?.headers,
                        url: payoutError.config?.url,
                        method: payoutError.config?.method,
                        timeout: payoutError.config?.timeout
                    });

                    // Refund user balance since payout failed
                    await userServiceClient.updateUserBalance(userId.toString(), usdAmount);
                    log.info(`Refunded ${usdAmount} USD to user ${userId} due to payout failure`);

                    // Update the same transaction status to FAILED (like momo)
                    await transactionRepository.update(updatedTransaction._id, {
                        status: TransactionStatus.FAILED,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            failureReason: payoutError.message,
                            errorCode: payoutError.code,
                            apiErrorData: payoutError.response?.data,
                            apiErrorStatus: payoutError.response?.status,
                            failedAt: new Date(),
                            payoutInitiationStatus: 'failed'
                        }
                    });

                    // Provide more specific error message based on error type
                    let errorMessage = `Crypto payout failed: ${payoutError.message}`;

                    if (payoutError.code === 'ENOTFOUND' || payoutError.code === 'EAI_AGAIN') {
                        errorMessage = 'Crypto payout failed: Unable to connect to NOWPayments API. Please check your internet connection and try again.';
                    } else if (payoutError.code === 'ECONNREFUSED') {
                        errorMessage = 'Crypto payout failed: NOWPayments API connection refused. Service may be temporarily unavailable.';
                    } else if (payoutError.code === 'ETIMEDOUT') {
                        errorMessage = 'Crypto payout failed: Request timeout to NOWPayments API. Please try again.';
                    } else if (payoutError.response?.status === 403) {
                        errorMessage = 'Crypto payout unavailable: Your NOWPayments account may need additional setup or verification for mass payouts. Please contact support.';
                    } else if (payoutError.response?.status === 401) {
                        errorMessage = 'Crypto payout failed: NOWPayments authentication failed. Please check API credentials.';
                    } else if (payoutError.response?.status === 400) {
                        errorMessage = `Crypto payout failed: Invalid request to NOWPayments API. ${payoutError.response?.data?.message || ''}`;
                    }

                    throw new AppError(errorMessage, 500);
                }

                // Return success response for crypto withdrawal
                return {
                    success: true,
                    transaction: {
                        transactionId: updatedTransaction.transactionId,
                        status: TransactionStatus.PROCESSING,
                        amount: usdAmount,
                        currency: cryptoCurrency,
                        message: `Crypto withdrawal of ${usdAmount} USD to ${cryptoAddress.substring(0, 10)}... initiated successfully.`
                    }
                };
            }

            // Handle mobile money withdrawal (existing logic)
            const netAmountForPayout = updatedTransaction.metadata?.netAmountRequested;
            const targetPayoutCurrency = updatedTransaction.metadata?.payoutCurrency as Currency;
            const selectedPayoutService = updatedTransaction.metadata?.selectedPayoutService as 'CinetPay' | 'FeexPay';

            if (netAmountForPayout === undefined || targetPayoutCurrency === undefined || !selectedPayoutService) {
                log.error(`Transaction ${updatedTransaction.transactionId} missing netAmountRequested, payoutCurrency or selectedPayoutService in metadata. Cannot initiate external payout.`);
                await transactionRepository.update(updatedTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(updatedTransaction.metadata || {}),
                        failureReason: 'Missing net amount, payout currency or service info for external payout.',
                        statusDetails: 'Payout could not be initiated due to incomplete amount/currency/service info in transaction record.'
                    }
                });
                throw new AppError('Incomplete transaction details for payout. Cannot proceed.', 500);
            }


            // Removed: Excess withdrawal initiated email notification
            log.debug(`Withdrawal transaction ${transactionId} created. Email notifications will be sent for OTP and on completion only.`);

            // CRITICAL - Trigger the actual asynchronous payout process.
            log.info(`Triggering asynchronous payout process for transaction ${updatedTransaction.transactionId}.`);

            // Extract required details for payout service from transaction metadata
            const withdrawalAccountInfo = updatedTransaction.metadata?.accountInfo as { fullMomoNumber: string; momoOperator: string; countryCode: string; };
            if (!withdrawalAccountInfo || !withdrawalAccountInfo.fullMomoNumber || !withdrawalAccountInfo.momoOperator || !withdrawalAccountInfo.countryCode) {
                log.error(`Transaction ${updatedTransaction.transactionId} missing complete account info in metadata for payout.`);
                await transactionRepository.update(updatedTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(updatedTransaction.metadata || {}),
                        failureReason: 'Missing or incomplete account details for external payout.',
                        statusDetails: 'Payout could not be initiated due to incomplete MoMo info in transaction record.'
                    }
                });
                throw new AppError('Incomplete Mobile Money details in transaction record. Cannot proceed with payout.', 500);
            }

            const dialingPrefix = countryCodeToDialingPrefix[withdrawalAccountInfo.countryCode];
            if (!dialingPrefix) {
                log.error(`Could not derive dialing prefix for country code ${withdrawalAccountInfo.countryCode} (from transaction metadata) for transaction ${updatedTransaction.transactionId}.`);
                await transactionRepository.update(updatedTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(updatedTransaction.metadata || {}),
                        failureReason: 'Invalid country dialing prefix configuration derived from transaction record. Cannot proceed with payout.',
                        statusDetails: 'Payout could not be initiated due to invalid country configuration.'
                    }
                });
                throw new AppError('Invalid country configuration for Mobile Money payout. Cannot proceed.', 500);
            }

            // Format phone number: remove prefix if already present and any non-digits
            const nationalPhoneNumber = withdrawalAccountInfo.fullMomoNumber.replace(/\D/g, '').startsWith(dialingPrefix)
                ? withdrawalAccountInfo.fullMomoNumber.replace(/\D/g, '').substring(dialingPrefix.length)
                : withdrawalAccountInfo.fullMomoNumber.replace(/\D/g, '');

            let payoutPromise: Promise<CinetPayPayoutResult | FeexPayPayoutResult | any>;

            if (selectedPayoutService === 'CinetPay') {
                const cinetpayPaymentMethod = momoOperatorToCinetpayPaymentMethod[withdrawalAccountInfo.momoOperator];
                payoutPromise = cinetpayPayoutService.initiatePayout({
                    userId: updatedTransaction.userId.toString(),
                    amount: netAmountForPayout,
                    phoneNumber: nationalPhoneNumber,
                    countryCode: withdrawalAccountInfo.countryCode,
                    recipientName: userName || 'SBC User',
                    recipientEmail: userEmail || `${updatedTransaction.userId}@sbc.com`,
                    paymentMethod: cinetpayPaymentMethod,
                    description: `User Withdrawal for Transaction ${updatedTransaction.transactionId}`,
                    client_transaction_id: updatedTransaction.transactionId,
                    notifyUrl: `${config.selfBaseUrl}/api/payouts/webhooks/cinetpay`
                });
            } else if (selectedPayoutService === 'FeexPay') {
                payoutPromise = feexPayPayoutService.initiatePayout({
                    userId: updatedTransaction.userId.toString(),
                    amount: netAmountForPayout,
                    phoneNumber: nationalPhoneNumber,
                    countryCode: withdrawalAccountInfo.countryCode,
                    momoOperator: withdrawalAccountInfo.momoOperator,
                    recipientName: userName || 'SBC User',
                    recipientEmail: userEmail || `${updatedTransaction.userId}@sbc.com`,
                    description: `User Withdrawal for Transaction ${updatedTransaction.transactionId}`,
                    client_transaction_id: updatedTransaction.transactionId,
                    notifyUrl: `${config.selfBaseUrl}/api/payouts/webhooks/feexpay`
                });
            } else if (selectedPayoutService === 'MoneyFusion') {
                const withdrawMode = moneyFusionService.getWithdrawMode(
                    withdrawalAccountInfo.countryCode,
                    withdrawalAccountInfo.momoOperator
                );
                if (!withdrawMode) {
                    throw new AppError(`Withdrawal not supported for operator: ${withdrawalAccountInfo.momoOperator}`, 400);
                }
                const fullPhone = dialingPrefix + nationalPhoneNumber;
                payoutPromise = moneyFusionService.initiatePayout({
                    countryCode: withdrawalAccountInfo.countryCode,
                    phone: fullPhone,
                    amount: netAmountForPayout,
                    withdrawMode,
                    webhookUrl: `${config.selfBaseUrl}/api/payments/webhooks/moneyfusion/payout`
                });
            } else {
                log.error(`Unknown payout service selected for transaction ${updatedTransaction.transactionId}: ${selectedPayoutService}`);
                throw new AppError('Unknown payout service configured. Cannot proceed.', 500);
            }


            payoutPromise.then(payoutRes => {
                let providerTxId: string | undefined;
                let finalProviderName: string | undefined;
                let payoutMessage: string | undefined;

                if (selectedPayoutService === 'CinetPay') {
                    const cinetpayRes = payoutRes as CinetPayPayoutResult;
                    providerTxId = cinetpayRes.cinetpayTransactionId;
                    finalProviderName = 'CinetPay';
                    payoutMessage = cinetpayRes.message;
                } else if (selectedPayoutService === 'FeexPay') {
                    const feexpayRes = payoutRes as FeexPayPayoutResult;
                    providerTxId = feexpayRes.feexpayReference;
                    finalProviderName = 'FeexPay';
                    payoutMessage = feexpayRes.message;
                } else if (selectedPayoutService === 'MoneyFusion') {
                    providerTxId = payoutRes.tokenPay;
                    finalProviderName = 'MoneyFusion';
                    payoutMessage = payoutRes.message;
                }

                if (payoutRes.success) {
                    log.info(`${finalProviderName} payout initiated for transaction ${updatedTransaction.transactionId}. Provider Tx ID: ${providerTxId}`);
                    transactionRepository.update(updatedTransaction._id, {
                        externalTransactionId: providerTxId,
                        serviceProvider: finalProviderName,
                        status: TransactionStatus.PROCESSING,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            payoutInitiationStatus: payoutRes.status,
                            payoutMessage: payoutMessage,
                            providerSpecificId: (payoutRes as any).lot // Store CinetPay specific lot ID if available, or client_transaction_id
                        }
                    }).catch(err => log.error(`Failed to update transaction ${updatedTransaction.transactionId} with ${finalProviderName} payout details:`, err));
                } else {
                    log.error(`${finalProviderName} payout initiation failed for transaction ${updatedTransaction.transactionId}: ${payoutMessage}`);
                    transactionRepository.update(updatedTransaction._id, {
                        status: TransactionStatus.FAILED,
                        metadata: {
                            ...(updatedTransaction.metadata || {}),
                            failureReason: `External payout initiation failed: ${payoutMessage}`,
                            payoutError: payoutMessage
                        }
                    }).catch(err => log.error(`Failed to update transaction ${updatedTransaction.transactionId} status to FAILED after payout failure:`, err));
                    if (userEmail) {
                        notificationService.sendTransactionFailureEmail({
                            email: userEmail,
                            name: userName || 'Customer',
                            transactionType: 'withdrawal',
                            transactionId: updatedTransaction.transactionId,
                            amount: netAmountForPayout,
                            currency: targetPayoutCurrency,
                            date: new Date().toISOString(),
                            reason: payoutMessage
                        }).catch(err => log.error(`Failed to send failure notification for transaction ${updatedTransaction.transactionId}:`, err));
                    }
                }
            }).catch(err => {
                log.error(`Unhandled error during payout initiation for transaction ${updatedTransaction.transactionId}:`, err);
                transactionRepository.update(updatedTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(updatedTransaction.metadata || {}),
                        failureReason: `Internal payout system error during initiation: ${err.message}`
                    }
                }).catch(err => log.error(`Failed to update transaction ${updatedTransaction.transactionId} status to FAILED after system error:`, err));
                if (userEmail) {
                    notificationService.sendTransactionFailureEmail({
                        email: userEmail,
                        name: userName || 'Customer',
                        transactionId: updatedTransaction.transactionId,
                        transactionType: 'withdrawal',
                        amount: netAmountForPayout,
                        currency: targetPayoutCurrency,
                        date: new Date().toISOString(),
                        reason: `System error during payout initiation: ${err.message}`
                    }).catch(err => log.error(`Failed to send failure notification for transaction ${updatedTransaction.transactionId}:`, err));
                }
            });

    END OF REMOVED OLD AUTO-PROCESSING LOGIC */

    /**
     * Process a payment between users
     */
    async processPayment(
        fromUserId: string | Types.ObjectId,
        toUserId: string | Types.ObjectId,
        amount: number,
        currency: Currency,
        description: string,
        metadata?: Record<string, any>,
        ipAddress?: string,
        deviceInfo?: string
    ) {
        try {
            log.info(`Processing payment of ${amount} ${currency} from user ${fromUserId} to ${toUserId}`);

            // A transfer to another account is a withdrawal by another name.
            // spendBalance takes `amount` from the XAF balance, whatever `currency` says.
            await this.assertWithdrawalsNotLocked(fromUserId, 'member', { amount, currency: String(currency), netXaf: amount });

            // Take the money first, in one conditional write (balance - debt -
            // reserved must cover it): a check-then-debit let two transfers, or a
            // transfer and a withdrawal in flight, spend the same money.
            const transferRef = `member-transfer:${new Types.ObjectId().toHexString()}`;
            if (!(await userServiceClient.spendBalance(fromUserId.toString(), amount, { reference: transferRef, source: 'member-transfer' }))) {
                throw new AppError('Insufficient balance', 400); // Use AppError
            }
            // 'before': the recipient was not credited (definitely) → the sender may be refunded.
            // 'unknown': the credit may have landed → never refund (that could create money).
            let creditPhase: 'before' | 'unknown' | 'done' = 'before';
            try {

            // Fetch sender details for notification
            let senderEmail: string | undefined;
            let senderName: string | undefined;
            try {
                const senderDetails = await userServiceClient.getUserDetails(fromUserId.toString());
                senderEmail = senderDetails?.email;
                senderName = senderDetails?.name;
            } catch (error: any) {
                log.warn(`Could not fetch sender details for ${fromUserId} for payment notification: ${error.message}`);
            }

            // Create outgoing transaction for sender
            const senderTransaction = await transactionRepository.create({
                userId: fromUserId,
                type: TransactionType.PAYMENT,
                amount: -amount,
                currency,
                description: `Payment to user: ${description}`,
                metadata: {
                    ...metadata,
                    recipientId: toUserId
                },
                ipAddress,
                deviceInfo
            });

            // Fetch recipient details for notification
            let recipientEmail: string | undefined;
            let recipientName: string | undefined;
            try {
                const recipientDetails = await userServiceClient.getUserDetails(toUserId.toString());
                recipientEmail = recipientDetails?.email;
                recipientName = recipientDetails?.name;
            } catch (error: any) {
                log.warn(`Could not fetch recipient details for ${toUserId} for payment notification: ${error.message}`);
            }

            // Create incoming transaction for recipient
            const recipientTransaction = await transactionRepository.create({
                userId: toUserId,
                type: TransactionType.PAYMENT,
                amount,
                currency,
                description: `Payment from user: ${description}`,
                metadata: {
                    ...metadata,
                    senderId: fromUserId
                },
                relatedTransactions: [senderTransaction._id]
            });

            // Update related transactions for sender
            await transactionRepository.update(senderTransaction._id, {
                relatedTransactions: [recipientTransaction._id]
            });

            // Update both transactions to completed
            await transactionRepository.updateStatus(senderTransaction.transactionId, TransactionStatus.COMPLETED);
            await transactionRepository.updateStatus(recipientTransaction.transactionId, TransactionStatus.COMPLETED);

            // The sender was debited above; credit the recipient under a fixed reference,
            // retried on unclear errors (idempotent), refunded only on a definite refusal.
            creditPhase = 'unknown';
            const credit = await this.creditWithRetry(toUserId.toString(), amount, `${transferRef}:in`, 'member-transfer');
            if (credit === 'refused') {
                creditPhase = 'before';
                throw new AppError('Le destinataire ne peut pas recevoir ce transfert.', 400);
            }
            if (credit === 'unknown') {
                void openSupportCase({
                    type: 'ledger_mismatch', dedupKey: `transfer:${transferRef}`, severity: 'critical',
                    subject: { userId: fromUserId.toString() },
                    summary: `Transfert entre membres : expéditeur débité, crédit du destinataire non confirmé (${amount} ${currency}). Ne pas rembourser sans vérifier le registre (${transferRef}:in).`,
                    details: { transferRef, toUserId: toUserId.toString(), amount },
                });
                throw new AppError('Transfert en cours de vérification. Ne le refaites pas : le support vous recontactera.', 502);
            }
            creditPhase = 'done';

            // Send notifications to both users
            if (senderEmail) {
                await notificationService.sendTransactionSuccessEmail({
                    email: senderEmail,
                    name: senderName || 'Customer',
                    transactionType: 'payment_sent', // Specific type for sender
                    transactionId: senderTransaction.transactionId,
                    amount,
                    currency,
                    date: senderTransaction.createdAt.toISOString()
                });
            } else {
                log.warn(`Skipping sender notification for payment ${senderTransaction.transactionId} as email was not available.`);
            }

            if (recipientEmail) {
                await notificationService.sendTransactionSuccessEmail({
                    email: recipientEmail,
                    name: recipientName || 'Customer',
                    transactionType: 'payment_received', // Specific type for recipient
                    transactionId: recipientTransaction.transactionId,
                    amount,
                    currency,
                    date: recipientTransaction.createdAt.toISOString()
                });
            } else {
                log.warn(`Skipping recipient notification for payment ${recipientTransaction.transactionId} as email was not available.`);
            }


            return {
                senderTransaction,
                recipientTransaction
            };
            } catch (afterDebitError: any) {
                if (creditPhase === 'done') {
                    // Money moved both ways; only a side effect (notification) failed.
                    log.error(`Member transfer ${transferRef} completed; a later step failed: ${afterDebitError.message}`);
                    throw afterDebitError;
                }
                if (creditPhase === 'unknown') throw afterDebitError; // case opened, never refund on doubt
                log.error(`Member transfer ${transferRef} failed after debiting ${fromUserId} (recipient not credited): ${afterDebitError.message}. Putting the money back.`);
                await userServiceClient.updateUserBalance(fromUserId.toString(), amount, { reference: `${transferRef}:undo`, source: 'member-transfer-undo' })
                    .catch((e: any) => log.error(`CRITICAL: member transfer ${transferRef} debited ${amount} from ${fromUserId} and could not be put back: ${e.message}`));
                throw afterDebitError;
            }
        } catch (error: any) {
            log.error(`Error processing payment: ${error.message}`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to process payment: ${error.message}`, 500);
        }
    }

    /**
     * Get transaction history for a user
     */
    async getTransactionHistory(
        userId: string | Types.ObjectId,
        options: {
            type?: TransactionType;
            status?: TransactionStatus;
            startDate?: Date;
            endDate?: Date;
            limit?: number;
            page?: number;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
            excludeTypes?: TransactionType[];
        } = {}
    ) {
        try {
            return await transactionRepository.findByUserId(userId, options);
        } catch (error) {
            log.error(`Error getting transaction history: ${error}`);
            throw error;
        }
    }

    /**
     * Get activation balance transaction history for a user
     * Only returns activation-related transactions (transfer in/out, sponsor activation)
     */
    async getActivationTransactionHistory(
        userId: string | Types.ObjectId,
        options: {
            limit?: number;
            page?: number;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
            includeOnlyTypes?: TransactionType[];
        } = {}
    ) {
        try {
            return await transactionRepository.findByUserIdWithTypes(userId, options);
        } catch (error) {
            log.error(`Error getting activation transaction history: ${error}`);
            throw error;
        }
    }

    /**
     * Get transaction statistics for a user
     */
    async getTransactionStats(userId: string | Types.ObjectId) {
        try {
            return await transactionRepository.getTransactionStats(userId);
        } catch (error) {
            log.error(`Error getting transaction stats: ${error}`);
            throw error;
        }
    }

    /**
     * Get a specific transaction by ID
     */
    async getTransaction(transactionId: string) {
        try {
            return await transactionRepository.findByTransactionId(transactionId);
        } catch (error) {
            log.error(`Error getting transaction: ${error}`);
            throw error;
        }
    }

    /**
     * Calculate withdrawal fee.
     * The fee is calculated as a percentage of the NET amount in the specified currency.
     * Note: This fee is calculated in the currency *of the transaction record*, which is XAF.
     */
    private calculateWithdrawalFee(netAmount: number, currency: Currency, method: string): number {
        // Assume fee calculation is always on XAF amount for now,
        // and that conversion to XAF already happened before this call.
        // If different fee structures exist per currency, this would need to change.
        if (currency !== Currency.XAF) {
            log.warn(`calculateWithdrawalFee called with non-XAF currency (${currency}). Assuming amount is equivalent XAF for fee calculation.`);
            // Potentially throw an error or handle conversion if this function is meant for diverse currencies.
        }

        const feePercentage = 0.025; // 2.5%
        const fee = netAmount * feePercentage;
        return parseFloat(fee.toFixed(2));
    }

    /**
     * Send OTP for withdrawal verification.
     * Now directly updates the Transaction record with OTP details.
     */
    private async sendWithdrawalOTP(transactionId: string): Promise<{ verificationCode: string; verificationExpiry: Date }> {
        log.info(`Generating and sending OTP for withdrawal transaction: ${transactionId}`);
        const transaction = await transactionRepository.findByTransactionId(transactionId, { select: '+verificationCode +verificationExpiry' });

        if (!transaction) {
            log.error(`Transaction ${transactionId} not found for OTP generation.`);
            throw new AppError('Transaction not found.', 404);
        }

        if (config.memberAuthenticatorRequired) {
            // Confirmed with the authenticator app: no code is sent. The stored code is
            // random and never shown (the expiry still bounds the pending request).
            const placeholder = crypto.randomBytes(16).toString('hex');
            const expiry = new Date(Date.now() + 10 * 60 * 1000);
            await transactionRepository.update(transaction._id, { verificationCode: placeholder, verificationExpiry: expiry });
            log.info(`Withdrawal ${transactionId} awaits the member's authenticator code (until ${expiry.toISOString()}).`);
            return { verificationCode: placeholder, verificationExpiry: expiry };
        }

        // Generate OTP
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString(); // 6-digit OTP
        const otpExpiry = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes from now

        // Update transaction with OTP details
        await transactionRepository.update(transaction._id, {
            verificationCode: otpCode,
            verificationExpiry: otpExpiry
        });

        // Fetch user details for notification (including notification preference)
        let userEmail: string | undefined;
        let userPhoneNumber: string | undefined;
        let userName: string | undefined;
        let userLanguage: string | undefined;
        let notificationPreference: 'email' | 'whatsapp' = 'email'; // Default to email

        try {
            const userDetails = await userServiceClient.getUserDetails(transaction.userId.toString());
            if (!userDetails) {
                log.warn(`Could not find user details for user ${transaction.userId} for OTP notification.`);
            } else {
                userEmail = userDetails.email;
                userPhoneNumber = userDetails.phoneNumber?.toString();
                userName = userDetails.name;
                notificationPreference = userDetails.notificationPreference || 'email';
                userLanguage = userDetails.language?.[0] || 'fr';
                log.info(`User ${transaction.userId} notification preference: ${notificationPreference}`);
            }
        } catch (userError: any) {
            log.error(`Failed to fetch user details for ${transaction.userId} during OTP generation for notification: ${userError.message}`);
            log.warn(`Continuing OTP generation for ${transaction.userId} despite failing to fetch user details.`);
        }

        // Get net amount for notification from metadata
        const netAmountForNotification = transaction.metadata?.netAmountRequested;
        const targetPayoutCurrency = transaction.metadata?.payoutCurrency;

        // Send notification with OTP using user's preferred channel
        if (netAmountForNotification !== undefined && targetPayoutCurrency !== undefined) {
            let recipient: string | undefined;
            let channel: DeliveryChannel;

            // Determine recipient and channel based on user preference
            // WhatsApp OTP is off unless WHATSAPP_OTP_ENABLED=true: Meta rejected the
            // OTP templates on 2026-10-12, so a WhatsApp code never arrives.
            const whatsappOtpOn = process.env.WHATSAPP_OTP_ENABLED === 'true';
            if (notificationPreference === 'whatsapp' && userPhoneNumber && (whatsappOtpOn || !userEmail)) {
                recipient = userPhoneNumber;
                channel = DeliveryChannel.WHATSAPP;
                log.info(`Sending withdrawal OTP via WhatsApp to ${userPhoneNumber} for user ${transaction.userId}`);
            } else if (userEmail) {
                recipient = userEmail;
                channel = DeliveryChannel.EMAIL;
                log.info(`Sending withdrawal OTP via Email to ${userEmail} for user ${transaction.userId}`);
            } else {
                log.warn(`No valid recipient found for user ${transaction.userId}. Email: ${userEmail}, Phone: ${userPhoneNumber}, Preference: ${notificationPreference}`);
                recipient = undefined;
                channel = DeliveryChannel.EMAIL;
            }

            if (recipient) {
                try {
                    await notificationService.sendVerificationOTP({
                        userId: transaction.userId.toString(),
                        recipient,
                        channel,
                        code: otpCode,
                        expireMinutes: 5, // Match the actual OTP expiry time
                        isRegistration: false,
                        userName: userName || 'Customer',
                        purpose: 'withdrawal_verification',
                        description: `Withdrawal verification code for ${netAmountForNotification} ${targetPayoutCurrency} for transaction ${transaction.transactionId}.`,
                        language: userLanguage || 'fr'
                    });
                    log.info(`Withdrawal OTP sent successfully via ${channel} to ${recipient} for transaction ${transactionId}`);
                } catch (notificationError: any) {
                    log.error(`Failed to send withdrawal OTP notification for transaction ${transactionId}: ${notificationError.message}`);
                    // Don't throw error here as OTP generation was successful, just notification failed
                }
            } else {
                log.warn(`Skipping OTP notification for transaction ${transactionId} as no valid recipient was found.`);
            }
        } else {
            log.warn(`Skipping OTP notification for transaction ${transactionId} as net amount or payout currency was not available.`);
        }

        log.info(`OTP (fp=${createHmac('sha256', process.env.SERVICE_SECRET || 'otp-fingerprint').update(String(otpCode).toLowerCase()).digest('hex').slice(0, 10)}) generated and sent for transaction ${transactionId}. Expires at ${otpExpiry.toISOString()}`);
        return { verificationCode: otpCode, verificationExpiry: otpExpiry };
    }

    /**
     * [NEW] Allows a user to cancel a pending withdrawal request.
     * This applies only to withdrawals in PENDING_OTP_VERIFICATION status.
     * Once verified and balance is debited, cancellation means refund.
     */
    async cancelWithdrawal(userId: string | Types.ObjectId, transactionId: string, isSystemCall: boolean = false): Promise<void> {
        log.info(`Attempting to cancel withdrawal transaction ${transactionId} for user ${userId}. System call: ${isSystemCall}`);

        const transaction = await transactionRepository.findByTransactionId(transactionId);

        if (!transaction) {
            throw new AppError('Withdrawal transaction not found.', 404);
        }

        if (!isSystemCall && transaction.userId.toString() !== userId.toString()) {
            throw new AppError('Access denied: You can only cancel your own withdrawals.', 403);
        }

        if (transaction.type !== TransactionType.WITHDRAWAL) {
            throw new AppError('This transaction is not a withdrawal and cannot be cancelled this way.', 400);
        }

        // Only allow cancellation if in PENDING_OTP_VERIFICATION status
        if (transaction.status !== TransactionStatus.PENDING_OTP_VERIFICATION) {
            throw new AppError(`Cannot cancel withdrawal with status '${transaction.status}'. Only withdrawals with status '${TransactionStatus.PENDING_OTP_VERIFICATION}' can be cancelled.`, 400);
        }

        // One conditional write; the reservation is released only by the call that cancelled.
        const cancelled = await endWithdrawal(transactionId, {
            from: [TransactionStatus.PENDING_OTP_VERIFICATION],
            to: TransactionStatus.CANCELLED,
            set: { 'metadata.cancellationReason': isSystemCall ? 'OTP verification window expired' : 'User cancelled OTP verification' },
            unset: { verificationCode: '', verificationExpiry: '' },
            reason: isSystemCall ? 'otp_window_expired' : 'cancelled_by_member',
        });
        if (!cancelled) {
            throw new AppError('Withdrawal cannot be cancelled: its status changed in the meantime.', 409);
        }
        log.info(`Withdrawal transaction ${transactionId} for user ${userId} successfully cancelled (OTP stage); reservation released.`);
    }

    /**
     * Create initial payment intent based on generic input.
     * FOR TESTING: Immediately marks the intent as SUCCEEDED.
     */
    public async createPaymentIntent(data: GenericPaymentIntentInput, opts: { reuseAndLimit?: boolean } = {}): Promise<IPaymentIntent> {

        // Validate required fields
        if (!data.userId || !data.amount || !data.currency || !data.paymentType) {
            log.error('Missing required fields for createPaymentIntent', data);
            throw new Error('Missing required fields (userId, amount, currency, paymentType) to create payment intent.');
        }
        if (data.amount <= 0) {
            log.error('Invalid amount for createPaymentIntent', {
                amount: data.amount,
                userId: data.userId,
                currency: data.currency,
                paymentType: data.paymentType
            });
            throw new Error('Payment amount must be positive.');
        }

        // Additional validation for extremely small amounts that might round to 0
        if (data.amount < 0.01) {
            log.error('Payment amount too small', {
                amount: data.amount,
                userId: data.userId,
                currency: data.currency,
                paymentType: data.paymentType
            });
            throw new Error('Payment amount must be at least 0.01.');
        }

        // Security plan Phase 10: a member who taps "Payer" again gets the same open
        // payment back instead of a new one (60% of payments were never continued),
        // and cannot open more than MAX_NEW_INTENTS in INTENT_WINDOW_MS. Admin tools skip both.
        const funnelKey = intentFunnelKey(data);
        if (opts.reuseAndLimit !== false) {
            const since = new Date(Date.now() - INTENT_REUSE_MS);
            const open = await PaymentIntentModel.findOne({
                userId: data.userId, status: PaymentStatus.PENDING_USER_INPUT, gateway: PaymentGateway.NONE,
                'metadata.funnelKey': funnelKey, createdAt: { $gte: since },
            }).sort({ createdAt: -1 });
            if (open) {
                log.info(`Reusing open PaymentIntent ${open.sessionId} for user ${data.userId} (same payment, not continued yet).`);
                await PaymentIntentModel.updateOne({ _id: open._id }, { $inc: { 'metadata.reuseCount': 1 } });
                return open;
            }
            const recent = await PaymentIntentModel.countDocuments({ userId: data.userId, createdAt: { $gte: new Date(Date.now() - INTENT_WINDOW_MS) } });
            if (recent >= MAX_NEW_INTENTS) {
                log.warn(`Payment intent refused for user ${data.userId}: ${recent} created in the last ${INTENT_WINDOW_MS / 60000} min.`);
                throw new AppError('Trop de tentatives de paiement. Patientez quelques minutes, puis réessayez.', 429);
            }
        }

        // Create the initial intent
        let paymentIntent = await paymentIntentRepository.create({
            userId: data.userId,
            amount: data.amount,
            currency: data.currency,
            paymentType: data.paymentType,
            // Store provided metadata (+ the key used to reuse it). `clientSource` (web/app/api) is where the
            // member asked from (X-SBC-Client, passed by the creating service): reporting only, never a key.
            metadata: { ...(data.metadata || {}), funnelKey, clientSource: clientSourceOf(data.metadata?.clientSource) },
            status: PaymentStatus.PENDING_USER_INPUT, // Start as pending
            gateway: PaymentGateway.NONE // Initially no gateway
        });
        log.info(`Created initial PaymentIntent ${paymentIntent.sessionId} for user ${data.userId}, type: ${data.paymentType}`);

        // // --- TESTING ONLY: Immediately mark as succeeded --- 
        // log.warn(`TESTING MODE: Immediately marking PaymentIntent ${paymentIntent.sessionId} as SUCCEEDED.`);
        // const updatedIntent = await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
        //     status: PaymentStatus.SUCCEEDED,
        //     gateway: PaymentGateway.TESTING, // Mark gateway as TESTING
        //     gatewayPaymentId: `test_${paymentIntent.sessionId}`, // Add a test gateway ID
        //     paidAmount: paymentIntent.amount, // Assume paid amount is the original amount
        //     paidCurrency: paymentIntent.currency // Assume paid currency is the original currency
        // });

        // if (!updatedIntent) {
        //     log.error(`TESTING MODE: Failed to update intent ${paymentIntent.sessionId} to SUCCEEDED. Aborting completion.`);
        //     // Throw an error because we couldn't complete the test flow
        //     throw new Error(`TESTING MODE Error: Failed to update intent ${paymentIntent.sessionId} to SUCCEEDED.`);
        // } else {
        //     log.info(`PaymentIntent ${paymentIntent.sessionId} status updated to SUCCEEDED.`);
        //     // Trigger completion logic (which now only notifies originating service)
        //     // Run this asynchronously but don't wait for it to finish before returning
        //     this.handlePaymentCompletion(updatedIntent).catch(err => {
        //         log.error(`TESTING MODE: Error in background handlePaymentCompletion for ${updatedIntent.sessionId}:`, err);
        //     });
        //     paymentIntent = updatedIntent; // Use the updated intent for the response
        // }
        // // --- END TESTING ONLY ---

        // Fetch the latest state just in case, though updatedIntent should be correct
        const finalIntentState = await paymentIntentRepository.findBySessionId(paymentIntent.sessionId);
        return finalIntentState || paymentIntent; // Return latest state
    }

    /**
     * Get payment intent details by sessionId
     */
    public async getPaymentIntentDetails(sessionId: string): Promise<IPaymentIntent | null> {
        const paymentIntent = await paymentIntentRepository.findBySessionId(sessionId);

        if (!paymentIntent) {
            log.warn(`Payment intent not found for sessionId: ${sessionId}`);
            return null;
        }
        return paymentIntent;
    }

    /**
     * Delegates to the central currencyService (see services/currency.service.ts).
     * Kept here as a thin wrapper so the many existing callers don't have to migrate
     * all at once; new code paths should import currencyService directly. The
     * service handles CFA-franc 1:1 pegging, in-memory rate caching, and the
     * primary+fallback fetch against @fawazahmed0/currency-api.
     */
    private async convertCurrency(amount: number, fromCurrency: string, toCurrency: string): Promise<number> {
        return currencyService.convert(amount, fromCurrency, toCurrency);
    }

    /**
     * Handle Feexpay webhook notification
     */
    public async handleFeexpayWebhook(payload: any): Promise<void> {
        const { reference, status, callback_info } = payload;
        const { sessionId } = callback_info || {};

        if (!reference && !sessionId) {
            log.warn('Received Feexpay webhook with missing reference and no sessionId in callback_info. Ignoring webhook.', payload);
            throw new Error('Webhook payload missing required reference field');
        }

        // Resolve to a reference we can query FeexPay's status API with. If webhook
        // only sent sessionId, look up the intent to recover the reference.
        let feexpayReference: string | undefined = reference;
        if (!feexpayReference && sessionId) {
            const bySession = await paymentIntentRepository.findBySessionId(sessionId);
            if (!bySession) {
                log.error(`Feexpay webhook: no intent for sessionId ${sessionId}`);
                throw new Error('Payment intent not found for Feexpay webhook');
            }
            feexpayReference = bySession.gatewayPaymentId;
            if (!feexpayReference) {
                log.error(`Feexpay webhook: intent ${sessionId} has no gatewayPaymentId — cannot verify with FeexPay`);
                throw new Error('PaymentIntent missing gatewayPaymentId');
            }
        }

        log.info(`Feexpay webhook: verifying reference=${feexpayReference} (payload status=${status}) via FeexPay status API before applying.`);

        // Verify via FeexPay's status API. Since v2 payin webhooks no longer carry
        // an Authorization header (FeexPay support confirmed 2026-07-06), the
        // controller now accepts them unauthenticated. The verification here is
        // what prevents a spoofed webhook from crediting a user: we don't trust
        // the incoming payload's `status` field, we ask FeexPay directly.
        //
        // checkFeexpayTransactionStatus is idempotent, handles the intent lookup,
        // applies the correct final status, and triggers handlePaymentCompletion
        // when appropriate. So the whole thing collapses to this single call.
        await this.checkFeexpayTransactionStatus(feexpayReference as string);
    }

    /**
     * Handle CinetPay webhook notification
     */
    public async handleCinetPayWebhook(payload: any): Promise<void> {
        // New CinetPay API webhook payload:
        // { notify_token, merchant_transaction_id, transaction_id, user: { name, email, phone_number } }
        const { notify_token, merchant_transaction_id, transaction_id } = payload;

        if (!merchant_transaction_id && !transaction_id) {
            log.warn('Received CinetPay webhook with missing transaction IDs', payload);
            throw new Error('Webhook payload missing required fields');
        }

        const lookupId = merchant_transaction_id || transaction_id;
        log.info(`CinetPay payment webhook received: merchant_tx=${merchant_transaction_id}, cinetpay_tx=${transaction_id}`);

        // Find payment intent by merchant_transaction_id (which is our sessionId or TEST_sessionId)
        let sessionId = merchant_transaction_id;
        // Strip TEST- prefix if present (dev mode)
        if (sessionId && sessionId.startsWith('TEST-')) {
            sessionId = sessionId.substring(5);
        }

        const paymentIntent = await paymentIntentRepository.findBySessionId(sessionId);

        if (!paymentIntent) {
            log.error(`Payment intent not found for CinetPay webhook: ${lookupId}`);
            throw new Error('Payment intent not found for webhook');
        }

        // Verify notify_token matches what we stored during init
        if (notify_token && paymentIntent.metadata?.cinetpayNotifyToken) {
            if (notify_token !== paymentIntent.metadata.cinetpayNotifyToken) {
                log.error(`CinetPay notify_token mismatch for ${lookupId}`);
                throw new Error('Notify token mismatch');
            }
        }

        if (paymentIntent.status === PaymentStatus.SUCCEEDED) {
            log.warn(`Webhook received for already succeeded payment intent: ${lookupId}`);
            return;
        }

        // New API: webhook just notifies us, we must check the payment status API for the actual status
        const paymentToken = paymentIntent.gatewayPaymentId || transaction_id;
        if (!paymentToken) {
            log.error(`No payment token available to check status for ${lookupId}`);
            throw new Error('Cannot verify payment status: no payment token');
        }

        // Determine country to authenticate
        const countryCode = paymentIntent.countryCode;
        if (!countryCode) {
            log.error(`Payment intent ${lookupId} has no country code`);
            throw new Error('Payment intent missing country code');
        }
        const countryCreds = config.cinetpay.countries[countryCode];
        if (!countryCreds) {
            log.error(`No CinetPay credentials for country ${countryCode} to verify payment ${lookupId}`);
            throw new Error(`No credentials for country ${countryCode}`);
        }

        // Cached per-country token, shared with payouts and checkout. Logging in
        // afresh on every notification is what got us rate-limited once the
        // reconciler began replaying a backlog through this handler.
        const accessToken = await cinetpayPayoutService.getAccessToken(countryCode);

        // Check payment status via API
        const statusResponse = await axios.get(
            `${config.cinetpay.baseUrl}/v1/payment/${paymentToken}`,
            { headers: { 'Authorization': `Bearer ${accessToken}` }, httpsAgent: ipv4Agent }
        );

        log.info(`CinetPay payment status for ${lookupId}: code=${statusResponse.data.code}, status=${statusResponse.data.status}`);

        // Map status code to PaymentStatus
        let newStatus: PaymentStatus = paymentIntent.status;
        const statusCode = statusResponse.data.code;
        if (statusCode === 100 || statusResponse.data.status === 'SUCCESS') {
            newStatus = PaymentStatus.SUCCEEDED;
        } else if (statusCode === 2010 || statusResponse.data.status === 'FAILED') {
            newStatus = PaymentStatus.FAILED;
        } else if (statusCode === 2003 || statusResponse.data.status === 'EXPIRED') {
            newStatus = PaymentStatus.FAILED;
        } else if (statusCode === 2001 || statusCode === 2002) {
            newStatus = PaymentStatus.PROCESSING;
        }

        let updatedIntent: IPaymentIntent | null = paymentIntent;
        if (newStatus !== paymentIntent.status) {
            updatedIntent = await paymentIntentRepository.addWebhookEvent(sessionId, newStatus, { ...payload, verifiedStatus: statusResponse.data });
            log.info(`PaymentIntent ${sessionId} status updated to ${newStatus} via CinetPay webhook.`);
            if (!updatedIntent) {
                log.error(`Failed to update PaymentIntent ${sessionId} after CinetPay webhook event.`);
                return;
            }
        }

        if (updatedIntent && (updatedIntent.status === PaymentStatus.SUCCEEDED || updatedIntent.status === PaymentStatus.FAILED)) {
            await this.handlePaymentCompletion(updatedIntent);
        }
    }

    /**
     * Handle NOWPayments webhook for crypto payment updates
     */
    public async handleNowPaymentsWebhook(payload: any, signature?: string): Promise<void> {
        try {
            // Verify webhook signature if provided
            if (signature && config.nowpayments.ipnSecret) {
                const isValid = nowPaymentsService.verifyWebhookSignature(
                    JSON.stringify(payload),
                    signature
                );
                if (!isValid) {
                    log.error('NOWPayments webhook signature verification failed');
                    throw new Error('Invalid webhook signature');
                }
            }

            const { payment_id, order_id, payment_status, actually_paid, pay_currency, outcome_amount, outcome_currency } = payload;

            if (!payment_id || !order_id || !payment_status) {
                log.warn('Received NOWPayments webhook with missing required fields', payload);
                throw new Error('Webhook payload missing required fields');
            }

            log.info(`Processing NOWPayments webhook for order: ${order_id}, payment: ${payment_id}, status: ${payment_status}`);

            // Find payment intent by sessionId (which we used as order_id)
            const paymentIntent = await paymentIntentRepository.findBySessionId(order_id);

            if (!paymentIntent) {
                log.error(`Payment intent not found for NOWPayments webhook: ${order_id}`);
                throw new Error('Payment intent not found for webhook');
            }

            // Verify gateway and payment ID match
            if (paymentIntent.gateway !== PaymentGateway.NOWPAYMENTS) {
                log.error(`Payment intent ${order_id} is not a NOWPayments payment`);
                throw new Error('Payment intent is not a NOWPayments payment');
            }

            if (String(payment_id) !== String(paymentIntent.gatewayPaymentId)) {
                log.error(`NOWPayments payment ID mismatch for ${order_id}. Expected: ${paymentIntent.gatewayPaymentId}, Received: ${payment_id}`);
                throw new Error('Payment ID mismatch');
            }

            // Skip if already in final state
            if (paymentIntent.status === PaymentStatus.SUCCEEDED || paymentIntent.status === PaymentStatus.FAILED) {
                log.warn(`Webhook received for already processed payment intent: ${order_id}, Status: ${paymentIntent.status}`);
                return;
            }

            // Map NOWPayments status to internal status
            const newStatus = nowPaymentsService.mapStatusToInternal(payment_status);

            // Log payment details for tracking
            if (actually_paid && pay_currency) {
                log.info(`NOWPayments payment details for ${order_id}:`);
                log.info(`Amount Paid: ${actually_paid} ${pay_currency}`);
                if (outcome_amount && outcome_currency) {
                    log.info(`Outcome Amount: ${outcome_amount} ${outcome_currency}`);
                }
            }

            // Update payment intent status if changed
            let updatedIntent: IPaymentIntent | null = paymentIntent;
            if (newStatus !== paymentIntent.status) {
                const updateData: any = {
                    status: newStatus
                };

                // Update crypto-specific fields from webhook
                if (actually_paid) {
                    updateData.paidAmount = actually_paid;
                }
                if (pay_currency) {
                    updateData.paidCurrency = pay_currency;
                }

                updatedIntent = await paymentIntentRepository.addWebhookEvent(order_id, newStatus, payload);

                if (updatedIntent) {
                    // Update additional fields if available
                    await paymentIntentRepository.updateBySessionId(order_id, updateData);
                }

                log.info(`PaymentIntent ${order_id} status updated to ${newStatus} via NOWPayments webhook.`);

                if (!updatedIntent) {
                    log.error(`Failed to update PaymentIntent ${order_id} after NOWPayments webhook event.`);
                    return;
                }
            }

            // Handle payment completion for final states
            if (updatedIntent && (updatedIntent.status === PaymentStatus.SUCCEEDED || updatedIntent.status === PaymentStatus.FAILED || updatedIntent.status === PaymentStatus.CONFIRMED)) {
                await this.handlePaymentCompletion(updatedIntent);
            }

        } catch (error: any) {
            log.error('Error processing NOWPayments webhook:', error);
            throw error;
        }
    }

    /**
     * Create a crypto payout using NOWPayments
     * @deprecated This method creates a second transaction. Use verifyWithdrawal crypto flow instead.
     */
    public async createCryptoPayout(
        userId: string | Types.ObjectId,
        netAmountDesired: number,
        cryptoCurrency: string,
        cryptoAddress: string,
        description: string,
        ipAddress?: string,
        deviceInfo?: string
    ) {
        // Closed 2026-11-20 (Security plan Phase 3): this paid any address sent in the
        // request, with no code, bypassing the saved-wallet lock. No app calls it;
        // crypto withdrawals go through initiateCryptoWithdrawalWithOTP + verifyWithdrawal.
        log.warn(`Refused deprecated crypto payout for user ${userId} (${netAmountDesired} ${cryptoCurrency}).`);
        throw new AppError('Cette demande n’est plus acceptée : faites votre retrait crypto depuis le portefeuille de l’application.', 410);
        // eslint-disable-next-line no-unreachable
        try {
            log.info(`Creating crypto payout for user ${userId}: ${netAmountDesired} ${cryptoCurrency} to ${cryptoAddress}`);

            await this.assertWithdrawalsNotLocked(userId, 'member', { amount: netAmountDesired, currency: String(cryptoCurrency) });

            // Validate withdrawal against user's balance and limits from the user-service
            const limitCheck = await userServiceClient.checkWithdrawalLimits(userId.toString(), netAmountDesired);
            if (!limitCheck.allowed) {
                throw new Error(limitCheck.reason || 'Crypto payout not permitted at this time.');
            }

            // Check if user has sufficient balance for the withdrawal
            const userBalance = await userServiceClient.getBalance(userId.toString());
            if (userBalance < netAmountDesired) {
                throw new Error(`Insufficient balance for withdrawal. Available: ${userBalance}, Required: ${netAmountDesired}`);
            }

            // Create a pending transaction to track this payout
            const transactionInput: CreateTransactionInput = {
                userId,
                type: TransactionType.WITHDRAWAL,
                amount: netAmountDesired,
                currency: cryptoCurrency as Currency,
                status: TransactionStatus.PENDING,
                description: description || `Crypto payout to ${cryptoAddress}`,
                metadata: {
                    reference: `CRYPTO_PAYOUT_${Date.now()}`,
                    cryptoAddress,
                    payoutMethod: 'nowpayments',
                    serviceProvider: 'nowpayments',
                    paymentMethod: `crypto_${cryptoCurrency.toLowerCase()}`
                },
                ipAddress,
                deviceInfo,
            };
            const transaction = await transactionRepository.create(transactionInput);

            // Initiate the payout with NOWPayments
            const payoutRequest = {
                address: cryptoAddress,
                currency: cryptoCurrency,
                amount: netAmountDesired,
                ipnCallbackUrl: `${config.selfBaseUrl}/api/payments/webhooks/nowpayments/payout`,
                feePaidByUser: config.nowpayments.userPaysNetworkFees
            };

            let payoutResponse;
            try {
                payoutResponse = await nowPaymentsService.createPayout(payoutRequest);
            } catch (payoutError: any) {
                log.error(`NOWPayments payout creation failed for transaction ${transaction.transactionId}:`, payoutError);

                // Update transaction status to FAILED
                await transactionRepository.updateById(transaction._id.toString(), {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...transaction.metadata,
                        failureReason: payoutError.message,
                        failedAt: new Date()
                    }
                });

                throw new Error(`Failed to create crypto payout: ${payoutError.message}`);
            }

            // Update transaction with payout details
            await transactionRepository.updateById(transaction._id.toString(), {
                externalTransactionId: payoutResponse.id,
                status: nowPaymentsService.mapPayoutStatusToInternal(payoutResponse.status),
                metadata: {
                    ...transaction.metadata,
                    payoutResponse: payoutResponse,
                    batchWithdrawalId: payoutResponse.batch_withdrawal_id
                }
            });

            // Deduct amount from user balance if payout is initiated successfully
            await userServiceClient.updateUserBalance(userId.toString(), -netAmountDesired);

            log.info(`Crypto payout initiated successfully for user ${userId}, transaction: ${transaction.transactionId}`);

            return {
                success: true,
                transactionId: transaction.transactionId,
                payoutId: payoutResponse.id,
                batchWithdrawalId: payoutResponse.batch_withdrawal_id,
                status: payoutResponse.status,
                amount: netAmountDesired, // Added this line
                message: 'Crypto payout initiated successfully'
            };

        } catch (error: any) {
            log.error(`Error creating crypto payout for user ${userId}:`, error);
            throw new Error(`Failed to create crypto payout: ${error.message}`);
        }
    }

    /**
     * Initiate a crypto withdrawal with OTP verification (unified withdrawal flow).
     * This method creates a transaction in PENDING_OTP_VERIFICATION status and sends an OTP.
     * The actual withdrawal is processed after OTP verification via verifyWithdrawal.
     */
    public async initiateCryptoWithdrawalWithOTP(
        userId: string | Types.ObjectId,
        usdAmount: number,
        ipAddress?: string,
        deviceInfo?: string,
        idempotencyKey?: string,
    ) {
        log.info(`Initiating crypto withdrawal with OTP for user ${userId}: ${usdAmount} USD`);

        const replay = await this.findWithdrawalByIdempotencyKey(userId, idempotencyKey);
        if (replay) return { success: true, ...replay };

        // --- GLOBAL WITHDRAWAL CONTROL CHECK ---
        if (!config.withdrawalsEnabled) {
            log.warn(`Crypto withdrawal initiation blocked for user ${userId}: Global withdrawals are currently disabled.`);
            throw new AppError('Withdrawals are currently unavailable. Please try again later or contact support.', 503);
        }
        // --- End Global Withdrawal Control Check ---

        await this.assertWithdrawalsNotLocked(userId, 'member', { amount: usdAmount, currency: 'USD', netXaf: CurrencyConverter.usdToXafWithdrawal(usdAmount) });
        await this.assertMemberAuthenticator(userId);

        // --- Daily Withdrawal Limit Check ---
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setUTCDate(today.getUTCDate() + 1);

        const dailyWithdrawalsCount = await TransactionModel.countDocuments({
            userId: new Types.ObjectId(userId.toString()),
            type: TransactionType.WITHDRAWAL,
            // pending_admin_approval counts too: it was left out, so approved-later
            // requests did not count towards the limit (support phase 2).
            status: { $in: [TransactionStatus.COMPLETED, TransactionStatus.PENDING, TransactionStatus.PROCESSING, TransactionStatus.PENDING_OTP_VERIFICATION, TransactionStatus.PENDING_ADMIN_APPROVAL] },
            createdAt: { $gte: today, $lt: tomorrow }
        });

        const DAILY_WITHDRAWAL_LIMIT = 3;
        if (dailyWithdrawalsCount >= DAILY_WITHDRAWAL_LIMIT) {
            log.warn(`User ${userId} has reached daily withdrawal limit of ${DAILY_WITHDRAWAL_LIMIT}.`);
            throw new AppError(`Daily withdrawal limit of ${DAILY_WITHDRAWAL_LIMIT} transactions reached. Please try again tomorrow.`, 400);
        }

        // Get user details and crypto wallet information
        const userDetails = await userServiceClient.getUserDetails(userId.toString());
        if (!userDetails) {
            throw new AppError('User not found.', 404);
        }

        // Check if user has crypto wallet configured
        if (!userDetails.cryptoWalletAddress || !userDetails.cryptoWalletCurrency) {
            throw new AppError('Crypto wallet not configured. Please set up your crypto wallet in your profile first.', 400);
        }

        // Check withdrawal limits from user service
        const limitCheck = await userServiceClient.checkWithdrawalLimits(userId.toString(), usdAmount);
        if (!limitCheck.allowed) {
            throw new AppError(limitCheck.reason || 'Crypto withdrawal not permitted at this time.', 400);
        }

        // For crypto withdrawals, check USD balance directly (no conversion needed)
        const cryptoFeeInUSD = usdAmount * 0.025; // 2.5% fee calculated directly on USD amount
        const totalRequiredBalanceInUSD = usdAmount + cryptoFeeInUSD;

        // Check if user has sufficient USD balance for the withdrawal (amount + fees)
        const userUsdBalance = await userServiceClient.getUsdBalance(userId.toString());
        if (userUsdBalance < totalRequiredBalanceInUSD) {
            throw new AppError(`Insufficient USD balance for crypto withdrawal. Available: $${userUsdBalance} USD, Required: $${totalRequiredBalanceInUSD.toFixed(2)} USD (${usdAmount} USD + $${cryptoFeeInUSD.toFixed(2)} USD fees)`, 400);
        }

        // Check if there's already a pending crypto withdrawal
        const existingPendingWithdrawal = await TransactionModel.findOne({
            userId: new Types.ObjectId(userId.toString()),
            type: TransactionType.WITHDRAWAL,
            status: { $in: [TransactionStatus.PENDING_OTP_VERIFICATION, TransactionStatus.PENDING_ADMIN_APPROVAL, TransactionStatus.PENDING, TransactionStatus.PROCESSING] },
            'metadata.payoutMethod': 'nowpayments'
        });

        if (existingPendingWithdrawal) {
            const result = {
                success: true,
                transactionId: existingPendingWithdrawal.transactionId,
                amount: existingPendingWithdrawal.metadata?.usdAmount || existingPendingWithdrawal.amount,
                fee: existingPendingWithdrawal.fee,
                total: (existingPendingWithdrawal.metadata?.usdAmount || existingPendingWithdrawal.amount || 0) + (existingPendingWithdrawal.fee || 0),
                status: existingPendingWithdrawal.status,
                expiresAt: existingPendingWithdrawal.verificationExpiry,
                message: 'You have a pending crypto withdrawal. Please verify it using the OTP sent to your registered contact or cancel it before initiating a new one.'
            };
            return result;
        }

        // Check NOWPayments balance before initiating withdrawal
        try {
            log.info(`Checking NOWPayments balance for ${userDetails.cryptoWalletCurrency} withdrawal of ${usdAmount} USD`);

            // Convert USD amount to crypto currency amount for balance check
            // Note: This is an estimation since we need to check if the provider has enough crypto
            const estimatedCryptoAmount = await this.convertCurrency(usdAmount, 'USD', userDetails.cryptoWalletCurrency);

            const balanceCheck = await nowPaymentsService.checkSufficientBalance(
                userDetails.cryptoWalletCurrency,
                estimatedCryptoAmount
            );

            if (!balanceCheck.sufficient) {
                log.warn(`Insufficient NOWPayments balance for ${userDetails.cryptoWalletCurrency}`, {
                    requested: estimatedCryptoAmount,
                    available: balanceCheck.available,
                    pending: balanceCheck.pending
                });
                throw new AppError('Les retraits dans cette crypto-monnaie sont indisponibles pour le moment. Réessayez plus tard.', 503);
            }

            log.info(`NOWPayments balance check passed for ${userDetails.cryptoWalletCurrency}`, {
                requested: estimatedCryptoAmount,
                available: balanceCheck.available,
                sufficient: balanceCheck.sufficient
            });

        } catch (error: any) {
            if (error instanceof AppError) {
                throw error; // Re-throw our custom error message
            }

            log.error(`Error checking NOWPayments balance for ${userDetails.cryptoWalletCurrency}:`, error);
            // If balance check fails due to API issues, show user-friendly message
            throw new AppError('Les retraits dans cette crypto-monnaie sont indisponibles pour le moment. Réessayez plus tard.', 503);
        }

        // For crypto withdrawals, work in USD
        const grossAmountToDebitInUSD = totalRequiredBalanceInUSD;

        log.info(`Crypto withdrawal: ${usdAmount} USD + ${cryptoFeeInUSD.toFixed(2)} USD fee = ${grossAmountToDebitInUSD.toFixed(2)} USD total debit`);

        // Generate OTP (with the authenticator required, a random placeholder that is never sent:
        // the member confirms with their app's code, see verifyWithdrawal)
        const verificationCode = config.memberAuthenticatorRequired
            ? crypto.randomBytes(16).toString('hex')
            : Math.floor(100000 + Math.random() * 900000).toString();
        const verificationExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Create transaction in PENDING_OTP_VERIFICATION status
        const transactionInput: CreateTransactionInput = {
            userId,
            type: TransactionType.WITHDRAWAL,
            amount: usdAmount, // Store in USD for crypto withdrawals
            fee: cryptoFeeInUSD,
            currency: Currency.USD, // Balance deduction currency for crypto
            status: TransactionStatus.PENDING_OTP_VERIFICATION,
            description: `Crypto withdrawal request for ${usdAmount} USD to ${userDetails.cryptoWalletAddress.substring(0, 10)}...`,
            metadata: {
                cryptoWithdrawal: true,
                payoutMethod: 'nowpayments',
                serviceProvider: 'nowpayments',
                paymentMethod: `crypto_${userDetails.cryptoWalletCurrency.toLowerCase()}`,
                cryptoAddress: userDetails.cryptoWalletAddress,
                cryptoCurrency: userDetails.cryptoWalletCurrency,
                usdAmount: usdAmount, // Store original USD amount
                netAmountRequested: usdAmount,
                payoutCurrency: userDetails.cryptoWalletCurrency,
                reservation: { amount: Math.round(totalRequiredBalanceInUSD * 100) / 100, currency: 'USD', state: 'requested' },
            },
            verificationCode,
            verificationExpiry,
            ipAddress,
            deviceInfo,
            idempotencyKey,
        };

        let transaction: ITransaction;
        try {
            transaction = await transactionRepository.create(transactionInput);
        } catch (createError: any) {
            const replayed = createError?.code === 11000 ? await this.findWithdrawalByIdempotencyKey(userId, idempotencyKey) : null;
            if (replayed) return { success: true, ...replayed };
            throw createError;
        }

        // Hold amount + fee in USD until the payout's final answer.
        await this.reserveOrFail(transaction);

        // Send OTP notification via email or SMS
        const userName = userDetails.name || 'User';

        // Prefer email, fallback to SMS if no email available (not when the app confirms it)
        if (!config.memberAuthenticatorRequired && (userDetails.email || userDetails.phoneNumber)) {
            try {
                const otpRequest = {
                    userId: userId.toString(),
                    recipient: userDetails.email || (userDetails.phoneNumber ? userDetails.phoneNumber.toString() : ''),
                    channel: userDetails.email ? DeliveryChannel.EMAIL : DeliveryChannel.SMS,
                    code: verificationCode,
                    expireMinutes: 10,
                    isRegistration: false,
                    userName,
                    purpose: 'crypto_withdrawal',
                    description: `Crypto withdrawal of ${usdAmount} USD to ${userDetails.cryptoWalletAddress.substring(0, 10)}...`
                };

                await notificationService.sendVerificationOTP(otpRequest);
                log.info(`Crypto withdrawal OTP sent for transaction ${transaction.transactionId}`);
            } catch (error: any) {
                log.error(`Failed to send crypto withdrawal OTP: ${error.message}`);
                // Don't fail the transaction, but log the error
            }
        }

        return {
            success: true,
            transactionId: transaction.transactionId,
            amount: usdAmount, // Return USD amount to user
            fee: cryptoFeeInUSD, // Fee already in USD
            total: totalRequiredBalanceInUSD,
            status: transaction.status,
            expiresAt: verificationExpiry,
            message: config.memberAuthenticatorRequired
                ? 'Confirmez le retrait avec le code de votre application d’authentification.'
                : 'Crypto withdrawal OTP sent to your registered contact. Please verify to complete the withdrawal.'
        };
    }

    /**
     * Handle NOWPayments payout webhook
     */
    public async handleNowPaymentsPayoutWebhook(payload: any, signature?: string): Promise<void> {
        try {
            // Verify webhook signature if provided
            if (signature && config.nowpayments.ipnSecret) {
                const isValid = nowPaymentsService.verifyWebhookSignature(
                    JSON.stringify(payload),
                    signature
                );
                if (!isValid) {
                    log.error('NOWPayments payout webhook signature verification failed');
                    throw new Error('Invalid webhook signature');
                }
            }

            // Extract fields using actual NOWPayments webhook field names from API documentation
            const {
                id,
                address,
                currency,
                amount,
                batch_withdrawal_id,
                status,
                extra_id,
                hash,
                error,
                is_request_payouts,
                ipn_callback_url,
                unique_external_id,
                payout_description,
                created_at,
                requested_at,
                updated_at
            } = payload;

            if (!id || !status) {
                log.warn('Received NOWPayments payout webhook with missing required fields', payload);
                throw new Error('Webhook payload missing required fields (id, status)');
            }

            log.info(`Processing NOWPayments payout webhook for payout: ${id}, batch: ${batch_withdrawal_id}, status: ${status}`);

            // Find transaction by external transaction ID
            const transaction = await transactionRepository.findByExternalTransactionId(id.toString());

            if (!transaction) {
                log.error(`Transaction not found for NOWPayments payout webhook: ${id}`);
                throw new Error('Transaction not found for payout webhook');
            }

            // Map NOWPayments payout status to internal status
            const newStatus = nowPaymentsService.mapPayoutStatusToInternal(status);

            const webhookFields = {
                'metadata.payoutWebhookPayload': payload,
                'metadata.transactionHash': hash,
                'metadata.finalAmount': parseFloat(amount || '0'),
                'metadata.finalCurrency': currency,
                'metadata.finalAddress': address,
                'metadata.batchWithdrawalId': batch_withdrawal_id,
                'metadata.extraId': extra_id,
                'metadata.error': error,
                'metadata.uniqueExternalId': unique_external_id,
            };

            if (transaction.type !== TransactionType.WITHDRAWAL) {
                log.info(`Transaction ${transaction.transactionId} is not a withdrawal, skipping`);
                return;
            }

            // Conditional transitions: a replayed or out-of-order event moves nothing.
            if (newStatus === TransactionStatus.COMPLETED) {
                const done = await completeWithdrawal(transaction.transactionId, {
                    from: [...COMPLETABLE_STATUSES, TransactionStatus.FAILED], source: 'nowpayments-payout', set: { ...webhookFields, 'metadata.completedAt': new Date() },
                });
                if (done) {
                    log.info(`NOWPayments withdrawal ${transaction.transactionId} completed; USD wallet settled (amount + fee).`);
                    pushWithdrawalResult(transaction, 'completed');
                }
            } else if (newStatus === TransactionStatus.FAILED) {
                const ended = await endWithdrawal(transaction.transactionId, {
                    from: COMPLETABLE_STATUSES, to: TransactionStatus.FAILED, set: webhookFields, reason: 'nowpayments_failed',
                });
                if (ended) {
                    log.info(`NOWPayments withdrawal failed/rejected for transaction ${transaction.transactionId}. Reservation released, balance never debited.`);
                    pushWithdrawalResult(transaction, 'failed');
                }
            } else {
                await TransactionModel.updateOne(
                    { transactionId: transaction.transactionId, status: { $in: COMPLETABLE_STATUSES } },
                    { $set: webhookFields },
                );
                log.info(`NOWPayments payout ${transaction.transactionId}: non-final status ${status}, no transition.`);
            }

        } catch (error: any) {
            log.error('Error processing NOWPayments payout webhook:', error);
            throw error;
        }
    }

    /**
     * Get available cryptocurrencies for payments and payouts
     */
    public async getAvailableCryptoCurrencies(): Promise<string[]> {
        try {
            return await nowPaymentsService.getAvailableCurrencies();
        } catch (error: any) {
            log.error('Error getting available crypto currencies:', error);
            throw new Error('Failed to get available cryptocurrencies');
        }
    }

    /**
     * Estimate withdrawal amounts and fees for different withdrawal types
     */
    public async estimateWithdrawal(
        userId: string,
        amount: number,
        withdrawalType: 'crypto' | 'mobile_money'
    ): Promise<{
        grossAmount: number;
        platformFee: number;
        networkFee?: number;
        netAmount: number;
        currency: string;
        estimatedDuration?: string;
        minAmount?: number;
        maxAmount?: number;
    }> {
        try {
            log.info(`Estimating withdrawal for user ${userId}: ${amount} USD, type: ${withdrawalType}`);

            // Get user details
            const userDetails = await userServiceClient.getUserDetails(userId);
            if (!userDetails) {
                throw new AppError('User not found.', 404);
            }

            if (withdrawalType === 'crypto') {
                // Check if user has crypto wallet configured
                if (!userDetails.cryptoWalletAddress || !userDetails.cryptoWalletCurrency) {
                    throw new AppError('Crypto wallet not configured. Please set up your crypto wallet in your profile first.', 400);
                }

                // Calculate platform fee (internal fee calculation)
                const platformFeeInXAF = this.calculateWithdrawalFee(amount, Currency.XAF, 'crypto');
                const usdAmountInXAF = await this.convertCurrency(amount, Currency.USD, Currency.XAF);
                const platformFeeInUSD = await this.convertCurrency(platformFeeInXAF, Currency.XAF, Currency.USD);

                // Get network fee estimate from NOWPayments if enabled
                let networkFeeInUSD = 0;
                let netAmountInCrypto = 0;

                if (config.nowpayments.enableEstimation) {
                    try {
                        const estimate = await nowPaymentsService.getEstimatePrice(
                            amount,
                            'USD',
                            userDetails.cryptoWalletCurrency
                        );

                        netAmountInCrypto = estimate.estimatedAmount;
                        networkFeeInUSD = await this.convertCurrency(
                            estimate.networkFee || 0,
                            userDetails.cryptoWalletCurrency,
                            Currency.USD
                        );
                    } catch (error) {
                        log.warn(`Failed to get NOWPayments estimate for ${userDetails.cryptoWalletCurrency}:`, error);
                        // Fallback: assume 1:1 for stablecoins, or use approximate conversion
                        netAmountInCrypto = amount;
                        networkFeeInUSD = 0; // User pays network fee, so it doesn't affect the amount they receive
                    }
                }

                return {
                    grossAmount: amount,
                    platformFee: platformFeeInUSD,
                    networkFee: config.nowpayments.userPaysNetworkFees ? networkFeeInUSD : 0,
                    netAmount: netAmountInCrypto,
                    currency: userDetails.cryptoWalletCurrency,
                    estimatedDuration: '5-30 minutes',
                    minAmount: 10, // $10 minimum (matches user service)
                    maxAmount: 10000 // $10k maximum per transaction
                };

            } else {
                // Mobile money withdrawal estimation
                const platformFeeInXAF = this.calculateWithdrawalFee(amount, Currency.XAF, 'mobile_money');
                const usdAmountInXAF = await this.convertCurrency(amount, Currency.USD, Currency.XAF);
                const platformFeeInUSD = await this.convertCurrency(platformFeeInXAF, Currency.XAF, Currency.USD);
                const netAmountInUSD = amount - platformFeeInUSD;
                const netAmountInXAF = await this.convertCurrency(netAmountInUSD, Currency.USD, Currency.XAF);

                return {
                    grossAmount: amount,
                    platformFee: platformFeeInUSD,
                    netAmount: netAmountInXAF,
                    currency: 'XAF',
                    estimatedDuration: '1-10 minutes',
                    minAmount: 5, // $5 minimum
                    maxAmount: 5000 // $5k maximum per transaction
                };
            }

        } catch (error: any) {
            log.error(`Error estimating withdrawal for user ${userId}:`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to estimate withdrawal: ${error.message}`, 500);
        }
    }

    /**
     * Get crypto payment estimate
     */
    public async getCryptoPaymentEstimate(
        amount: number,
        fromCurrency: string,
        toCurrency: string
    ): Promise<any> {
        try {
            return await nowPaymentsService.getEstimatePrice(amount, fromCurrency, toCurrency);
        } catch (error: any) {
            log.error('Error getting crypto payment estimate:', error);
            throw new Error('Failed to get payment estimate');
        }
    }

    /**
     * Test NOWPayments API connection
     */
    public async testNowPaymentsConnection(): Promise<any> {
        try {
            return await nowPaymentsService.testConnection();
        } catch (error: any) {
            log.error('Error testing NOWPayments connection:', error);
            throw new Error('Failed to test NOWPayments connection');
        }
    }

    /**
     * Create a conversion transaction record
     */
    public async createConversionTransaction(
        userId: string,
        fromAmount: number,
        fromCurrency: Currency,
        toAmount: number,
        toCurrency: Currency,
        conversionRate: number,
        ipAddress?: string
    ): Promise<ITransaction> {
        try {
            log.info(`Creating conversion transaction: ${fromAmount} ${fromCurrency} -> ${toAmount} ${toCurrency} for user ${userId}`);

            const conversionTransaction = await transactionRepository.create({
                userId,
                type: TransactionType.CONVERSION,
                amount: fromAmount, // Store the source amount
                currency: fromCurrency, // Store the source currency
                fee: 0, // No fees for conversions currently
                status: TransactionStatus.COMPLETED, // Conversions are immediate
                description: `Conversion de solde: ${fromAmount} ${fromCurrency} vers ${toAmount} ${toCurrency}`,
                metadata: {
                    conversionType: `${fromCurrency}_to_${toCurrency}`,
                    sourceAmount: fromAmount,
                    sourceCurrency: fromCurrency,
                    targetAmount: toAmount,
                    targetCurrency: toCurrency,
                    conversionRate: conversionRate,
                    timestamp: new Date().toISOString()
                },
                ipAddress
            });

            log.info(`Created conversion transaction ${conversionTransaction.transactionId} for user ${userId}`);
            return conversionTransaction;
        } catch (error: any) {
            log.error('Error creating conversion transaction:', error);
            throw new Error('Failed to create conversion transaction');
        }
    }

    /**
     * Record an activation balance transaction
     * Used for tracking activation balance transfers and sponsor activations in transaction history
     * @param userId - User ID performing the action
     * @param type - Transaction type (activation_transfer_in, activation_transfer_out, sponsor_activation)
     * @param amount - Amount (positive for credits, negative for debits)
     * @param description - Transaction description
     * @param metadata - Additional metadata
     * @param recipientId - Recipient user ID (for transfers to other users)
     * @param ipAddress - Client IP address
     */
    public async recordActivationTransaction(
        userId: string,
        type: TransactionType,
        amount: number,
        description: string,
        metadata: Record<string, any> = {},
        recipientId?: string,
        ipAddress?: string
    ): Promise<ITransaction> {
        try {
            log.info(`[PaymentService] Recording activation transaction: ${type} for user ${userId}, amount: ${amount}`);

            const activationTransaction = await transactionRepository.create({
                userId,
                type,
                amount,
                currency: Currency.XAF, // Activation balance is always in XAF
                fee: 0,
                status: TransactionStatus.COMPLETED, // Activation transactions are immediate
                description,
                metadata: {
                    ...metadata,
                    activationType: type,
                    recipientId: recipientId || null,
                    timestamp: new Date().toISOString()
                },
                ipAddress
            });

            log.info(`[PaymentService] Created activation transaction ${activationTransaction.transactionId} for user ${userId}`);
            return activationTransaction;
        } catch (error: any) {
            log.error('[PaymentService] Error creating activation transaction:', error);
            throw new Error('Failed to create activation transaction');
        }
    }

    /**
     * Handles actions common to both successful and failed payment completions,
     * including notifying the originating service.
     */
    public async handlePaymentCompletion(paymentIntent: IPaymentIntent): Promise<void> {
        log.info(`Handling payment completion for PaymentIntent ${paymentIntent.sessionId}, Status: ${paymentIntent.status}`);
        // Every provider's final "failed/expired" answer comes through here:
        // record why, from the provider data that came with it.
        if ([PaymentStatus.FAILED, PaymentStatus.EXPIRED, PaymentStatus.CANCELED].includes(paymentIntent.status) && !paymentIntent.failure) {
            const last = (paymentIntent.webhookHistory || []).slice(-1)[0];
            await paymentIntentRepository.recordFailure(paymentIntent.sessionId, failureFromProviderResult({
                gateway: paymentIntent.gateway,
                status: paymentIntent.status,
                providerData: last?.providerData ?? paymentIntent.gatewayRawResponse,
            }));
        }
        try {
            // Notify originating service (do this regardless of commission outcome).
            // For SSO payments tied to a feature subscription (e.g. VISIBILITE_MAX),
            // the SSO controller sets metadata.originatingService='user-service' so this
            // path routes the success event into user-service's existing subscription
            // webhook → activates the Subscription record.
            await this.notifyOriginatingService(paymentIntent);

            // SBC Live (and future SSO third-party) payment split.
            // Runs only on SUCCEEDED status to avoid crediting creators on partial/failed
            // payments. Idempotent guard: check splitApplied flag on metadata before
            // executing — webhook retries from providers can re-fire this handler.
            if (
                paymentIntent.status === PaymentStatus.SUCCEEDED &&
                paymentIntent.metadata?.paymentSource === 'sso_third_party' &&
                !paymentIntent.metadata?.splitApplied
            ) {
                await this.applySsoSplit(paymentIntent);
                // Re-read so the outbound webhook payload below reflects the
                // freshly-stamped split fields (splitBeneficiaryCredit etc.).
                const refreshed = await paymentIntentRepository.findBySessionId(paymentIntent.sessionId);
                if (refreshed) {
                    paymentIntent = refreshed;
                }
            }

            // Outbound webhook to the SSO client (brother's app for SBC Live) on
            // terminal status. Fires for both success and failure so brother can
            // notify the end user either way. Internally guarded by
            // lastWebhookFiredEvent so provider webhook retries don't double-deliver.
            // Errors here MUST NOT throw — payment is already finalized; if delivery
            // permanently fails, brother falls back to polling /status.
            if (paymentIntent.metadata?.paymentSource === 'sso_third_party') {
                await ssoWebhookService.firePaymentEvent(paymentIntent).catch((err: any) => {
                    log.error(`SSO webhook firing threw for ${paymentIntent.sessionId}: ${err.message}`);
                });
            }

        } catch (error) {
            log.error(`Error during post-payment completion handling for PaymentIntent ${paymentIntent.sessionId}:`, error);
        }
    }

    /**
     * Apply the 75/25 split for an SSO-driven payment that completed successfully.
     * The creator (beneficiaryUserId) gets 75% credited to their sbcLiveBalance;
     * the remaining 25% is stamped on the intent's metadata as the SBC commission
     * for v1 reporting (no separate transfer to a commission account yet —
     * accumulated commission tracking is a Batch 3 followup).
     *
     * Behaviour for the two SSO payment shapes:
     *   - With beneficiaryUserId: split 75/25 as above.
     *   - Without beneficiaryUserId (e.g. VISIBILITE_MAX purchase): no split,
     *     100% conceptually belongs to SBC. We still stamp metadata so reporting
     *     can distinguish SSO revenue from regular subscription revenue.
     *
     * Idempotency: writes metadata.splitApplied + metadata.splitAppliedAt on
     * the intent. The caller checks splitApplied before invoking us — webhook
     * retries can't double-credit.
     */
    private async applySsoSplit(paymentIntent: IPaymentIntent): Promise<void> {
        const meta = paymentIntent.metadata || {};
        const beneficiaryUserId = meta.beneficiaryUserId as string | null;
        const grossAmount = paymentIntent.paidAmount ?? paymentIntent.amount ?? 0;
        if (!grossAmount || grossAmount <= 0) {
            log.warn(`SSO split: PaymentIntent ${paymentIntent.sessionId} has no usable amount, skipping`);
            return;
        }

        let beneficiaryCredit = 0;
        let sbcCommission = grossAmount;
        if (beneficiaryUserId) {
            beneficiaryCredit = Math.round(grossAmount * 0.75);
            sbcCommission = grossAmount - beneficiaryCredit; // exact remainder, avoids 0.5-cent drift

            const credited = await userServiceClient.updateSbcLiveBalance(beneficiaryUserId, beneficiaryCredit, `sbc-live-split:${paymentIntent.sessionId}`);
            if (!credited) {
                // user-service rejected — most likely the beneficiary userId doesn't exist.
                // Log loud and stamp metadata so an admin can investigate; do NOT throw,
                // the payment itself succeeded and we don't want to back-out the customer.
                log.error(`SSO split: failed to credit beneficiary ${beneficiaryUserId} (PaymentIntent ${paymentIntent.sessionId}). Funds held pending manual reconciliation.`);
                await paymentIntentRepository.update(String(paymentIntent._id), {
                    metadata: {
                        ...meta,
                        splitApplied: false,
                        splitFailureReason: `Failed to credit beneficiary ${beneficiaryUserId} (likely user not found). Manual reconciliation required.`,
                        splitFailedAt: new Date(),
                    },
                });
                return;
            }
            log.info(`SSO split: credited ${beneficiaryCredit} to beneficiary ${beneficiaryUserId} sbcLiveBalance (PaymentIntent ${paymentIntent.sessionId})`);
        }

        await paymentIntentRepository.update(String(paymentIntent._id), {
            metadata: {
                ...meta,
                splitApplied: true,
                splitAppliedAt: new Date(),
                splitBeneficiaryCredit: beneficiaryCredit,
                splitSbcCommission: sbcCommission,
                splitGrossAmount: grossAmount,
            },
        });
        log.info(`SSO split applied for PaymentIntent ${paymentIntent.sessionId}: beneficiary=${beneficiaryCredit}, SBC commission=${sbcCommission}, gross=${grossAmount}`);
    }

    /**
     * Notifies the originating service about the payment intent status update.
     */
    private async notifyOriginatingService(paymentIntent: IPaymentIntent): Promise<boolean> {
        const { sessionId, status, metadata } = paymentIntent;
        const originatingService = metadata?.originatingService;
        const callbackUrl = metadata?.callbackPath;

        if (!originatingService || !callbackUrl || typeof originatingService !== 'string' || typeof callbackUrl !== 'string') {
            log.warn(`Cannot notify originating service for PaymentIntent ${sessionId}: missing/invalid originatingService or callbackPath in metadata.`);
            return false;
        }

        // The request below carries our service secret: never send it off-platform.
        const verdict = checkCallbackUrl(callbackUrl);
        if (!verdict.allowed) {
            if (callbackAllowlistEnforced()) {
                log.error(`Callback for PaymentIntent ${sessionId} NOT sent: ${verdict.reason} (${callbackUrl})`);
                return false;
            }
            log.warn(`Callback for PaymentIntent ${sessionId} would be blocked by the allowlist: ${verdict.reason} (${callbackUrl})`);
        }

        const callbackPayload = {
            sessionId,
            status,
            metadata
        };

        log.info(`Sending payment status callback to ${originatingService} at ${callbackUrl} for PaymentIntent ${sessionId}`);

        try {
            await axios.post(callbackUrl, callbackPayload, {
                headers: {
                    'Authorization': `Bearer ${config.services.serviceSecret}`,
                    'Content-Type': 'application/json',
                    'X-Service-Name': 'payment-service'
                },
                timeout: 5000
            });
            log.info(`Successfully sent callback notification to ${originatingService} for ${sessionId}.`);
            if (status === PaymentStatus.SUCCEEDED || status === PaymentStatus.CONFIRMED) {
                // Security plan Phase 10 funnel: the creating service accepted the paid payment (credited).
                await PaymentIntentModel.updateOne({ sessionId, 'metadata.creditedAt': { $exists: false } }, { $set: { 'metadata.creditedAt': new Date() } }).catch(() => undefined);
            }
            return true;
        } catch (error: any) {
            log.error(`Failed to send callback notification to ${originatingService} for PaymentIntent ${sessionId}:`, {
                url: callbackUrl,
                error: error.response?.data || error.message,
                status: error.response?.status
            });
            // Consider adding retry logic or marking the callback as failed
            return false;
        }
    }

    /**
     * Sends the paid callback of a SUCCEEDED payment again, for a payment the
     * creating service never accepted (no `metadata.creditedAt`): its first
     * callback failed and nothing retries it. The receivers are idempotent per
     * session (user-service `subscriptionactivations`, `productpayments`), so a
     * second delivery never activates or pays commissions twice. Nothing else of
     * the completion (SSO split, SSO webhook) runs again.
     */
    public async resendPaidCallback(sessionId: string): Promise<{ sent: boolean; credited: boolean }> {
        const intent = await paymentIntentRepository.findBySessionId(sessionId);
        if (!intent || intent.status !== PaymentStatus.SUCCEEDED) return { sent: false, credited: false };
        if (intent.metadata?.creditedAt) return { sent: false, credited: true };
        const sent = await this.notifyOriginatingService(intent);
        log.warn(`Paid callback of ${sessionId} sent again (${sent ? 'accepted' : 'not accepted'})`);
        return { sent: true, credited: sent };
    }

    /**
     * Process payment details and initiate payment, including currency conversion
     */
    public async submitPaymentDetails(
        sessionId: string,
        details: {
            phoneNumber?: string; // National format from user
            countryCode: string;
            paymentCurrency: string;
            operator?: string;
            otp?: string; // Added for Orange Senegal OTP
        }
    ): Promise<IPaymentIntent> {
        const paymentIntent = await paymentIntentRepository.findBySessionId(sessionId);

        if (!paymentIntent) {
            throw new Error('Payment intent not found');
        }

        // A paid (or being-paid) payment is never sent to a provider again: the
        // route is public and used to re-initiate any status, SUCCEEDED included.
        if (SUBMIT_CLOSED_STATUSES.includes(paymentIntent.status)) {
            log.warn(`Submit refused for PaymentIntent ${sessionId}: status ${paymentIntent.status}.`);
            throw new AppError('Ce paiement est déjà effectué ou en cours de traitement.', 409);
        }

        if (!paymentIntent.amount || !paymentIntent.currency) {
            log.error(`PaymentIntent ${sessionId} is missing amount/currency during submission.`, {
                sessionId: paymentIntent.sessionId,
                amount: paymentIntent.amount,
                currency: paymentIntent.currency,
                status: paymentIntent.status
            });
            throw new Error('Payment intent is incomplete. Amount/Currency missing.');
        }

        // CRITICAL: Validate payment amount is greater than 0
        if (paymentIntent.amount <= 0) {
            log.error(`PaymentIntent ${sessionId} has invalid amount: ${paymentIntent.amount}`, {
                sessionId: paymentIntent.sessionId,
                amount: paymentIntent.amount,
                currency: paymentIntent.currency,
                userId: paymentIntent.userId,
                status: paymentIntent.status
            });
            throw new Error(`Invalid payment amount: ${paymentIntent.amount}. Amount must be greater than 0.`);
        }

        // No crypto where the creating service cannot take it (SBC Invest parts): the page hides the
        // choice, and a hand-made submit is refused before NOWPayments. The payment stays open.
        if (!cryptoAllowedFor(paymentIntent) && (this.isCryptoCurrency(String(details.paymentCurrency || '')) || paymentIntent.metadata?.paymentMethod === 'crypto')) {
            log.warn(`Submit refused for PaymentIntent ${sessionId}: crypto not accepted for ${paymentIntent.paymentType}.`);
            throw new AppError(NO_CRYPTO_MESSAGE, 400);
        }

        // A payment opened from the app's « Crypto (USD) » tab goes to NOWPayments whatever the page
        // sends (selectGateway, paymentMethod 'crypto'). Submitted with the member's own currency
        // (Mobile Money picked on the page), NOWPayments was asked to be paid in XAF/XOF and refused
        // ("Currency XAF was not found": 44 of 475 submits on 2026-12-02, each a 500). Refuse before
        // the provider, with what to do; nothing is created and the payment stays open.
        if (paymentIntent.metadata?.paymentMethod === 'crypto' && !this.isCryptoCurrency(String(details.paymentCurrency || ''))) {
            log.warn(`Submit refused for PaymentIntent ${sessionId}: crypto payment sent with ${details.paymentCurrency || 'no currency'}.`);
            throw new AppError('Ce paiement est en cryptomonnaie : choisissez une cryptomonnaie (BTC, USDT…). Pour payer par Mobile Money, revenez à l’abonnement et choisissez « Mobile Money (FCFA) ».', 400);
        }

        // 🚀 CRYPTO PAYMENT AMOUNT CONVERSION
        // Set exact USD amounts for crypto payments based on subscription type
        const isCryptoPayment = details.paymentCurrency && ['BTC', 'LTC', 'XRP', 'TRX', 'USDTSOL', 'USDTBSC', 'BNBBSC'].includes(details.paymentCurrency);
        
        if (isCryptoPayment && paymentIntent.currency === 'XAF') {
            log.info(`Setting exact USD amounts for crypto payment. Original: ${paymentIntent.amount} XAF, Type: ${paymentIntent.subscriptionType}, Plan: ${paymentIntent.subscriptionPlan}`);
            
            // Set exact USD amounts based on subscription type or XAF amount (excluding NOWPayments fees)
            let baseUsdAmount: number;
            
            if (paymentIntent.subscriptionType === 'CLASSIQUE') {
                baseUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.classique.inscription; // $4.8 USD for Classique
            } else if (paymentIntent.subscriptionType === 'CIBLE') {
                baseUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.cible.inscription; // $11.6 USD for Ciblés  
            } else if (paymentIntent.subscriptionType === 'UPGRADE') {
                baseUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.upgrade.inscription; // $7 USD for Upgrade
            } else if (Number(paymentIntent.metadata?.cryptoUsdAmount) > 0) {
                // Products priced by user-service in USD as well (PRO, MISE_EN_AVANT,
                // Pack Winner, extra numbers): it puts the crypto price in the intent.
                // Intents are created only by services (service secret), so this is ours.
                baseUsdAmount = Math.round(Number(paymentIntent.metadata?.cryptoUsdAmount) * 100) / 100;
                log.info(`Using the USD price set by ${paymentIntent.metadata?.originatingService ?? 'the creating service'}: $${baseUsdAmount} for ${paymentIntent.amount} XAF`);
            } else if (paymentIntent.amount === 2150) {
                // Classique: 2150 XAF = 2000 base + 150 fee margin → $4.8 base + fee margin
                const baseUsd = CRYPTO_SUBSCRIPTION_PRICING.classique.inscription; // $4.8 USD base (equivalent to 2000 XAF)
                const serviceFeeUsd = 150 / 615; // 150 XAF fee margin converted to USD
                baseUsdAmount = Math.round((baseUsd + serviceFeeUsd) * 100) / 100;
                log.info(`Converting Classique: 2150 XAF (2000 + 150 fee margin) → $${baseUsdAmount} USD ($${baseUsd} + $${serviceFeeUsd.toFixed(2)} fee)`);
            } else if (paymentIntent.amount === 5300) {
                // Ciblés: 5300 XAF = 5000 base + 300 fee margin → $11.6 base + fee margin
                const baseUsd = CRYPTO_SUBSCRIPTION_PRICING.cible.inscription; // $11.6 USD base (equivalent to 5000 XAF)
                const serviceFeeUsd = 300 / 615; // 300 XAF fee margin converted to USD
                baseUsdAmount = Math.round((baseUsd + serviceFeeUsd) * 100) / 100;
                log.info(`Converting Ciblés: 5300 XAF (5000 + 300 fee margin) → $${baseUsdAmount} USD ($${baseUsd} + $${serviceFeeUsd.toFixed(2)} fee)`);
            } else if (paymentIntent.amount === 3150) {
                // Upgrade: 3150 XAF = 3000 base + 150 fee margin → base + fee margin
                const baseUsd = CRYPTO_SUBSCRIPTION_PRICING.upgrade.inscription; // $7 USD base (equivalent to 3000 XAF)
                const serviceFeeUsd = 150 / 615; // 150 XAF fee margin converted to USD
                baseUsdAmount = Math.round((baseUsd + serviceFeeUsd) * 100) / 100;
                log.info(`Converting Upgrade: 3150 XAF (3000 + 150 fee margin) → $${baseUsdAmount} USD ($${baseUsd} + $${serviceFeeUsd.toFixed(2)} fee)`);
            } else {
                // Fallback to exchange rate conversion for unknown amounts
                log.warn(`Unknown XAF amount: ${paymentIntent.amount}. Using exchange rate conversion.`);
                const xafToUsdRate = 615;
                baseUsdAmount = Math.round((paymentIntent.amount / xafToUsdRate) * 100) / 100;
            }
            
            if (baseUsdAmount && baseUsdAmount > 0) {
                // Update PaymentIntent with exact USD base amounts (NOWPayments will add their fees on top)
                const updateData = {
                    amount: baseUsdAmount,
                    currency: 'USD',
                    // Set crypto-specific fields for display
                    payAmount: baseUsdAmount,
                    payCurrency: 'USD'
                };
                
                await paymentIntentRepository.updateBySessionId(sessionId, updateData);
                
                // Update local object for processing
                paymentIntent.amount = baseUsdAmount;
                paymentIntent.currency = 'USD';
                paymentIntent.payAmount = baseUsdAmount;
                paymentIntent.payCurrency = 'USD';
                
                log.info(`Set exact USD base amount for crypto payment: ${baseUsdAmount} USD (${paymentIntent.subscriptionType})`);
            } else {
                log.warn(`Could not determine USD amount for subscription type: ${paymentIntent.subscriptionType}`);
            }
        }

        // --- Construct Full Phone Number ---
        // The frontend sometimes sends the number already in international
        // form ("22999318173" for BJ) and sometimes strictly national
        // ("99318173"). Old code blindly prepended the dialing code either way,
        // producing "22922999318173" (14 digits) when the number was already
        // international — which then broke FeexPay v2's strict length check
        // (see prod incident 2026-07-21 for CHITOU Nawaal). Strip the leading
        // dialing code before re-adding it so we always end up with exactly
        // one country prefix.
        let fullPhoneNumber: string | undefined = details.phoneNumber;
        if (details.countryCode && details.phoneNumber) {
            const dialingCode = countryDialingCodes[details.countryCode];
            if (dialingCode) {
                let nationalNumber = details.phoneNumber.replace(/\D/g, '');
                if (nationalNumber.startsWith(dialingCode)) {
                    nationalNumber = nationalNumber.substring(dialingCode.length);
                }
                fullPhoneNumber = dialingCode + nationalNumber;
                log.info(`Constructed full phone number for ${details.countryCode}: ${fullPhoneNumber} from input: ${details.phoneNumber}`);
            } else {
                log.warn(`No dialing code found for country: ${details.countryCode}. Using phone number as is: ${details.phoneNumber}`);
            }
        } else {
            log.info('Phone number or country code not provided for full phone number construction.');
        }

        // --- Currency Conversion --- 
        let finalAmount = paymentIntent.amount;
        let finalCurrency = details.paymentCurrency;

        // MoneyFusion takes the amount in francs and converts it on its own
        // checkout (see MF_PAYIN_CURRENCY). Converting here as well made it
        // convert twice: RDC refused, Guinée asked ~14x the price.
        const paymentMethodForGateway = paymentIntent.metadata?.paymentMethod;
        const isMoneyFusionFiat = !this.isCryptoCurrency(finalCurrency)
            && !!details.countryCode
            && this.selectGateway(details.countryCode, finalCurrency, false, paymentMethodForGateway, details.operator) === PaymentGateway.MONEYFUSION;
        if (isMoneyFusionFiat && ['XAF', 'XOF'].includes(String(paymentIntent.currency).toUpperCase())) {
            log.info(`Payin ${sessionId}: MoneyFusion (${details.countryCode}) gets ${paymentIntent.amount} ${paymentIntent.currency}; its checkout converts to ${details.paymentCurrency}`);
            finalCurrency = paymentIntent.currency;
        }

        if (paymentIntent.currency !== finalCurrency) {
            if (this.isCryptoCurrency(finalCurrency)) {
                finalAmount = await this.convertCurrency(paymentIntent.amount, paymentIntent.currency, finalCurrency);
            } else {
                // Strict for fiat: the soft lookup handed back the unconverted
                // figure when the rate API was down, so 2,150 XAF went to
                // MoneyFusion as 2,150 GNF (about 15x too little). XAF<->XOF
                // never calls the API.
                try {
                    finalAmount = await currencyService.convertStrict(paymentIntent.amount, paymentIntent.currency, finalCurrency);
                } catch (err: any) {
                    log.error(`Payin ${sessionId}: ${err.message}`);
                    throw new Error('Le taux de change est momentanément indisponible. Veuillez réessayer dans quelques minutes.');
                }
            }

            // Validate converted amount - different logic for crypto vs fiat
            const isCryptoPayment = this.isCryptoCurrency(finalCurrency);

            if (!finalAmount || finalAmount <= 0) {
                log.error(`Currency conversion resulted in invalid amount: ${finalAmount}`, {
                    sessionId: paymentIntent.sessionId,
                    originalAmount: paymentIntent.amount,
                    originalCurrency: paymentIntent.currency,
                    finalAmount: finalAmount,
                    finalCurrency: finalCurrency,
                    isCryptoPayment: isCryptoPayment
                });
                throw new Error(`Currency conversion failed. Converted amount: ${finalAmount} is invalid.`);
            }

            // Additional validation based on currency type
            if (isCryptoPayment) {
                // For crypto, allow very small amounts but validate they're not zero
                if (finalAmount === 0) {
                    log.error(`Crypto conversion resulted in zero amount`, {
                        sessionId: paymentIntent.sessionId,
                        originalAmount: paymentIntent.amount,
                        originalCurrency: paymentIntent.currency,
                        finalAmount: finalAmount,
                        finalCurrency: finalCurrency
                    });
                    throw new Error(`Currency conversion to ${finalCurrency} resulted in zero amount. The payment amount may be too small for this cryptocurrency.`);
                }
                log.info(`Crypto conversion successful: ${paymentIntent.amount} ${paymentIntent.currency} → ${finalAmount} ${finalCurrency} (${finalAmount.toFixed(8)})`);
            } else {
                // For fiat currencies, enforce minimum amount of 1
                if (finalAmount < 1) {
                    log.error(`Fiat conversion resulted in amount less than 1`, {
                        sessionId: paymentIntent.sessionId,
                        originalAmount: paymentIntent.amount,
                        originalCurrency: paymentIntent.currency,
                        finalAmount: finalAmount,
                        finalCurrency: finalCurrency
                    });
                    throw new Error(`Currency conversion to ${finalCurrency} resulted in amount less than 1. Minimum amount is 1 ${finalCurrency}.`);
                }
                log.info(`Fiat currency converted: ${paymentIntent.amount} ${paymentIntent.currency} → ${finalAmount} ${finalCurrency}`);
            }
        } else {
            log.info(`Payment currency (${finalCurrency}) matches intent currency. No conversion needed.`);
        }

        // Select Gateway first (pass currency to check for crypto)
        // For crypto payments, countryCode might be undefined
        // Extract payment method from metadata if available
        const paymentMethod = paymentIntent.metadata?.paymentMethod;
        const selectedGateway = this.selectGateway(details.countryCode || '', finalCurrency, false, paymentMethod, details.operator);

        // Set up update data for the PaymentIntent document
        const updateData: UpdatePaymentIntentInput = { // Use the specific Update type
            gateway: selectedGateway,
            paidCurrency: finalCurrency, // Store the currency user chose to pay with
            paidAmount: finalAmount,    // Store the final amount after potential conversion
            phoneNumber: fullPhoneNumber, // Store the full international phone number
            // Keep other fields undefined for now, add conditionally below
        };

        // Only set countryCode if it's provided (not needed for crypto payments)
        if (details.countryCode) {
            updateData.countryCode = details.countryCode;
        }

        // Validate if phone number/operator is required and present *after* selecting gateway
        if (selectedGateway === PaymentGateway.FEEXPAY) {
            if (!updateData.phoneNumber) { // Check the potentially modified fullPhoneNumber
                log.error(`Feexpay requires a phone number, but it was missing or could not be constructed for session ${sessionId}.`);
                throw new Error('Phone number is required for the selected country.');
            }
            // Check if operator selection is required for this country
            const operatorsForCountry = this.getFeexpayOperatorsForCountry(details.countryCode);
            if (operatorsForCountry && operatorsForCountry.length > 1 && !details.operator) {
                log.error(`Feexpay requires an operator selection for country ${details.countryCode}, but it was missing.`);
                throw new Error('Operator selection is required for the selected country.');
            }
            // Add phone and operator to data if they exist (operator might be null if country has only 1)
            if (details.operator) updateData.operator = details.operator;

            // Security plan Phase 10: a number no operator of the country can have.
            const mode = numberCheckMode();
            if (mode !== 'off') {
                const check = checkPayinNumber(details.countryCode, updateData.phoneNumber);
                if (!check.ok) {
                    log.warn(`Payin ${sessionId}: number fails the ${details.countryCode} format (${mode}); national length ${check.national?.length}.`);
                    if (mode === 'enforce') {
                        // Nothing reaches the provider and the payment stays open, so the
                        // member corrects the number on the same payment.
                        await PaymentIntentModel.updateOne({ sessionId }, { $set: { 'metadata.numberCheck': { ok: false, refused: true, expected: check.expected, at: new Date() } }, $inc: { 'metadata.numberRefusals': 1 } }).catch(() => undefined);
                        const refusal: any = new AppError(`Numéro invalide pour ce pays : ${check.expected}.`, 400);
                        refusal.memberText = memberFailureText({ group: 'member', code: 'number_format' });
                        throw refusal;
                    }
                    await PaymentIntentModel.updateOne({ sessionId }, { $set: { 'metadata.numberCheck': { ok: false, refused: false, expected: check.expected, at: new Date() } } }).catch(() => undefined);
                }
            }

        } else if (selectedGateway === PaymentGateway.CINETPAY) {
            // CinetPay might require phone/email later for card payments, but not for this initial API call
            // We specifically *don't* set phone/operator here, letting them remain undefined in updateData
            // updateData.phoneNumber = undefined; // No need, default is undefined
            // updateData.operator = undefined;   // No need, default is undefined

        } else if (selectedGateway === PaymentGateway.NOWPAYMENTS) {
            // NOWPayments doesn't require phone number or operator for crypto payments
            // Crypto payments are done via wallet addresses
            log.info(`Crypto payment selected with ${finalCurrency}, no phone number required`);
        }

        // A new attempt on the same payment (retry after an error): the previous
        // attempt's reason moves to failureHistory (kept), so this attempt's own
        // reason can be recorded (the completion handler records it only once).
        if (paymentIntent.failure) {
            await PaymentIntentModel.updateOne(
                { sessionId, failure: { $exists: true } },
                [{ $set: { failureHistory: { $concatArrays: [{ $ifNull: ['$failureHistory', []] }, ['$failure']] } } }, { $unset: 'failure' }],
            );
        }

        // Update the intent before initiating payment
        const updatedIntent = await paymentIntentRepository.updateBySessionId(sessionId, updateData);

        if (!updatedIntent) {
            // Use the specific fields from updateData for logging
            log.error(`Failed to update payment intent ${sessionId} with details:`, { country: updateData.countryCode, gateway: updateData.gateway });
            throw new Error('Failed to update payment intent before initiating payment.');
        }

        log.info(`Submitting payment for ${sessionId} via ${updatedIntent.gateway}. Final Amount: ${finalAmount} ${finalCurrency}`);

        // Initialize payment with the selected gateway
        let finalPaymentIntent: IPaymentIntent | null = null;

        try {
            if (updatedIntent.gateway === PaymentGateway.FEEXPAY) {
                finalPaymentIntent = await this.initiateFeexpayPayment(updatedIntent, finalAmount, finalCurrency, details.operator, details.otp);
            } else if (updatedIntent.gateway === PaymentGateway.CINETPAY) {
                finalPaymentIntent = await this.initiateCinetPayPayment(updatedIntent, finalAmount, finalCurrency);
            } else if (updatedIntent.gateway === PaymentGateway.MONEYFUSION) {
                finalPaymentIntent = await this.initiateMoneyFusionPayment(updatedIntent, finalAmount, finalCurrency);
            } else if (updatedIntent.gateway === PaymentGateway.NOWPAYMENTS) {
                finalPaymentIntent = await this.initiateNowPaymentsPayment(updatedIntent, finalAmount, finalCurrency);
            } else {
                log.error(`Unsupported gateway selected: ${updatedIntent.gateway} for session ${sessionId}`);
                throw new Error('Unsupported country/gateway combination.');
            }

            if (!finalPaymentIntent) {
                // This case should ideally be handled within the specific initiate methods
                log.error(`Gateway initiation returned null for ${updatedIntent.gateway}, session ${sessionId}`);
                throw new Error('Failed to initiate payment with the selected gateway.');
            }

            return finalPaymentIntent;
        } catch (error) {
            log.error(`Error during payment initiation for session ${sessionId}:`, error);
            // If payment initiation fails, update the status to ERROR, with the
            // reason (the gateway's own catch records it first when it can).
            await paymentIntentRepository.updateBySessionId(sessionId, { status: PaymentStatus.ERROR });
            let failure: any = null;
            if (!(error as any)?.failureRecorded) {
                failure = failureFromError(error, { step: 'initiate', gateway: updatedIntent.gateway });
                await paymentIntentRepository.recordFailure(sessionId, failure);
            } else {
                failure = (await paymentIntentRepository.findBySessionId(sessionId))?.failure ?? null;
            }
            // Security plan Phase 10: the reason and next step in French for the page.
            if (error && typeof error === 'object') (error as any).memberText = memberFailureText(failure);
            throw error; // Re-throw the original error for the controller
        }
    }

    /**
     * Reset payment intent status from ERROR to PENDING_USER_INPUT to allow retries
     */
    public async resetPaymentIntentStatus(sessionId: string): Promise<IPaymentIntent | null> {
        const paymentIntent = await paymentIntentRepository.findBySessionId(sessionId);

        if (!paymentIntent) {
            throw new Error('Payment intent not found');
        }

        if (paymentIntent.status !== PaymentStatus.ERROR) {
            log.warn(`Attempted to reset payment intent that is not in ERROR state: ${sessionId}, current status: ${paymentIntent.status}`);
            return paymentIntent;
        }

        const updatedIntent = await paymentIntentRepository.updateBySessionId(
            sessionId,
            { status: PaymentStatus.PENDING_USER_INPUT }
        );

        return updatedIntent;
    }

    /**
     * Countries moving to CinetPay one operator at a time.
     *
     * Burkina Faso (Rufus, 2026-10-26): CinetPay confirmed only Orange Burkina
     * works on their side, so Orange goes to CinetPay and Moov stays on
     * MoneyFusion. The operator arrives under three spellings: the stored
     * withdrawal operator (ORANGE_BFA), the payment page choice (orange_bf), and
     * the CinetPay method an admin types for a direct payout (OM_BF).
     *
     * Applies only while CINETPAY_<CC>_API_KEY / _PASSWORD are set: without them
     * every payment would fail, so the country stays on its usual provider, and
     * emptying them switches it back. Unknown or missing operator → usual
     * provider too (MoneyFusion takes every BF operator).
     */
    private static readonly CINETPAY_OPERATORS_BY_COUNTRY: Record<string, string[]> = {
        BF: ['ORANGE_BFA', 'orange_bf', 'OM_BF'],
    };

    private cinetpayServesOperator(countryCode: string, operator?: string): boolean {
        const operators = PaymentService.CINETPAY_OPERATORS_BY_COUNTRY[countryCode];
        return !!operators && !!operator && operators.includes(operator) && Boolean(config.cinetpay.countries[countryCode]);
    }

    /**
     * Operator choices the payment page must offer before redirecting, per
     * country: only where the operator decides the provider. Empty until the
     * CinetPay account of that country is configured, so the page asks nothing
     * extra before then.
     */
    public payinOperatorChoices(): Record<string, Array<{ value: string; label: string }>> {
        return config.cinetpay.countries['BF']
            ? { BF: [{ value: 'orange_bf', label: 'Orange Money' }, { value: 'moov_bf', label: 'Moov Money' }] }
            : {};
    }

    private selectGateway(countryCode: string, currency?: string, isWithdrawal?: boolean, paymentMethod?: string, operator?: string): PaymentGateway {
        // Check if user wants to pay with cryptocurrency
        if (currency && this.isCryptoCurrency(currency)) {
            log.info(`Crypto currency ${currency} selected, using NOWPAYMENTS.`);
            return PaymentGateway.NOWPAYMENTS;
        }

        // Check if payment method is explicitly crypto (for USD crypto payments)
        if (paymentMethod === 'crypto') {
            log.info(`Crypto payment method selected, using NOWPAYMENTS for ${currency || 'USD'} crypto payment.`);
            return PaymentGateway.NOWPAYMENTS;
        }

        // For non-crypto payments, country code is required
        if (!countryCode || countryCode.trim() === '') {
            log.error(`Country code is required for non-crypto payments but was not provided`);
            throw new Error('Country code is required for fiat currency payments.');
        }

        // CinetPay: Côte d'Ivoire (payin + payout), and Burkina Faso once its
        // CinetPay account is configured.
        // CM was moved here in PR #61 but reverted in this PR — CinetPay's CM
        // merchant account became unstable (140k+ XAF stuck in "inUse" with no
        // settlement ETA, blocking real users). CinetPay-CM credentials remain
        // in env so we can flip back quickly if CinetPay stabilises that account.
        //
        // Burkina Faso (Rufus, 2026-10-26): moves to CinetPay operator by
        // operator — see cinetpayServesOperator.
        if (this.cinetpayServesOperator(countryCode, operator)) {
            log.info(`Country ${countryCode} operator ${operator} selected, using CINETPAY.`);
            return PaymentGateway.CINETPAY;
        }
        const cinetpaySupportedCountries = ['CI'];
        if (cinetpaySupportedCountries.includes(countryCode)) {
            log.info(`Country ${countryCode} selected, using CINETPAY.`);
            return PaymentGateway.CINETPAY;
        }

        // FeexPay: Bénin, Togo, Congo Brazzaville (payin + payout)
        const feexpaySupportedCountries = ['BJ', 'TG', 'CG'];
        if (feexpaySupportedCountries.includes(countryCode)) {
            log.info(`Country ${countryCode} selected, using FEEXPAY.`);
            return PaymentGateway.FEEXPAY;
        }

        // MoneyFusion: BF, SN, ML, CD, GA, NE, GN, TD, CM, CF, GH
        // BF: every operator CinetPay does not serve yet (see cinetpayServesOperator).
        // CM restored to MoneyFusion (was here originally, briefly moved to CinetPay
        // in PR #61, restored here per Rufus 2026-06-24).
        // CF (Centrafrique) added 2026-07-08 per Rufus — MoneyFusion added the country
        // on their side. Re-checked 2026-09-23: MF's /v1/withdraw/methods still returns
        // an EMPTY method list for CF, so payins work but payouts to CF via MoMo remain
        // unsupported (WITHDRAW_MODES in moneyfusion.service.ts has no CF entry;
        // withdraws fail at operator lookup with a clear "not supported" error).
        // GH (Ghana) added 2026-09-23 per Rufus — MF now lists mtn-gh, telecel-gh and
        // airtel-gh for Ghana. Payouts settle in GHS, so amounts convert at the live
        // rate the same way RDC (USD) and Guinée (GNF) do.
        const moneyFusionCountries = ['BF', 'SN', 'ML', 'CD', 'GA', 'NE', 'GN', 'TD', 'CM', 'CF', 'GH'];
        if (moneyFusionCountries.includes(countryCode)) {
            log.info(`Country ${countryCode} selected, using MONEYFUSION.`);
            return PaymentGateway.MONEYFUSION;
        }

        log.error(`Unsupported country code for gateway selection: ${countryCode}`);
        throw new Error(`Unsupported country code: ${countryCode}. Payments for this country are not currently enabled.`);
    }

    /**
     * Check if a currency is a cryptocurrency
     */
    private isCryptoCurrency(currency: string): boolean {
        const cryptoCurrencies = [
            'BTC', 'LTC', 'XRP', 'TRX',
            'USDTSOL', 'USDTBSC', 'BNBBSC'
        ];
        return cryptoCurrencies.includes(currency.toUpperCase());
    }

    private getFeexpayOperatorsForCountry(countryCode: string): string[] | undefined {
        const feexpayOperators: Record<string, string[]> = {
            'BJ': ['mtn', 'moov', 'celtiis_bj'],
            'CG': ['mtn_cg'],
            'TG': ['togocom_tg', 'moov_tg'],
            'CD': ['vodacom_mpesa_cod', 'airtel_cod', 'orange_cod'],
            'KE': ['mpesa_ken'],
            'NG': ['mtn_momo_nga', 'airtel_nga'],
            'GA': ['airtel_gab']
            // Note: CI, SN, BF now handled by CinetPay for withdrawals
        };
        return feexpayOperators[countryCode];
    }

    /**
     * Sandbox replacement for a provider payin initiation (preprod only).
     *
     * Two shapes, mirroring the two real flows:
     *  - FeexPay-style request-to-pay: the phone was typed on OUR page, so its
     *    magic ending decides the outcome and the sweeper resolves it after the
     *    delay — no user interaction left to fake.
     *  - Hosted-checkout (MoneyFusion, CinetPay, crypto): the user never enters
     *    anything on our page — the provider's checkout did that job. Here the
     *    intent parks as 'hang' and the user is redirected to OUR sandbox
     *    checkout page, whose buttons choose the outcome. Abandoning the page
     *    equals abandoning a real checkout: the payment just stays pending.
     *
     * Either way, resolution runs through addWebhookEvent +
     * handlePaymentCompletion — the exact two calls every real provider webhook
     * handler ends with — so subscription and campaign activation run unchanged.
     */
    private async applySandboxPayin(
        paymentIntent: IPaymentIntent,
        phone: string,
        interactive: boolean,
    ): Promise<IPaymentIntent> {
        let outcome: sandbox.SandboxOutcome;
        let checkoutUrl: string | undefined;

        if (interactive) {
            outcome = 'hang'; // the checkout page resolves it, not the clock
            checkoutUrl = `${config.paymentServiceBaseUrl}/api/payments/sandbox/checkout/${paymentIntent.sessionId}`;
        } else {
            outcome = sandbox.payinOutcomeForPhone(phone);
            if (outcome === 'reject') {
                log.warn(`SANDBOX payin for session ${paymentIntent.sessionId}: phone=${phone}, rejected at initiation`);
                throw new Error('SANDBOX: paiement refusé par l\'opérateur (numéro magique ..00).');
            }
        }
        log.warn(`SANDBOX payin for session ${paymentIntent.sessionId}: phone=${phone || 'n/a'}, interactive=${interactive}, outcome=${outcome}`);

        const ref = sandbox.makeSandboxRef(outcome as Exclude<sandbox.SandboxOutcome, 'reject'>);
        const updated = await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
            gatewayPaymentId: ref,
            gatewayCheckoutUrl: checkoutUrl,
            status: PaymentStatus.PENDING_PROVIDER,
            gatewayRawResponse: { sandbox: true, outcome, reference: ref } as any,
        });
        if (!updated) {
            throw new Error('Failed to update payment intent after sandbox initiation');
        }
        return updated;
    }

    /**
     * Resolves a hosted-checkout sandbox payin from the sandbox checkout page.
     * Same completion calls as every real webhook handler.
     */
    public async resolveSandboxPayin(sessionId: string, outcome: 'success' | 'fail'): Promise<IPaymentIntent> {
        if (!sandbox.isSandboxActive()) {
            throw new AppError('Sandbox is not active.', 404);
        }
        const intent = await paymentIntentRepository.findBySessionId(sessionId);
        if (!intent) {
            throw new AppError('Payment session not found.', 404);
        }
        if (!sandbox.isSandboxRef(intent.gatewayPaymentId)) {
            throw new AppError('Not a sandbox payment.', 400);
        }
        if (intent.status === PaymentStatus.SUCCEEDED || intent.status === PaymentStatus.FAILED) {
            return intent; // already terminal — the page was refreshed or double-clicked
        }

        const newStatus = outcome === 'success' ? PaymentStatus.SUCCEEDED : PaymentStatus.FAILED;
        log.warn(`SANDBOX: checkout page resolved payin ${sessionId} → ${newStatus}`);

        const updated = await paymentIntentRepository.addWebhookEvent(sessionId, newStatus, {
            sandbox: true,
            resolvedBy: 'sandbox-checkout-page',
            outcome,
        });
        if (!updated) {
            throw new AppError('Failed to update payment intent.', 500);
        }
        await this.handlePaymentCompletion(updated);
        return updated;
    }

    private async initiateFeexpayPayment(
        paymentIntent: IPaymentIntent,
        amount: number,
        currency: string, // Currency determined by frontend based on country
        operator?: string, // Operator selected by user on frontend if applicable
        otp?: string // Added for Orange Senegal OTP
    ): Promise<IPaymentIntent> {

        let endpointOperator = operator;

        // Determine the operator if not provided explicitly
        if (!endpointOperator) {
            const countryOperators = this.getFeexpayOperatorsForCountry(paymentIntent.countryCode!);
            if (countryOperators && countryOperators.length === 1) {
                endpointOperator = countryOperators[0];
                log.info(`Only one Feexpay operator found for ${paymentIntent.countryCode}, using: ${endpointOperator}`);
            } else {
                // If multiple operators exist but none selected, we cannot proceed reliably.
                // The validation in submitPaymentDetails should prevent this case.
                log.error(`Feexpay operator ambiguity for country ${paymentIntent.countryCode}. Operator selection required but missing.`);
                throw new Error('Operator selection is required for Feexpay payment in this country.');
            }
        }

        // Construct the dynamic endpoint
        const endpoint = `/transactions/public/requesttopay/${endpointOperator}`;
        log.info(`Constructed Feexpay endpoint: ${endpoint}`);

        // Simple validation of the operator string format
        if (!endpointOperator || !/^[a-z0-9_]+$/i.test(endpointOperator)) {
            log.error(`Invalid Feexpay operator format determined or provided: ${endpointOperator}`);
            throw new Error('Invalid payment operator specified.');
        }

        // Ensure phone number exists on the intent (should be validated earlier, but double-check)
        if (!paymentIntent.phoneNumber) {
            throw new Error('Internal error: Phone number missing for Feexpay initiation.');
        }

        // FeexPay v2 requires country+operator-prefixed phones (BJ MTN wants
        // "22901XXXXXXXX" = 13 chars). paymentIntent.phoneNumber is often the
        // short form (country + local, no operator prefix) collected at
        // checkout. Fetch userDetails EARLY so we can pick the richer of the
        // two sources — the one stored at signup usually has the operator
        // prefix while the one re-typed at checkout doesn't.
        const _preFetchUserDetails = await userServiceClient.getUserDetails(paymentIntent.userId);
        const intentPhoneDigits = paymentIntent.phoneNumber.replace(/\D/g, '');
        const userPhoneDigits = String(_preFetchUserDetails?.phoneNumber || '').replace(/\D/g, '');
        // Prefer whichever is longer AND at least 12 digits — the operator-prefixed form.
        let cleanedPhone = intentPhoneDigits;
        if (userPhoneDigits.length >= 12 && userPhoneDigits.length > intentPhoneDigits.length) {
            log.info(`FeexPay: using userDetails.phoneNumber (${userPhoneDigits.length} digits) instead of paymentIntent.phoneNumber (${intentPhoneDigits.length} digits) — richer format`);
            cleanedPhone = userPhoneDigits;
        }

        if (!cleanedPhone || !/^[0-9]+$/.test(cleanedPhone)) {
            log.error(`Could not derive FeexPay phoneNumber from intent="${paymentIntent.phoneNumber}" user="${_preFetchUserDetails?.phoneNumber}"`);
            throw new Error('Invalid phone number format provided.');
        }

        if (sandbox.isSandboxActive()) {
            // Request-to-pay: the phone was typed on our page — magic ending rules.
            // cleanedPhone, not the old phoneNumberAsInt: master reworked how the
            // FeexPay number is derived, and the magic ending reads these digits.
            return this.applySandboxPayin(paymentIntent, cleanedPhone, false);
        }

        // FeexPay v2 BJ payin format is `229` + fixed `01` + 8-digit-local
        // (13 chars total) regardless of operator (mtn/moov/celtiis_bj all
        // require the same "01"). Verified 2026-07-21 against every SUCCEEDED
        // BJ intent in prod. If we have the 11-char country+local form
        // ("22960138681"), inject "01" so the request meets v2's strict length
        // check.
        if (paymentIntent.countryCode === 'BJ' && cleanedPhone.length === 11 && cleanedPhone.startsWith('229')) {
            const local = cleanedPhone.substring(3);
            cleanedPhone = '229' + '01' + local;
            log.info(`FeexPay BJ: injected "01" prefix. Final phone: ${cleanedPhone}`);
        }

        // Log details before sending
        log.info(`Initiating FeexPay payment for sessionId: ${paymentIntent.sessionId}`);
        log.info(`FeexPay endpoint: ${endpoint}, amount: ${amount}, currency: ${currency}, phone: ${cleanedPhone}`);
        log.info(`FeexPay config: baseUrl=${config.feexpay.baseUrl}, shopId=${config.feexpay.shopId}`);

        const userDetails = _preFetchUserDetails;

        // FeexPay v2 caps `description` at 40 chars and validates
        // `phoneNumber` as a string of the exact operator-specific length
        // (e.g. BJ MTN requires 13 chars starting 22901). Numeric type is
        // rejected by their string-length check even when digits are right.
        // Old code sent "Subscription Payment for user <ObjectId>" (54 chars)
        // + phoneNumber as `number` — both fail v2. See CLAUDE.md 2026-07-21
        // for the payin failure incident that caught this.
        const shortSid = String(paymentIntent.sessionId || '').slice(-10);
        let description = `SBC subscription ${shortSid}`.trim();
        if (description.length > 40) description = description.slice(0, 40).trim();

        const requestBody: {
            shop: string;
            amount: number;
            phoneNumber: string;
            description: string;
            firstName: string;
            lastName: string;
            callback_info: any;
            otp?: string;
        } = {
            shop: config.feexpay.shopId,
            amount: amount,
            phoneNumber: cleanedPhone,
            description,
            firstName: userDetails?.name || "User",
            lastName: userDetails?.phoneNumber?.toString() || "SBC",
            callback_info: {
                sessionId: paymentIntent.sessionId,
                userId: paymentIntent.userId,
                userName: userDetails?.name || "User",
                userPhoneNumber: userDetails?.phoneNumber?.toString() || "SBC",
                userEmail: userDetails?.email || "no-email@sbc.com",
                userCountry: userDetails?.country || "N/A",
                userCity: userDetails?.city || "Unknown",
            },
        };

        // Add OTP to request body if operator is orange_sn and OTP is provided
        if (endpointOperator === 'orange_sn' && otp) {
            requestBody.otp = otp;
            log.info(`Orange SN: Added OTP to FeexPay request body.`);
        } else if (endpointOperator === 'orange_sn' && !otp) {
            log.error(`FeexPay operator is orange_sn but OTP is missing for session ${paymentIntent.sessionId}.`);
            // This case should ideally be prevented by client-side validation requiring OTP for orange_sn
            throw new Error('OTP is required for Orange Senegal payments.');
        }

        log.info(`FeexPay request body: ${JSON.stringify(requestBody)}`);

        try {
            // TEMPORARY DEBUG LOGGING - REMOVE AFTER VERIFICATION
            log.info(`[DEBUG] Using FeexPay API Key: "${config.feexpay.apiKey}"`);
            const authHeader = `Bearer ${config.feexpay.apiKey}`;
            log.info(`[DEBUG] Constructed FeexPay Authorization Header: "${authHeader}"`);
            // END TEMPORARY DEBUG LOGGING

            const response = await axios.post(
                `${config.feexpay.baseUrl}${endpoint}`, // Use dynamically constructed endpoint
                requestBody,
                {
                    headers: {
                        Authorization: authHeader,
                        'Content-Type': 'application/json'
                    }
                }
            );

            log.info(`FeexPay response status: ${response.status}`);
            log.info(`FeexPay response data: ${JSON.stringify(response.data)}`);

            // Update payment intent with gateway response data
            const updateData: Partial<IPaymentIntent> = {
                gatewayPaymentId: response.data.reference,
                gatewayCheckoutUrl: response.data.payment_url || undefined, // May not exist for request-to-pay
                status: PaymentStatus.PENDING_PROVIDER, // Assume pending until webhook confirms
                gatewayRawResponse: response.data
            };

            // Update using repository
            const updatedIntent = await paymentIntentRepository.updateBySessionId(
                paymentIntent.sessionId,
                updateData
            );

            if (!updatedIntent) {
                throw new Error('Failed to update payment intent after FeexPay initiation');
            }

            return updatedIntent;
        } catch (error: any) {
            log.error(`FeexPay payment initiation failed for sessionId: ${paymentIntent.sessionId}`);
            if (error.response) {
                log.error(`FeexPay API Error: status=${error.response.status}, data=${JSON.stringify(error.response.data)}`);
            } else if (error.request) {
                log.error(`FeexPay no response received: ${error.message}`);
            } else {
                log.error(`FeexPay request setup error: ${error.message}`);
            }
            // Don't set status to ERROR here; let submitPaymentDetails handle it.
            // The reason is recorded here, while the provider's answer is at hand.
            await paymentIntentRepository.recordFailure(paymentIntent.sessionId, failureFromError(error, { step: 'initiate', gateway: PaymentGateway.FEEXPAY }));
            throw Object.assign(new Error('Failed to initiate FeexPay payment'), { failureRecorded: true });
        }
    }

    private async initiateLygosPayment(paymentIntent: IPaymentIntent, amount: number, currency: string): Promise<IPaymentIntent> {
        try {
            const response = await axios.post(
                `${config.lygos.baseUrl}/gateway`,
                {
                    amount: amount,
                    currency: currency,
                    shop_name: config.lygos.shopName,
                    order_id: paymentIntent.sessionId,
                    message: `${paymentIntent.subscriptionType} - ${paymentIntent.subscriptionPlan}`,
                    success_url: `${config.frontendUrl}/payment-success?sessionId=${paymentIntent.sessionId}`,
                    failure_url: `${config.frontendUrl}/payment-failure?sessionId=${paymentIntent.sessionId}`
                },
                {
                    headers: {
                        'api-key': config.lygos.apiKey,
                        'Content-Type': 'application/json'
                    }
                }
            );

            // Update payment intent with gateway response data
            const updateData = {
                gatewayPaymentId: response.data.id,
                gatewayCheckoutUrl: response.data.link,
                status: PaymentStatus.PENDING_PROVIDER,
                gatewayRawResponse: response.data
            };

            // Update using repository
            const updatedIntent = await paymentIntentRepository.updateBySessionId(
                paymentIntent.sessionId,
                updateData
            );

            if (!updatedIntent) {
                throw new Error('Failed to update payment intent after Lygos initiation');
            }

            return updatedIntent;
        } catch (error) {
            log.error('Lygos payment initiation failed:', error);
            throw new Error('Failed to initiate Lygos payment');
        }
    }

    private async initiateMoneyFusionPayment(paymentIntent: IPaymentIntent, amount: number, currency: string): Promise<IPaymentIntent> {
        try {
            log.info(`Initiating MoneyFusion payment for sessionId: ${paymentIntent.sessionId}, amount: ${amount} ${currency}`);

            if (sandbox.isSandboxActive()) {
                // MoneyFusion is hosted-checkout: the payment phone is normally
                // entered on MF's page, which the sandbox has no equivalent of —
                // so the sandbox checkout page plays the provider's role.
                return await this.applySandboxPayin(paymentIntent, paymentIntent.phoneNumber || '', true);
            }

            // MoneyFusion's `numeroSend` is the contact phone, not the payment phone
            // (the payment phone is entered on MoneyFusion's hosted checkout). Use the
            // user's account phone — fall back to whatever the intent has for guests.
            let contactPhone = paymentIntent.phoneNumber;
            let customerName = 'Customer';
            if (paymentIntent.userId) {
                const userDetails = await userServiceClient.getUserDetails(paymentIntent.userId.toString());
                if (userDetails?.phoneNumber) {
                    contactPhone = userDetails.phoneNumber.toString();
                }
                if (userDetails?.name) {
                    customerName = userDetails.name;
                }
            }

            if (!contactPhone) {
                throw new Error('Aucun numéro de téléphone n\'est associé à ce compte. Veuillez ajouter un numéro à votre profil avant de payer.');
            }

            // MoneyFusion's totalPrice is in XOF francs (XAF 1:1) for every
            // country; its checkout converts to the payer's currency itself (see
            // MF_PAYIN_CURRENCY). Never send a converted amount.
            const countryCode = paymentIntent.countryCode;
            if (!['XAF', 'XOF'].includes(String(currency).toUpperCase())) {
                throw new Error(`MoneyFusion payin must be in XAF/XOF, got ${amount} ${currency}`);
            }
            const mfAmount = amount;
            const mfCurrency = String(currency).toUpperCase();
            const mfLocalCurrency = getMoneyFusionPayinCurrency(countryCode || '');

            const webhookUrl = `${config.selfBaseUrl}/api/payments/webhooks/moneyfusion`;
            const returnUrl = `${config.paymentServiceBaseUrl}/payment/status/${paymentIntent.sessionId}`;

            const result = await moneyFusionService.initiatePayment({
                amount: mfAmount,
                phoneNumber: contactPhone,
                customerName,
                returnUrl,
                webhookUrl,
                personalInfo: { sessionId: paymentIntent.sessionId, userId: paymentIntent.userId?.toString() },
            });

            if (!result.success || !result.token) {
                throw Object.assign(new Error(result.message || 'MoneyFusion payment initiation failed'), { providerRefusal: true });
            }

            const updateData: UpdatePaymentIntentInput = {
                gatewayPaymentId: result.token,
                gatewayCheckoutUrl: result.checkoutUrl,
                status: PaymentStatus.PENDING_PROVIDER,
                gatewayRawResponse: result as any,
                // Record what we actually sent to MF so the webhook handler can store
                // paidCurrency without re-deriving it, and so audits can trace currency
                // mismatches without spelunking the gateway response.
                metadata: {
                    ...(paymentIntent.metadata || {}),
                    mfPayinCurrency: mfCurrency,
                    mfPayinAmount: mfAmount,
                    mfPayinCountry: countryCode,
                    // What MoneyFusion's checkout shows the payer (it converts itself).
                    mfLocalCurrency,
                    originalAmount: amount,
                    originalCurrency: currency,
                },
            };

            const updated = await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, updateData);
            if (!updated) throw new Error('Failed to update payment intent after MoneyFusion initiation');

            return updated;
        } catch (error: any) {
            log.error(`MoneyFusion payment initiation failed for session ${paymentIntent.sessionId}: ${error.message}`);
            await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                status: PaymentStatus.FAILED,
                gatewayRawResponse: { error: error.message } as any,
            });
            await paymentIntentRepository.recordFailure(paymentIntent.sessionId, failureFromError(error, { step: 'initiate', gateway: PaymentGateway.MONEYFUSION }));
            error.failureRecorded = true;
            throw error;
        }
    }

    /**
     * MoneyFusion payin webhook. MF signs nothing, so the webhook is only a hint
     * (REC-06): the outcome applied is the one MF's own status endpoint
     * (paiementNotif/<tokenPay>) gives, and a success is applied only when its
     * amount and our session (personal_Info) match the intent; otherwise the
     * intent is left as it is and a case goes to finance. `verified` is that
     * status answer when the caller (PayinReconciler) already has it.
     */
    public async handleMoneyFusionPayinWebhook(payload: any, verified?: any): Promise<void> {
        const { event, tokenPay } = payload || {};

        // MoneyFusion delivers both payin AND payout webhooks to the same globally-
        // configured URL in their dashboard, ignoring the per-payout webhookUrl we pass
        // when initiating a payout. Route by event prefix so payout events reach the
        // payout handler (which marks COMPLETED + debits the wallet).
        if (typeof event === 'string' && event.startsWith('payout.')) {
            log.info(`MoneyFusion webhook: routing payout event "${event}" to payout handler (tokenPay=${tokenPay})`);
            return this.handleMoneyFusionPayoutWebhook(payload);
        }

        log.info(`MoneyFusion payin webhook received: event=${event}, tokenPay=${tokenPay}`);
        if (!tokenPay) return;

        const paymentIntent = await paymentIntentRepository.findByGatewayPaymentId(tokenPay, PaymentGateway.MONEYFUSION);
        if (!paymentIntent) {
            log.warn(`MoneyFusion payin webhook: Payment intent not found for token ${tokenPay}`);
            return;
        }
        if (paymentIntent.status === PaymentStatus.SUCCEEDED || paymentIntent.status === PaymentStatus.FAILED) {
            log.info(`MoneyFusion payin webhook: Payment already in final state ${paymentIntent.status}, skipping`);
            return;
        }

        const hinted = moneyFusionService.mapPayinWebhookStatus(event);
        if (hinted === 'pending') {
            log.info(`MoneyFusion payin webhook: pending hint for ${paymentIntent.sessionId}, nothing to apply`);
            return;
        }

        // Ask MoneyFusion what really happened (sandbox references are their own answer).
        let data = verified;
        // MONEYFUSION_PAYIN_TRUST_WEBHOOK_SINCE (ISO date, 2026-11-30): MoneyFusion blocked the
        // prod server's IP, so its status endpoint cannot answer. For payments created at or after
        // that date the webhook itself is the answer (as before the release): its amount still has
        // to match, and the payment is marked `metadata.mfTrustedWebhook` so finance can re-check it
        // with MoneyFusion later. MF signs nothing: keep this window short. Unset = off.
        const trustSince = moneyFusionTrustWebhookSince();
        const trusted = !data && trustSince !== null && !(sandbox.isSandboxActive() && sandbox.isSandboxRef(tokenPay))
            && paymentIntent.createdAt != null && new Date(paymentIntent.createdAt as any).getTime() >= trustSince.getTime();
        if (trusted) {
            data = {
                statut: hinted === 'completed' ? 'paid' : 'failure',
                Montant: payload.Montant ?? payload.montant, frais: payload.frais, personal_Info: payload.personal_Info,
                trustedWebhook: true,
            };
            log.warn(`MoneyFusion payin ${paymentIntent.sessionId}: webhook "${event}" trusted without the status check (MONEYFUSION_PAYIN_TRUST_WEBHOOK_SINCE).`);
        }
        if (!data) {
            if (sandbox.isSandboxActive() && sandbox.isSandboxRef(tokenPay)) {
                data = { statut: sandbox.refStatusNow(tokenPay) === 'completed' ? 'paid' : 'failure', sandbox: true };
            } else {
                data = await moneyFusionService.checkPaymentStatus(tokenPay);
            }
        }
        if (!data) {
            log.warn(`MoneyFusion payin ${paymentIntent.sessionId}: status endpoint gave no answer; webhook "${event}" not applied (the reconciler retries).`);
            return;
        }
        const statut = String(data.statut ?? data.status ?? '').toLowerCase();
        const confirmed = statut === 'paid' || statut === 'success' || statut === 'completed';
        const refused = statut === 'failure' || statut === 'cancelled' || statut === 'no paid';
        if (!confirmed && !refused) {
            log.info(`MoneyFusion payin ${paymentIntent.sessionId}: MF says "${statut}", webhook "${event}" not applied`);
            return;
        }

        if (confirmed && !data.sandbox) {
            const check = this.moneyFusionPayinConcordance(paymentIntent, data);
            if (!check.ok) {
                log.error(`MoneyFusion payin ${paymentIntent.sessionId} confirmed by MF but not concordant: ${check.reason}. Sent to review.`);
                await PaymentIntentModel.updateOne(
                    { sessionId: paymentIntent.sessionId },
                    { $set: { 'metadata.mfReview': { at: new Date(), reason: check.reason, montant: data.Montant ?? null } } },
                );
                void openSupportCase({
                    type: check.amountMismatch ? 'amount_mismatch' : 'activation',
                    dedupKey: `payin:${paymentIntent.sessionId}:${check.amountMismatch ? 'amount' : 'review'}`,
                    severity: 'critical',
                    subject: { userId: String(paymentIntent.userId), sessionId: paymentIntent.sessionId, gateway: 'moneyfusion' },
                    summary: `Paiement MoneyFusion confirmé mais non concordant (${check.reason}) : non appliqué, à vérifier.`,
                    details: { tokenPay, montant: data.Montant ?? null, expected: check.expected },
                });
                return;
            }
        }

        const newPaymentStatus = confirmed ? PaymentStatus.SUCCEEDED : PaymentStatus.FAILED;
        // Montant is in the unit we sent totalPrice in, recorded on the intent at
        // initiation: XAF/XOF since 2026-11-19 (older RDC/Guinée intents recorded
        // USD/GNF).
        const paidCurrency = paymentIntent.metadata?.mfPayinCurrency || paymentIntent.currency;
        const paidAmount = Number(data.Montant ?? payload.Montant ?? paymentIntent.amount);

        // One conditional write: of two deliveries (or a delivery and the reconciler) only one completes it.
        const updated = await paymentIntentRepository.addWebhookEvent(paymentIntent.sessionId, newPaymentStatus, { ...payload, verifiedStatus: statut });
        if (!updated) {
            log.info(`MoneyFusion payin ${paymentIntent.sessionId}: already moved by another delivery`);
            return;
        }
        await PaymentIntentModel.updateOne({ sessionId: paymentIntent.sessionId }, {
            $set: { paidAmount, paidCurrency, ...(data.trustedWebhook ? { 'metadata.mfTrustedWebhook': { at: new Date(), event } } : {}) },
        });
        await this.handlePaymentCompletion({ ...(updated as any).toObject?.() ?? updated, paidAmount, paidCurrency } as IPaymentIntent);
    }

    /** Amount (to the unit, Montant + frais) and our session id in MF's status answer must match the intent. */
    private moneyFusionPayinConcordance(intent: IPaymentIntent, data: any): { ok: boolean; amountMismatch: boolean; reason: string; expected: number } {
        const expected = Number(intent.metadata?.mfPayinAmount ?? intent.amount ?? 0);
        const paid = moneyFusionPayinGross(data);
        if (!Number.isFinite(paid) || !(paid > 0)) {
            return { ok: false, amountMismatch: false, reason: 'montant absent de la réponse MoneyFusion', expected };
        }
        if (paid < expected - 1) {
            return { ok: false, amountMismatch: true, reason: `montant payé ${paid}, attendu ${expected}`, expected };
        }
        const info = Array.isArray(data?.personal_Info) ? data.personal_Info[0] : data?.personal_Info;
        if (info?.sessionId && String(info.sessionId) !== intent.sessionId) {
            return { ok: false, amountMismatch: false, reason: `session ${info.sessionId} au lieu de ${intent.sessionId}`, expected };
        }
        return { ok: true, amountMismatch: false, reason: 'concordant', expected };
    }

    /**
     * Replay any payout webhooks that arrived before we finished storing
     * tokenPay on the transaction. Called immediately after tokenPay is
     * persisted; safe to call for any provider — it's a no-op unless a
     * matching buffered payload exists.
     *
     * Idempotent: handleMoneyFusionPayoutWebhook checks
     * transaction.status !== COMPLETED before applying the debit, so
     * replaying + a late "real" webhook + this replay together will not
     * double-debit.
     */
    public async replayBufferedPayoutWebhook(
        provider: 'MoneyFusion' | 'CinetPay' | 'FeexPay',
        tokenPay: string,
    ): Promise<void> {
        if (!tokenPay) return;
        try {
            const buffered = await pendingPayoutWebhookModel.findOne({ tokenPay, provider, processed: false });
            if (!buffered) return;
            log.info(`Replaying buffered ${provider} payout webhook for tokenPay=${tokenPay} (buffered ${((Date.now() - buffered.receivedAt.getTime()) / 1000).toFixed(2)}s ago)`);
            try {
                buffered.replayAttempts = (buffered.replayAttempts || 0) + 1;
                if (provider === 'MoneyFusion') {
                    await this.handleMoneyFusionPayoutWebhook(buffered.payload);
                } else {
                    // Only MF race is known in prod today. Other providers can plug in
                    // their own handlers here as buffering is added for them.
                    log.warn(`Buffered payout webhook replay requested for unsupported provider ${provider}; leaving as pending.`);
                    buffered.lastReplayError = 'No replay handler wired for this provider';
                    await buffered.save();
                    return;
                }
                buffered.processed = true;
                buffered.processedAt = new Date();
                buffered.lastReplayError = undefined;
                await buffered.save();
            } catch (replayErr: any) {
                buffered.lastReplayError = replayErr.message || String(replayErr);
                await buffered.save().catch(() => { /* swallow — main error already logged */ });
                log.error(`Buffered payout webhook replay failed for tokenPay=${tokenPay}: ${replayErr.message}`);
            }
        } catch (queryErr: any) {
            log.error(`Failed to query pending payout webhook buffer for tokenPay=${tokenPay}: ${queryErr.message}`);
        }
    }

    public async handleMoneyFusionPayoutWebhook(payload: any): Promise<void> {
        const { event, tokenPay } = payload;
        log.info(`MoneyFusion payout webhook received: event=${event}, tokenPay=${tokenPay}`);

        if (!tokenPay) {
            log.warn(`MoneyFusion payout webhook received without tokenPay; ignoring. Payload: ${JSON.stringify(payload)}`);
            return;
        }

        // Find the transaction by the MoneyFusion token stored in externalTransactionId
        const transaction = await transactionRepository.findByExternalId(tokenPay);
        log.info(
            `[WITHDRAWAL-TRACE] MoneyFusion payout webhook event=${event} token=${tokenPay} `
            + `matched=${transaction ? transaction.transactionId : 'NONE'}`,
        );
        if (!transaction) {
            // Race: MF fires the webhook basically the same instant they return
            // tokenPay in the /withdraw response, and can arrive before our own
            // code finishes storing tokenPay on the tx. Buffer the payload so
            // the initiation code can replay it right after it saves tokenPay
            // (see replayBufferedPayoutWebhook below). Return normally so MF
            // doesn't retry-storm us — the buffer is the retry mechanism.
            try {
                await pendingPayoutWebhookModel.create({
                    tokenPay,
                    provider: 'MoneyFusion',
                    payload,
                    receivedAt: new Date(),
                    processed: false,
                });
                log.info(`MoneyFusion payout webhook buffered for later replay: tokenPay=${tokenPay} (transaction not yet stored)`);
            } catch (bufErr: any) {
                log.error(`Failed to buffer MoneyFusion payout webhook for tokenPay=${tokenPay}: ${bufErr.message}`);
            }
            return;
        }

        const status = moneyFusionService.mapPayoutWebhookStatus(event);

        // MoneyFusion signs nothing and has no payout status API: the webhook is a
        // hint (REC-06). It completes a withdrawal only when its amount AND number
        // match what we sent, on top of the tokenPay that found it; anything less
        // goes to review with the funds still reserved. Debit-on-success: the
        // wallet is debited (reservation converted) only on that completion.
        if (status === 'completed') {
            const evidence = this.moneyFusionPayoutConcordance(transaction, payload);
            if (!evidence.concordant) {
                log.warn(`MoneyFusion payout webhook for ${transaction.transactionId} not applied: ${evidence.reason}`);
                await TransactionModel.updateOne(
                    { transactionId: transaction.transactionId },
                    { $set: { 'metadata.mfWebhookReview': { at: new Date(), event, reason: evidence.reason, received: evidence.received } } },
                );
                void openSupportCase({
                    type: evidence.amountMismatch ? 'amount_mismatch' : 'withdrawal_divergence',
                    dedupKey: `withdrawal:${transaction.transactionId}:divergence`,
                    severity: evidence.amountMismatch ? 'critical' : 'warning',
                    subject: { userId: transaction.userId.toString(), transactionId: transaction.transactionId, gateway: 'moneyfusion' },
                    summary: `Webhook MoneyFusion « terminé » non appliqué : ${evidence.reason}. Vérifier sur le tableau de bord MoneyFusion (tokenPay ${tokenPay}).`,
                    details: { tokenPay, event, received: evidence.received, expected: evidence.expected },
                });
                return;
            }
            // FAILED included: a real success may follow a failure decided by hand or by
            // an error; it is debited once under withdrawal:<txId> and opens a case.
            const done = await completeWithdrawal(transaction.transactionId, {
                from: [...COMPLETABLE_STATUSES, TransactionStatus.FAILED], source: 'moneyfusion-payout-webhook',
                set: { 'metadata.mfWebhookEvidence': evidence.received },
            });
            if (done) {
                log.info(`MoneyFusion payout completed: ${transaction.transactionId}; wallet settled for user ${transaction.userId}`);
                pushWithdrawalResult(transaction, 'completed');
            }
        } else if (status === 'failed') {
            // A "cancelled" is a hint too: anyone can post it, and failing on it would
            // free the money while the real payout may have gone through. Only a
            // sandbox reference is its own proof; otherwise finance checks the MF
            // dashboard and fails it by hand (manual-fail / regularize).
            if (sandbox.isSandboxActive() && sandbox.isSandboxRef(tokenPay)) {
                await this.handleFailedWithdrawal(transaction.transactionId, `MoneyFusion reported failure: ${event}`, tokenPay);
                return;
            }
            log.warn(`MoneyFusion payout "${event}" for ${transaction.transactionId} not applied: sent to review, funds stay reserved`);
            const flagged = await TransactionModel.updateOne(
                { transactionId: transaction.transactionId, status: { $in: COMPLETABLE_STATUSES } },
                { $set: { 'metadata.mfWebhookReview': { at: new Date(), event, reason: 'cancelled webhook (unverifiable)' } } },
            );
            if (flagged.matchedCount !== 1) return; // already final: nothing to review
            void openSupportCase({
                type: 'withdrawal_divergence', dedupKey: `withdrawal:${transaction.transactionId}:mf-cancelled`, severity: 'warning',
                subject: { userId: transaction.userId.toString(), transactionId: transaction.transactionId, gateway: 'moneyfusion' },
                summary: `MoneyFusion annonce l'annulation du retrait (tokenPay ${tokenPay}) : à vérifier sur le tableau de bord MoneyFusion avant de le marquer échoué.`,
                details: { tokenPay, event },
            });
        } else {
            log.info(`MoneyFusion payout webhook: pending/no-op for ${transaction.transactionId} (event="${event}"), no status change`);
        }
    }

    /**
     * Does a MoneyFusion payout webhook carry the amount and the number we sent?
     * Field names vary between MF payloads, so several spellings are read. A real
     * one (prod, 2026-11-21): `{event, tokenPay, montant: <gross>, numeroRetrait:
     * "6XXXXXXXX", moyen: "orange-cm", webhook_url, createdAt}`, montant being our
     * gross. The amount may be MF's gross figure (what its dashboard shows) or the
     * net we sent; both are accepted to the franc. Sandbox references are their own proof.
     */
    private moneyFusionPayoutConcordance(tx: ITransaction, payload: any): {
        concordant: boolean; amountMismatch: boolean; reason: string;
        received: Record<string, unknown>; expected: Record<string, unknown>;
    } {
        const tokenPay = payload?.tokenPay;
        if (sandbox.isSandboxActive() && sandbox.isSandboxRef(tokenPay)) {
            return { concordant: true, amountMismatch: false, reason: 'sandbox reference', received: { tokenPay }, expected: {} };
        }
        const pick = (...vals: unknown[]) => vals.find((v) => v !== undefined && v !== null && v !== '');
        const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
        const rawAmount = pick(payload?.Montant, payload?.montant, payload?.amount, data.Montant, data.montant, data.amount);
        // Real payout webhooks carry the number as `numeroRetrait` (prod logs, 2026-11-21).
        const rawNumber = pick(payload?.numeroRetrait, payload?.numeroSend, payload?.phone, payload?.numero, payload?.numeroCompte, payload?.number,
            data.numeroRetrait, data.numeroSend, data.phone, data.numero, data.numeroCompte);
        const gross = Math.abs(tx.amount);
        const net = Math.round((gross - (tx.fee || 0)) * 100) / 100;
        const amount = rawAmount === undefined ? undefined : Number(String(rawAmount).replace(/[^\d.]/g, ''));
        const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
        const ours = digits(tx.metadata?.accountInfo?.fullMomoNumber);
        const theirs = digits(rawNumber);
        const amountOk = amount !== undefined && Number.isFinite(amount) && (Math.abs(amount - net) <= 1 || Math.abs(amount - gross) <= 1);
        const numberOk = !!theirs && !!ours && theirs.slice(-8) === ours.slice(-8);
        const received = { tokenPay, amount: rawAmount ?? null, number: rawNumber ? `…${theirs.slice(-4)}` : null };
        const expected = { net, gross, number: ours ? `…${ours.slice(-4)}` : null };
        if (rawAmount !== undefined && !amountOk) {
            return { concordant: false, amountMismatch: true, reason: `montant reçu ${rawAmount}, attendu ${net} (net) ou ${gross} (brut)`, received, expected };
        }
        if (rawNumber !== undefined && !numberOk) {
            return { concordant: false, amountMismatch: false, reason: 'numéro du webhook différent du numéro de retrait', received, expected };
        }
        // MF's payout payload fields are not documented: strict mode (default) wants both
        // amount and number. MONEYFUSION_PAYOUT_STRICT_MATCH=false accepts the tokenPay
        // match alone, as before support phase 2 (a present but wrong value is still refused).
        if (process.env.MONEYFUSION_PAYOUT_STRICT_MATCH === 'false') {
            return { concordant: true, amountMismatch: false, reason: 'tokenPay (strict match off)', received, expected };
        }
        if (!amountOk || !numberOk) {
            return { concordant: false, amountMismatch: false, reason: 'le webhook ne contient pas le montant et le numéro à comparer', received, expected };
        }
        return { concordant: true, amountMismatch: false, reason: 'tokenPay, montant et numéro concordants', received, expected };
    }

    /**
     * Manually complete a MoneyFusion withdrawal that's stuck in PROCESSING because
     * MoneyFusion never sends payout webhooks. The admin has confirmed (out-of-band,
     * e.g. via MF's web dashboard or recipient confirmation) that the payout
     * actually succeeded; we now apply the same debit-on-success bookkeeping the
     * webhook handler WOULD have run if MF delivered one.
     *
     * Per Rufus 2026-06-24:
     *   "quand je valide le retrait je débite leur solde directement"
     *
     * Guard rails:
     *   - Only applies to MoneyFusion-serviceProvider transactions (refuses others
     *     because their webhooks DO arrive, no manual override needed)
     *   - Only from PROCESSING (or admin-approved PENDING already-routed state) —
     *     refuses for PENDING_OTP_VERIFICATION / PENDING_ADMIN_APPROVAL / COMPLETED
     *   - Idempotent on COMPLETED (returns success without re-debiting)
     *   - Stamps metadata.manualCompletion with adminId + reason for audit
     */
    public async manualCompleteMoneyFusionWithdrawal(
        transactionId: string,
        adminId: string,
        adminNotes?: string,
    ): Promise<{ success: boolean; transaction?: any; error?: string }> {
        const transaction = await transactionRepository.findByTransactionId(transactionId);
        if (!transaction) {
            return { success: false, error: 'Transaction not found' };
        }
        if (transaction.type !== TransactionType.WITHDRAWAL) {
            return { success: false, error: 'Transaction is not a withdrawal' };
        }
        // serviceProvider is only written by the same block that stores the MF
        // tokenPay. When the payout response is lost that block never runs, so the
        // field stays unset on exactly the transactions that need reconciling —
        // which made this tool refuse the ones it exists for. Fall back to
        // metadata.selectedPayoutService, which is written at routing time.
        // Same shape as the CinetPay $or documented in CLAUDE.md.
        const provider = transaction.serviceProvider || (transaction.metadata as any)?.selectedPayoutService;
        if (provider !== 'MoneyFusion') {
            return { success: false, error: `Manual completion is only for MoneyFusion withdrawals (this is ${provider || 'unknown'})` };
        }
        if (transaction.status === TransactionStatus.COMPLETED) {
            log.info(`Manual completion of MF withdrawal ${transactionId}: already COMPLETED, no-op`);
            return { success: true, transaction };
        }
        if (
            transaction.status !== TransactionStatus.PROCESSING &&
            transaction.status !== TransactionStatus.PENDING
        ) {
            return {
                success: false,
                error: `Cannot manually complete withdrawal in status '${transaction.status}'. Only PROCESSING or PENDING transactions can be manually completed.`,
            };
        }

        // Apply the same bookkeeping as the (never-arriving) success webhook would,
        // as one conditional transition: two clicks (or a click racing a webhook)
        // debit once.
        const done = await completeWithdrawal(transactionId, {
            from: [TransactionStatus.PROCESSING, TransactionStatus.PENDING],
            source: `admin-manual-complete:${adminId}`,
            set: {
                'metadata.manualCompletion': {
                    by: adminId,
                    at: new Date().toISOString(),
                    notes: adminNotes || null,
                    reason: 'MoneyFusion does not deliver payout webhooks; admin confirmed payout out-of-band',
                },
            },
        });
        if (!done) {
            const current = await transactionRepository.findByTransactionId(transactionId);
            if (current?.status === TransactionStatus.COMPLETED) return { success: true, transaction: current };
            return { success: false, error: `Withdrawal status changed meanwhile (now '${current?.status}'); nothing applied.` };
        }
        log.info(`Admin ${adminId} manually completed MoneyFusion withdrawal ${transactionId}; wallet settled for user ${transaction.userId}`);
        pushWithdrawalResult(transaction, 'completed');

        const updated = await transactionRepository.findByTransactionId(transactionId);
        return { success: true, transaction: updated };
    }

    /**
     * Mark a stuck MoneyFusion withdrawal as FAILED — same shape as
     * manualCompleteMoneyFusionWithdrawal but routes through handleFailedWithdrawal
     * (which is what the webhook would have triggered). Use when the admin knows
     * the payout did NOT actually succeed at MF's end (e.g. recipient never
     * received funds, MF dashboard shows échec).
     *
     * Wallet behavior: no debit (consistent with debit-on-success pattern —
     * wallet was never debited, no refund needed). The transaction is just
     * marked FAILED so the user can retry.
     */
    public async manualFailMoneyFusionWithdrawal(
        transactionId: string,
        adminId: string,
        reason: string,
    ): Promise<{ success: boolean; transaction?: any; error?: string }> {
        if (!reason || !reason.trim()) {
            return { success: false, error: 'Reason is required when marking a withdrawal as failed' };
        }
        const transaction = await transactionRepository.findByTransactionId(transactionId);
        if (!transaction) {
            return { success: false, error: 'Transaction not found' };
        }
        if (transaction.type !== TransactionType.WITHDRAWAL) {
            return { success: false, error: 'Transaction is not a withdrawal' };
        }
        // Same fallback as manualComplete: serviceProvider is unset on precisely the
        // transactions that need reconciling.
        const provider = transaction.serviceProvider || (transaction.metadata as any)?.selectedPayoutService;
        if (provider !== 'MoneyFusion') {
            return { success: false, error: `Manual fail is only for MoneyFusion withdrawals (this is ${transaction.serviceProvider || 'unknown'})` };
        }
        if (transaction.status === TransactionStatus.FAILED) {
            log.info(`Manual fail of MF withdrawal ${transactionId}: already FAILED, no-op`);
            return { success: true, transaction };
        }
        if (transaction.status === TransactionStatus.COMPLETED) {
            return { success: false, error: 'Cannot mark a COMPLETED withdrawal as failed' };
        }
        if (
            transaction.status !== TransactionStatus.PROCESSING &&
            transaction.status !== TransactionStatus.PENDING
        ) {
            return {
                success: false,
                error: `Cannot manually fail withdrawal in status '${transaction.status}'.`,
            };
        }

        await this.handleFailedWithdrawal(
            transactionId,
            `Admin ${adminId} manually marked failed: ${reason}`,
            transaction.externalTransactionId,
        );
        log.info(`Admin ${adminId} manually failed MoneyFusion withdrawal ${transactionId}; reason: ${reason}`);

        const updated = await transactionRepository.findByTransactionId(transactionId);
        return { success: true, transaction: updated };
    }

    /**
     * Reconcile a stuck CinetPay withdrawal by asking CinetPay's own status API
     * for the current verdict, then applying the same bookkeeping the (never-
     * arriving) webhook would have. Different pattern from the MoneyFusion
     * equivalents above: with MF the admin verifies out-of-band and asserts the
     * result; with CinetPay we query their API directly, so the "verification"
     * is deterministic — admin just clicks and the right thing happens.
     *
     * Per CinetPay's own /v1/transfer docs:
     *   "En pratique, [utiliser le statut de transaction] peut être utile lorsque
     *   les notifications ne sont pas envoyées."
     * → CinetPay explicitly recommends polling the status API as fallback when
     * their notification webhook doesn't arrive. That's what this method does.
     *
     * Guard rails:
     *   - Only applies to CinetPay-routed withdrawals in PROCESSING/PENDING
     *   - Idempotent on COMPLETED / FAILED (returns success no-op)
     *   - Refuses transactions without an externalTransactionId (can't verify)
     *   - Stamps metadata.reconciliation with { by, at, cinetpayStatus }
     */
    public async reconcileCinetPayWithdrawal(
        transactionId: string,
        adminId: string,
    ): Promise<{
        success: boolean;
        transaction?: any;
        action?: 'completed' | 'failed' | 'still-pending' | 'no-op';
        cinetpayStatus?: string;
        error?: string;
    }> {
        const transaction = await transactionRepository.findByTransactionId(transactionId);
        if (!transaction) {
            return { success: false, error: 'Transaction not found' };
        }
        if (transaction.type !== TransactionType.WITHDRAWAL) {
            return { success: false, error: 'Transaction is not a withdrawal' };
        }
        // CinetPay-routed detection — check both serviceProvider and metadata (some
        // older transactions have `metadata.selectedPayoutService: "CinetPay"` but
        // `serviceProvider: null` due to a pre-existing gap where CinetPay never
        // stamped the top-level field on approval).
        const isCinetPay = transaction.serviceProvider === 'CinetPay'
            || transaction.metadata?.selectedPayoutService === 'CinetPay';
        if (!isCinetPay) {
            return { success: false, error: `Not a CinetPay withdrawal (serviceProvider=${transaction.serviceProvider || 'null'})` };
        }
        if (!transaction.externalTransactionId) {
            return { success: false, error: 'Transaction has no CinetPay tokenPay — cannot verify status' };
        }
        if (transaction.status === TransactionStatus.COMPLETED) {
            return { success: true, action: 'no-op', transaction };
        }
        if (transaction.status === TransactionStatus.FAILED) {
            return { success: true, action: 'no-op', transaction };
        }
        if (
            transaction.status !== TransactionStatus.PROCESSING &&
            transaction.status !== TransactionStatus.PENDING
        ) {
            return { success: false, error: `Cannot reconcile a withdrawal in status '${transaction.status}'` };
        }

        // Query CinetPay for the current status of this transfer.
        const country = transaction.metadata?.accountInfo?.countryCode || undefined;
        let verified: any;
        try {
            verified = await cinetpayPayoutService.checkPayoutStatus(
                transaction.externalTransactionId,
                country,
            );
        } catch (err: any) {
            log.error(`CinetPay status check failed for ${transactionId} (tokenPay=${transaction.externalTransactionId}): ${err.message}`);
            return { success: false, error: `CinetPay status API error: ${err.message}` };
        }
        if (!verified) {
            return { success: false, error: 'CinetPay returned no status for this transfer' };
        }

        const cinetpayStatus = verified.status;

        // Apply based on CinetPay's verdict
        if (cinetpayStatus === 'completed') {
            const done = await completeWithdrawal(transactionId, {
                from: [TransactionStatus.PROCESSING, TransactionStatus.PENDING],
                source: `admin-reconcile-cinetpay:${adminId}`,
                set: { 'metadata.reconciliation': {
                    by: adminId,
                    at: new Date().toISOString(),
                    source: 'CinetPay status API',
                    cinetpayStatus,
                    cinetpayComment: verified.comment || null,
                    reason: 'CinetPay never called notify webhook; verified via status API per their docs recommendation',
                } },
            });
            if (!done) {
                const current = await transactionRepository.findByTransactionId(transactionId);
                return { success: true, action: 'no-op', cinetpayStatus, transaction: current };
            }
            log.info(`Admin ${adminId} reconciled CinetPay withdrawal ${transactionId} as COMPLETED; wallet settled for user ${transaction.userId}`);
            pushWithdrawalResult(transaction, 'completed');
            const updated = await transactionRepository.findByTransactionId(transactionId);
            return { success: true, action: 'completed', cinetpayStatus, transaction: updated };
        }

        if (cinetpayStatus === 'failed') {
            await this.handleFailedWithdrawal(
                transactionId,
                `CinetPay status API reported failure${verified.comment ? ': ' + verified.comment : ''}`,
                transaction.externalTransactionId,
            );
            await transactionRepository.update(transaction._id, {
                'metadata.reconciliation': {
                    by: adminId,
                    at: new Date().toISOString(),
                    source: 'CinetPay status API',
                    cinetpayStatus,
                    cinetpayComment: verified.comment || null,
                    reason: 'CinetPay never called notify webhook; verified failed via status API',
                },
            });
            log.info(`Admin ${adminId} reconciled CinetPay withdrawal ${transactionId} as FAILED`);
            const updated = await transactionRepository.findByTransactionId(transactionId);
            return { success: true, action: 'failed', cinetpayStatus, transaction: updated };
        }

        // Still pending on CinetPay's side — nothing to do
        log.info(`CinetPay withdrawal ${transactionId} still ${cinetpayStatus} at CinetPay — leaving as-is`);
        return { success: true, action: 'still-pending', cinetpayStatus, transaction };
    }

    private async initiateCinetPayPayment(paymentIntent: IPaymentIntent, amount: number, currency: string): Promise<IPaymentIntent> {
        try {
            log.info(`Initiating CinetPay payment for sessionId: ${paymentIntent.sessionId}, amount: ${amount} ${currency}`);

            const countryCode = paymentIntent.countryCode;
            if (!countryCode) {
                throw new Error('Payment intent missing country code for CinetPay payment');
            }
            if (sandbox.isSandboxActive()) {
                // CinetPay is hosted-checkout: our page never collects payment
                // details, so the sandbox checkout page plays the provider's role.
                return this.applySandboxPayin(paymentIntent, paymentIntent.phoneNumber || '', true);
            }

            const countryCreds = config.cinetpay.countries[countryCode];
            if (!countryCreds) {
                throw new Error(`No CinetPay credentials configured for country: ${countryCode}`);
            }

            log.info(`CinetPay config: baseUrl=${config.cinetpay.baseUrl}, country=${countryCode}, env=${config.nodeEnv}`);

            // Cached per-country token — see getAccessToken. A checkout must not be
            // the request that loses a rate-limit race to a background job.
            const accessToken = await cinetpayPayoutService.getAccessToken(countryCode);

            // Transaction ID (max 30 chars, alphanumeric and hyphens only)
            const rawId = config.nodeEnv === 'production'
                ? paymentIntent.sessionId
                : `TEST-${paymentIntent.sessionId}`;
            const merchantTxId = rawId.replace(/[^a-zA-Z0-9-]/g, '').substring(0, 30);

            // Calculate total amount including 3.5% processing fee
            const processingFeePercentage = 0.035;
            const totalAmountWithFees = Math.round(amount * (1 + processingFeePercentage));

            log.info(`CinetPay fee calculation: Original=${amount} ${currency}, With 3.5% fee=${totalAmountWithFees} ${currency}`);

            // CinetPay requires the real payer on every transaction. A user-service
            // outage must not block a checkout, so fall back to placeholders then.
            let payerUser: UserDetails | null = null;
            try {
                payerUser = await userServiceClient.getUserDetails(paymentIntent.userId.toString());
            } catch (err: any) {
                log.warn(`CinetPay payer lookup failed for user ${paymentIntent.userId}: ${err.message}`);
            }
            const payer = buildCinetPayPayer(payerUser, paymentIntent.userId.toString(), countryCode);

            // Truncate URLs to 120 chars (new API limit)
            const notifyUrl = `${host}/api/payments/webhooks/cinetpay`.substring(0, 120);
            const successUrl = `${host}/payment/success`.substring(0, 120);
            const failedUrl = `${host}/payment/failed`.substring(0, 120);

            const requestBody: Record<string, any> = {
                currency: currency,
                merchant_transaction_id: merchantTxId,
                amount: totalAmountWithFees,
                lang: 'fr',
                designation: `${paymentIntent.subscriptionType} - ${paymentIntent.subscriptionPlan}`,
                ...payer,
                success_url: successUrl,
                failed_url: failedUrl,
                notify_url: notifyUrl,
                direct_pay: false,
            };

            log.info(`CinetPay payment request: merchant_tx=${merchantTxId}, amount=${totalAmountWithFees}, currency=${currency}`);

            const response = await axios.post(
                `${config.cinetpay.baseUrl}/v1/payment`,
                requestBody,
                {
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${accessToken}`,
                    },
                    httpsAgent: ipv4Agent,
                }
            );

            log.info(`CinetPay response status: ${response.status}, code: ${response.data?.code}`);
            log.info(`CinetPay raw response: ${JSON.stringify(response.data)}`);

            // New API: code 200 = OK, returns payment_token and payment_url
            if (response.data && response.data.code === 200) {
                const updateData = {
                    gatewayPaymentId: response.data.payment_token,
                    gatewayCheckoutUrl: response.data.payment_url,
                    status: PaymentStatus.PENDING_PROVIDER,
                    gatewayRawResponse: response.data,
                    // Store notify_token for webhook verification
                    metadata: {
                        ...paymentIntent.metadata,
                        cinetpayNotifyToken: response.data.notify_token,
                        cinetpayTransactionId: response.data.transaction_id,
                    }
                };
                const updatedIntent = await paymentIntentRepository.updateBySessionId(
                    paymentIntent.sessionId,
                    updateData
                );
                if (!updatedIntent) {
                    throw new Error('Failed to update payment intent after CinetPay initiation');
                }
                log.info(`CinetPay payment initiated successfully for sessionId: ${paymentIntent.sessionId}, payment_url: ${response.data.payment_url}`);
                return updatedIntent;
            } else {
                log.error(`CinetPay payment initiation failed: ${JSON.stringify(response.data)}`);
                throw Object.assign(new Error(`Failed to initiate CinetPay payment: ${response.data?.status || 'Unknown error'}`), {
                    providerRefusal: true,
                    response: { status: response.status, data: response.data },
                });
            }
        } catch (error: any) {
            if (error.response) {
                log.error(`CinetPay API error: status=${error.response.status}, data=${JSON.stringify(error.response.data)}`);
            } else if (error.request) {
                log.error(`CinetPay no response: ${error.message}`);
            } else {
                log.error(`CinetPay setup error: ${error.message}`);
            }
            await paymentIntentRepository.recordFailure(paymentIntent.sessionId, failureFromError(error, { step: 'initiate', gateway: PaymentGateway.CINETPAY }));
            throw Object.assign(new Error('Failed to initiate CinetPay payment'), { failureRecorded: true });
        }
    }

    /**
     * Initiate NOWPayments crypto payment
     */
    private async initiateNowPaymentsPayment(paymentIntent: IPaymentIntent, amount: number, currency: string): Promise<IPaymentIntent> {
        try {
            log.info(`Initiating NOWPayments crypto payment for sessionId: ${paymentIntent.sessionId}, amount: ${amount} ${currency}`);

            if (sandbox.isSandboxActive()) {
                // No real deposit address exists in sandbox, so instead of the
                // waiting-for-deposit screen the user lands on the sandbox
                // checkout page and picks the outcome.
                return await this.applySandboxPayin(paymentIntent, '', true);
            }

            // CRITICAL: Validate payment amount before processing
            if (!amount || amount <= 0) {
                log.error(`Invalid payment amount for NOWPayments: ${amount}. Payment intent:`, {
                    sessionId: paymentIntent.sessionId,
                    originalAmount: paymentIntent.amount,
                    originalCurrency: paymentIntent.currency,
                    finalAmount: amount,
                    finalCurrency: currency
                });
                throw new Error(`Invalid payment amount: ${amount}. Amount must be greater than 0.`);
            }

            // Validate original payment intent amount
            if (!paymentIntent.amount || paymentIntent.amount <= 0) {
                log.error(`Payment intent has invalid original amount: ${paymentIntent.amount}`, {
                    sessionId: paymentIntent.sessionId,
                    paymentIntent: {
                        amount: paymentIntent.amount,
                        currency: paymentIntent.currency,
                        userId: paymentIntent.userId,
                        status: paymentIntent.status
                    }
                });
                throw new Error(`Payment intent has invalid original amount: ${paymentIntent.amount}. Cannot process crypto payment.`);
            }

            // Create the payment via NOWPayments API
            let paymentResponse: any;
            try {
                // CRITICAL: NOWPayments doesn't support XAF as price currency.
                // We must use the original fiat amount from the payment intent for the price.
                let priceAmountForRequest;
                let priceCurrencyForRequest = paymentIntent.currency || 'USD';
                const isStablecoin = ['USDTSOL', 'USDTBSC'].includes(currency.toUpperCase());


                if (priceCurrencyForRequest === 'XAF') {
                    // Convert original XAF amount to USD for NOWPayments, ensuring we have decimals.
                    priceAmountForRequest = await this.convertCurrency(paymentIntent.amount, 'XAF', 'USD');
                    priceCurrencyForRequest = 'USD';
                    log.info(`Converted price for NOWPayments: ${paymentIntent.amount} XAF → ${priceAmountForRequest} USD`);
                } else {
                    // If original currency is not XAF, assume it's something NOWPayments supports (e.g., USD itself).
                    priceAmountForRequest = paymentIntent.amount;
                }

                const paymentRequest: any = { // Use 'any' to dynamically add properties
                    payCurrency: currency, // Crypto currency selected by user
                    orderId: paymentIntent.sessionId,
                    orderDescription: `${paymentIntent.subscriptionType || 'SBC'} - ${paymentIntent.subscriptionPlan || 'Payment'}`,
                    ipnCallbackUrl: `${config.selfBaseUrl}/api/payments/webhooks/nowpayments`,
                    successUrl: `${config.frontendUrl}/payment/success?sessionId=${paymentIntent.sessionId}`,
                    cancelUrl: `${config.frontendUrl}/payment/cancel?sessionId=${paymentIntent.sessionId}`
                };

                if (isStablecoin) {
                    // For stablecoins, we provide the exact amount to be paid.
                    paymentRequest.payAmount = priceAmountForRequest; // e.g., 5.51 USDT
                    // NOWPayments requires priceAmount even when payAmount is set for validation.
                    paymentRequest.priceAmount = priceAmountForRequest;
                    paymentRequest.priceCurrency = 'USD'; // The price is in USD.
                    log.info(`Stablecoin payment: Sending exact payAmount of ${paymentRequest.payAmount} ${currency} and priceAmount of ${paymentRequest.priceAmount} USD`);
                } else {
                    // For other cryptos, we provide the fiat price and let NOWPayments calculate the crypto amount.
                    paymentRequest.priceAmount = priceAmountForRequest;
                    paymentRequest.priceCurrency = priceCurrencyForRequest; // This will be USD if original was XAF
                    log.info(`Non-stablecoin payment: Sending priceAmount of ${paymentRequest.priceAmount} ${paymentRequest.priceCurrency}`);
                }


                log.info('NOWPayments request (with USD conversion):', paymentRequest);

                paymentResponse = await nowPaymentsService.createPayment(paymentRequest);
                log.info(`NOWPayments response:`, paymentResponse);
                log.info(`NOWPayments payment status: ${paymentResponse.paymentStatus}`);

                // CRITICAL: Validate NOWPayments response has required fields
                if (!paymentResponse || typeof paymentResponse !== 'object') {
                    log.error(`NOWPayments returned invalid response (not an object):`, paymentResponse);
                    throw new Error('NOWPayments API returned invalid response format');
                }

                // Check for required fields in crypto payment response
                const requiredFields = ['paymentId', 'payAddress', 'payCurrency', 'payAmount'];
                const missingFields = requiredFields.filter(field => !paymentResponse[field]);

                if (missingFields.length > 0) {
                    log.error(`NOWPayments response missing required fields:`, {
                        missingFields,
                        receivedResponse: paymentResponse,
                        sessionId: paymentIntent.sessionId
                    });
                    throw new Error(`NOWPayments response missing required fields: ${missingFields.join(', ')}. Please try again or contact support.`);
                }

                // Validate payment address exists
                if (!paymentResponse.payAddress || paymentResponse.payAddress.trim() === '') {
                    log.error(`NOWPayments returned empty crypto address`, {
                        paymentResponse,
                        sessionId: paymentIntent.sessionId
                    });
                    throw new Error('NOWPayments did not provide a crypto deposit address. Please try again.');
                }

                // Validate pay amount is reasonable
                if (!paymentResponse.payAmount || paymentResponse.payAmount <= 0) {
                    log.error(`NOWPayments returned invalid pay amount`, {
                        payAmount: paymentResponse.payAmount,
                        sessionId: paymentIntent.sessionId
                    });
                    throw new Error('NOWPayments provided invalid payment amount. Please try again.');
                }

                log.info(`✅ NOWPayments response validation passed:`, {
                    paymentId: paymentResponse.paymentId,
                    payAddress: paymentResponse.payAddress,
                    payCurrency: paymentResponse.payCurrency,
                    payAmount: paymentResponse.payAmount,
                    sessionId: paymentIntent.sessionId
                });

            } catch (apiError: any) {
                log.error(`NOWPayments API call failed:`, {
                    error: apiError.message,
                    sessionId: paymentIntent.sessionId,
                    amount: amount,
                    currency: currency,
                    stack: apiError.stack
                });

                // Provide specific error messages for different failure types
                if (apiError.message.includes('getaddrinfo') || apiError.message.includes('ENOTFOUND') || apiError.message.includes('EAI_AGAIN')) {
                    throw new Error('Unable to connect to NOWPayments API. Please check your internet connection and try again later.');
                } else if (apiError.message.includes('401') || apiError.message.includes('authentication')) {
                    throw new Error('NOWPayments API authentication failed. Please contact support.');
                } else if (apiError.message.includes('400')) {
                    throw new Error('Invalid payment parameters. Please check your payment details and try again.');
                } else {
                    throw new Error(`Payment service temporarily unavailable: ${apiError.message}`);
                }
            }

            // Debug: Map the status and log it
            const mappedStatus = nowPaymentsService.mapStatusToInternal(paymentResponse.paymentStatus);
            log.info(`Mapped NOWPayments status '${paymentResponse.paymentStatus}' to internal status '${mappedStatus}'`);

            // OVERRIDE: For crypto payments, always set to WAITING_FOR_CRYPTO_DEPOSIT if we have a valid deposit address
            // This ensures the UI shows deposit instructions regardless of NOWPayments status
            let finalStatus = mappedStatus;
            if (paymentResponse.payAddress && paymentResponse.payAmount) {
                finalStatus = PaymentStatus.WAITING_FOR_CRYPTO_DEPOSIT;
                log.info(`🔄 Overriding status to WAITING_FOR_CRYPTO_DEPOSIT for crypto payment with valid deposit info`);
            }

            // Update payment intent with crypto payment details
            const updateData = {
                gatewayPaymentId: paymentResponse.paymentId,
                gatewayCheckoutUrl: paymentResponse.paymentUrl,
                status: finalStatus, // Use the final status (potentially overridden)
                gatewayRawResponse: paymentResponse,
                // Store crypto-specific fields from the NOWPayments response
                payCurrency: paymentResponse.payCurrency,
                payAmount: paymentResponse.payAmount,
                cryptoAddress: paymentResponse.payAddress,
                // 🚀 Keep original USD amount and currency for display
                // DO NOT overwrite currency and amount - keep USD values for "Montant dû" display
                expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes from now for crypto payments
            };

            log.info(`Updating payment intent with crypto data:`, {
                sessionId: paymentIntent.sessionId,
                status: updateData.status,
                cryptoAddress: updateData.cryptoAddress,
                payAmount: updateData.payAmount,
                payCurrency: updateData.payCurrency
            });

            const updatedIntent = await paymentIntentRepository.updateBySessionId(
                paymentIntent.sessionId,
                updateData
            );

            if (!updatedIntent) {
                throw new Error('Failed to update payment intent after NOWPayments initiation');
            }

            log.info(`NOWPayments crypto payment initiated successfully for sessionId: ${paymentIntent.sessionId}`);
            log.info(`Final payment intent status: ${updatedIntent.status}, crypto address: ${updatedIntent.cryptoAddress}`);

            // Verify the status is set correctly for crypto deposits
            if (updatedIntent.status === PaymentStatus.WAITING_FOR_CRYPTO_DEPOSIT) {
                log.info(`✅ Payment intent correctly set to WAITING_FOR_CRYPTO_DEPOSIT - deposit instructions should be shown`);
            } else {
                log.warn(`⚠️ Payment intent status is ${updatedIntent.status} instead of WAITING_FOR_CRYPTO_DEPOSIT - this may cause display issues`);
            }

            return updatedIntent;

        } catch (error: any) {
            log.error(`NOWPayments payment initiation failed:`, error);

            // Update payment intent status to ERROR for failed initiations
            try {
                await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                    status: PaymentStatus.ERROR,
                    gatewayRawResponse: {
                        error: error.message,
                        timestamp: new Date().toISOString(),
                        gateway: 'NOWPayments'
                    }
                });
                log.info(`Updated payment intent ${paymentIntent.sessionId} status to ERROR after NOWPayments failure`);
                await paymentIntentRepository.recordFailure(paymentIntent.sessionId, failureFromError(error, { step: 'initiate', gateway: PaymentGateway.NOWPAYMENTS }));
                error.failureRecorded = true;
            } catch (updateError: any) {
                log.error(`Failed to update payment intent status after NOWPayments error:`, updateError);
            }

            throw new Error(`Failed to initiate NOWPayments payment: ${error.message}`);
        }
    }

    /**
     * [ADMIN] Retrieves a paginated list of all payment intents/transactions with filtering.
     * Enriches transaction data with basic user information.
     */
    async adminGetAllTransactions(
        filters: Record<string, any>,
        options: PaginationOptions
    ): Promise<AdminTransactionListResponse> {
        log.info('Service: Admin getting all transactions with filters/pagination');
        // Prepare the final DB query filters, separating non-DB filters like userSearchTerm
        const dbFilters: Record<string, any> = { ...filters };
        const userSearchTerm = dbFilters.userSearchTerm as string | undefined;
        delete dbFilters.userSearchTerm; // Remove from filters passed to DB query

        log.debug('DB Filters:', dbFilters);
        log.debug('User Search Term:', userSearchTerm);
        log.debug('Options:', options);

        try {
            // 1. Find matching user IDs if userSearchTerm is provided
            let matchingUserIds: string[] | null = null;
            if (userSearchTerm && userSearchTerm.trim() !== '') {
                log.debug(`Searching user service for term: ${userSearchTerm}`);
                try {
                    // Assuming findUserIdsBySearchTerm exists and works
                    matchingUserIds = await userServiceClient.findUserIdsBySearchTerm(userSearchTerm.trim());
                    if (matchingUserIds === null || matchingUserIds.length === 0) {
                        log.info(`No users found matching search term '${userSearchTerm}'. Returning empty results.`);
                        // If no users match, no transactions will match
                        return {
                            transactions: [],
                            pagination: { currentPage: options.page, totalPages: 0, totalCount: 0, limit: options.limit }
                        };
                    }
                    log.debug(`Found ${matchingUserIds.length} potential user IDs matching search.`);
                    // Add user IDs to the database query filters
                    dbFilters.userId = { $in: matchingUserIds.map(id => new Types.ObjectId(id)) };
                } catch (userSearchError) {
                    log.error(`Error searching users in user-service for term '${userSearchTerm}':`, userSearchError);
                    throw new AppError('Failed to search users to filter transactions.', 500);
                }
            }

            // 2. Fetch paginated transactions from the repository using dbFilters
            const { intents: transactions, totalCount } = await paymentIntentRepository.findAllWithFilters(
                dbFilters, // Use the potentially modified dbFilters
                options
            );

            log.debug(`Found ${transactions.length} transactions for page ${options.page}, total: ${totalCount}`);

            // Map lean objects to the EnrichedPaymentIntent type
            let baseTransactions: IPaymentIntent[] = transactions; // Type assertion if needed after repo fix

            // 3. Enrich with User Data (if transactions found)
            let enrichedTransactions: EnrichedPaymentIntent[] = baseTransactions.map(t => ({
                ...(t as any), // Map lean object, potentially cast to any if types clash heavily
                userName: undefined, // Initialize enriched fields
                userPhoneNumber: undefined
            }));

            if (enrichedTransactions.length > 0) {
                const userIds = [...new Set(enrichedTransactions.map(t => t.userId.toString()))];
                log.debug(`Fetching user details for ${userIds.length} unique users`);
                try {
                    const users = await userServiceClient.getUsersByIds(userIds);
                    const userMap = new Map<string, { name: string; phoneNumber?: string }>(); // Store name and phone
                    users.forEach((user: UserDetails) => {
                        if (user && user._id) {
                            // Store both name and phone number from UserDetails
                            userMap.set(user._id.toString(), {
                                name: user.name,
                                phoneNumber: user.phoneNumber !== undefined ? String(user.phoneNumber) : undefined
                            });
                        }
                    });
                    log.debug(`Received details for ${userMap.size} users.`);

                    // Add userName and userPhoneNumber to each transaction
                    enrichedTransactions = enrichedTransactions.map(t => {
                        const userDetails = userMap.get(t.userId.toString());
                        return {
                            ...t,
                            userName: userDetails?.name,
                            userPhoneNumber: userDetails?.phoneNumber // Assign phone number
                        };
                    });

                } catch (userServiceError) {
                    log.error('Error fetching user details from user-service:', userServiceError);
                    // Proceed without enrichment if user service fails
                }
            }

            // 4. Calculate pagination details
            const totalPages = Math.ceil(totalCount / options.limit);

            return {
                transactions: enrichedTransactions,
                pagination: {
                    currentPage: options.page,
                    totalPages: totalPages,
                    totalCount: totalCount,
                    limit: options.limit,
                },
            };

        } catch (error) {
            log.error('Error in adminGetAllTransactions service:', error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError('Failed to retrieve transactions list.', 500);
        }
    }

    /**
     * [ADMIN] Retrieves a paginated list of all account transactions with filtering.
     * Enriches transaction data with basic user information.
     */
    async adminGetAllAccountTransactions(
        filters: Record<string, any>,
        options: PaginationOptions
    ): Promise<AdminAccountTransactionListResponse> {
        log.info('Service: Admin getting all ACCOUNT transactions with filters/pagination');
        // Prepare the final DB query filters, separating non-DB filters
        const dbFilters: Record<string, any> = { ...filters };
        const userSearchTerm = dbFilters.userSearchTerm as string | undefined;
        delete dbFilters.userSearchTerm;

        log.debug('DB Filters (Account Tx):', dbFilters);
        log.debug('User Search Term (Account Tx):', userSearchTerm);
        log.debug('Options (Account Tx):', options);

        try {
            // 1. Find matching user IDs if userSearchTerm is provided
            let matchingUserIds: string[] | null = null;
            if (userSearchTerm && userSearchTerm.trim() !== '') {
                log.debug(`(Account Tx) Searching user service for term: ${userSearchTerm}`);
                try {
                    matchingUserIds = await userServiceClient.findUserIdsBySearchTerm(userSearchTerm.trim());
                    if (!matchingUserIds || matchingUserIds.length === 0) {
                        log.info(`(Account Tx) No users found matching '${userSearchTerm}'.`);
                        return { transactions: [], pagination: { currentPage: options.page, totalPages: 0, totalCount: 0, limit: options.limit } };
                    }
                    log.debug(`(Account Tx) Found ${matchingUserIds.length} potential user IDs.`);
                    dbFilters.userId = { $in: matchingUserIds.map(id => new Types.ObjectId(id)) };
                } catch (userSearchError) {
                    log.error(`(Account Tx) Error searching users:`, userSearchError);
                    throw new AppError('Failed to search users for account transactions.', 500);
                }
            }

            // 2. Fetch paginated transactions from the TRANSACTION repository
            const { transactions, totalCount } = await transactionRepository.findAllWithFilters(
                dbFilters,
                options
            );

            log.debug(`(Account Tx) Found ${transactions.length} transactions, total: ${totalCount}`);

            // 3. Enrich with User Data
            // Map lean objects (ITransaction) to EnrichedAccountTransaction
            let enrichedTransactions: EnrichedAccountTransaction[] = transactions.map(t => ({
                // Explicitly map *all required* fields from ITransaction
                _id: t._id,
                userId: t.userId, // Keep as ObjectId initially
                transactionId: t.transactionId,
                type: t.type,
                status: t.status,
                amount: t.amount,
                currency: t.currency, // Use currency enum value
                fee: t.fee,
                description: t.description,
                // Map newly added optional fields
                reference: t.reference,
                serviceProvider: t.serviceProvider,
                paymentMethod: t.paymentMethod,
                externalTransactionId: t.externalTransactionId,
                metadata: t.metadata,
                createdAt: t.createdAt,
                updatedAt: t.updatedAt,
                // userName and userPhoneNumber added below
                userName: undefined,
                userPhoneNumber: undefined
            }));

            if (enrichedTransactions.length > 0) {
                // Convert userId to string for set and map keys
                const userIds = [...new Set(enrichedTransactions.map(t => t.userId.toString()))];
                log.debug(`(Account Tx) Fetching user details for ${userIds.length} users.`);
                try {
                    const users = await userServiceClient.getUsersByIds(userIds);
                    const userMap = new Map<string, { name: string; phoneNumber?: string }>();
                    users.forEach((user: UserDetails) => {
                        if (user && user._id) {
                            userMap.set(user._id.toString(), {
                                name: user.name,
                                // Handle potential non-string phone numbers from user service
                                phoneNumber: user.phoneNumber !== undefined && user.phoneNumber !== null ? String(user.phoneNumber) : undefined
                            });
                        }
                    });
                    enrichedTransactions = enrichedTransactions.map(t => {
                        const userDetails = userMap.get(t.userId.toString());
                        return {
                            ...t,
                            userName: userDetails?.name,
                            userPhoneNumber: userDetails?.phoneNumber,
                            // Convert userId back to string for final output if needed, or keep as ObjectId
                            // userId: t.userId.toString(), // Optional: uncomment if API should return string ID
                        };
                    });
                } catch (userServiceError) {
                    log.error('(Account Tx) Error fetching user details:', userServiceError);
                    // Proceed without enrichment
                }
            }

            // 4. Calculate pagination details
            const totalPages = Math.ceil(totalCount / options.limit);

            return {
                transactions: enrichedTransactions,
                pagination: {
                    currentPage: options.page,
                    totalPages: totalPages,
                    totalCount: totalCount,
                    limit: options.limit,
                },
            };

        } catch (error) {
            log.error('Error in adminGetAllAccountTransactions service:', error);
            if (error instanceof AppError) throw error;
            throw new AppError('Failed to retrieve account transactions list.', 500);
        }
    }

    // --- NEW ADMIN STATS METHODS ---

    /**
     * [ADMIN] Get total amount for completed withdrawals.
     * All amounts are stored as positive values regardless of transaction type.
     */
    async getTotalWithdrawalsAmount(extraMatch: Record<string, any> = {}): Promise<number> {
        // extraMatch: admin filters only (member country, createdAt range); read-only.
        log.info('Calculating total completed withdrawal amount');
        try {
            const result = await TransactionModel.aggregate([
                {
                    $match: {
                        type: TransactionType.WITHDRAWAL,
                        status: TransactionStatus.COMPLETED,
                        deleted: { $ne: true }, // Exclude soft-deleted
                        ...extraMatch
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalAmount: { $sum: '$amount' }, // Sum amounts directly (all are positive)
                        count: { $sum: 1 }
                    }
                }
            ]).exec();

            if (result.length === 0) {
                log.info('No completed withdrawals found');
                return 0;
            }

            const data = result[0];
            const total = data.totalAmount;
            const count = data.count;

            log.info(`Total withdrawal calculation: ${count} transactions, ${total} F total`);

            // Additional validation: check if result seems unreasonable
            if (total > 100000000) { // > 100M F seems unreasonable
                log.warn(`Total withdrawal amount (${total} F) seems unusually high. This may indicate data issues.`);

                // Get a sample of large transactions for investigation
                const largeTxs = await TransactionModel.find({
                    type: TransactionType.WITHDRAWAL,
                    status: TransactionStatus.COMPLETED,
                    deleted: { $ne: true },
                    amount: { $gt: 1000000 } // Look for amounts > 1M F
                }).select('transactionId amount createdAt').limit(5).lean();

                if (largeTxs.length > 0) {
                    log.warn(`Sample large withdrawal transactions:`, largeTxs.map(tx => ({
                        id: tx.transactionId,
                        amount: tx.amount,
                        date: tx.createdAt
                    })));
                }
            }

            return total;
        } catch (error) {
            log.error('Error calculating total withdrawal amount:', error);
            throw new AppError('Failed to calculate total withdrawal amount', 500);
        }
    }

    /**
     * [ADMIN] Get total amount for completed deposits.
     * All amounts are stored as positive values regardless of transaction type.
     */
    async getTotalDepositsAmount(extraMatch: Record<string, any> = {}): Promise<number> {
        // extraMatch: admin filters only (member country, createdAt range); read-only.
        log.info('Calculating total completed deposit amount');
        try {
            const result = await TransactionModel.aggregate([
                {
                    $match: {
                        type: TransactionType.DEPOSIT,
                        status: TransactionStatus.COMPLETED,
                        deleted: { $ne: true }, // Exclude soft-deleted
                        ...extraMatch
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalAmount: { $sum: '$amount' }, // Sum amounts directly (all are positive)
                        count: { $sum: 1 }
                    }
                }
            ]).exec();

            if (result.length === 0) {
                log.info('No completed deposits found');
                return 0;
            }

            const data = result[0];
            const total = data.totalAmount;
            const count = data.count;

            log.info(`Total deposit calculation: ${count} transactions, ${total} F total`);

            return total;
        } catch (error) {
            log.error('Error calculating total deposit amount:', error);
            throw new AppError('Failed to calculate total deposit amount', 500);
        }
    }

    /**
     * [ADMIN] Get total revenue from completed payments.
     */
    async getTotalRevenueAmount(extraMatch: Record<string, any> = {}): Promise<number> {
        // extraMatch: admin filters only (member country, createdAt range); read-only.
        log.info('Calculating total revenue from completed payments');
        try {
            const result = await TransactionModel.aggregate([
                {
                    $match: {
                        type: TransactionType.PAYMENT,
                        status: TransactionStatus.COMPLETED,
                        deleted: { $ne: true }, // Exclude soft-deleted
                        ...extraMatch
                    }
                },
                {
                    $group: {
                        _id: null, // Group all matched documents
                        totalAmount: { $sum: '$amount' }
                    }
                }
            ]).exec();

            // Result is an array, check if it's empty
            return result.length > 0 ? result[0].totalAmount : 0;
        } catch (error) {
            log.error('Error calculating total revenue:', error);
            throw new AppError('Failed to calculate total revenue', 500);
        }
    }

    /**
     * [ADMIN] Get monthly revenue statistics from completed payments.
     * Returns data for the last N months.
     */
    async getMonthlyRevenueStats(
        months: number = 12,
        scope: { memberMatch?: Record<string, any>; from?: Date; to?: Date } = {}
    ): Promise<{ month: string; totalAmount: number }[]> {
        log.info(`Calculating monthly revenue stats for the last ${months} months`);
        // Admin filters: from/to replace the default window (last N months → now),
        // memberMatch restricts to a country's members. Read-only.
        const endDate = scope.to ?? new Date();
        let startDate = new Date(endDate); // default window: the N months before the end
        startDate.setMonth(startDate.getMonth() - months);
        startDate.setDate(1);
        startDate.setHours(0, 0, 0, 0);
        if (scope.from) startDate = scope.from;
        const memberMatch = scope.memberMatch ?? {};

        try {
            const result = await TransactionModel.aggregate([
                {
                    $match: {
                        type: TransactionType.PAYMENT,
                        status: TransactionStatus.COMPLETED,
                        deleted: { $ne: true },
                        createdAt: { $gte: startDate, $lte: endDate },
                        ...memberMatch
                    }
                },
                {
                    $group: {
                        _id: { // Group by year and month
                            year: { $year: '$createdAt' },
                            month: { $month: '$createdAt' }
                        },
                        totalAmount: { $sum: '$amount' }
                    }
                },
                {
                    $sort: { // Sort by year then month
                        '_id.year': 1,
                        '_id.month': 1
                    }
                },
                {
                    $project: { // Format the output
                        _id: 0,
                        month: { $concat: [{ $toString: '$_id.year' }, '-', { $toString: '$_id.month' }] }, // YYYY-M format
                        totalAmount: 1
                    }
                }
            ]).exec();

            // Fill missing months with 0 if needed by frontend
            const monthlyDataMap = new Map<string, number>();
            let currentMonthDate = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
            while (currentMonthDate <= endDate) {
                const monthKey = `${currentMonthDate.getFullYear()}-${currentMonthDate.getMonth() + 1}`;
                monthlyDataMap.set(monthKey, 0);
                currentMonthDate.setMonth(currentMonthDate.getMonth() + 1);
            }

            result.forEach(stat => {
                monthlyDataMap.set(stat.month, stat.totalAmount);
            });

            // Convert map back to sorted array format expected by frontend
            return Array.from(monthlyDataMap.entries()).map(([month, totalAmount]) => ({ month, totalAmount }));

        } catch (error) {
            log.error('Error calculating monthly revenue stats:', error);
            throw new AppError('Failed to calculate monthly revenue statistics', 500);
        }
    }

    /**
     * [ADMIN] Get monthly activity overview (counts of deposits, withdrawals, payments).
     * Returns data for the last N months.
     */
    async getMonthlyActivityOverviewStats(
        months: number = 12,
        scope: { memberMatch?: Record<string, any>; from?: Date; to?: Date } = {}
    ): Promise<any[]> { // Define a specific return type later if needed
        log.info(`Calculating monthly activity overview stats for the last ${months} months`);
        // Admin filters: same rules as getMonthlyRevenueStats. Read-only.
        const endDate = scope.to ?? new Date();
        let startDate = new Date(endDate); // default window: the N months before the end
        startDate.setMonth(startDate.getMonth() - months);
        startDate.setDate(1);
        startDate.setHours(0, 0, 0, 0);
        if (scope.from) startDate = scope.from;
        const memberMatch = scope.memberMatch ?? {};

        try {
            const result = await TransactionModel.aggregate([
                {
                    $match: {
                        type: { $in: [TransactionType.DEPOSIT, TransactionType.WITHDRAWAL, TransactionType.PAYMENT] },
                        status: TransactionStatus.COMPLETED, // Only count completed transactions? Adjust if needed
                        deleted: { $ne: true },
                        createdAt: { $gte: startDate, $lte: endDate },
                        ...memberMatch
                    }
                },
                {
                    $group: {
                        _id: { // Group by year, month, and type
                            year: { $year: '$createdAt' },
                            month: { $month: '$createdAt' },
                            type: '$type'
                        },
                        count: { $sum: 1 }
                    }
                },
                {
                    $group: { // Group again by month to pivot types into fields
                        _id: {
                            year: '$_id.year',
                            month: '$_id.month'
                        },
                        monthlyCounts: {
                            $push: { // Create an array of { type: ..., count: ... } for each month
                                k: '$_id.type',
                                v: '$count'
                            }
                        }
                    }
                },
                {
                    $addFields: { // Convert the array of k-v pairs into an object { DEPOSIT: count, WITHDRAWAL: count, ... }
                        countsByType: { $arrayToObject: '$monthlyCounts' }
                    }
                },
                {
                    $sort: { // Sort by year then month
                        '_id.year': 1,
                        '_id.month': 1
                    }
                },
                {
                    $project: { // Format the final output
                        _id: 0,
                        month: { $concat: [{ $toString: '$_id.year' }, '-', { $toString: '$_id.month' }] }, // YYYY-M format
                        deposits: { $ifNull: ['$countsByType.deposit', 0] }, // Use $ifNull for types that might be missing in a month
                        withdrawals: { $ifNull: ['$countsByType.withdrawal', 0] },
                        payments: { $ifNull: ['$countsByType.payment', 0] }
                    }
                }
            ]).exec();

            // Fill missing months with 0s if needed
            const activityMap = new Map<string, { month: string; deposits: number; withdrawals: number; payments: number }>();
            let currentMonthDate = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
            while (currentMonthDate <= endDate) {
                const monthKey = `${currentMonthDate.getFullYear()}-${currentMonthDate.getMonth() + 1}`;
                activityMap.set(monthKey, { month: monthKey, deposits: 0, withdrawals: 0, payments: 0 });
                currentMonthDate.setMonth(currentMonthDate.getMonth() + 1);
            }

            result.forEach(stat => {
                if (activityMap.has(stat.month)) {
                    activityMap.set(stat.month, { // Update the entry for the month
                        month: stat.month,
                        deposits: stat.deposits,
                        withdrawals: stat.withdrawals,
                        payments: stat.payments
                    });
                }
            });

            // Convert map back to sorted array
            return Array.from(activityMap.values());

        } catch (error) {
            log.error('Error calculating monthly activity overview stats:', error);
            throw new AppError('Failed to calculate monthly activity overview statistics', 500);
        }
    }

    /**
     * [ADMIN/INTERNAL] Get total completed withdrawal amount for a specific user.
     * @param userId - The ID of the user.
     * @returns The total withdrawal amount (positive number).
     */
    async getUserTotalWithdrawalsAmount(userId: string): Promise<number> {
        log.info(`Service: Getting total completed withdrawals for user ${userId}`);
        try {
            // Validate userId (basic check, could add ObjectId validation if needed)
            if (!userId) {
                throw new AppError('User ID is required', 400);
            }
            // Convert string ID to ObjectId for the repository call
            const userObjectId = new Types.ObjectId(userId);
            const totalAmount = await transactionRepository.calculateTotalWithdrawalsForUser(userObjectId);
            return totalAmount;
        } catch (error: any) {
            log.error(`Error getting total withdrawals for user ${userId}:`, error);
            // If it's already an AppError, rethrow it, otherwise wrap it
            if (error instanceof AppError) {
                throw error;
            }
            // Use the specific error message from the repository if available
            throw new AppError(error.message || 'Failed to calculate user total withdrawal amount', 500);
        }
    }

    /**
     * [INTERNAL] Check if user has any pending transactions that would block currency conversion
     * @param userId - The ID of the user
     * @returns True if user has pending transactions, false otherwise
     */
    async checkUserHasPendingTransactions(userId: string): Promise<boolean> {
        log.info(`Service: Checking for pending transactions for user ${userId}`);
        try {
            // Validate userId
            if (!userId) {
                throw new AppError('User ID is required', 400);
            }

            const userObjectId = new Types.ObjectId(userId);

            // Check for pending transactions that would block currency conversion
            // Similar to the withdrawal pending transaction check
            const pendingTransaction = await TransactionModel.findOne({
                userId: userObjectId,
                status: {
                    $in: [
                        TransactionStatus.PENDING_OTP_VERIFICATION,
                        TransactionStatus.PENDING_ADMIN_APPROVAL,
                        TransactionStatus.PENDING,
                        TransactionStatus.PROCESSING
                    ]
                }
            });

            const hasPending = !!pendingTransaction;
            log.info(`User ${userId} has pending transactions: ${hasPending}${pendingTransaction ? ` (Transaction: ${pendingTransaction.transactionId})` : ''}`);

            return hasPending;
        } catch (error: any) {
            log.error(`Error checking pending transactions for user ${userId}:`, error);

            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(error.message || 'Failed to check user pending transactions', 500);
        }
    }

    /**
     * [INTERNAL] Check if user has a pending WITHDRAWAL specifically.
     * Used by user-service to block activation balance transfers while a withdrawal
     * is in flight — prevents the over-credit cascade where a user transfers from
     * main to activation under a wallet figure that doesn't yet reflect a stuck/
     * pending withdrawal (debit-on-success model). See incident with mrdigit237@gmail.com.
     */
    async checkUserHasPendingWithdrawal(userId: string): Promise<boolean> {
        log.info(`Service: Checking for pending withdrawal for user ${userId}`);
        try {
            if (!userId) {
                throw new AppError('User ID is required', 400);
            }

            const userObjectId = new Types.ObjectId(userId);

            const pendingWithdrawal = await TransactionModel.findOne({
                userId: userObjectId,
                type: TransactionType.WITHDRAWAL,
                status: {
                    $in: [
                        TransactionStatus.PENDING_OTP_VERIFICATION,
                        TransactionStatus.PENDING_ADMIN_APPROVAL,
                        TransactionStatus.PENDING,
                        TransactionStatus.PROCESSING,
                    ],
                },
            });

            const hasPending = !!pendingWithdrawal;
            log.info(`User ${userId} has pending withdrawal: ${hasPending}${pendingWithdrawal ? ` (Transaction: ${pendingWithdrawal.transactionId}, status: ${pendingWithdrawal.status})` : ''}`);

            return hasPending;
        } catch (error: any) {
            log.error(`Error checking pending withdrawal for user ${userId}:`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(error.message || 'Failed to check user pending withdrawal', 500);
        }
    }

    /**
     * [INTERNAL] Mark a transaction as RECONCILED with audit metadata.
     * Used by user-service's cancelActivationTransfer flow to mark the original
     * activation_transfer_in as reconciled after its balances have been reversed.
     * Returns the updated transaction's amount + userId so the caller can verify
     * what was reconciled.
     */
    async markTransactionAsReconciled(
        transactionId: string,
        reason: string,
        reversedByTransactionId?: string,
        reconciledBy?: string,
    ): Promise<{ amount: number; userId: string; type: TransactionType }> {
        log.info(`Service: Marking transaction ${transactionId} as reconciled. Reason: ${reason}`);

        const tx = await TransactionModel.findOne({ transactionId });
        if (!tx) {
            throw new AppError(`Transaction ${transactionId} not found`, 404);
        }
        if (tx.status === TransactionStatus.RECONCILED) {
            log.info(`Transaction ${transactionId} already reconciled — no-op`);
            return { amount: tx.amount, userId: tx.userId.toString(), type: tx.type };
        }

        tx.status = TransactionStatus.RECONCILED;
        tx.metadata = {
            ...(tx.metadata || {}),
            reconciliationReason: reason,
            reconciledAt: new Date(),
            reconciledBy: reconciledBy || 'admin',
            ...(reversedByTransactionId ? { reversedByTransactionId } : {}),
        };
        await tx.save();

        log.info(`Transaction ${transactionId} marked RECONCILED (amount=${tx.amount}, userId=${tx.userId})`);
        return { amount: tx.amount, userId: tx.userId.toString(), type: tx.type };
    }

    // Old CinetPay transfer methods (getCinetpayTransferAuthToken, addCinetpayContact, processCinetpayTransfer)
    // have been removed — all transfer/payout logic is now in cinetpay-payout.service.ts using the new API.

    // Placeholder for FeexPay Payout (details depend on FeexPay's Payout API)
    public async processFeexpayPayout(
        internalTransactionId: string,
        fullInternationalPhoneNumber: string, // e.g., "237676746210"
        operatorSlug: string,           // e.g., "mtn_cmr" or "togocom_tg"
        amount: number,
        currency: string // e.g., "XAF" or "XOF"
    ): Promise<{ success: boolean; providerTransactionId?: string; message?: string; error?: any }> {
        log.info(`Processing FeexPay payout for transaction ${internalTransactionId}: ${amount} ${currency} to ${fullInternationalPhoneNumber} via ${operatorSlug}`);

        try {
            // Parse the phone number to get country code and national number
            const phoneMatch = fullInternationalPhoneNumber.match(/^(\d{3})(\d+)$/);
            if (!phoneMatch) {
                throw new Error(`Invalid phone number format: ${fullInternationalPhoneNumber}`);
            }

            const dialingCode = phoneMatch[1]; // e.g., "228"
            const nationalPhoneNumber = phoneMatch[2]; // e.g., "12345678"

            // Map dialing code to country code
            const countryCodeMap: Record<string, string> = {
                '229': 'BJ', // Benin
                '228': 'TG', // Togo
                '225': 'CI', // Côte d'Ivoire
                '221': 'SN', // Senegal
                '242': 'CG', // Congo Brazzaville
                '226': 'BF', // Burkina Faso
                '224': 'GN', // Guinea
                '223': 'ML', // Mali
                '227': 'NE', // Niger
                '241': 'GA', // Gabon
                '243': 'CD', // DRC
                '254': 'KE', // Kenya
                '234': 'NG', // Nigeria
            };

            const countryCode = countryCodeMap[dialingCode];
            if (!countryCode) {
                throw new Error(`Unsupported country for FeexPay payout. Dialing code: ${dialingCode}`);
            }

            log.info(`Detected country: ${countryCode} for FeexPay payout`);

            // Prepare the payout request
            const payoutRequest: FeexPayPayoutRequest = {
                userId: internalTransactionId, // Use transaction ID as user identifier for this context
                amount: amount,
                phoneNumber: nationalPhoneNumber, // FeexPay expects national format
                countryCode: countryCode,
                momoOperator: operatorSlug,
                description: `Withdrawal payout for transaction ${internalTransactionId}`,
                client_transaction_id: internalTransactionId,
                notifyUrl: `${config.selfBaseUrl}/api/payouts/webhooks/feexpay`
            };

            log.info(`Initiating FeexPay payout with request:`, {
                ...payoutRequest,
                phoneNumber: '***' + payoutRequest.phoneNumber.slice(-4) // Hide phone number in logs
            });

            // Call the FeexPay payout service
            const result = await feexPayPayoutService.initiatePayout(payoutRequest);

            log.info(`FeexPay payout result for ${internalTransactionId}:`, {
                success: result.success,
                status: result.status,
                message: result.message,
                feexpayReference: result.feexpayReference
            });

            return {
                success: result.success,
                providerTransactionId: result.feexpayReference,
                message: result.message,
                error: result.success ? undefined : result.error
            };

        } catch (error: any) {
            log.error(`Error in FeexPay payout for transaction ${internalTransactionId}:`, error);
            return {
                success: false,
                message: `FeexPay payout failed: ${error.message}`,
                error: error
            };
        }
    }

    /**
     * Processes incoming webhook notifications for CinetPay Transfer (Payout) status changes.
     * New API payload: { notify_token, merchant_transaction_id, transaction_id, user: { name, email, phone_number } }
     * We must call the transfer status API to get the actual final status.
     */
    public async processCinetpayTransferStatusWebhook(payload: any): Promise<void> {
        log.info('Processing CinetPay Transfer Status Webhook. Raw Payload:', payload);

        if (!payload) {
            log.warn('Received empty payload for CinetPay Transfer Webhook.');
            throw new AppError('Empty webhook payload received from CinetPay.', 400);
        }

        const merchantTxId = payload.merchant_transaction_id;
        const cinetpayTxId = payload.transaction_id;

        if (!merchantTxId && !cinetpayTxId) {
            log.error('CinetPay Transfer Webhook: Missing transaction IDs in payload.', payload);
            throw new AppError('Missing transaction identifiers in CinetPay transfer webhook.', 400);
        }

        log.info(`Transfer webhook: merchant_tx=${merchantTxId}, cinetpay_tx=${cinetpayTxId}`);

        // Check transfer status via API to get the actual final status
        const verifiedStatus = await cinetpayPayoutService.checkPayoutStatus(cinetpayTxId || merchantTxId);

        let finalStatus: TransactionStatus;
        if (verifiedStatus && verifiedStatus.status === 'completed') {
            finalStatus = TransactionStatus.COMPLETED;
        } else if (verifiedStatus && verifiedStatus.status === 'failed') {
            finalStatus = TransactionStatus.FAILED;
        } else {
            // Non-final status — acknowledge but don't process
            log.info(`CinetPay transfer status is non-final (${verifiedStatus?.status || 'unknown'}) for ${merchantTxId}. Acknowledging.`);
            return;
        }

        log.info(`Verified CinetPay transfer status: ${finalStatus} for merchant_tx=${merchantTxId}`);

        try {
            await transactionServiceClient.processPayoutWebhookFeedback(
                merchantTxId,
                finalStatus,
                verifiedStatus.comment || verifiedStatus.status,
                verifiedStatus.status,
                'cinetpay',
                payload
            );
            log.info(`Successfully processed CinetPay transfer webhook for merchant_tx: ${merchantTxId}`);
        } catch (error: any) {
            log.error(`Error forwarding CinetPay transfer webhook for ${merchantTxId}:`, error.message);
            throw new AppError(`Failed to process payout status for ${merchantTxId}: ${error.message}`, 500);
        }
    }

    // --- END CINETPAY TRANSFER/PAYOUT METHODS ---

    // --- NEW ADMIN TRANSFER/PAYOUT METHODS ---

    /**
     * [ADMIN] Initiates a withdrawal for a user, bypassing OTP verification.
     * The 'amount' in the request is considered the NET amount the user wants to receive
     * in the TARGET CURRENCY (derived from their MoMo operator).
     * This affects the user's internal balance.
     */
    public async adminInitiateUserWithdrawal(
        targetUserId: string | Types.ObjectId,
        netAmountDesired: number, // Renamed 'amount' to 'netAmountDesired' for clarity (this is in the target currency)
        // Removed `currency` from input, as it will be derived from momoOperator
        withdrawalDetails: {
            method: string; // e.g., 'MTNCM', 'OM'
            accountInfo: { // Details to store about the recipient
                fullMomoNumber: string; // Full international or national number from user's profile
                momoOperator: string;   // Operator slug from user's profile
                countryCode: string;    // Country code from user's profile (CM, CI, etc.)
                recipientName?: string;
                recipientEmail?: string;
            };
        },
        adminId: string, // ID of the admin performing the action
        ipAddress?: string,
        deviceInfo?: string
    ) {
        log.info(`Admin ${adminId} initiating direct withdrawal for user ${targetUserId}: NET ${netAmountDesired} (target currency will be derived)`);

        try {
            // Fetch user's details for current balance and for notification
            const userDetails = await userServiceClient.getUserDetails(targetUserId.toString());
            if (!userDetails) {
                throw new AppError('Target user not found for withdrawal.', 404);
            }

            await this.assertWithdrawalsNotLocked(targetUserId, 'admin');

            // NEW: Derive TARGET CURRENCY from momoOperator for admin-initiated user withdrawal
            const targetPayoutCurrency = momoOperatorToCurrency[withdrawalDetails.accountInfo.momoOperator] as Currency;
            if (!targetPayoutCurrency) {
                log.error(`No target payout currency found for momoOperator: ${withdrawalDetails.accountInfo.momoOperator}. User ID: ${targetUserId}`);
                throw new AppError(`Unsupported Mobile Money operator: ${withdrawalDetails.accountInfo.momoOperator} or missing currency mapping for it. Please contact support.`, 400);
            }

            let grossAmountToDebitInXAF: number;
            let feeInXAF: number;

            // Perform currency conversion if target payout currency is not XAF
            if (targetPayoutCurrency !== Currency.XAF) {
                log.info(`Converting NET amount from ${targetPayoutCurrency} to XAF for balance debit (Admin User Withdrawal).`);
                const netAmountInXAF = await this.convertCurrency(netAmountDesired, targetPayoutCurrency, Currency.XAF);
                feeInXAF = this.calculateWithdrawalFee(netAmountInXAF, Currency.XAF, withdrawalDetails.method);
                grossAmountToDebitInXAF = netAmountInXAF + feeInXAF;
                log.info(`Converted NET ${netAmountDesired} ${targetPayoutCurrency} to ${netAmountInXAF} XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            } else {
                // If target currency is XAF, no conversion needed for initial calculation
                feeInXAF = this.calculateWithdrawalFee(netAmountDesired, Currency.XAF, withdrawalDetails.method);
                grossAmountToDebitInXAF = netAmountDesired + feeInXAF;
                log.info(`Target currency is XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            }

            // --- GLOBAL WITHDRAWAL CONTROL CHECK ---
            if (!config.withdrawalsEnabled) {
                log.warn(`Admin withdrawal blocked by admin ${adminId} for user ${targetUserId}: Global withdrawals are currently disabled.`);
                throw new AppError('Withdrawals are currently unavailable. Please try again later or contact support.', 503);
            }
            // --- End Global Withdrawal Control Check ---

            const userBalance = await userServiceClient.getBalance(targetUserId.toString());

            // Strict balance validation - prevent withdrawals with zero or negative balance
            if (typeof userBalance !== 'number') {
                log.error(`Failed to retrieve balance for user ${targetUserId}. Balance: ${userBalance}`);
                throw new AppError('Unable to verify user balance. Please try again.', 500);
            }

            if (userBalance < 0) {
                log.warn(`Admin ${adminId} attempted withdrawal for user ${targetUserId} with negative balance: ${userBalance} XAF`);
                throw new AppError(`User has negative balance (${userBalance} XAF). Cannot process withdrawal.`, 400);
            }

            if (userBalance === 0) {
                log.warn(`Admin ${adminId} attempted withdrawal for user ${targetUserId} with zero balance.`);
                throw new AppError('User balance is zero. Cannot process withdrawal.', 400);
            }

            if (userBalance < grossAmountToDebitInXAF) {
                log.warn(`Admin ${adminId} attempted withdrawal for user ${targetUserId}. Insufficient balance: ${userBalance} XAF < ${grossAmountToDebitInXAF} XAF required`);
                throw new AppError(`Insufficient balance. User has ${userBalance} XAF, but ${grossAmountToDebitInXAF} XAF required (including fees).`, 400);
            }

            // As in initiateWithdrawal: the amount in XAF is known only now.
            const netXaf = grossAmountToDebitInXAF - feeInXAF;
            if (this.reachesIdentityCheck(netXaf)) await this.logRiskDecision(targetUserId, 'admin', netXaf);

            // Check for duplicate withdrawal requests (prevent multiple submissions within 30 seconds)
            const thirtySecondsAgo = new Date();
            thirtySecondsAgo.setSeconds(thirtySecondsAgo.getSeconds() - 30);

            const recentWithdrawal = await transactionRepository.findOneByFilters({
                userId: new Types.ObjectId(targetUserId.toString()),
                type: TransactionType.WITHDRAWAL,
                status: TransactionStatus.PENDING,
                createdAt: { $gte: thirtySecondsAgo },
                deleted: { $ne: true }
            });

            if (recentWithdrawal) {
                const secondsAgo = Math.floor((Date.now() - new Date(recentWithdrawal.createdAt).getTime()) / 1000);
                log.warn(`Admin ${adminId} attempted duplicate withdrawal for user ${targetUserId}. Recent withdrawal ${recentWithdrawal.transactionId} created ${secondsAgo} seconds ago.`);
                throw new AppError(`A withdrawal request was already created ${secondsAgo} seconds ago (ID: ${recentWithdrawal.transactionId}). Please wait before creating another withdrawal.`, 409);
            }

            // Create a transaction record directly in PENDING status (no OTP verification needed for admin)
            const withdrawalTransaction = await transactionRepository.create({
                userId: new Types.ObjectId(targetUserId.toString()),
                type: TransactionType.WITHDRAWAL,
                amount: grossAmountToDebitInXAF, // Store the GROSS amount in XAF that will be debited
                fee: feeInXAF, // Fee stored in XAF
                currency: Currency.XAF, // Transaction currency is always XAF for balance debits
                status: TransactionStatus.PENDING, // Directly move to pending (awaiting external payout)
                description: `Admin-initiated withdrawal for ${userDetails.name}: NET ${netAmountDesired} ${targetPayoutCurrency}. Gross debit: ${grossAmountToDebitInXAF} XAF.`,
                metadata: {
                    method: withdrawalDetails.method,
                    accountInfo: withdrawalDetails.accountInfo,
                    initiatedByAdminId: adminId,
                    adminAction: true,
                    statusDetails: 'Admin-initiated, awaiting external payout',
                    netAmountRequested: netAmountDesired, // Store the net amount explicitly in its original currency
                    payoutCurrency: targetPayoutCurrency, // Store the target payout currency
                    selectedPayoutService: undefined, // Will be set below
                },
                ipAddress,
                deviceInfo
            });

            // Trigger the actual asynchronous payout process
            log.info(`Triggering asynchronous payout process for admin-initiated transaction ${withdrawalTransaction.transactionId}.`);

            const dialingPrefix = countryCodeToDialingPrefix[withdrawalDetails.accountInfo.countryCode];
            if (!dialingPrefix) {
                log.error(`Could not derive dialing prefix for country code ${withdrawalDetails.accountInfo.countryCode} for admin-initiated transaction ${withdrawalTransaction.transactionId}.`);
                await transactionRepository.update(withdrawalTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(withdrawalTransaction.metadata || {}),
                        failureReason: 'Invalid country dialing prefix configuration for external payout.',
                        statusDetails: 'Payout could not be initiated due to invalid country configuration.'
                    }
                });
                throw new AppError('Invalid country configuration for Mobile Money payout. Cannot proceed.', 500);
            }

            const nationalPhoneNumber = withdrawalDetails.accountInfo.fullMomoNumber.replace(/\D/g, '').startsWith(dialingPrefix)
                ? withdrawalDetails.accountInfo.fullMomoNumber.replace(/\D/g, '').substring(dialingPrefix.length)
                : withdrawalDetails.accountInfo.fullMomoNumber.replace(/\D/g, '');

            let payoutService;
            let payoutNotificationUrl: string;
            let providerName: 'CinetPay' | 'FeexPay';

            // Use gateway selection logic with withdrawal flag (CinetPay for Togo withdrawals)
            const selectedGateway = this.selectGateway(withdrawalDetails.accountInfo.countryCode, undefined, true, undefined, withdrawalDetails.accountInfo.momoOperator);

            // --- FEEXPAY ADMIN WITHDRAWALS CONTROL ---
            // Ensure admin withdrawals also respect FeexPay blocking
            if (selectedGateway === PaymentGateway.FEEXPAY && !config.feexpay.withdrawalsEnabled) {
                log.error(`Admin attempted FeexPay withdrawal but it's disabled. Admin: ${adminId}, Country: ${withdrawalDetails.accountInfo.countryCode}, User: ${targetUserId}`);

                // Track the blocked admin attempt
                withdrawalMonitor.logBlockedAttempt({
                    userId: targetUserId.toString(),
                    amount: netAmountDesired,
                    countryCode: withdrawalDetails.accountInfo.countryCode,
                    timestamp: new Date(),
                    reason: 'FeexPay admin withdrawal disabled',
                    adminId: adminId
                });

                await transactionRepository.update(withdrawalTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(withdrawalTransaction.metadata || {}),
                        failureReason: 'FeexPay withdrawals are currently disabled',
                        statusDetails: 'Admin withdrawal blocked due to FeexPay restrictions'
                    }
                });
                throw new AppError('FeexPay withdrawals are currently disabled. Please contact support for assistance.', 503);
            }

            // --- CINETPAY ADMIN WITHDRAWALS CONTROL ---
            // Ensure admin withdrawals also respect CinetPay blocking
            if (selectedGateway === PaymentGateway.CINETPAY && !config.cinetpay.withdrawalsEnabled) {
                log.error(`Admin attempted CinetPay withdrawal but it's disabled. Admin: ${adminId}, Country: ${withdrawalDetails.accountInfo.countryCode}, User: ${targetUserId}`);

                // Track the blocked admin attempt
                withdrawalMonitor.logBlockedAttempt({
                    userId: targetUserId.toString(),
                    amount: netAmountDesired,
                    countryCode: withdrawalDetails.accountInfo.countryCode,
                    timestamp: new Date(),
                    reason: 'CinetPay admin withdrawal disabled',
                    adminId: adminId
                });

                await transactionRepository.update(withdrawalTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(withdrawalTransaction.metadata || {}),
                        failureReason: 'CinetPay withdrawals are currently disabled',
                        statusDetails: 'Admin withdrawal blocked due to CinetPay restrictions'
                    }
                });
                throw new AppError('CinetPay withdrawals are currently disabled. Please contact support for assistance.', 503);
            }

            // --- FEEXPAY ADMIN WITHDRAWALS CONTROL ---
            // Ensure admin withdrawals also respect FeexPay blocking
            if (selectedGateway === PaymentGateway.FEEXPAY && !config.feexpay.withdrawalsEnabled) {
                log.error(`Admin attempted FeexPay withdrawal but it's disabled. Admin: ${adminId}, Country: ${withdrawalDetails.accountInfo.countryCode}, User: ${targetUserId}`);
                await transactionRepository.update(withdrawalTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(withdrawalTransaction.metadata || {}),
                        failureReason: 'FeexPay withdrawals are currently disabled',
                        statusDetails: 'Admin withdrawal blocked due to FeexPay restrictions'
                    }
                });
                throw new AppError('FeexPay withdrawals are currently disabled. Please contact support for assistance.', 503);
            }

            // --- CINETPAY ADMIN WITHDRAWALS CONTROL ---
            // Ensure admin withdrawals also respect CinetPay blocking
            if (selectedGateway === PaymentGateway.CINETPAY && !config.cinetpay.withdrawalsEnabled) {
                log.error(`Admin attempted CinetPay withdrawal but it's disabled. Admin: ${adminId}, Country: ${withdrawalDetails.accountInfo.countryCode}, User: ${targetUserId}`);
                await transactionRepository.update(withdrawalTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(withdrawalTransaction.metadata || {}),
                        failureReason: 'CinetPay withdrawals are currently disabled',
                        statusDetails: 'Admin withdrawal blocked due to CinetPay restrictions'
                    }
                });
                throw new AppError('CinetPay withdrawals are currently disabled. Please contact support for assistance.', 503);
            }

            if (selectedGateway === PaymentGateway.CINETPAY) {
                payoutService = cinetpayPayoutService;
                providerName = 'CinetPay';
                payoutNotificationUrl = `${config.selfBaseUrl}/api/payouts/webhooks/cinetpay`;
                log.info(`Using CinetPay for admin payout to ${withdrawalDetails.accountInfo.countryCode} based on gateway selection.`);
            } else if (selectedGateway === PaymentGateway.FEEXPAY) {
                // For countries that use FeexPay
                payoutService = feexPayPayoutService;
                providerName = 'FeexPay';
                payoutNotificationUrl = `${config.selfBaseUrl}/api/payouts/webhooks/feexpay`;
                log.info(`Using FeexPay for admin payout to ${withdrawalDetails.accountInfo.countryCode} based on gateway selection.`);
            } else {
                log.error(`Unsupported gateway selected for admin withdrawal: ${selectedGateway} for country ${withdrawalDetails.accountInfo.countryCode}`);
                throw new AppError(`Unsupported country for admin withdrawals: ${withdrawalDetails.accountInfo.countryCode}`, 400);
            }

            // Update the transaction with the selected providerName
            await transactionRepository.update(withdrawalTransaction._id, {
                metadata: {
                    ...(withdrawalTransaction.metadata || {}),
                    selectedPayoutService: providerName
                }
            });

            // Hold the member's money before anything is sent (same rule as the
            // member flow): refused when balance - debt - reserved does not cover it.
            await this.reserveOrFail(withdrawalTransaction);

            let payoutPromise: Promise<CinetPayPayoutResult | FeexPayPayoutResult>;

            if (providerName === 'CinetPay') {
                const cinetpayPaymentMethod = momoOperatorToCinetpayPaymentMethod[withdrawalDetails.accountInfo.momoOperator];
                payoutPromise = (payoutService as typeof cinetpayPayoutService).initiatePayout({
                    userId: targetUserId.toString(),
                    amount: netAmountDesired, // Pass the NET amount in TARGET payout currency
                    phoneNumber: nationalPhoneNumber,
                    countryCode: withdrawalDetails.accountInfo.countryCode,
                    // Computed above and never passed, so CinetPay refused every
                    // admin-initiated withdrawal ("payment method required").
                    paymentMethod: cinetpayPaymentMethod,
                    recipientName: withdrawalDetails.accountInfo.recipientName || userDetails.name || 'SBC User',
                    recipientEmail: withdrawalDetails.accountInfo.recipientEmail || userDetails.email || `${targetUserId}@sbc.com`,
                    description: `Admin-initiated withdrawal for ${userDetails.name} (Tx: ${withdrawalTransaction.transactionId})`,
                    client_transaction_id: withdrawalTransaction.transactionId, // Pass our internal transaction ID to CinetPay
                    notifyUrl: payoutNotificationUrl
                });
            } else if (providerName === 'FeexPay') {
                payoutPromise = (payoutService as typeof feexPayPayoutService).initiatePayout({
                    userId: targetUserId.toString(),
                    amount: netAmountDesired,
                    phoneNumber: nationalPhoneNumber, // FeexPay may require national or full, depends on endpoint
                    countryCode: withdrawalDetails.accountInfo.countryCode,
                    momoOperator: withdrawalDetails.accountInfo.momoOperator, // FeexPay uses this to pick endpoint
                    recipientName: withdrawalDetails.accountInfo.recipientName || userDetails.name || 'SBC User',
                    recipientEmail: withdrawalDetails.accountInfo.recipientEmail || userDetails.email || `${targetUserId}@sbc.com`,
                    description: `Admin-initiated withdrawal for ${userDetails.name} (Tx: ${withdrawalTransaction.transactionId})`,
                    client_transaction_id: withdrawalTransaction.transactionId,
                    notifyUrl: payoutNotificationUrl
                });
            } else {
                log.error(`Unknown payout service selected for admin-initiated transaction ${withdrawalTransaction.transactionId}: ${providerName}`);
                throw new AppError('Unknown payout service configured for admin. Cannot proceed.', 500);
            }

            payoutPromise.then(payoutRes => {
                let providerTxId: string | undefined;
                let finalProviderName: 'CinetPay' | 'FeexPay' | undefined;
                let payoutMessage: string | undefined;

                if (providerName === 'CinetPay') {
                    const cinetpayRes = payoutRes as CinetPayPayoutResult; // Cast to CinetPay's result type
                    providerTxId = cinetpayRes.cinetpayTransactionId;
                    finalProviderName = 'CinetPay';
                    payoutMessage = cinetpayRes.message;
                } else if (providerName === 'FeexPay') {
                    const feexpayRes = payoutRes as FeexPayPayoutResult; // Cast to FeexPay's result type
                    providerTxId = feexpayRes.feexpayReference;
                    finalProviderName = 'FeexPay';
                    payoutMessage = feexpayRes.message;
                }

                if (payoutRes.success) {
                    log.info(`${finalProviderName} payout initiated for admin-Tx ${withdrawalTransaction.transactionId}. Provider Tx ID: ${providerTxId}`);
                    // Reference always stored; PENDING → PROCESSING only if no webhook got there first.
                    TransactionModel.updateOne({ transactionId: withdrawalTransaction.transactionId }, { $set: {
                        externalTransactionId: providerTxId,
                        serviceProvider: finalProviderName,
                        'metadata.payoutInitiationStatus': payoutRes.status,
                        'metadata.payoutMessage': payoutMessage,
                        'metadata.providerSpecificRef': (payoutRes as any).lot || (payoutRes as any).feexpayReference,
                    } }).then(() => TransactionModel.updateOne(
                        { transactionId: withdrawalTransaction.transactionId, status: TransactionStatus.PENDING },
                        { $set: { status: TransactionStatus.PROCESSING } },
                    )).catch(err => log.error(`Failed to update admin-Tx ${withdrawalTransaction.transactionId} with ${finalProviderName} payout details:`, err));
                } else {
                    log.error(`${finalProviderName} payout initiation failed for admin-Tx ${withdrawalTransaction.transactionId}: ${payoutMessage}`);
                    // Failed, reservation released; no refund needed as balance wasn't debited.
                    endWithdrawal(withdrawalTransaction.transactionId, {
                        from: [TransactionStatus.PENDING],
                        to: TransactionStatus.FAILED,
                        set: { 'metadata.failureReason': `External payout failed (Admin): ${payoutMessage}`, 'metadata.payoutError': payoutMessage },
                        reason: 'admin_payout_initiation_failed',
                    }).catch(err => log.error(`Failed to update admin-Tx ${withdrawalTransaction.transactionId} status to FAILED after payout failure:`, err));
                    // Send notification for failed payout initiation
                    if (userDetails?.email) {
                        notificationService.sendTransactionFailureEmail({
                            email: userDetails.email,
                            name: userDetails.name || 'Customer',
                            transactionId: withdrawalTransaction.transactionId,
                            transactionType: 'withdrawal',
                            amount: netAmountDesired, // Net amount for notification
                            currency: targetPayoutCurrency, // Target currency for notification
                            date: new Date().toISOString(),
                            reason: payoutMessage
                        }).catch(err => log.error(`Failed to send failure notification for admin-Tx ${withdrawalTransaction.transactionId}:`, err));
                    }
                }
            })
                .catch(err => {
                    log.error(`Unhandled error during payout for admin-Tx ${withdrawalTransaction.transactionId}:`, err);
                    // Unknown whether the provider took it: keep PENDING with the money
                    // reserved and open a case, rather than failing and releasing.
                    TransactionModel.updateOne(
                        { transactionId: withdrawalTransaction.transactionId, status: TransactionStatus.PENDING },
                        { $set: { 'metadata.payoutError': `Internal payout system error (Admin): ${err.message}`, 'metadata.needsReview': true } },
                    ).catch(e => log.error(`Failed to flag admin-Tx ${withdrawalTransaction.transactionId} after system error:`, e));
                    void openSupportCase({
                        type: 'unknown_status', dedupKey: `withdrawal:${withdrawalTransaction.transactionId}:unknown`, severity: 'warning',
                        subject: { userId: targetUserId.toString(), transactionId: withdrawalTransaction.transactionId },
                        summary: 'Retrait initié par un admin : erreur pendant l\'envoi au prestataire, statut inconnu (fonds réservés).',
                        details: { error: err.message },
                    });
                    // No failure email here: the outcome is unknown, finance resolves the case.
                });

            // Return details of the created transaction
            return {
                transactionId: withdrawalTransaction.transactionId,
                amount: withdrawalTransaction.amount, // Gross amount in XAF
                fee: withdrawalTransaction.fee, // Fee in XAF
                total: netAmountDesired, // Net amount in target payout currency
                status: withdrawalTransaction.status,
                message: "Admin-initiated withdrawal successfully processed and payout initiated."
            };

        } catch (error: any) {
            log.error(`Error in adminInitiateUserWithdrawal for user ${targetUserId}: ${error.message}`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to process admin-initiated withdrawal: ${error.message}`, 500);
        }
    }

    /**
     * [ADMIN] Initiates a direct payout not associated with an existing user balance.
     * The 'amount' in the request is considered the NET amount the recipient should receive
     * in the TARGET CURRENCY (provided in recipientDetails).
     * This affects the CinetPay API balance directly, and logs a transaction for audit.
     */
    public async adminInitiateDirectPayout(
        netAmountDesired: number, // Renamed 'amount' to 'netAmountDesired' for clarity (this is in the target currency)
        // Removed `currency` from input, as it's now in recipientDetails.
        recipientDetails: {
            phoneNumber: string;
            countryCode: string;
            recipientName: string;
            recipientEmail?: string;
            paymentMethod?: string;
            // NEW: Add currency here, as it's a direct payout not tied to user's momoOperator
            currency: Currency; // Required: The target currency for the payout
        },
        adminId: string, // ID of the admin performing the action
        description: string,
        ipAddress?: string,
        deviceInfo?: string
    ) {
        log.info(`Admin ${adminId} initiating direct payout: NET ${netAmountDesired} ${recipientDetails.currency} to ${recipientDetails.phoneNumber}`);

        try {
            // --- GLOBAL WITHDRAWAL CONTROL CHECK ---
            if (!config.withdrawalsEnabled) {
                log.warn(`Admin direct payout blocked by admin ${adminId}: Global withdrawals are currently disabled.`);
                throw new AppError('Withdrawals are currently unavailable. Please try again later or contact support.', 503);
            }
            // --- End Global Withdrawal Control Check ---

            const targetPayoutCurrency = recipientDetails.currency; // Use currency from recipientDetails

            let grossAmountToDebitInXAF: number;
            let feeInXAF: number;

            // Perform currency conversion if target payout currency is not XAF
            if (targetPayoutCurrency !== Currency.XAF) {
                log.info(`Converting NET amount from ${targetPayoutCurrency} to XAF for direct payout debit.`);
                const netAmountInXAF = await this.convertCurrency(netAmountDesired, targetPayoutCurrency, Currency.XAF);
                feeInXAF = this.calculateWithdrawalFee(netAmountInXAF, Currency.XAF, recipientDetails.paymentMethod || 'UNKNOWN');
                grossAmountToDebitInXAF = netAmountInXAF + feeInXAF;
                log.info(`Converted NET ${netAmountDesired} ${targetPayoutCurrency} to ${netAmountInXAF} XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            } else {
                // If target currency is XAF, no conversion needed for initial calculation
                feeInXAF = this.calculateWithdrawalFee(netAmountDesired, Currency.XAF, recipientDetails.paymentMethod || 'UNKNOWN');
                grossAmountToDebitInXAF = netAmountDesired + feeInXAF;
                log.info(`Target currency is XAF. Calculated fee: ${feeInXAF} XAF. Gross debit: ${grossAmountToDebitInXAF} XAF.`);
            }

            // Check for duplicate direct payout requests (prevent multiple submissions within 30 seconds to same recipient)
            const thirtySecondsAgo = new Date();
            thirtySecondsAgo.setSeconds(thirtySecondsAgo.getSeconds() - 30);

            const recentDirectPayout = await transactionRepository.findOneByFilters({
                type: TransactionType.WITHDRAWAL,
                status: { $in: [TransactionStatus.PENDING, TransactionStatus.PROCESSING] },
                'metadata.recipientPhoneNumber': recipientDetails.phoneNumber,
                'metadata.adminDirectPayout': true,
                createdAt: { $gte: thirtySecondsAgo },
                deleted: { $ne: true }
            });

            if (recentDirectPayout) {
                const secondsAgo = Math.floor((Date.now() - new Date(recentDirectPayout.createdAt).getTime()) / 1000);
                log.warn(`Admin ${adminId} attempted duplicate direct payout to ${recipientDetails.phoneNumber}. Recent payout ${recentDirectPayout.transactionId} created ${secondsAgo} seconds ago.`);
                throw new AppError(`A direct payout to ${recipientDetails.phoneNumber} was already created ${secondsAgo} seconds ago (ID: ${recentDirectPayout.transactionId}). Please wait before creating another payout.`, 409);
            }

            // Create a transaction record for auditing the direct payout
            const directPayoutTransaction = await transactionRepository.create({
                userId: new Types.ObjectId(adminId), // Link to the admin performing the action for audit
                type: TransactionType.WITHDRAWAL, // Treat as a system-initiated withdrawal for now
                amount: grossAmountToDebitInXAF, // Store the GROSS amount in XAF that will be debited from CinetPay
                currency: Currency.XAF, // Transaction currency is always XAF for balance debits
                fee: feeInXAF, // Store the calculated fee in XAF
                status: TransactionStatus.PROCESSING, // It's immediately processing externally
                description: `Admin-initiated direct payout: ${description}. NET: ${netAmountDesired} ${targetPayoutCurrency}. Gross: ${grossAmountToDebitInXAF} XAF.`,
                metadata: {
                    recipientPhoneNumber: recipientDetails.phoneNumber,
                    recipientCountryCode: recipientDetails.countryCode,
                    recipientName: recipientDetails.recipientName,
                    recipientEmail: recipientDetails.recipientEmail,
                    paymentMethod: recipientDetails.paymentMethod,
                    initiatedByAdminId: adminId,
                    adminDirectPayout: true,
                    netAmountRequested: netAmountDesired, // Store the net amount explicitly in its original currency
                    payoutCurrency: targetPayoutCurrency, // Store the target payout currency
                },
                ipAddress,
                deviceInfo
            });

            // Trigger the actual external payout via CinetPayPayoutService
            const dialingPrefix = countryCodeToDialingPrefix[recipientDetails.countryCode];
            if (!dialingPrefix) {
                log.error(`Could not derive dialing prefix for country code ${recipientDetails.countryCode} for admin direct payout transaction ${directPayoutTransaction.transactionId}.`);
                await transactionRepository.update(directPayoutTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(directPayoutTransaction.metadata || {}),
                        failureReason: 'Invalid country dialing prefix configuration for external payout.',
                        statusDetails: 'Payout could not be initiated due to invalid country configuration.'
                    }
                });
                throw new AppError('Invalid country configuration for Mobile Money payout. Cannot proceed.', 500);
            }

            const nationalPhoneNumber = recipientDetails.phoneNumber.replace(/\D/g, '').startsWith(dialingPrefix)
                ? recipientDetails.phoneNumber.replace(/\D/g, '').substring(dialingPrefix.length)
                : recipientDetails.phoneNumber.replace(/\D/g, '');

            // Use gateway selection logic with withdrawal flag (CinetPay for Togo withdrawals)
            const selectedGateway = this.selectGateway(recipientDetails.countryCode, undefined, true, undefined, recipientDetails.paymentMethod);

            // --- FEEXPAY ADMIN DIRECT PAYOUT CONTROL ---
            // Ensure admin direct payouts also respect FeexPay blocking
            if (selectedGateway === PaymentGateway.FEEXPAY && !config.feexpay.withdrawalsEnabled) {
                log.error(`Admin attempted FeexPay direct payout but it's disabled. Admin: ${adminId}, Country: ${recipientDetails.countryCode}`);

                // Track the blocked admin direct payout attempt
                withdrawalMonitor.logBlockedAttempt({
                    userId: 'DIRECT_PAYOUT',
                    amount: netAmountDesired,
                    countryCode: recipientDetails.countryCode,
                    timestamp: new Date(),
                    reason: 'FeexPay admin direct payout disabled',
                    adminId: adminId
                });

                await transactionRepository.update(directPayoutTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(directPayoutTransaction.metadata || {}),
                        failureReason: 'FeexPay payouts are currently disabled',
                        statusDetails: 'Admin direct payout blocked due to FeexPay restrictions'
                    }
                });
                throw new AppError('FeexPay payouts are currently disabled. Please contact support for assistance.', 503);
            }

            let payoutResult: any;

            if (selectedGateway === PaymentGateway.CINETPAY) {
                // Check if CinetPay withdrawals are enabled
                if (!config.cinetpay.withdrawalsEnabled) {
                    log.warn(`CinetPay withdrawals are currently disabled. Cannot process admin direct payout ${directPayoutTransaction.transactionId}.`);
                    throw new AppError('CinetPay withdrawals are currently disabled. Please try again later or contact support.', 503);
                }

                log.info(`Using CinetPay for admin direct payout to ${recipientDetails.countryCode} based on gateway selection.`);
                payoutResult = await cinetpayPayoutService.initiatePayout({
                    userId: adminId, // Use admin's ID as userId for CinetPay's internal tracking
                    amount: netAmountDesired, // Pass the NET amount in TARGET payout currency
                    phoneNumber: nationalPhoneNumber,
                    countryCode: recipientDetails.countryCode,
                    recipientName: recipientDetails.recipientName,
                    recipientEmail: recipientDetails.recipientEmail || `${adminId}@sbc.com`,
                    paymentMethod: recipientDetails.paymentMethod,
                    description: description,
                    client_transaction_id: directPayoutTransaction.transactionId, // Use our internal transaction ID
                    notifyUrl: `${config.selfBaseUrl}/api/payouts/webhooks/cinetpay` // Use the dedicated payout webhook
                });
            } else if (selectedGateway === PaymentGateway.FEEXPAY) {
                log.info(`Using FeexPay for admin direct payout to ${recipientDetails.countryCode} based on gateway selection.`);
                const fullInternationalPhoneNumber = `${dialingPrefix}${nationalPhoneNumber}`;
                payoutResult = await this.processFeexpayPayout(
                    directPayoutTransaction.transactionId,
                    fullInternationalPhoneNumber,
                    recipientDetails.paymentMethod || 'default', // Use provided payment method or default
                    netAmountDesired,
                    recipientDetails.currency
                );
                // Convert FeexPay result format to match CinetPay format for consistency
                payoutResult = {
                    success: payoutResult.success,
                    cinetpayTransactionId: payoutResult.providerTransactionId, // Map to common field
                    transactionId: directPayoutTransaction.transactionId,
                    message: payoutResult.message,
                    status: payoutResult.success ? 'processing' : 'failed'
                };
            } else {
                log.error(`Unsupported gateway selected for admin direct payout: ${selectedGateway} for country ${recipientDetails.countryCode}`);
                throw new AppError(`Unsupported country for admin direct payouts: ${recipientDetails.countryCode}`, 400);
            }

            // Update the internal transaction status based on CinetPay's immediate response
            let finalStatusForAudit: TransactionStatus;
            let failureReason: string | undefined;

            if (payoutResult.success) {
                finalStatusForAudit = TransactionStatus.PENDING; // External provider initiated, awaiting webhook
                // Link the CinetPay transaction ID to our internal one
                await transactionRepository.update(directPayoutTransaction._id, {
                    externalTransactionId: payoutResult.cinetpayTransactionId,
                    serviceProvider: 'CinetPay',
                    // paymentMethod: recipientDetails.paymentMethod, // Removed as per auto-detection strategy
                    status: TransactionStatus.PROCESSING, // Mark as processing externally
                    metadata: {
                        ...(directPayoutTransaction.metadata || {}),
                        payoutInitiationStatus: payoutResult.status, // e.g., 'pending', 'processing'
                        payoutMessage: payoutResult.message,
                        cinetpayLot: payoutResult.transactionId // CinetPay's client_transaction_id or internal lot
                    }
                });
            } else {
                finalStatusForAudit = TransactionStatus.FAILED;
                failureReason = payoutResult.message;
                await transactionRepository.update(directPayoutTransaction._id, {
                    status: TransactionStatus.FAILED,
                    metadata: {
                        ...(directPayoutTransaction.metadata || {}),
                        payoutInitiationStatus: payoutResult.status, // e.g., 'failed'
                        payoutMessage: payoutResult.message,
                        payoutError: payoutResult.message
                    }
                });
            }

            // We return the immediate result of the payout initiation
            return {
                transactionId: directPayoutTransaction.transactionId,
                cinetpayTransactionId: payoutResult.cinetpayTransactionId,
                amount: netAmountDesired, // Return the net amount in TARGET payout currency
                recipient: recipientDetails.phoneNumber,
                status: finalStatusForAudit,
                message: payoutResult.message || (payoutResult.success ? 'Direct payout initiated successfully.' : 'Direct payout initiation failed.'),
                estimatedCompletion: payoutResult.estimatedCompletion,
                success: payoutResult.success,
                error: payoutResult.message,
                failureReason: failureReason
            };

        } catch (error: any) {
            log.error(`Error in adminInitiateDirectPayout for admin ${adminId}: ${error.message}`, error);
            if (error instanceof AppError) {
                throw error;
            }
            throw new AppError(`Failed to process admin direct payout: ${error.message}`, 500);
        }
    }

    /**
     * Processes incoming webhook notifications for CinetPay Transfer (Payout) status changes.
     * This method is called by the PayoutController when a webhook is received.
     * It updates the internal transaction status and debits user balance on success.
     *
     * IMPORTANT: This method now includes a server-to-server validation step.
     */
    public async processConfirmedPayoutWebhook(
        internalTransactionId: string, // This is our client_transaction_id (cpm_trans_id from webhook)
        providerStatusMessage: string, // CinetPay's cpm_error_message from webhook
        fullProviderPayload: any // The raw webhook payload
    ): Promise<void> {
        log.info(`Processing CinetPay Payout Webhook for internal transaction: ${internalTransactionId}.`);
        log.debug('Raw Webhook Payload:', fullProviderPayload);

        // ATOMIC CLAIM: Prevent race conditions where multiple webhook calls process the same transaction
        // This atomically checks status AND marks the transaction as being processed
        const transaction = await transactionRepository.claimTransactionForProcessing(
            internalTransactionId,
            [TransactionStatus.COMPLETED] // Don't process if already completed
        );

        if (!transaction) {
            // Check if transaction exists but was already completed
            const existingTransaction = await transactionRepository.findByTransactionId(internalTransactionId);
            if (existingTransaction) {
                if (existingTransaction.status === TransactionStatus.COMPLETED) {
                    log.warn(`Payout webhook: Transaction ${internalTransactionId} already completed (atomic check). Skipping duplicate processing.`);
                    return;
                }
                // Transaction exists but couldn't be claimed for another reason
                log.warn(`Payout webhook: Transaction ${internalTransactionId} exists but could not be claimed. Status: ${existingTransaction.status}`);
                return;
            }
            log.error(`Payout webhook: Transaction ${internalTransactionId} not found in DB. Cannot process.`);
            throw new AppError('Internal transaction not found for webhook processing.', 404);
        }

        if (transaction.type !== TransactionType.WITHDRAWAL) {
            log.warn(`Payout webhook: Transaction ${internalTransactionId} is not a withdrawal. Skipping balance update but updating status.`);
        }

        const isFromJob = fullProviderPayload?.fromJob === true;
        let cinetpayTransactionId: string | undefined;

        if (isFromJob) {
            cinetpayTransactionId = transaction.externalTransactionId;
            log.info(`Reconciliation job: Using externalTransactionId from DB: ${cinetpayTransactionId}`);
        } else {
            cinetpayTransactionId = fullProviderPayload.transaction_id;
        }

        if (!cinetpayTransactionId) {
            const errorMsg = isFromJob
                ? `Reconciliation job: Missing 'externalTransactionId' on transaction record ${internalTransactionId}. Cannot verify.`
                : `CinetPay Payout Webhook: Missing CinetPay's 'transaction_id' in payload for internalTxId ${internalTransactionId}. Cannot verify.`;
            log.error(errorMsg);
            throw new AppError(errorMsg, 400);
        }

        // Pass the destination country so checkPayoutStatus authenticates with the
        // correct per-country CinetPay credentials on the first try. Without this
        // it iterates through all configured countries and throws on the first
        // non-404 error — which is 422 when using the wrong country's OAuth
        // token to look up a transfer that belongs to a different country's
        // merchant account. Root cause of the "CinetPay reconciliation cron
        // has been silently failing all CI transactions" incident of 2026-07-01.
        const destinationCountry = transaction.metadata?.accountInfo?.countryCode;
        let verifiedPayoutStatus: CinetPayPayoutStatus | null = null; // Declare outside try block
        try {
            // CRITICAL: Perform server-to-server validation with CinetPay's API.
            //
            // Must use `cinetpayTransactionId` (the UUID CinetPay returned on payout creation),
            // NOT `internalTransactionId`. CinetPay silently strips underscores from the merchant
            // transaction ID we send (e.g. our "QvwPG-3_fD_Mb_fN" is stored on their side as
            // "QvwPG-3fDMbfN"), so looking up by our raw merchant ID returns 404 NOT_FOUND for
            // any merchant ID containing underscores — which causes the reconciliation job to
            // throw 503 and leave the transaction stuck in PROCESSING forever.
            log.info(`Verifying CinetPay Payout status for CinetPay Tx ID: ${cinetpayTransactionId} (Internal Tx ID: ${internalTransactionId}, country: ${destinationCountry || 'auto'})`);
            verifiedPayoutStatus = await cinetpayPayoutService.checkPayoutStatus(cinetpayTransactionId, destinationCountry);

            if (!verifiedPayoutStatus) {
                log.error(`CinetPay Payout Webhook: No status found from CinetPay API for Tx ID: ${cinetpayTransactionId}. Marking internal transaction ${internalTransactionId} as FAILED due to verification failure.`);
                throw new AppError('Failed to verify payout status with CinetPay API. Transaction will be marked as failed.', 500);
            }

            log.info(`Verified CinetPay Payout Status for ${cinetpayTransactionId}: ${verifiedPayoutStatus.status}`);

            // Compare webhook status with API-confirmed status (optional but good for auditing/debugging)
            const webhookStatus = cinetpayPayoutService.processWebhookNotification(fullProviderPayload).status;
            if (webhookStatus !== verifiedPayoutStatus.status) {
                log.warn(`CinetPay Payout Webhook: Status mismatch for ${internalTransactionId}. Webhook: ${webhookStatus}, API: ${verifiedPayoutStatus.status}. Proceeding with API-confirmed status.`);
            }

        } catch (apiError: any) {
            // If the API verification fails (e.g., timeout), we DO NOT mark the transaction as FAILED.
            // We log the error and re-throw it. The background job will catch this and retry later.
            // The transaction status remains 'PROCESSING'.
            log.error(`Error during CinetPay API verification for ${internalTransactionId}: ${apiError.message}. The transaction status will NOT be changed, and the check will be retried.`, apiError);

            // Re-throw the error to be caught by the calling job. This prevents any further
            // processing in this method and signals the job that this particular check failed.
            throw new AppError(`Payout status verification failed for ${internalTransactionId}. The check will be retried.`, 503); // 503 is appropriate for a temporary failure.
        }

        // Determine final status based on the *API-confirmed* status
        let finalStatus: TransactionStatus;
        switch (verifiedPayoutStatus.status) {
            case 'completed':
                finalStatus = TransactionStatus.COMPLETED;
                break;
            case 'failed':
                finalStatus = TransactionStatus.FAILED;
                break;
            case 'processing':
            case 'pending':
            default:
                log.warn(`Webhook received for non-final API status (${verifiedPayoutStatus.status}). Keeping transaction as is.`);
                await transactionRepository.releaseProcessingClaim(internalTransactionId, transaction.metadata?.webhookProcessingId);
                return;
        }

        const grossAmountToDebitInXAF = Math.abs(transaction.amount);
        const netAmountForNotification = transaction.metadata?.netAmountRequested || (grossAmountToDebitInXAF - (transaction.fee || 0));
        const targetCurrencyForNotification = transaction.metadata?.payoutCurrency || transaction.currency;

        const providerFields = {
            'metadata.providerWebhookStatus': finalStatus,
            'metadata.providerWebhookMessage': verifiedPayoutStatus?.comment || providerStatusMessage,
            'metadata.providerRawWebhookData': fullProviderPayload,
            'metadata.cinetpayApiStatus': verifiedPayoutStatus?.status,
            'metadata.cinetpayApiComment': verifiedPayoutStatus?.comment,
            'metadata.cinetpayOperator': verifiedPayoutStatus?.operator,
        };

        try {
            if (finalStatus === TransactionStatus.COMPLETED) {
                // Conditional transition + one wallet settlement. A FAILED transaction may
                // still complete here because CinetPay's status API (not the webhook) says so.
                const done = await completeWithdrawal(internalTransactionId, {
                    from: [...COMPLETABLE_STATUSES, TransactionStatus.FAILED],
                    source: isFromJob ? 'cinetpay-status-job' : 'cinetpay-payout-webhook',
                    set: providerFields,
                });
                if (done) {
                    log.info(`Payout for transaction ${internalTransactionId} is COMPLETED; wallet settled (${grossAmountToDebitInXAF} XAF).`);
                    pushWithdrawalResult(transaction, 'completed');
                }
            } else {
                const ended = await endWithdrawal(internalTransactionId, {
                    from: COMPLETABLE_STATUSES,
                    to: TransactionStatus.FAILED,
                    set: { ...providerFields, 'metadata.failureReason': `External payout failed: ${verifiedPayoutStatus?.comment || providerStatusMessage}` },
                    reason: 'cinetpay_failed',
                });
                if (ended) {
                    log.warn(`Payout for transaction ${internalTransactionId} is FAILED. Reservation released, no balance debit.`);
                    if (transaction.metadata?.adminAction !== true) {
                        pushWithdrawalResult(transaction, 'failed', { saysNotDebited: true });
                        const userDetails = await userServiceClient.getUserDetails(transaction.userId.toString());
                        if (userDetails?.email) {
                            await notificationService.sendTransactionFailureEmail({
                                email: userDetails.email,
                                name: userDetails.name || 'Customer',
                                transactionId: transaction.transactionId,
                                transactionType: 'withdrawal',
                                amount: netAmountForNotification,
                                currency: targetCurrencyForNotification,
                                date: new Date().toISOString(),
                                reason: verifiedPayoutStatus?.comment || providerStatusMessage || 'External payout failed.'
                            });
                            log.info(`Failure notification sent for transaction ${internalTransactionId}.`);
                        }
                    } else {
                        log.info(`Skipping user failure notification for admin-initiated transaction ${internalTransactionId}.`);
                    }
                }
            }
        } finally {
            await transactionRepository.releaseProcessingClaim(internalTransactionId, transaction.metadata?.webhookProcessingId).catch(() => undefined);
        }
    }

    // This new or modified method would fetch the total count
    async getTotalTransactionsCount(extraMatch: Record<string, any> = {}): Promise<number> {
        // extraMatch: admin filters only (member country, createdAt range); read-only.
        const count = await transactionRepository.countAllTransactions(extraMatch);
        return count;
    }

    /**
     * Check the status of a FeexPay transaction using its gatewayPaymentId (FeexPay's reference).
     * This method fetches the latest status from FeexPay and updates the internal PaymentIntent.
     * @param gatewayPaymentId The transaction reference ID provided by FeexPay.
     * @returns The updated PaymentIntent object.
     * @throws AppError if the payment intent is not found, or if the FeexPay API call fails.
     */
    public async checkFeexpayTransactionStatus(gatewayPaymentId: string): Promise<IPaymentIntent> {
        log.info(`Checking FeexPay transaction status for gatewayPaymentId: ${gatewayPaymentId}`);

        const paymentIntent = await paymentIntentRepository.findByGatewayPaymentId(gatewayPaymentId, PaymentGateway.FEEXPAY);

        if (!paymentIntent) {
            throw new AppError('Payment intent not found for this FeexPay reference.', 404);
        }

        // If status is already final, no need to call FeexPay
        if (paymentIntent.status === PaymentStatus.SUCCEEDED || paymentIntent.status === PaymentStatus.FAILED) {
            log.info(`PaymentIntent ${paymentIntent.sessionId} is already in final status: ${paymentIntent.status}. Returning current state.`);
            return paymentIntent;
        }

        // Sandbox references have no provider behind them — the sweeper resolves
        // them on its own schedule; report the current state without calling out.
        if (sandbox.isSandboxRef(gatewayPaymentId)) {
            log.info(`SANDBOX: skipping FeexPay status call for ${gatewayPaymentId}`);
            return paymentIntent;
        }

        try {
            const response = await axios.get(
                `${config.feexpay.baseUrl}/transactions/public/single/status/${gatewayPaymentId}`,
                {
                    headers: {
                        Authorization: `Bearer ${config.feexpay.apiKey}`,
                        'Content-Type': 'application/json'
                    },
                    timeout: 10000 // Add a timeout for the external API call
                }
            );

            const feexpayResponse = response.data;
            log.info(`FeexPay status response for ${gatewayPaymentId}:`, feexpayResponse);

            let newStatus: PaymentStatus = paymentIntent.status; // Default to current status
            const feexpayStatus = feexpayResponse.status;

            if (feexpayStatus === 'SUCCESSFUL') {
                newStatus = PaymentStatus.SUCCEEDED;
            } else if (feexpayStatus === 'FAILED') {
                newStatus = PaymentStatus.FAILED;
            } else {
                // If FeexPay status is still intermediate (e.g., "PENDING" or other intermediate states)
                // We update our status to PROCESSING if it was PENDING_PROVIDER, or keep it as is.
                newStatus = paymentIntent.status === PaymentStatus.PENDING_PROVIDER ? PaymentStatus.PROCESSING : paymentIntent.status;
                log.info(`FeexPay status is intermediate (${feexpayStatus}). Keeping internal status as ${newStatus} for ${paymentIntent.sessionId}`);
            }

            let updatedIntent: IPaymentIntent | null = paymentIntent;
            if (newStatus !== paymentIntent.status) {
                updatedIntent = await paymentIntentRepository.addWebhookEvent(
                    paymentIntent.sessionId,
                    newStatus,
                    feexpayResponse // Store the full FeexPay response
                );
                if (!updatedIntent) {
                    // Another delivery moved it first (conditional write): report the current state.
                    log.info(`PaymentIntent ${paymentIntent.sessionId} already moved by another delivery; no second completion.`);
                    return (await paymentIntentRepository.findBySessionId(paymentIntent.sessionId)) || paymentIntent;
                }
                log.info(`PaymentIntent ${paymentIntent.sessionId} status updated to ${newStatus} via FeexPay status check.`);

                // If the status became final (SUCCEEDED or FAILED), trigger completion logic
                if (updatedIntent.status === PaymentStatus.SUCCEEDED || updatedIntent.status === PaymentStatus.FAILED) {
                    await this.handlePaymentCompletion(updatedIntent);
                }
            }
            return updatedIntent || paymentIntent; // Return the updated intent or original if no status change
        } catch (error: any) {
            log.error(`Error checking FeexPay status for ${gatewayPaymentId}:`, error.response?.data || error.message);
            // Keep the status as it was. An unreachable status API says nothing
            // about the payment, and this catch also sees errors thrown after a
            // SUCCEEDED was written (handlePaymentCompletion). Setting ERROR here
            // took FeexPay payments out of the payin reconciler for good.
            // One key only: a full metadata write from this stale copy would undo
            // what completion stamped (splitApplied…).
            await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                'metadata.feexpayStatusCheckError': error.response?.data || error.message,
            } as any);
            throw new AppError('Failed to retrieve or update FeexPay transaction status.', error.response?.status || 500);
        }
    }

    /**
     * Check the status of a FeexPay transaction for a given PaymentIntent sessionId.
     * This method fetches the latest status from FeexPay and updates the internal PaymentIntent.
     * It includes checks to ensure the intent is eligible for external status querying.
     * @param sessionId The internal session ID of the PaymentIntent.
     * @returns The updated PaymentIntent object.
     * @throws AppError if the payment intent is not found, not a FeexPay transaction,
     *         missing gatewayPaymentId, or if the FeexPay API call fails.
     */
    public async getAndProcessFeexpayStatusBySessionId(sessionId: string): Promise<IPaymentIntent> {
        log.info(`Attempting to get and process FeexPay status for sessionId: ${sessionId}`);

        const paymentIntent = await paymentIntentRepository.findBySessionId(sessionId);

        if (!paymentIntent) {
            throw new AppError('Payment intent not found.', 404);
        }

        // 1. Check if the payment intent is a FeexPay transaction
        if (paymentIntent.gateway !== PaymentGateway.FEEXPAY) {
            log.warn(`PaymentIntent ${sessionId} is not a FeexPay transaction (gateway: ${paymentIntent.gateway}).`);
            throw new AppError(`This payment intent is not associated with FeexPay. Current gateway: ${paymentIntent.gateway}.`, 400);
        }

        // 2. Check if it has a gatewayPaymentId
        if (!paymentIntent.gatewayPaymentId) {
            log.warn(`PaymentIntent ${sessionId} (FeexPay) is missing gatewayPaymentId. Status: ${paymentIntent.status}`);
            throw new AppError('FeexPay transaction ID not found for this payment intent. Payment may not have been initiated externally yet.', 400);
        }


        // 3. Check if current status allows querying (not PENDING_USER_INPUT, SUCCEEDED, or FAILED)
        if (paymentIntent.status === PaymentStatus.PENDING_USER_INPUT) {
            log.warn(`PaymentIntent ${sessionId} is PENDING_USER_INPUT. External status check is not applicable.`);
            throw new AppError('This payment is awaiting your input. Please proceed with payment initiation first.', 400);
        }

        if (paymentIntent.status === PaymentStatus.SUCCEEDED || paymentIntent.status === PaymentStatus.FAILED) {
            const userSub = await userServiceClient.getUserActiveSubscriptions(paymentIntent.userId);
            if (userSub.length === 0 && paymentIntent.status === PaymentStatus.SUCCEEDED) {
                paymentIntent.status = PaymentStatus.PENDING_PROVIDER;
                log.info(`User ${paymentIntent.userId} has no active subscription. Continueing in order to active user account and share commission.`);
                log.warn('This might be a user who has not yet activated their account. We will continue to share commission with his god parent.');
            } else {
                log.info(`User ${paymentIntent.userId} has an active subscription. Updating payment intent status to SUCCEEDED.`);
                await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                    status: PaymentStatus.SUCCEEDED
                });
                log.info(`PaymentIntent ${sessionId} is already in final status: ${paymentIntent.status}. Returning current state.`);
                return paymentIntent;
            }
        }

        const feexpayReference = paymentIntent.gatewayPaymentId;

        try {
            log.info(`Calling FeexPay API for status check for reference: ${feexpayReference}`);
            const response = await axios.get(
                `${config.feexpay.baseUrl}/transactions/public/single/status/${feexpayReference}`,
                {
                    headers: {
                        Authorization: `Bearer ${config.feexpay.apiKey}`,
                        'Content-Type': 'application/json'
                    },
                    timeout: 180000 // Increased timeout to 3 minutes (180,000 milliseconds)
                }
            );

            const feexpayResponse = response.data;
            log.info(`FeexPay status response for ${feexpayReference}:`, feexpayResponse);

            let newStatus: PaymentStatus = paymentIntent.status; // Default to current status
            const feexpayStatus = feexpayResponse.status;

            if (feexpayStatus === 'SUCCESSFUL') {
                newStatus = PaymentStatus.SUCCEEDED;
            } else if (feexpayStatus === 'FAILED') {
                newStatus = PaymentStatus.FAILED;
            } else {
                // If FeexPay status is still intermediate (e.g., "PENDING" or other intermediate states)
                // We update our status to PROCESSING if it was PENDING_PROVIDER, or keep it as is.
                newStatus = paymentIntent.status === PaymentStatus.PENDING_PROVIDER ? PaymentStatus.PROCESSING : paymentIntent.status;
                log.info(`FeexPay status is intermediate (${feexpayStatus}). Keeping internal status as ${newStatus} for ${paymentIntent.sessionId}`);
            }

            let updatedIntent: IPaymentIntent | null = paymentIntent;
            if (newStatus !== paymentIntent.status) {
                updatedIntent = await paymentIntentRepository.addWebhookEvent(
                    paymentIntent.sessionId,
                    newStatus,
                    feexpayResponse // Store the full FeexPay response
                );
                if (!updatedIntent) {
                    log.info(`PaymentIntent ${paymentIntent.sessionId} already moved by another delivery; no second completion.`);
                    return (await paymentIntentRepository.findBySessionId(paymentIntent.sessionId)) || paymentIntent;
                }
                log.info(`PaymentIntent ${paymentIntent.sessionId} status updated to ${newStatus} via FeexPay status check.`);

                // If the status became final (SUCCEEDED or FAILED), trigger completion logic
                if (updatedIntent.status === PaymentStatus.SUCCEEDED || updatedIntent.status === PaymentStatus.FAILED) {
                    await this.handlePaymentCompletion(updatedIntent);
                }
            }
            return updatedIntent || paymentIntent; // Return the updated intent or original if no status change
        } catch (error: any) {
            log.error(`Error checking FeexPay status for ${feexpayReference} (session ${sessionId}):`, error.response?.data || error.message);
            // Keep the status as it was. An unreachable status API says nothing
            // about the payment, and this catch also sees errors thrown after a
            // SUCCEEDED was written (handlePaymentCompletion). Setting ERROR here
            // took FeexPay payments out of the payin reconciler for good.
            // One key only: a full metadata write from this stale copy would undo
            // what completion stamped (splitApplied…).
            await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                'metadata.feexpayStatusCheckError': error.response?.data || error.message,
            } as any);
            throw new AppError('Failed to retrieve or update FeexPay transaction status. Please try again later.', error.response?.status || 500);
        }
    }

    /**
     * [ADMIN] Finds FeexPay payment intents for a given user that are stuck in
     * intermediate or error states (PENDING_PROVIDER, PROCESSING, ERROR) and
     * re-requests their status from FeexPay to update their internal state.
     * @param userId The ID of the user whose payment intents to reprocess.
     * @returns A summary of the reprocessing attempt for each relevant payment intent.
     */
    public async reprocessFeexpayPendingStatusByUserId(userId: string): Promise<{ sessionId: string; status: PaymentStatus; message: string; }[]> {
        log.info(`Admin request: Reprocessing FeexPay payment statuses for user: ${userId}`);

        const results: { sessionId: string; status: PaymentStatus; message: string; }[] = [];

        try {
            // 1. Find all relevant payment intents for the user
            const paymentIntentsToReprocess = await paymentIntentRepository.findAllWithFilters(
                {
                    userId: userId,
                    gateway: PaymentGateway.FEEXPAY,
                    gatewayPaymentId: { $exists: true, $ne: null }, // Must have a gatewayPaymentId
                    status: { $in: [PaymentStatus.PENDING_PROVIDER, PaymentStatus.PROCESSING, PaymentStatus.ERROR] }
                },
                { limit: 1000, page: 1 } // Added page: 1
            );

            if (paymentIntentsToReprocess.intents.length === 0) {
                log.info(`No FeexPay payment intents found for user ${userId} in PENDING_PROVIDER, PROCESSING, or ERROR status.`);
                return []; // Return an empty array if no eligible intents are found
            }

            log.info(`Found ${paymentIntentsToReprocess.intents.length} FeexPay payment intents for user ${userId} to reprocess.`);

            // Define a priority for sorting statuses
            const statusPriority: Record<PaymentStatus, number> = {
                [PaymentStatus.PENDING_PROVIDER]: 1,
                [PaymentStatus.ERROR]: 2,
                [PaymentStatus.PROCESSING]: 3,
                // Crypto-specific statuses
                [PaymentStatus.WAITING_FOR_CRYPTO_DEPOSIT]: 1,
                [PaymentStatus.PARTIALLY_PAID]: 2,
                [PaymentStatus.CONFIRMED]: 4,
                [PaymentStatus.EXPIRED]: 98,
                // Other statuses not in the filter can be given a high number if they somehow appear
                [PaymentStatus.SUCCEEDED]: 99,
                [PaymentStatus.FAILED]: 99,
                [PaymentStatus.PENDING_USER_INPUT]: 99,
                [PaymentStatus.CANCELED]: 99,
                [PaymentStatus.REQUIRES_ACTION]: 99
            };

            // Sort the intents based on the defined priority and then by creation date
            paymentIntentsToReprocess.intents.sort((a, b) => {
                const priorityA = statusPriority[a.status];
                const priorityB = statusPriority[b.status];

                if (priorityA !== priorityB) {
                    return priorityA - priorityB;
                }
                // If priorities are the same, sort by oldest first (createdAt ascending)
                return a.createdAt.getTime() - b.createdAt.getTime();
            });

            // 2. Iterate and re-process each payment intent
            for (const intent of paymentIntentsToReprocess.intents) {
                try {
                    const updatedIntent = await this.getAndProcessFeexpayStatusBySessionId(intent.sessionId);
                    results.push({
                        sessionId: updatedIntent.sessionId,
                        status: updatedIntent.status,
                        message: `Reprocessing successful. New status: ${updatedIntent.status}.`
                    });
                    // Stop loop if a successful payment is found
                    if (updatedIntent.status === PaymentStatus.SUCCEEDED) {
                        log.info(`Reprocessing for user ${userId} stopped early as a SUCCEEDED payment intent was found: ${updatedIntent.sessionId}`);
                        break;
                    }
                } catch (error: any) {
                    log.error(`Failed to reprocess FeexPay payment for sessionId ${intent.sessionId}: ${error.message}`, error);
                    results.push({
                        sessionId: intent.sessionId,
                        status: intent.status, // Keep original status if reprocessing failed
                        message: `Reprocessing failed: ${error.message || 'Unknown error'}.`
                    });
                }
            }
        } catch (error: any) {
            log.error(`Error in reprocessFeexpayPendingStatusByUserId for user ${userId}: ${error.message}`, error);
            throw new AppError(`Failed to reprocess FeexPay payments: ${error.message}`, 500);
        }

        return results;
    }

    /**
     * Processes incoming webhook notifications for FeexPay Payout status changes.
     * This method is called by the PayoutController when a webhook is received.
     * It updates the internal transaction status and debits user balance on success.
     */
    public async processFeexPayPayoutWebhook(payload: any): Promise<void> {
        log.info('Processing FeexPay Payout Webhook via PaymentService.');

        // Use the FeexPayPayoutService to parse and validate the payload first
        const notification = feexPayPayoutService.processWebhookNotification(payload);

        const {
            transactionId,
            feexpayReference,
            status: providerStatus, // This is our internal mapped status ('completed', 'failed', etc.)
            comment: providerMessage
        } = notification;

        // FeexPay payout webhooks arrive without callback_info, so the internal id is
        // usually absent. Resolve it from the FeexPay reference, which we store as
        // externalTransactionId when the payout is initiated. Without this the webhook
        // 500s, FeexPay retries forever, and a successful payout is never marked
        // completed (the wallet is never debited under debit-on-success).
        let internalTransactionId = transactionId;
        if (!internalTransactionId && feexpayReference) {
            const byRef = await transactionRepository.findByExternalTransactionId(feexpayReference);
            if (byRef) {
                internalTransactionId = byRef.transactionId;
                log.info(`Resolved FeexPay payout webhook to tx ${internalTransactionId} by reference ${feexpayReference}.`);
            }
        }

        if (!internalTransactionId) {
            log.error(`FeexPay payout webhook: cannot resolve internal transaction (no callback_info; reference ${feexpayReference} not found).`);
            throw new AppError('Internal transaction not found for FeexPay webhook.', 404);
        }

        log.info(`Webhook details from service: internalTxId=${internalTransactionId}, feexpayRef=${feexpayReference}, status="${providerStatus}" (to be re-verified)`);

        // Lease against a concurrent delivery of the same webhook (not what prevents a
        // double debit: the conditional transitions below do).
        const transaction = await transactionRepository.claimTransactionForProcessing(
            internalTransactionId,
            [TransactionStatus.COMPLETED]
        );

        if (!transaction) {
            const existingTransaction = await transactionRepository.findByTransactionId(internalTransactionId);
            if (existingTransaction) {
                if (existingTransaction.status === TransactionStatus.COMPLETED) {
                    log.warn(`FeexPay Payout webhook: Transaction ${internalTransactionId} already completed. Skipping duplicate processing.`);
                    return;
                }
                log.warn(`FeexPay Payout webhook: Transaction ${internalTransactionId} is being processed by another delivery (status ${existingTransaction.status}).`);
                return;
            }
            log.error(`FeexPay Payout webhook: Transaction ${internalTransactionId} not found in DB. Cannot process.`);
            throw new AppError('Internal transaction not found for webhook processing.', 404);
        }

        try {
            if (transaction.type !== TransactionType.WITHDRAWAL) {
                log.warn(`FeexPay payout webhook: ${internalTransactionId} is not a withdrawal; ignored.`);
                return;
            }

            // The webhook is unauthenticated: never act on its body. Ask FeexPay's
            // payout status API about OUR stored reference and act on that answer.
            const reference = transaction.externalTransactionId || feexpayReference;
            if (!reference) {
                log.error(`FeexPay payout webhook for ${internalTransactionId}: no reference to verify; ignored.`);
                return;
            }
            if (transaction.externalTransactionId && feexpayReference && feexpayReference !== transaction.externalTransactionId) {
                log.warn(`FeexPay payout webhook for ${internalTransactionId} carries reference ${feexpayReference}, ours is ${transaction.externalTransactionId}: verifying ours.`);
            }

            let verified: FeexPayPayoutStatus;
            try {
                verified = await feexPayPayoutService.checkPayoutStatus(reference);
            } catch (verifyError: any) {
                // Provider unreachable: nothing changes (the status checker retries). 503 lets FeexPay retry too.
                log.error(`FeexPay payout status check failed for ${internalTransactionId} (${reference}): ${verifyError.message}`);
                throw new AppError('Payout status could not be verified with FeexPay; will retry.', 503);
            }

            // When we never stored a reference, the one in the webhook must belong to this transaction.
            if (!transaction.externalTransactionId && verified.transactionId && verified.transactionId !== reference && verified.transactionId !== transaction.transactionId) {
                log.error(`FeexPay reference ${reference} belongs to ${verified.transactionId}, not ${transaction.transactionId}: ignored.`);
                void openSupportCase({
                    type: 'withdrawal_divergence', dedupKey: `withdrawal:${transaction.transactionId}:divergence`, severity: 'warning',
                    subject: { userId: transaction.userId.toString(), transactionId: transaction.transactionId, gateway: 'feexpay' },
                    summary: 'Webhook FeexPay avec une référence qui ne correspond pas à ce retrait : ignoré.',
                    details: { reference, verifiedFor: verified.transactionId },
                });
                return;
            }

            const net = Math.round((Math.abs(transaction.amount) - (transaction.fee || 0)) * 100) / 100;
            const expectedNet = Number(transaction.metadata?.netAmountRequested ?? net);
            const providerAmount = Number(verified.amount);
            // Outside [net requested, gross debited] (to the franc) is a mismatch: FeexPay
            // may report its own fees on top of the net, never less than the net nor
            // more than what the member is debited.
            const amountMismatch = providerAmount > 0
                && (providerAmount < Math.min(expectedNet, net) - 1 || providerAmount > Math.abs(transaction.amount) + 1);

            const grossAmountToDebitInXAF = Math.abs(transaction.amount);
            const netAmountForNotification = transaction.metadata?.netAmountRequested || (grossAmountToDebitInXAF - (transaction.fee || 0));
            const targetCurrencyForNotification = transaction.metadata?.payoutCurrency || transaction.currency;
            const providerFields = {
                serviceProvider: transaction.serviceProvider || 'FeexPay',
                externalTransactionId: transaction.externalTransactionId || reference,
                'metadata.providerWebhookStatus': providerStatus,
                'metadata.providerWebhookMessage': providerMessage,
                'metadata.providerRawWebhookData': payload,
                'metadata.feexpayVerifiedStatus': verified.status,
                'metadata.feexpayVerifiedAmount': verified.amount,
            };

            if (verified.status === 'completed') {
                if (amountMismatch) {
                    log.error(`FeexPay payout ${internalTransactionId}: verified amount ${providerAmount} differs from ${expectedNet}; sent to review.`);
                    void openSupportCase({
                        type: 'amount_mismatch', dedupKey: `withdrawal:${transaction.transactionId}:amount`, severity: 'critical',
                        subject: { userId: transaction.userId.toString(), transactionId: transaction.transactionId, gateway: 'feexpay' },
                        summary: `FeexPay confirme un paiement de ${providerAmount} au lieu de ${expectedNet} : à vérifier avant toute finalisation.`,
                        details: { reference, providerAmount, expectedNet },
                    });
                    return;
                }
                const done = await completeWithdrawal(internalTransactionId, {
                    from: [...COMPLETABLE_STATUSES, TransactionStatus.FAILED],
                    source: 'feexpay-payout-webhook (verified)',
                    set: providerFields,
                });
                if (done) {
                    log.info(`Payout for transaction ${internalTransactionId} verified COMPLETED with FeexPay; wallet settled.`);
                    pushWithdrawalResult(transaction, 'completed');
                    const userDetails = await userServiceClient.getUserDetails(transaction.userId.toString());
                    if (userDetails?.email) {
                        await notificationService.sendTransactionSuccessEmail({
                            email: userDetails.email,
                            name: userDetails.name || 'Customer',
                            transactionType: 'withdrawal',
                            transactionId: transaction.transactionId,
                            amount: netAmountForNotification,
                            currency: targetCurrencyForNotification,
                            date: new Date().toISOString(),
                        });
                    }
                }
            } else if (verified.status === 'failed') {
                const ended = await endWithdrawal(internalTransactionId, {
                    from: COMPLETABLE_STATUSES,
                    to: TransactionStatus.FAILED,
                    set: { ...providerFields, 'metadata.failureReason': `External payout failed: ${verified.comment || providerMessage}` },
                    reason: 'feexpay_failed',
                });
                if (ended) {
                    log.warn(`Payout for transaction ${internalTransactionId} verified FAILED with FeexPay. Reservation released, no balance debit.`);
                    if (transaction.metadata?.adminAction !== true) {
                        pushWithdrawalResult(transaction, 'failed', { saysNotDebited: true });
                        const userDetails = await userServiceClient.getUserDetails(transaction.userId.toString());
                        if (userDetails?.email) {
                            await notificationService.sendTransactionFailureEmail({
                                email: userDetails.email,
                                name: userDetails.name || 'Customer',
                                transactionId: transaction.transactionId,
                                transactionType: 'withdrawal',
                                amount: netAmountForNotification,
                                currency: targetCurrencyForNotification,
                                date: new Date().toISOString(),
                                reason: verified.comment || providerMessage || 'External payout failed.'
                            });
                        }
                    }
                }
            } else {
                // Webhook says final, FeexPay says still in progress: trust FeexPay, change nothing.
                log.warn(`FeexPay payout webhook for ${internalTransactionId} said "${providerStatus}" but the status API says "${verified.status}": no change.`);
                await TransactionModel.updateOne(
                    { transactionId: internalTransactionId, status: { $in: COMPLETABLE_STATUSES } },
                    { $set: { 'metadata.feexpayVerifiedStatus': verified.status, 'metadata.lastUnconfirmedWebhook': { at: new Date(), status: providerStatus } } },
                );
            }
        } finally {
            await transactionRepository.releaseProcessingClaim(internalTransactionId, transaction.metadata?.webhookProcessingId).catch(() => undefined);
        }
    }

    /**
     * Handles the logic for updating a transaction's state based on a status
     * update from the FeexPay background job.
     */
    public async handleFeexPayStatusUpdate(update: {
        internalTransactionId: string;
        feexpayReference: string;
        newStatus: 'completed' | 'failed' | 'pending' | 'processing';
        amount: number;
        comment: string;
    }): Promise<void> {
        log.info(`Handling FeexPay status update for transaction ${update.internalTransactionId}. New status: ${update.newStatus}`);

        const transaction = await transactionRepository.findByTransactionId(update.internalTransactionId);
        if (!transaction) {
            log.error(`Transaction with ID ${update.internalTransactionId} not found. Cannot process FeexPay update.`);
            return;
        }

        switch (update.newStatus) {
            case 'completed': {
                // Conditional: completes (and debits) once, whatever else reports it.
                const done = await completeWithdrawal(update.internalTransactionId, {
                    from: [...COMPLETABLE_STATUSES, TransactionStatus.FAILED],
                    source: 'feexpay-status-check',
                    set: { 'metadata.statusDetails': update.comment, 'metadata.providerTransactionId': update.feexpayReference },
                });
                if (done) {
                    log.info(`Transaction ${update.internalTransactionId} marked COMPLETED (FeexPay status API); wallet settled for user ${transaction.userId}.`);
                    pushWithdrawalResult(transaction, 'completed');
                }
                break;
            }

            case 'failed':
                // If it failed, just mark as failed. No refund is needed as balance was never debited.
                await this.handleFailedWithdrawal(
                    update.internalTransactionId,
                    `FeexPay reported failure: ${update.comment}`,
                    update.feexpayReference
                );
                break;

            case 'pending':
            case 'processing':
                // Still in progress at FeexPay: note it, never moving a final status back.
                await TransactionModel.updateOne(
                    { transactionId: update.internalTransactionId, status: { $in: COMPLETABLE_STATUSES } },
                    { $set: {
                        status: update.newStatus === 'pending' ? TransactionStatus.PENDING : TransactionStatus.PROCESSING,
                        'metadata.statusDetails': `FeexPay status is ${update.newStatus}. Last check: ${new Date().toISOString()}`,
                    } },
                );
                log.info(`Transaction ${update.internalTransactionId} is still in progress with status: ${update.newStatus}.`);
                break;
        }
    }

    /**
     * Centralized method to handle a failed withdrawal.
     * It marks the transaction as FAILED and sends a notification.
     * No refund is processed here as the balance is only debited on success.
     */
    private async handleFailedWithdrawal(transactionId: string, reason: string, providerTransactionId?: string): Promise<void> {
        log.error(`Processing failed withdrawal for transaction ${transactionId}. Reason: ${reason}`);

        // One conditional write from an in-flight status; the reservation is
        // released (never a refund: the balance was never debited) and the member
        // told only by the call that actually failed it.
        const transaction = await endWithdrawal(transactionId, {
            from: COMPLETABLE_STATUSES,
            to: TransactionStatus.FAILED,
            set: {
                'metadata.failureReason': reason,
                'metadata.providerTransactionId': providerTransactionId,
                'metadata.statusDetails': `Failed at ${new Date().toISOString()}`,
            },
            reason: 'payout_failed',
        });
        if (!transaction) {
            log.warn(`Transaction ${transactionId} not failed: not found or no longer in flight (already final). Skipping.`);
            return;
        }
        log.info(`Transaction ${transactionId} successfully marked as FAILED; reservation released.`);
        // Debit-on-success: a mobile-money withdrawal that failed never touched the balance.
        pushWithdrawalResult(transaction, 'failed', { saysNotDebited: (transaction.metadata?.payoutCurrency || transaction.currency) !== 'USD' });

        // Notify the user about the failure
        try {
            const userDetails = await userServiceClient.getUserDetails(transaction.userId.toString());
            if (userDetails?.email) {
                await notificationService.sendTransactionFailureEmail({
                    email: userDetails.email,
                    name: userDetails.name || 'Customer',
                    transactionId: transaction.transactionId,
                    transactionType: 'withdrawal',
                    amount: transaction.metadata?.netAmountRequested || Math.abs(transaction.amount),
                    currency: transaction.metadata?.payoutCurrency || transaction.currency,
                    date: new Date().toISOString(),
                    reason: reason
                });
                log.info(`Failure notification sent for transaction ${transactionId}.`);
            }
        } catch (error) {
            log.warn(`Failed to send failure notification for transaction ${transactionId}.`, { error });
        }
    }

    /**
     * [SYSTEM] Finds and cancels withdrawal transactions stuck in PENDING_OTP_VERIFICATION.
     * This is intended to be called by a background job.
     */
    async systemCancelStaleWithdrawals(): Promise<{ cancelledCount: number }> {
        const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
        log.info(`Searching for withdrawals in PENDING_OTP_VERIFICATION status created before ${twentyMinutesAgo.toISOString()}`);

        const staleTransactions = await transactionRepository.find({
            status: TransactionStatus.PENDING_OTP_VERIFICATION,
            createdAt: { $lt: twentyMinutesAgo },
        });

        if (staleTransactions.length === 0) {
            log.info('No stale withdrawals found.');
            return { cancelledCount: 0 };
        }

        log.info(`Found ${staleTransactions.length} stale withdrawals to cancel.`);
        let cancelledCount = 0;

        for (const transaction of staleTransactions) {
            try {
                // Use the existing cancelWithdrawal logic but with a system context
                await this.cancelWithdrawal(transaction.userId, transaction.transactionId, true);
                log.info(`System cancelled stale withdrawal ${transaction.transactionId} for user ${transaction.userId}.`);
                cancelledCount++;
            } catch (error: any) {
                log.error(`Failed to system-cancel stale withdrawal ${transaction.transactionId}: ${error.message}`, error);
            }
        }

        return { cancelledCount };
    }

    /**
     * Approve a pending withdrawal (Admin Action)
     * Processes the withdrawal after admin approval
     */
    async approveWithdrawal(
        transactionId: string,
        adminId: string,
        adminNotes?: string
    ): Promise<{ success: boolean; transaction?: any; error?: string }> {
        try {
            log.info(`Admin ${adminId} approving withdrawal ${transactionId}`);

            // Find the transaction (without lean to get Mongoose document)
            const transaction = await TransactionModel.findOne({ transactionId });
            if (!transaction) {
                return { success: false, error: 'Transaction not found' };
            }

            // Validate transaction type and status
            if (transaction.type !== TransactionType.WITHDRAWAL) {
                return { success: false, error: 'Transaction is not a withdrawal' };
            }

            if (transaction.status !== TransactionStatus.PENDING_ADMIN_APPROVAL) {
                return { success: false, error: `Cannot approve withdrawal with status: ${transaction.status}` };
            }

            // Stays PENDING_ADMIN_APPROVAL: it can be approved once the lock ends.
            await this.assertWithdrawalsNotLocked(transaction.userId, 'admin', { netXaf: netXafOf(transaction) });

            // Re-check the reservation before paying out: it must still hold the
            // amount. A request from before reservations existed reserves now, and
            // stays pending (not paid) when the available balance no longer covers it.
            const reservation = await userServiceClient.getWithdrawalReservation(transactionId);
            if (!reservation) {
                const held = await reserveForWithdrawal(transaction);
                if (!held) {
                    return { success: false, error: 'Solde disponible insuffisant : la somme de ce retrait n\'est plus disponible (retrait laissé en attente).' };
                }
            } else if (reservation.state !== 'held') {
                log.error(`Approval of ${transactionId} refused: reservation is ${reservation.state}`);
                return { success: false, error: `La réservation de ce retrait n'est plus active (${reservation.state}).` };
            }

            // The held money must still be there: balance >= everything reserved.
            const wallet = await userServiceClient.getAvailableBalance(transaction.userId.toString());
            if (!wallet || wallet.balance < wallet.reservedBalance - 0.005 || wallet.usdBalance < wallet.reservedUsdBalance - 0.005) {
                log.error(`Approval of ${transactionId} refused: balance ${wallet?.balance} below reserved ${wallet?.reservedBalance} (USD ${wallet?.usdBalance}/${wallet?.reservedUsdBalance})`);
                void openSupportCase({
                    type: 'withdrawal_divergence', dedupKey: `withdrawal:${transactionId}:divergence`, severity: 'critical',
                    subject: { userId: transaction.userId.toString(), transactionId },
                    summary: 'Approbation refusée : le solde du membre ne couvre plus les montants réservés.',
                    details: { balance: wallet?.balance ?? null, reservedBalance: wallet?.reservedBalance ?? null },
                });
                return { success: false, error: 'Le solde du membre ne couvre plus le montant réservé : retrait laissé en attente, dossier ouvert.' };
            }

            // One conditional write: two admins (or two clicks) approve once.
            const approved = await transitionWithdrawal(
                transactionId,
                [TransactionStatus.PENDING_ADMIN_APPROVAL],
                TransactionStatus.PROCESSING,
                {
                    approvedBy: new Types.ObjectId(adminId),
                    approvedAt: new Date(),
                    ...(adminNotes ? { adminNotes } : {}),
                    'metadata.approvalStatus': 'approved',
                    'metadata.approvedByAdmin': adminId,
                },
            );
            if (!approved) {
                return { success: false, error: 'Ce retrait a déjà été traité par ailleurs.' };
            }

            // Notify user about approval
            try {
                await notificationService.sendTransactionNotification(
                    transaction.userId.toString(),
                    'withdrawal_approved',
                    {
                        transactionId: transaction.transactionId,
                        amount: transaction.amount,
                        currency: transaction.currency,
                        status: 'approved'
                    }
                );
            } catch (notifError: any) {
                log.error(`Failed to send approval notification for ${transactionId}:`, notifError);
            }

            // Initiate external payout based on withdrawal type
            const withdrawalType = transaction.metadata?.withdrawalType || 'mobile_money';

            // Traced because an approval reported success while no payout was ever
            // sent — no provider call, no error, nothing between these two lines.
            log.info(`[PAYOUT-TRACE] ${transactionId}: dispatching withdrawalType=${withdrawalType}`);

            if (withdrawalType === 'crypto') {
                // Process crypto withdrawal
                await this.processCryptoWithdrawalPayout(approved);
            } else {
                // Process mobile money withdrawal
                await this.processMobileMoneyWithdrawalPayout(approved);
            }

            log.info(`[PAYOUT-TRACE] ${transactionId}: payout call returned`);
            log.info(`Withdrawal ${transactionId} approved by admin ${adminId} and processing initiated`);

            return { success: true, transaction: approved };

        } catch (error: any) {
            log.error(`Error approving withdrawal ${transactionId}:`, error);
            return { success: false, error: error.message };
        }
    }

    /**
     * Reject a pending withdrawal (Admin Action)
     * Refunds the user's balance
     */
    async rejectWithdrawal(
        transactionId: string,
        adminId: string,
        rejectionReason: string,
        adminNotes?: string
    ): Promise<{ success: boolean; transaction?: any; error?: string }> {
        try {
            log.info(`Admin ${adminId} rejecting withdrawal ${transactionId}: ${rejectionReason}`);

            // Find the transaction (without lean to get Mongoose document)
            const transaction = await TransactionModel.findOne({ transactionId });
            if (!transaction) {
                return { success: false, error: 'Transaction not found' };
            }

            // Validate transaction type and status
            if (transaction.type !== TransactionType.WITHDRAWAL) {
                return { success: false, error: 'Transaction is not a withdrawal' };
            }

            if (transaction.status !== TransactionStatus.PENDING_ADMIN_APPROVAL) {
                return { success: false, error: `Cannot reject withdrawal with status: ${transaction.status}` };
            }

            const userId = transaction.userId.toString();

            // NOTE: No balance refund needed here because the user's balance is only debited
            // when the payment provider confirms successful payout via webhook.
            // At PENDING_ADMIN_APPROVAL stage, no balance has been deducted yet.

            // One conditional write; the reservation is released by the call that rejected.
            const rejected = await endWithdrawal(transactionId, {
                from: [TransactionStatus.PENDING_ADMIN_APPROVAL],
                to: TransactionStatus.REJECTED_BY_ADMIN,
                set: {
                    rejectedBy: new Types.ObjectId(adminId),
                    rejectedAt: new Date(),
                    rejectionReason,
                    ...(adminNotes ? { adminNotes } : {}),
                    'metadata.approvalStatus': 'rejected',
                    'metadata.rejectedByAdmin': adminId,
                },
                reason: 'rejected_by_admin',
            });
            if (!rejected) {
                return { success: false, error: 'Ce retrait a déjà été traité par ailleurs.' };
            }

            // Notify user about rejection
            try {
                await notificationService.sendTransactionNotification(
                    userId,
                    'withdrawal_rejected',
                    {
                        transactionId: transaction.transactionId,
                        amount: transaction.amount,
                        currency: transaction.currency,
                        rejectionReason,
                        status: 'rejected'
                    }
                );
            } catch (notifError: any) {
                log.error(`Failed to send rejection notification for ${transactionId}:`, notifError);
            }

            log.info(`Withdrawal ${transactionId} rejected by admin ${adminId}. Reservation released; balance was never debited.`);

            return { success: true, transaction: rejected };

        } catch (error: any) {
            log.error(`Error rejecting withdrawal ${transactionId}:`, error);
            return { success: false, error: error.message };
        }
    }

    /**
     * Process mobile money withdrawal payout after approval
     * (Helper method extracted from existing withdrawal flow)
     */
    private async processMobileMoneyWithdrawalPayout(transaction: any): Promise<void> {
        log.info(`[PAYOUT-TRACE] ${transaction?.transactionId}: entered processMobileMoneyWithdrawalPayout`);
        // Set once a provider has taken the payout: from then on no error can fail it
        // (and free its money) — only the provider's own answer can.
        let providerAccepted = false;
        // Writes named metadata keys only: a webhook may already have written others.
        const setFields = (fields: Record<string, unknown>) =>
            TransactionModel.updateOne({ transactionId: transaction.transactionId }, { $set: fields });
        try {
            const accountInfo = transaction.metadata?.accountInfo;
            if (!accountInfo) {
                throw new Error('Missing account info for mobile money withdrawal');
            }

            const countryCode = accountInfo.countryCode;
            const momoOperator = accountInfo.momoOperator;
            const fullMomoNumber = accountInfo.fullMomoNumber;
            const recipientName = accountInfo.recipientName || 'User';

            // Select gateway based on country
            const selectedGateway = this.selectGateway(countryCode, undefined, true, undefined, momoOperator);

            // Calculate net amount (amount - fee). Rounded to the centime: the fee
            // is stored rounded, so 8194.88 - 199.88 came out as 7994.999999999999
            // and CinetPay refused it as "not a multiple of 5" (50 withdrawals).
            const netAmount = Math.round((transaction.amount - transaction.fee) * 100) / 100;

            log.info(
                `[PAYOUT-TRACE] ${transaction.transactionId}: gateway=${selectedGateway} `
                + `country=${countryCode} operator=${momoOperator} net=${netAmount}`,
            );

            // Initiate payout via selected gateway
            if (selectedGateway === PaymentGateway.CINETPAY) {
                // Use CinetPay payout service directly
                const dialingPrefix = countryCodeToDialingPrefix[countryCode];
                const nationalPhoneNumber = fullMomoNumber.replace(/\D/g, '').startsWith(dialingPrefix || '')
                    ? fullMomoNumber.replace(/\D/g, '').substring((dialingPrefix || '').length)
                    : fullMomoNumber.replace(/\D/g, '');

                const result = await cinetpayPayoutService.initiatePayout({
                    userId: transaction.userId.toString(),
                    amount: netAmount,
                    phoneNumber: nationalPhoneNumber,
                    countryCode,
                    recipientName,
                    paymentMethod: momoOperatorToCinetpayPaymentMethod[momoOperator],
                    client_transaction_id: transaction.transactionId
                });

                log.info(
                    `[WITHDRAWAL-TRACE] ${transaction.transactionId}: CinetPay replied `
                    + `success=${result.success} ref=${result.cinetpayTransactionId ?? 'NONE'} message="${result.message}"`,
                );

                if (!result.success) {
                    throw new Error(result.message);
                }
                providerAccepted = true;

                // Record that CinetPay is paying it, whatever the withdrawal was
                // labelled when it was requested: the status checker and the fix
                // pages route on these fields. A BF withdrawal requested under
                // MoneyFusion and approved after BF moved to CinetPay would
                // otherwise sit in "processing" with nothing checking it.
                await setFields({
                    serviceProvider: 'CinetPay',
                    'metadata.selectedPayoutService': 'CinetPay',
                    ...(result.cinetpayTransactionId ? { externalTransactionId: result.cinetpayTransactionId, 'metadata.cinetpayTransactionId': result.cinetpayTransactionId } : {}),
                });
                log.info(`Stored CinetPay transaction ID ${result.cinetpayTransactionId ?? '(none returned)'} for transaction ${transaction.transactionId}`);
            } else if (selectedGateway === PaymentGateway.FEEXPAY) {
                // Use existing processFeexpayPayout method
                const targetCurrency = momoOperatorToCurrency[momoOperator] || Currency.XOF;
                const feexpayResult = await this.processFeexpayPayout(
                    transaction.transactionId,
                    fullMomoNumber,
                    momoOperator,
                    netAmount,
                    targetCurrency
                );

                // Store the FeexPay reference in the externalTransactionId field
                log.info(
                    `[WITHDRAWAL-TRACE] ${transaction.transactionId}: FeexPay replied `
                    + `success=${feexpayResult.success} ref=${feexpayResult.providerTransactionId ?? 'NONE'} `
                    + `message="${feexpayResult.message}"`,
                );

                if (feexpayResult.success) providerAccepted = true;
                if (feexpayResult.success && feexpayResult.providerTransactionId) {
                    await setFields({
                        externalTransactionId: feexpayResult.providerTransactionId,
                        'metadata.feexpayReference': feexpayResult.providerTransactionId,
                    });
                    log.info(`Stored FeexPay reference ${feexpayResult.providerTransactionId} for transaction ${transaction.transactionId}`);
                }

                if (!feexpayResult.success) {
                    throw new Error(feexpayResult.message || 'FeexPay payout failed');
                }
            } else if (selectedGateway === PaymentGateway.MONEYFUSION) {
                const withdrawMode = moneyFusionService.getWithdrawMode(countryCode, momoOperator);
                if (!withdrawMode) {
                    throw new Error(`MoneyFusion withdrawal not supported for ${countryCode}/${momoOperator}`);
                }

                const result = await moneyFusionService.initiatePayout({
                    countryCode,
                    phone: fullMomoNumber,
                    amount: netAmount,
                    withdrawMode,
                    webhookUrl: `${config.selfBaseUrl}/api/payments/webhooks/moneyfusion/payout`,
                });

                log.info(
                    `[WITHDRAWAL-TRACE] ${transaction.transactionId}: MoneyFusion replied `
                    + `success=${result.success} token=${result.tokenPay ?? 'NONE'} message="${result.message}"`,
                );

                if (!result.success) {
                    throw new Error(result.message || 'MoneyFusion payout failed');
                }
                providerAccepted = true;

                if (result.tokenPay) {
                    await setFields({
                        externalTransactionId: result.tokenPay,
                        serviceProvider: 'MoneyFusion',
                        'metadata.moneyFusionTokenPay': result.tokenPay,
                        'metadata.payoutMessage': result.message,
                    });
                    log.info(`Stored MoneyFusion tokenPay ${result.tokenPay} for transaction ${transaction.transactionId}`);
                    // Replay any webhook that beat us to storing tokenPay (MF fires
                    // the webhook the same instant they return the tokenPay in the
                    // /withdraw response — see race notes in CLAUDE.md).
                    await this.replayBufferedPayoutWebhook('MoneyFusion', result.tokenPay);
                } else {
                    // MoneyFusion sometimes accepts a payout with no reference at all:
                    //   {"statut":true,"message":"Votre retrait est en cours de vérification..."}
                    // Their payout webhooks are keyed by tokenPay, so a payout we hold
                    // no reference for can never be matched to a webhook and sits in
                    // PROCESSING for ever — invisible, because this branch previously
                    // stored nothing and said nothing. Record that MF took it, and say
                    // so loudly.
                    await setFields({
                        serviceProvider: 'MoneyFusion',
                        'metadata.providerAcceptedWithoutReference': true,
                        'metadata.payoutMessage': result.message,
                        'metadata.payoutAcceptedAt': new Date().toISOString(),
                    });
                    log.error(
                        `MoneyFusion accepted payout for ${transaction.transactionId} WITHOUT a reference `
                        + `("${result.message}"). It cannot be matched to a webhook and must be reconciled `
                        + `by hand via /fix-moneyfusion-withdrawals.`,
                    );
                }
            } else {
                // Fail loudly on unknown gateways so we don't silently no-op (cause of bug fixed here)
                throw new Error(`Unsupported payout gateway "${selectedGateway}" for country ${countryCode}`);
            }

        } catch (error: any) {
            // Spelled out, not just passed as an object: a bare Error serializes to
            // {} through the logger, which is how a failed payout could leave no
            // usable trace at all.
            log.error(
                `[PAYOUT-TRACE] ${transaction?.transactionId}: payout threw: ${error?.message}`,
                { stack: error?.stack, code: error?.code },
            );
            log.error(`Error processing mobile money payout for ${transaction.transactionId}:`, error);

            // Timeout or a connection cut after sending: the provider may have the
            // payout. Keep PROCESSING (funds stay reserved) for the webhook / status
            // checker — never fail and release on a timeout alone.
            const isTimeoutError = error.message?.includes('timeout') ||
                                   error.code === 'ECONNABORTED' ||
                                   error.code === 'ETIMEDOUT' ||
                                   error.code === 'ECONNRESET' ||
                                   /socket hang up|ECONNRESET|EPIPE/i.test(error.message || '');

            if (isTimeoutError || providerAccepted) {
                // The provider may have the payout (timeout) or has it (accepted, then a
                // local error): keep PROCESSING with the money reserved; the webhook,
                // the status checker or finance settles it — never a failure here.
                log.warn(`${providerAccepted ? 'Error after the provider accepted' : 'Timeout'} for ${transaction.transactionId}, keeping PROCESSING`);
                await TransactionModel.updateOne(
                    { transactionId: transaction.transactionId, status: TransactionStatus.PROCESSING },
                    { $set: {
                        'metadata.timeoutOccurred': isTimeoutError,
                        'metadata.errorAfterProviderAccepted': providerAccepted,
                        'metadata.timeoutAt': new Date().toISOString(),
                        'metadata.awaitingWebhook': true,
                        'metadata.timeoutMessage': error.message,
                    } },
                );
                if (providerAccepted) {
                    void openSupportCase({
                        type: 'unknown_status', dedupKey: `withdrawal:${transaction.transactionId}:unknown`, severity: 'warning',
                        subject: { userId: transaction.userId?.toString(), transactionId: transaction.transactionId },
                        summary: 'Retrait accepté par le prestataire mais erreur interne ensuite : en attente de sa réponse finale (fonds réservés).',
                        details: { error: error.message },
                    });
                }
                // Don't throw - let the webhook handle the final status
                return;
            }

            // The provider refused it (or it never left): failed, reservation released.
            await endWithdrawal(transaction.transactionId, {
                from: [TransactionStatus.PROCESSING],
                to: TransactionStatus.FAILED,
                set: { 'metadata.failureReason': error.message },
                reason: 'payout_initiation_failed',
            });
            throw error;
        }
    }

    /**
     * Process crypto withdrawal payout after approval
     * (Helper method for crypto withdrawals)
     */
    private async processCryptoWithdrawalPayout(transaction: any): Promise<void> {
        let providerAccepted = false;
        try {
            const userId = transaction.userId.toString();
            const netAmount = transaction.amount - transaction.fee;

            // Get user's crypto wallet info
            const userDetails = await userServiceClient.getUserDetails(userId);
            if (!userDetails) {
                throw new Error('User not found');
            }

            const cryptoWalletAddress = (userDetails as any).cryptoWalletAddress;
            const cryptoWalletCurrency = (userDetails as any).cryptoWalletCurrency;

            if (!cryptoWalletAddress || !cryptoWalletCurrency) {
                throw new Error('User crypto wallet not configured');
            }
            // Pay only the wallet the member asked to be paid on. A wallet changed
            // since the request (Security plan Phase 0: changes need a code and
            // lock withdrawals) must not receive a withdrawal approved later.
            const requestedAddress = transaction.metadata?.cryptoAddress;
            const requestedCurrency = transaction.metadata?.cryptoCurrency;
            const comparable = (a: string) => /^(0x|bc1|ltc1)/i.test(a.trim()) ? a.trim().toLowerCase() : a.trim();
            if (requestedAddress && (
                comparable(String(requestedAddress)) !== comparable(String(cryptoWalletAddress))
                || (requestedCurrency && String(requestedCurrency).toUpperCase() !== String(cryptoWalletCurrency).toUpperCase())
            )) {
                log.warn(`Crypto payout refused for ${transaction.transactionId}: the wallet changed since the request`);
                throw new Error('Crypto wallet changed since the withdrawal request');
            }

            // Initiate crypto payout via NOWPayments
            const payoutResult = await nowPaymentsService.createPayout({
                address: cryptoWalletAddress,
                currency: cryptoWalletCurrency,
                amount: netAmount, // Amount in USD
                ipnCallbackUrl: `${config.selfBaseUrl}/api/payouts/webhooks/nowpayments`
            });

            providerAccepted = true;
            // Update transaction with external payout info (named keys only)
            await TransactionModel.updateOne({ transactionId: transaction.transactionId }, { $set: {
                externalTransactionId: payoutResult.id,
                'metadata.cryptoPayoutId': payoutResult.id,
                'metadata.cryptoWalletAddress': cryptoWalletAddress,
                'metadata.cryptoWalletCurrency': cryptoWalletCurrency,
            } });

            log.info(`Crypto payout initiated for ${transaction.transactionId}: ${payoutResult.id}`);

        } catch (error: any) {
            log.error(`Error processing crypto payout for ${transaction.transactionId}:`, error);
            if (providerAccepted) {
                // NOWPayments has it: only its answer may end it.
                await TransactionModel.updateOne({ transactionId: transaction.transactionId }, { $set: { 'metadata.errorAfterProviderAccepted': true, 'metadata.awaitingWebhook': true } });
                void openSupportCase({
                    type: 'unknown_status', dedupKey: `withdrawal:${transaction.transactionId}:unknown`, severity: 'warning',
                    subject: { userId: transaction.userId?.toString(), transactionId: transaction.transactionId },
                    summary: 'Retrait crypto accepté par NOWPayments mais erreur interne ensuite (fonds réservés).', details: { error: error.message },
                });
                return;
            }
            // Failed at initiation: conditional transition, USD reservation released.
            await endWithdrawal(transaction.transactionId, {
                from: [TransactionStatus.PROCESSING],
                to: TransactionStatus.FAILED,
                set: { 'metadata.failureReason': error.message },
                reason: 'crypto_payout_initiation_failed',
            });
            throw error;
        }
    }

}

// Export singleton instance
const paymentService = new PaymentService();
export default paymentService;
