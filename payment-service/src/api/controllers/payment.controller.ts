import paymentService from '../../services/payment.service';
import PaymentIntentModel from '../../database/models/PaymentIntent';
import { supportFinanceService } from '../../services/support-finance.service';
import { verifyPayinAtProvider } from '../../services/provider-verification.service';
import ManualRefClaimModel from '../../database/models/manual-ref-claim.model';
import nowPaymentsService from '../../services/nowpayments.service';
import { Request, Response, NextFunction } from 'express';
import { IPaymentIntent, PaymentStatus } from '../../database/interfaces/IPaymentIntent';
import { Currency, TransactionType } from '../../database/models/transaction.model';
import { CRYPTO_SUBSCRIPTION_PRICING } from '../../config/crypto-pricing';
import logger from '../../utils/logger';
import config from '../../config';
import { AppError } from '../../utils/errors';
import QRCode from 'qrcode';
import { paymentIntentRepository } from '../../database/repositories/paymentIntent.repository';
import * as sandbox from '../../services/sandbox.service';
import { checkCallbackUrl, callbackAllowlistEnforced } from '../../utils/callback-allowlist';
import InternalDepositClaim from '../../database/models/internal-deposit-claim.model';
import { MAX_SOURCE_USERS, sumCommissionsFromSources } from '../../services/commission-sum.service';
import { Types } from 'mongoose';
import { AdminFilters, dateMatch, readAdminFilters } from '../../utils/admin-filters';
import { directOrMemberCountryMatch, memberIdsForCountry, sendFilterError } from '../../utils/country-members';
import { memberObjectIdMatch, narrowRange } from '../../utils/admin-scope';
import { memberFailureText } from '../../utils/member-failure-text';
import { supportRequestUrl } from '../../utils/support-link';
import { cryptoAllowedFor } from '../../utils/crypto-allowed';
import { archiveCollection } from '../../jobs/payin-archive.job';

const log = logger.getLogger('PaymentController');

/**
 * Admin stats (/payments/admin/stats/* and the same handlers on /internal/stats/*,
 * called by user-service's dashboard): ?country = the member's country (account
 * transactions only carry the member), ?from/?to on the transaction's createdAt.
 */
async function statsMatch(f: AdminFilters): Promise<Record<string, any>> {
    return { ...(await memberObjectIdMatch(f)), ...dateMatch('createdAt', f) };
}

// Mapping of country codes to dialing codes (copied from payment.service.ts)
// Ideally, this would be in a shared utility file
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
};

export class PaymentController {
    constructor() {
        // Constructor is empty
    }

    /**
     * Render the custom payment page
     */
    public renderPaymentPage = async (req: Request, res: Response) => {
        const { sessionId } = req.params;
        let paymentIntent: IPaymentIntent | null = null;
        let errorMessage: string | undefined;
        let cryptoQrCodeBase64: string | undefined;

        try {
            paymentIntent = await paymentService.getPaymentIntentDetails(sessionId);

            if (!paymentIntent) {
                // Security plan Phase 10: an abandoned payment moved to the archive after
                // 7 days. Say it expired instead of "not found" (nothing was ever paid on it).
                const archived = await archiveCollection().findOne({ sessionId }, { projection: { amount: 1, currency: 1 } }).catch(() => null);
                if (archived) {
                    return res.render('payment', {
                        sessionId, amount: Number(archived.amount) || 0, currency: archived.currency || 'XAF',
                        paymentStatus: PaymentStatus.EXPIRED, assetBasePath: '/api/payments/static', gateway: '', gatewayPaymentId: '',
                        isCryptoPayment: false, cryptoBetaEnabled: false, cryptoOnly: false, operatorChoices: {},
                        phoneNumber: undefined, countryCode: undefined, operator: undefined, errorMessage: undefined, cryptoAddress: undefined, payAmount: undefined, payCurrency: undefined, paymentType: undefined, subscriptionType: undefined, subscriptionPlan: undefined, paidAmount: undefined, paidCurrency: undefined, cryptoQrCodeBase64: undefined, cryptoUsdAmount: undefined, 
                        supportUrl: supportRequestUrl(sessionId),
                        failureText: { reason: 'Ce paiement a expiré : il n’a pas été utilisé pendant plus de 7 jours.', nextStep: 'Relancez le paiement depuis l’application SBC.' },
                    });
                }
                log.warn(`Payment intent not found for session ID: ${sessionId}`);
                // Render a generic error page or redirect
                return res.status(404).render('error', { message: 'Payment session not found.' });
            }

            // If status is ERROR, try to reset it to PENDING_USER_INPUT to allow re-entry
            if (paymentIntent.status === PaymentStatus.ERROR) {
                log.info(`PaymentIntent ${sessionId} is in ERROR status. Attempting to reset for user input.`);
                paymentIntent = await paymentService.resetPaymentIntentStatus(sessionId);
                // If reset successful, set a user-friendly error message to display on the form
                if (paymentIntent && paymentIntent.status === PaymentStatus.PENDING_USER_INPUT) {
                    const t = memberFailureText(paymentIntent.failure);
                    errorMessage = `La tentative précédente n'a pas abouti. ${t.reason} ${t.nextStep}`;
                } else {
                    // If reset failed or not applicable, keep the original error status
                    log.error(`Failed to reset PaymentIntent ${sessionId} from ERROR status.`);
                    errorMessage = 'Ce paiement ne peut pas être repris. Contactez le support avec la référence ci-dessous.';
                }
            }

            // Generate QR code for crypto payments if needed
            if (
                paymentIntent &&
                (paymentIntent.status === PaymentStatus.WAITING_FOR_CRYPTO_DEPOSIT || paymentIntent.status === PaymentStatus.PARTIALLY_PAID) &&
                paymentIntent.cryptoAddress &&
                paymentIntent.payCurrency
            ) {
                // Calculate the amount for QR code (remaining amount for partial payments)
                let qrAmount: number = paymentIntent.payAmount || 0;
                if (paymentIntent.status === PaymentStatus.PARTIALLY_PAID && paymentIntent.paidAmount && paymentIntent.payAmount) {
                    const remainingAmount = paymentIntent.payAmount - paymentIntent.paidAmount;
                    qrAmount = remainingAmount;
                    log.info(`Generating QR code for partial payment - Remaining amount: ${qrAmount.toFixed(6)} ${paymentIntent.payCurrency}`);
                }

                // Include amount and currency in the crypto URI for QR code
                const cryptoUri = `${paymentIntent.payCurrency.toLowerCase()}:${paymentIntent.cryptoAddress}?amount=${qrAmount}`;
                try {
                    let qr = await QRCode.toDataURL(cryptoUri, { type: 'image/png' });
                    if (qr.startsWith('data:image/png;base64,')) {
                        qr = qr.replace('data:image/png;base64,', '');
                    }
                    cryptoQrCodeBase64 = qr;
                } catch (err) {
                    log.error('Failed to generate QR code for payment page', err);
                }
            }

            // Calculate crypto USD amount based on subscription type
            let cryptoUsdAmount: number | undefined;
            log.info(`Payment intent subscription type: ${paymentIntent?.subscriptionType}`);
            if (paymentIntent && paymentIntent.subscriptionType) {
                switch (paymentIntent.subscriptionType) {
                    case 'CLASSIQUE':
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.classique.inscription;
                        log.info(`Set cryptoUsdAmount for CLASSIQUE: ${cryptoUsdAmount}`);
                        break;
                    case 'CIBLE':
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.cible.inscription;
                        log.info(`Set cryptoUsdAmount for CIBLE: ${cryptoUsdAmount}`);
                        break;
                    case 'UPGRADE':
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.upgrade.inscription;
                        log.info(`Set cryptoUsdAmount for UPGRADE: ${cryptoUsdAmount}`);
                        break;
                    default:
                        log.warn(`Unknown subscription type: ${paymentIntent.subscriptionType}`);
                }
            } else {
                log.warn(`No payment intent or subscription type found. PaymentIntent exists: ${!!paymentIntent}, SubscriptionType: ${paymentIntent?.subscriptionType}`);
                // Fallback: try to determine subscription type from amount
                if (paymentIntent && paymentIntent.amount) {
                    const amount = paymentIntent.amount;
                    if (amount === 3150) { // UPGRADE amount (XAF)
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.upgrade.inscription;
                        log.info(`Fallback: Set cryptoUsdAmount for UPGRADE based on amount ${amount}: ${cryptoUsdAmount}`);
                    } else if (amount === 5300) { // CIBLE amount (XAF)
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.cible.inscription;
                        log.info(`Fallback: Set cryptoUsdAmount for CIBLE based on amount ${amount}: ${cryptoUsdAmount}`);
                    } else if (amount === 2150) { // CLASSIQUE amount (XAF)
                        cryptoUsdAmount = CRYPTO_SUBSCRIPTION_PRICING.classique.inscription;
                        log.info(`Fallback: Set cryptoUsdAmount for CLASSIQUE based on amount ${amount}: ${cryptoUsdAmount}`);
                    } else {
                        log.warn(`Could not determine subscription type from amount: ${amount}`);
                    }
                }
            }

            const viewData = {
                sessionId: paymentIntent ? paymentIntent.sessionId : sessionId, // Ensure sessionId is always passed
                amount: paymentIntent ? paymentIntent.amount : undefined,
                currency: paymentIntent ? (paymentIntent.currency || 'XAF') : 'XAF',
                paymentStatus: paymentIntent ? paymentIntent.status : undefined,
                phoneNumber: paymentIntent ? paymentIntent.phoneNumber : undefined,
                // Don't pass "CRYPTO" as country code - it's not a real country
                countryCode: paymentIntent && paymentIntent.countryCode === 'CRYPTO' ? undefined : (paymentIntent ? paymentIntent.countryCode : undefined),
                operator: paymentIntent ? paymentIntent.operator : undefined,
                errorMessage: errorMessage,
                // Security plan Phase 10: why it failed and what to do, in French.
                failureText: paymentIntent && [PaymentStatus.FAILED, PaymentStatus.EXPIRED, PaymentStatus.CANCELED].includes(paymentIntent.status)
                    ? memberFailureText(paymentIntent.failure) : undefined,
                supportUrl: supportRequestUrl(paymentIntent ? paymentIntent.sessionId : sessionId),
                assetBasePath: '/api/payments/static', // Path to static assets
                // NEW: Add gateway and gatewayPaymentId
                gateway: paymentIntent ? (paymentIntent.gateway || '') : '',
                gatewayPaymentId: paymentIntent ? (paymentIntent.gatewayPaymentId || '') : '',
                // NEW: Add crypto payment specific fields
                cryptoAddress: paymentIntent ? paymentIntent.cryptoAddress : undefined,
                payAmount: paymentIntent ? paymentIntent.payAmount : undefined,
                payCurrency: paymentIntent ? paymentIntent.payCurrency : undefined,
                isCryptoPayment: paymentIntent ? paymentIntent.gateway === 'nowpayments' : false,
                paymentType: paymentIntent ? paymentIntent.paymentType : undefined,
                subscriptionType: paymentIntent ? paymentIntent.subscriptionType : undefined,
                subscriptionPlan: paymentIntent ? paymentIntent.subscriptionPlan : undefined,
                // NEW: Add partial payment tracking fields
                paidAmount: paymentIntent ? paymentIntent.paidAmount : undefined,
                paidCurrency: paymentIntent ? paymentIntent.paidCurrency : undefined,
                cryptoQrCodeBase64, // <-- inject QR code for EJS
                // NEW: Add crypto USD amount from config
                cryptoUsdAmount: cryptoUsdAmount,
                // NEW: Add crypto beta enabled flag
                // Crypto is offered except where the creating service cannot take it (SBC Invest parts).
                cryptoBetaEnabled: cryptoAllowedFor(paymentIntent),
                // Opened from the app's « Crypto (USD) » tab: NOWPayments only, so the page offers
                // only the cryptocurrency choice (Mobile Money here sent XAF to NOWPayments).
                cryptoOnly: !!paymentIntent && paymentIntent.metadata?.paymentMethod === 'crypto' && cryptoAllowedFor(paymentIntent),
                // Countries where the operator decides the provider (BF: Orange →
                // CinetPay, Moov → MoneyFusion). Empty until it applies.
                operatorChoices: paymentService.payinOperatorChoices(),
            };

            res.render('payment', viewData);
            // Security plan Phase 10 funnel: the page was opened (first time + count), fire and forget.
            void PaymentIntentModel.updateOne({ sessionId }, [{ $set: {
                'metadata.pageOpenedAt': { $ifNull: ['$metadata.pageOpenedAt', '$$NOW'] },
                'metadata.pageOpens': { $add: [{ $ifNull: ['$metadata.pageOpens', 0] }, 1] },
            } }]).catch(() => undefined);
        } catch (error: any) {
            log.error(`Error rendering payment page for session ${sessionId}:`, error);
            res.status(500).render('error', { message: 'An internal server error occurred.', error: error.message });
        }
    };

    /**
     * Create a payment intent on behalf of an SSO-authenticated user. Used by
     * SBC Live (and future third-party apps) to charge users via SBC's payment
     * providers. Two distinct shapes share this endpoint:
     *
     *   1. Paid-live access charge — { amount, beneficiaryUserId, clientReference }
     *      On payment success the beneficiary (creator) gets 75% to their
     *      sbcLiveBalance and SBC books 25% commission.
     *
     *   2. Feature subscription purchase — { amount, subscriptionType, subscriptionPlan }
     *      (e.g. VISIBILITE_MAX at 50,000 FCFA/month). On payment success a
     *      Subscription record is created for the buyer; 100% to SBC (no split).
     *
     * Both must be requested with a Bearer SSO access token carrying
     * payments.write scope (enforced by requireSsoScope middleware). The userId
     * who pays is derived from the token's `sub` claim — clients cannot specify
     * a different payer.
     *
     * @route POST /api/payments/sso/intents
     * @access Bearer SSO access token with payments.write scope
     */
    public createSsoPaymentIntent = async (req: Request, res: Response) => {
        try {
            const token = req.ssoToken;
            if (!token) {
                // Middleware should have rejected; defensive belt
                return res.status(401).json({ success: false, message: 'SSO authentication required' });
            }
            const {
                amount,
                currency = 'XAF',
                paymentType = 'SSO_THIRD_PARTY',
                subscriptionType,
                subscriptionPlan,
                beneficiaryUserId,
                clientReference,
                description,
                returnUrl,
            } = req.body || {};

            if (typeof amount !== 'number' || amount <= 0) {
                return res.status(400).json({ success: false, message: 'amount must be a positive number' });
            }
            if (beneficiaryUserId && typeof beneficiaryUserId !== 'string') {
                return res.status(400).json({ success: false, message: 'beneficiaryUserId must be a string (user ObjectId)' });
            }
            if (beneficiaryUserId && beneficiaryUserId === token.sub) {
                return res.status(400).json({ success: false, message: 'beneficiaryUserId cannot equal the paying user (a user cannot pay themselves)' });
            }

            const metadata: Record<string, any> = {
                paymentSource: 'sso_third_party',
                ssoClientId: token.client_id,
                ssoClientReference: clientReference || null,
                beneficiaryUserId: beneficiaryUserId || null,
                splitPercentageBeneficiary: beneficiaryUserId ? 75 : 0,
                splitPercentageSbcCommission: beneficiaryUserId ? 25 : 100,
                description: description || null,
                returnUrl: returnUrl || null,
                ssoSubscriptionType: subscriptionType || null,
                ssoSubscriptionPlan: subscriptionPlan || null,
            };

            // When this SSO intent is for a feature subscription (e.g. VISIBILITE_MAX),
            // hook into the existing user-service subscription-callback pipeline so the
            // Subscription record is created automatically on payment success. The
            // user-service webhook (handlePaymentWebhook) reads `planId` + `userId`
            // from metadata and routes to activateSubscription, which dispatches to
            // the matching activate*Subscription method based on type.
            if (subscriptionType) {
                if (!config.services.userServiceUrl) {
                    return res.status(503).json({ success: false, message: 'user-service URL not configured; cannot wire subscription callback' });
                }
                metadata.originatingService = 'user-service';
                metadata.callbackPath = `${config.services.userServiceUrl}/api/subscriptions/webhooks/payment-confirmation`;
                metadata.userId = token.sub;
                metadata.planId = subscriptionType; // validated server-side against SubscriptionType enum
                metadata.planName = subscriptionType;
            }

            const paymentIntent = await paymentService.createPaymentIntent({
                userId: token.sub,
                amount,
                currency,
                paymentType,
                metadata,
            });

            const checkoutUrl = `${config.paymentServiceBaseUrl}/api/payments/page/${paymentIntent.sessionId}`;

            return res.status(201).json({
                success: true,
                data: {
                    sessionId: paymentIntent.sessionId,
                    paymentIntentId: paymentIntent._id?.toString(),
                    checkoutUrl,
                    amount,
                    currency,
                    splitPolicy: beneficiaryUserId
                        ? { beneficiaryUserId, beneficiaryPercentage: 75, sbcCommissionPercentage: 25 }
                        : { sbcCommissionPercentage: 100 },
                },
            });
        } catch (error: any) {
            log.error('Error creating SSO payment intent:', error);
            return res.status(500).json({ success: false, message: error.message || 'Failed to create SSO payment intent' });
        }
    };

    /**
     * Sandbox checkout page (preprod only) — stands in for the provider's
     * hosted checkout on MoneyFusion / CinetPay / crypto payins. 404s outright
     * when the sandbox is not active, so these routes do not exist in production.
     */
    public renderSandboxCheckout = async (req: Request, res: Response) => {
        if (!sandbox.isSandboxActive()) {
            return res.status(404).render('error', { message: 'Page not found.' });
        }
        const { sessionId } = req.params;
        try {
            const intent = await paymentService.getPaymentIntentDetails(sessionId);
            if (!intent || !sandbox.isSandboxRef(intent.gatewayPaymentId)) {
                return res.status(404).render('error', { message: 'Session de paiement sandbox introuvable.' });
            }
            // Already resolved (refresh after clicking) — back to the real status page.
            if (intent.status === PaymentStatus.SUCCEEDED || intent.status === PaymentStatus.FAILED) {
                return res.redirect(`/api/payments/page/${sessionId}`);
            }
            return res.render('sandbox-checkout', {
                sessionId,
                amount: intent.paidAmount ?? intent.amount,
                currency: intent.paidCurrency ?? intent.currency ?? 'XAF',
            });
        } catch (error: any) {
            log.error(`Error rendering sandbox checkout for ${sessionId}:`, error);
            return res.status(500).render('error', { message: 'Erreur interne.', error: error.message });
        }
    };

    /** Resolves a sandbox payin from the checkout page's buttons. */
    public resolveSandboxCheckout = async (req: Request, res: Response) => {
        if (!sandbox.isSandboxActive()) {
            return res.status(404).json({ success: false, message: 'Not found.' });
        }
        const { sessionId } = req.params;
        const { outcome } = req.body;
        if (outcome !== 'success' && outcome !== 'fail') {
            return res.status(400).json({ success: false, message: 'outcome must be "success" or "fail".' });
        }
        try {
            const intent = await paymentService.resolveSandboxPayin(sessionId, outcome);
            return res.status(200).json({
                success: true,
                data: {
                    status: intent.status,
                    redirectUrl: `/api/payments/page/${sessionId}`,
                },
            });
        } catch (error: any) {
            log.error(`Error resolving sandbox checkout for ${sessionId}:`, error);
            const status = error instanceof AppError ? error.statusCode : 500;
            return res.status(status).json({ success: false, message: error.message });
        }
    };

    /**
     * Create a new payment intent based on generic input
     * Expects: { userId, amount, currency, paymentType, metadata? }
     */
    public createPaymentIntent = async (req: Request, res: Response) => {
        try {
            // Extract generic details from body
            const { userId, amount, currency, paymentType, metadata } = req.body;

            // Basic check for required fields (service layer does more robust validation)
            if (!userId || !amount || !currency || !paymentType) {
                return res.status(400).json({ success: false, message: 'Missing required fields: userId, amount, currency, paymentType' });
            }

            // The callback is sent our service secret — see utils/callback-allowlist.
            if (typeof metadata?.callbackPath === 'string') {
                const verdict = checkCallbackUrl(metadata.callbackPath);
                if (!verdict.allowed) {
                    if (callbackAllowlistEnforced()) {
                        log.error(`Refused payment intent from ${req.header('X-Service-Name') || 'unknown service'}: callbackPath ${verdict.reason}`);
                        return res.status(400).json({ success: false, message: 'callbackPath is not an allowed service URL' });
                    }
                    log.warn(`Payment intent callbackPath would be blocked by the allowlist (${verdict.reason}): ${metadata.callbackPath}`);
                }
            }

            const paymentIntent = await paymentService.createPaymentIntent({
                userId,
                amount,
                currency,
                paymentType,
                metadata
            });

            // No payment page needed in testing mode
            // const paymentPageUrl = `${config.paymentServiceBaseUrl}/api/payments/page/${paymentIntent.sessionId}`;

            res.status(201).json({
                success: true,
                data: {
                    sessionId: paymentIntent.sessionId,
                    clientSecret: typeof paymentIntent.gatewayRawResponse === 'object' && paymentIntent.gatewayRawResponse !== null && 'client_secret' in paymentIntent.gatewayRawResponse ? paymentIntent.gatewayRawResponse.client_secret : undefined
                }
            });
        } catch (error: any) {
            log.error('Error creating payment intent:', error);
            res.status(error?.statusCode || 500).json({
                success: false,
                message: error.message || 'Failed to create payment intent'
            });
        }
    };

    /**
     * Submit payment details and initiate payment with selected provider
     */
    public submitPaymentDetails = async (req: Request, res: Response) => {
        try {
            const { sessionId } = req.params;
            // Expect phone, country, and paymentCurrency
            const { phoneNumber, countryCode, paymentCurrency, operator } = req.body;

            console.log(req.body)

            // Validation is handled by middleware, but basic check here is okay too
            if (!paymentCurrency) {
                return res.status(400).json({ success: false, message: 'Missing required field: paymentCurrency' });
            }

            const paymentIntent = await paymentService.submitPaymentDetails(
                sessionId,
                // Pass all necessary details
                { phoneNumber, countryCode, paymentCurrency, operator }
            );

            res.status(200).json({
                success: true,
                data: {
                    sessionId: paymentIntent.sessionId,
                    gatewayCheckoutUrl: paymentIntent.gatewayCheckoutUrl,
                    status: paymentIntent.status
                }
            });
        } catch (error: any) {
            log.error('Error submitting payment details:', error);
            // Security plan Phase 10: the member sees the reason and the next step in French.
            const memberText = error?.memberText;
            res.status(error?.statusCode || 500).json({
                success: false,
                message: memberText ? `${memberText.reason} ${memberText.nextStep}` : (error.message || 'Failed to process payment details'),
                reason: memberText?.reason,
                nextStep: memberText?.nextStep,
            });
        }
    };



    /**
     * Handle Feexpay webhook notifications
     */
    public handleFeexpayWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            const authHeader = req.headers.authorization;

            log.info(`Received Feexpay webhook for reference: ${payload?.reference}`);
            log.info('Feexpay webhook payload:', payload);
            log.info(`Feexpay webhook auth header: ${authHeader}`);

            // FeexPay v2 (rolled out 2026-06-30) no longer sends an Authorization
            // header on payin webhooks. Their support (2026-07-06) confirmed our
            // 401 rejection is why they don't retry — they consider the webhook
            // delivered once their POST fires. Rejecting with 401 is what caused
            // 5,790+ CinetPay-style stuck payins on our side.
            //
            // Auth trust model going forward:
            //   1. If a v1-style Authorization header IS present, we still verify it
            //      (defensive, in case FeexPay adds signed webhooks later).
            //   2. If missing (v2 default), we accept the webhook — but the service
            //      layer (paymentService.handleFeexpayWebhook) MUST verify the
            //      payload against FeexPay's own status API before applying any
            //      state change, so a spoofed webhook can't credit a user.
            if (authHeader && !this.verifyFeexpayWebhookAuth(authHeader)) {
                log.warn('Feexpay webhook authorization failed (header present but invalid).');
                return res.status(401).json({
                    success: false,
                    message: 'Unauthorized'
                });
            }

            if (!authHeader) {
                log.info('Feexpay v2 webhook accepted without Authorization header; will verify via FeexPay status API before applying.');
            } else {
                log.info('Feexpay webhook authorization successful.');
            }
            await paymentService.handleFeexpayWebhook(payload);
            log.info(`Successfully processed Feexpay webhook for reference: ${payload?.reference}`);

            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing Feexpay webhook:', error);
            // Log specific error message if available
            res.status(500).json({ success: false, message: error.message || 'Webhook processing failed' });
            // Returning 500 might cause Feexpay to retry, which could be desirable if the error is temporary.
            // Alternatively, return 200 as before if you don't want retries for failed processing.
            // res.status(200).json({ success: true }); // Original behavior
        }
    };

    private verifyFeexpayWebhookAuth(authHeader: string | undefined): boolean {
        if (!config.feexpay.webhookSecret) {
            log.warn('FEEXPAY_WEBHOOK_SECRET is not set. Skipping Auth verification.');
            return true;
        }
        if (!authHeader) {
            log.warn('Feexpay webhook missing Authorization header.');
            return false;
        }

        // Accept Bearer token
        if (authHeader.startsWith('Bearer ')) {
            const token = authHeader.split(' ')[1];
            if (token === config.feexpay.webhookSecret) {
                return true;
            } else {
                log.warn('Feexpay webhook Bearer token mismatch.');
                return false;
            }
        }

        // Accept Basic Auth
        if (authHeader.startsWith('Basic ')) {
            const encodedCredentials = authHeader.split(' ')[1];
            const expectedEncoded = Buffer.from(config.feexpay.webhookSecret).toString('base64');
            if (encodedCredentials === expectedEncoded) {
                return true;
            } else {
                log.warn('Feexpay webhook Basic Auth credentials mismatch.');
                // Avoid logging secrets or encoded secrets in production
                return false;
            }
        }

        log.warn('Feexpay webhook Authorization header format not recognized.');
        return false;
    }

    /**
     * Handle CinetPay webhook notifications
     */
    public handleCinetPayWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;

            // New API payload: { notify_token, merchant_transaction_id, transaction_id, user: {...} }
            log.info(`Received CinetPay webhook: merchant_tx=${payload?.merchant_transaction_id}, tx=${payload?.transaction_id}`);

            if (!payload.merchant_transaction_id && !payload.transaction_id) {
                log.warn('CinetPay webhook missing transaction IDs');
                return res.status(200).json({
                    success: true,
                    message: 'Ignored: missing transaction IDs'
                });
            }

            await paymentService.handleCinetPayWebhook(payload);
            log.info(`Successfully processed CinetPay webhook for merchant_tx: ${payload.merchant_transaction_id}`);

            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing CinetPay webhook:', error);
            // Return 200 to prevent CinetPay from retrying endlessly
            res.status(200).json({ success: false, message: error.message || 'Webhook processing failed' });
        }
    };

    /**
     * Handle CinetPay Transfer (Payout) webhook notifications
     */
    public handleCinetpayTransferWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            log.info('Received CinetPay Transfer (Payout) webhook:', payload);

            // TODO: Add signature verification if CinetPay provides one for transfer webhooks

            await paymentService.processCinetpayTransferStatusWebhook(payload);
            log.info('Successfully acknowledged CinetPay Transfer webhook.');
            res.status(200).json({ success: true, message: 'Webhook received' });
        } catch (error: any) {
            log.error('Error processing CinetPay Transfer webhook:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'CinetPay Transfer webhook processing failed'
            });
        }
    };

    /**
     * Handle NOWPayments webhook notifications for crypto payments
     */
    public handleNowPaymentsWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            const signature = req.headers['x-nowpayments-sig'] as string;

            log.info(`Received NOWPayments webhook for order: ${payload?.order_id}, payment: ${payload?.payment_id}`);

            // Signature is mandatory: no header, no secret or a wrong HMAC → refused.
            if (!nowPaymentsService.verifyIpnRequest((req as any).rawBody, payload, signature)) {
                log.warn(`NOWPayments webhook refused: missing or invalid signature (order ${payload?.order_id})`);
                return res.status(401).json({ success: false, message: 'Invalid signature' });
            }

            if (!payload.payment_id || !payload.order_id) {
                log.warn('NOWPayments webhook missing required fields');
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields (payment_id, order_id)'
                });
            }

            await paymentService.handleNowPaymentsWebhook(payload, signature);
            log.info(`Successfully processed NOWPayments webhook for order: ${payload.order_id}`);

            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing NOWPayments webhook:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'NOWPayments webhook processing failed'
            });
        }
    };

    /**
     * Handle NOWPayments payout webhook notifications
     */
    public handleNowPaymentsPayoutWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            const signature = req.headers['x-nowpayments-sig'] as string;

            // Signature is mandatory: no header, no secret or a wrong HMAC → refused.
            if (!nowPaymentsService.verifyIpnRequest((req as any).rawBody, payload, signature)) {
                log.warn('NOWPayments payout webhook refused: missing or invalid signature');
                return res.status(401).json({ success: false, message: 'Invalid signature' });
            }

            // Handle both array and single object responses
            const payoutData = Array.isArray(payload) ? payload[0] : payload;

            log.info(`Received NOWPayments payout webhook for payout: ${payoutData?.id}, batch: ${payoutData?.batch_withdrawal_id}`);

            if (!payoutData?.id || !payoutData?.status) {
                log.warn('NOWPayments payout webhook missing required fields');
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields (id, status)'
                });
            }

            await paymentService.handleNowPaymentsPayoutWebhook(payoutData, signature);
            log.info(`Successfully processed NOWPayments payout webhook for payout: ${payoutData.id}`);

            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing NOWPayments payout webhook:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'NOWPayments payout webhook processing failed'
            });
        }
    };

    public handleMoneyFusionPayinWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            log.info(`Received MoneyFusion payin webhook: event=${payload?.event}, tokenPay=${payload?.tokenPay}`);
            await paymentService.handleMoneyFusionPayinWebhook(payload);
            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing MoneyFusion payin webhook:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    };

    public handleMoneyFusionPayoutWebhook = async (req: Request, res: Response) => {
        try {
            const payload = req.body;
            log.info(`Received MoneyFusion payout webhook: event=${payload?.event}, tokenPay=${payload?.tokenPay}, rawPayload=${JSON.stringify(payload)}`);
            await paymentService.handleMoneyFusionPayoutWebhook(payload);
            res.status(200).json({ success: true });
        } catch (error: any) {
            log.error('Error processing MoneyFusion payout webhook:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    };

    /**
     * Get available cryptocurrencies
     */
    public getAvailableCryptoCurrencies = async (req: Request, res: Response) => {
        try {
            const currencies = await paymentService.getAvailableCryptoCurrencies();
            res.status(200).json({
                success: true,
                data: { currencies }
            });
        } catch (error: any) {
            log.error('Error getting available crypto currencies:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'Failed to get available cryptocurrencies'
            });
        }
    };

    /**
     * Get crypto payment estimate
     */
    public getCryptoPaymentEstimate = async (req: Request, res: Response) => {
        try {
            const { amount, fromCurrency, toCurrency } = req.query;

            if (!amount || !fromCurrency || !toCurrency) {
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields: amount, fromCurrency, toCurrency'
                });
            }

            log.info(`Getting crypto estimate: ${amount} ${fromCurrency} -> ${toCurrency}`);

            const estimate = await paymentService.getCryptoPaymentEstimate(
                parseFloat(amount as string),
                fromCurrency as string,
                toCurrency as string
            );

            log.info(`Crypto estimate result:`, estimate);

            res.status(200).json({
                success: true,
                data: estimate
            });
        } catch (error: any) {
            log.error('Error getting crypto payment estimate:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'Failed to get payment estimate'
            });
        }
    };

    /**
     * Create crypto payout (user withdrawal from USD balance)
     */
    public createCryptoPayout = async (req: Request, res: Response) => {
        try {
            const { amount, cryptoCurrency, cryptoAddress, description } = req.body;

            // Get userId from authenticated request
            const userId = (req as any).user?.id;
            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: 'Authentication required'
                });
            }

            if (!amount || !cryptoCurrency || !cryptoAddress) {
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields: amount, cryptoCurrency, cryptoAddress'
                });
            }

            if (typeof amount !== 'number' || amount <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid amount: must be a positive number'
                });
            }

            // Minimum $10 check
            if (amount < 10) {
                return res.status(400).json({
                    success: false,
                    message: 'Minimum withdrawal amount is $10 USD'
                });
            }

            const ipAddress = req.ip;
            const deviceInfo = req.headers['user-agent'] || 'unknown';

            const result = await paymentService.createCryptoPayout(
                userId,
                amount,
                cryptoCurrency,
                cryptoAddress,
                description || 'Crypto withdrawal',
                ipAddress,
                deviceInfo
            );

            res.status(200).json(result);
        } catch (error: any) {
            log.error('Error creating crypto payout:', error);
            res.status(error?.statusCode || 500).json({
                success: false,
                message: error.message || 'Failed to create crypto payout'
            });
        }
    };

    /**
     * Debug NOWPayments connection
     */
    public debugNowPayments = async (req: Request, res: Response) => {
        try {
            log.info('Testing NOWPayments API connection...');

            const testResult = await paymentService.testNowPaymentsConnection();

            res.status(200).json({
                success: true,
                data: testResult
            });
        } catch (error: any) {
            log.error('Error testing NOWPayments connection:', error);
            res.status(500).json({
                success: false,
                message: error.message || 'Failed to test NOWPayments connection'
            });
        }
    };

    /** [INTERNAL] Pays from a member's main balance (Ads Network campaigns). */
    public spendFromBalance = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { userId, amount, description, reference, metadata } = req.body ?? {};
            if (!userId || !reference || !description || typeof amount !== 'number' || !(amount > 0)) {
                res.status(400).json({ success: false, message: 'userId, a positive amount, description and reference are required' });
                return;
            }
            const tx = await paymentService.spendFromBalance({ userId, amount, description, reference, metadata });
            res.status(201).json({ success: true, data: { transactionId: tx.transactionId, amount: tx.amount } });
        } catch (error: any) {
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message });
                return;
            }
            next(error);
        }
    };

    /** [INTERNAL] Gives back a balance payment, at most once per reference. */
    public refundBalanceSpend = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { userId, reference, description } = req.body ?? {};
            if (!userId || !reference) {
                res.status(400).json({ success: false, message: 'userId and reference are required' });
                return;
            }
            const tx = await paymentService.refundBalanceSpend({ userId, reference, description: description || 'Remboursement' });
            res.json({ success: true, data: tx ? { transactionId: tx.transactionId, status: tx.status } : null });
        } catch (error: any) {
            next(error);
        }
    };

    /**
     * [INTERNAL] A payment intent's authoritative state, so a service can verify
     * a callback (status AND amount) instead of trusting its payload.
     * @route GET /api/internal/intents/:sessionId
     */
    public getInternalIntent = async (req: Request, res: Response): Promise<void> => {
        try {
            const intent = await paymentIntentRepository.findBySessionId(req.params.sessionId);
            if (!intent) {
                res.status(404).json({ success: false, message: 'Payment intent not found' });
                return;
            }
            res.status(200).json({
                success: true,
                data: {
                    sessionId: intent.sessionId,
                    status: intent.status,
                    amount: intent.amount,
                    currency: intent.currency,
                    paidAmount: intent.paidAmount,
                    paidCurrency: intent.paidCurrency,
                    paymentType: intent.paymentType,
                    gateway: intent.gateway,
                    gatewayPaymentId: intent.gatewayPaymentId,
                    metadata: intent.metadata,
                    updatedAt: intent.updatedAt,
                },
            });
        } catch (error: any) {
            log.error(`getInternalIntent failed for ${req.params.sessionId}: ${error.message}`);
            res.status(500).json({ success: false, message: 'Failed to load payment intent' });
        }
    };

    /**
     * [INTERNAL] Record an internal deposit transaction
     * @route POST /api/internal/deposit
     */
    public recordInternalDeposit = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { userId, amount, currency, description, metadata } = req.body;
            if (!userId || !amount || !currency || !description) {
                res.status(400).json({ success: false, message: 'Missing required fields: userId, amount, currency, description' });
                return;
            }
            if (typeof amount !== 'number' || amount <= 0) {
                res.status(400).json({ success: false, message: 'Invalid amount: must be a positive number' });
                return;
            }
            if (!Object.values(Currency).includes(currency as Currency)) {
                res.status(400).json({ success: false, message: 'Invalid currency code' });
                return;
            }
            // A caller-supplied reference makes the deposit exactly-once (refund
            // retries). Without one, behaviour is unchanged.
            const reference = typeof metadata?.reference === 'string' ? metadata.reference : undefined;
            if (reference) {
                try {
                    await InternalDepositClaim.create({ reference, userId, amount, status: 'PENDING' });
                } catch (err: any) {
                    if (err?.code !== 11000) throw err;
                    const claim = await InternalDepositClaim.findOne({ reference, userId }).lean();
                    if (claim?.status === 'APPLIED') {
                        log.info(`Internal deposit ${reference} for ${userId} already applied (${claim.transactionId}); nothing moved.`);
                        res.status(200).json({
                            success: true,
                            message: 'Internal deposit already recorded',
                            data: { transactionId: claim.transactionId, status: 'completed', alreadyApplied: true },
                        });
                        return;
                    }
                    log.warn(`Internal deposit ${reference} for ${userId} is PENDING (in progress or crashed) — refusing a second credit.`);
                    res.status(409).json({ success: false, message: `Deposit ${reference} is pending verification` });
                    return;
                }
            }
            let transaction;
            try {
                transaction = await paymentService.processDeposit(
                    userId,
                    amount,
                    currency as Currency,
                    {
                        provider: 'internal',
                        transactionId: `internal_${Date.now()}`,
                        metadata: metadata
                    },
                    description
                );
            } catch (depositError) {
                // Nothing was credited: free the reference so the caller can retry.
                if (reference) await InternalDepositClaim.deleteOne({ reference, userId, status: 'PENDING' });
                throw depositError;
            }
            if (reference) {
                await InternalDepositClaim.updateOne({ reference, userId }, { $set: { status: 'APPLIED', transactionId: transaction.transactionId } });
            }
            res.status(201).json({
                success: true,
                message: 'Internal deposit recorded successfully',
                data: {
                    transactionId: transaction.transactionId,
                    status: transaction.status
                }
            });
        } catch (error: any) {
            log.error('Error recording internal deposit:', error);
            next(error);
        }
    };

    /**
     * [INTERNAL] Record an internal withdrawal transaction
     * @route POST /api/internal/withdrawal
     */
    public recordInternalWithdrawal = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { userId, amount, currency, description, metadata } = req.body;
            if (!userId || !amount || !currency || !description) {
                res.status(400).json({ success: false, message: 'Missing required fields: userId, amount, currency, description' });
                return;
            }
            if (typeof amount !== 'number' || amount <= 0) {
                res.status(400).json({ success: false, message: 'Invalid amount: must be a positive number' });
                return;
            }
            if (!Object.values(Currency).includes(currency as Currency)) {
                res.status(400).json({ success: false, message: 'Invalid currency code' });
                return;
            }
            const transaction = await paymentService.processInternalWithdrawal(
                userId,
                amount,
                currency as Currency,
                description,
                metadata
            );
            res.status(201).json({
                success: true,
                message: 'Internal withdrawal recorded successfully',
                data: {
                    transactionId: transaction.transactionId,
                    status: transaction.status
                }
            });
        } catch (error: any) {
            log.error('Error recording internal withdrawal:', error);
            next(error);
        }
    };

    /**
     * [ADMIN] List all payment transactions/intents with filtering and pagination.
     * @route GET /api/payments/admin/transactions
     * @access Admin
     */
    async adminListTransactions(req: Request, res: Response): Promise<Response> {
        log.info('Admin request: List all payment transactions');
        // Admin filters: ?country = the intent's own countryCode when it holds an
        // ISO-2 code, else the member's country (73% of intents have none);
        // ?from/?to on createdAt (narrowing the older startDate/endDate if both sent).
        const adminFilters = readAdminFilters(req, res);
        if (!adminFilters) return res;
        try {
            // Extract query parameters for filtering and pagination
            const {
                page = '1',
                limit = '20',
                status,
                userSearchTerm,
                startDate,
                endDate,
                minAmount,
                maxAmount,
                currency,
                sortBy = 'createdAt',
                sortOrder = 'desc'
            } = req.query as { [key: string]: string };

            // Construct filter object
            const filters: Record<string, any> = {};
            if (status) filters.status = status;
            if (userSearchTerm) filters.userSearchTerm = userSearchTerm;

            // Adjusted Date Range Handling
            if (startDate) {
                try {
                    const start = new Date(startDate); // Parses YYYY-MM-DD as local midnight
                    start.setHours(0, 0, 0, 0); // Ensure it's the very beginning of the day (local)
                    // Mongoose will handle conversion to UTC if needed for DB comparison
                    filters.createdAt = { ...filters.createdAt, $gte: start };
                } catch (e) { log.warn('Invalid start date format received:', startDate); }
            }
            if (endDate) {
                try {
                    const end = new Date(endDate); // Parses YYYY-MM-DD as local midnight
                    end.setHours(23, 59, 59, 999); // Set to the very end of the selected day (local)
                    // Using $lte with the end of the day includes the entire day
                    filters.createdAt = { ...filters.createdAt, $lte: end };
                } catch (e) { log.warn('Invalid end date format received:', endDate); }
            }

            if (currency) filters.currency = currency;

            // Amount range filter
            const min = parseFloat(minAmount);
            const max = parseFloat(maxAmount);
            if (!isNaN(min) || !isNaN(max)) {
                filters.amount = {};
                if (!isNaN(min)) filters.amount.$gte = min;
                if (!isNaN(max)) filters.amount.$lte = max;
            }
            // Add more filters as needed

            const createdAt = narrowRange(filters.createdAt, adminFilters);
            if (createdAt) filters.createdAt = createdAt;
            if (adminFilters.country) {
                // payment intents store userId as a string
                const memberIds = await memberIdsForCountry(adminFilters.country);
                filters.$and = [directOrMemberCountryMatch('countryCode', 'userId', adminFilters.country, memberIds)];
            }

            // Construct pagination options
            const options = {
                page: parseInt(page, 10),
                limit: parseInt(limit, 10),
                sortBy: sortBy,
                sortOrder: sortOrder as 'asc' | 'desc'
            };

            // Validate pagination
            if (isNaN(options.page) || options.page < 1) options.page = 1;
            if (isNaN(options.limit) || options.limit < 1) options.limit = 20;
            if (options.limit > 100) options.limit = 100; // Max limit

            log.debug('Admin list transactions - Filters:', filters);
            log.debug('Admin list transactions - Options:', options);

            // Call the service layer method
            const result = await paymentService.adminGetAllTransactions(filters, options);

            return res.status(200).json({
                success: true,
                message: 'Transactions retrieved successfully',
                data: result.transactions,
                pagination: result.pagination
            });

        } catch (error) {
            if (sendFilterError(res, error)) return res;
            log.error('Error in adminListTransactions:', error);
            if (error instanceof AppError) {
                return res.status(error.statusCode).json({ success: false, message: error.message });
            }
            return res.status(500).json({ success: false, message: 'Failed to retrieve transactions' });
        }
    }

    // --- NEW STATS METHODS (STUBS) ---

    /**
     * [ADMIN] Get Total Withdrawals
     * @route GET /api/payments/admin/stats/total-withdrawals
     * @access Admin
     */
    public adminGetTotalWithdrawals = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get total withdrawals');
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            // completed withdrawals; date = createdAt (older rows have no completion date)
            const totalWithdrawals = await paymentService.getTotalWithdrawalsAmount(await statsMatch(f));
            return res.status(200).json({ success: true, data: totalWithdrawals });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetTotalWithdrawals:', error);
            next(error);
        }
    }

    /**
     * [ADMIN] Get Total Deposits
     * @route GET /api/payments/admin/stats/total-deposits
     * @access Admin
     */
    public adminGetTotalDeposits = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get total deposits');
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            const totalDeposits = await paymentService.getTotalDepositsAmount(await statsMatch(f));
            return res.status(200).json({ success: true, data: totalDeposits });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetTotalDeposits:', error);
            next(error);
        }
    }

    /**
     * [ADMIN] Get Total Revenue
     * @route GET /api/payments/admin/stats/total-revenue
     * @access Admin
     */
    public adminGetTotalRevenue = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get total revenue');
        // Requires clarification on what constitutes revenue
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            const totalRevenue = await paymentService.getTotalRevenueAmount(await statsMatch(f));
            return res.status(200).json({ success: true, data: totalRevenue });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetTotalRevenue:', error);
            next(error);
        }
    }

    /**
     * [ADMIN] Get Monthly Revenue
     * @route GET /api/payments/admin/stats/monthly-revenue
     * @access Admin
     */
    public adminGetMonthlyRevenue = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get monthly revenue');
        // Requires clarification on what constitutes revenue
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            // from/to replace the default 12-month window (months are still filled with 0)
            const monthlyRevenue = await paymentService.getMonthlyRevenueStats(12, { memberMatch: await memberObjectIdMatch(f), from: f.from, to: f.to });
            return res.status(200).json({ success: true, data: monthlyRevenue });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetMonthlyRevenue:', error);
            next(error);
        }
    }

    /**
     * [ADMIN] Get Activity Overview
     * @route GET /api/payments/admin/stats/activity-overview
     * @access Admin
     */
    public adminGetActivityOverview = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get activity overview');
        // Requires clarification on what data is needed for overview
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            const activityOverview = await paymentService.getMonthlyActivityOverviewStats(12, { memberMatch: await memberObjectIdMatch(f), from: f.from, to: f.to });
            return res.status(200).json({ success: true, data: activityOverview });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetActivityOverview:', error);
            next(error);
        }
    }

    /**
     * [INTERNAL] Get Total Withdrawals for a specific user
     * @route GET /api/internal/stats/user/:userId/total-withdrawals
     * @access Internal Service Request
     */
    public getUserTotalWithdrawals = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId } = req.params;
        log.info(`Internal request: Get total withdrawals for user ${userId}`);
        try {
            if (!userId) {
                return res.status(400).json({ success: false, message: 'User ID parameter is required.' });
            }
            const totalWithdrawals = await paymentService.getUserTotalWithdrawalsAmount(userId);

            return res.status(200).json({ success: true, data: { userId: userId, value: totalWithdrawals } });
        } catch (error: any) {
            log.error(`Error in getUserTotalWithdrawals controller for user ${userId}:`, error);
            next(error); // Pass error to the central error handler
        }
    }

    /**
     * [INTERNAL] Check if user has pending transactions
     * @route GET /api/internal/user/:userId/has-pending-transactions
     * @access Internal Service Request
     */
    public checkUserPendingTransactions = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId } = req.params;
        log.info(`Internal request: Check pending transactions for user ${userId}`);
        try {
            if (!userId) {
                return res.status(400).json({ success: false, message: 'User ID parameter is required.' });
            }

            const hasPending = await paymentService.checkUserHasPendingTransactions(userId);

            return res.status(200).json({
                success: true,
                data: {
                    userId: userId,
                    hasPending: hasPending
                }
            });
        } catch (error: any) {
            log.error(`Error in checkUserPendingTransactions controller for user ${userId}:`, error);
            next(error); // Pass error to the central error handler
        }
    }

    /**
     * [INTERNAL] Mark a transaction as RECONCILED with audit metadata.
     * Used by user-service when an admin cancels an activation transfer.
     * @route POST /api/internal/transactions/:transactionId/mark-reconciled
     * @access Internal Service Request
     */
    public markTransactionReconciled = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { transactionId } = req.params;
        const { reason, reversedByTransactionId, reconciledBy } = req.body || {};
        log.info(`Internal request: Mark transaction ${transactionId} reconciled`);
        try {
            if (!transactionId) {
                return res.status(400).json({ success: false, message: 'Transaction ID is required.' });
            }
            if (!reason) {
                return res.status(400).json({ success: false, message: 'Reconciliation reason is required.' });
            }

            const result = await paymentService.markTransactionAsReconciled(
                transactionId,
                reason,
                reversedByTransactionId,
                reconciledBy,
            );

            return res.status(200).json({ success: true, data: result });
        } catch (error: any) {
            log.error(`Error in markTransactionReconciled controller for tx ${transactionId}:`, error);
            next(error);
        }
    }

    /**
     * [INTERNAL] Check if user has a pending withdrawal specifically.
     * Distinct from checkUserPendingTransactions (which matches ANY pending tx).
     * Used by user-service to gate activation balance transfers.
     * @route GET /api/internal/user/:userId/has-pending-withdrawal
     * @access Internal Service Request
     */
    /**
     * [INTERNAL] Commissions a user earned from given filleuls (relance's "gagné grâce à la relance").
     * @route POST /api/internal/user/:userId/commissions-from
     * Body: { sourceUserIds: string[] }. Read-only.
     */
    public getCommissionsFromSources = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId } = req.params;
        const { sourceUserIds } = req.body ?? {};
        try {
            if (!Types.ObjectId.isValid(userId) || !Array.isArray(sourceUserIds) || sourceUserIds.length > MAX_SOURCE_USERS) {
                return res.status(400).json({ success: false, message: `userId and up to ${MAX_SOURCE_USERS} sourceUserIds are required.` });
            }
            if (sourceUserIds.length === 0) {
                return res.status(200).json({ success: true, data: { XAF: 0, USD: 0, commissions: 0 } });
            }
            return res.status(200).json({ success: true, data: await sumCommissionsFromSources(userId, sourceUserIds) });
        } catch (error: any) {
            log.error(`Error summing commissions for user ${userId}:`, error);
            next(error);
        }
    }

    public checkUserPendingWithdrawal = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId } = req.params;
        log.info(`Internal request: Check pending withdrawal for user ${userId}`);
        try {
            if (!userId) {
                return res.status(400).json({ success: false, message: 'User ID parameter is required.' });
            }

            const hasPending = await paymentService.checkUserHasPendingWithdrawal(userId);

            return res.status(200).json({
                success: true,
                data: {
                    userId: userId,
                    hasPending: hasPending,
                },
            });
        } catch (error: any) {
            log.error(`Error in checkUserPendingWithdrawal controller for user ${userId}:`, error);
            next(error);
        }
    }

    /**
     * [INTERNAL] Create a conversion transaction record
     * @route POST /api/internal/conversion
     * @access Internal Service Request
     */
    public createConversionTransaction = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const {
            userId,
            fromAmount,
            fromCurrency,
            toAmount,
            toCurrency, 
            conversionRate,
            ipAddress 
        } = req.body;

        log.info(`Internal request: Create conversion transaction for user ${userId}: ${fromAmount} ${fromCurrency} -> ${toAmount} ${toCurrency}`);
        log.info('Full request body received:', req.body);
        log.info('Individual field validation:', {
            userId: { value: userId, type: typeof userId, exists: !!userId },
            fromAmount: { value: fromAmount, type: typeof fromAmount, exists: !!fromAmount },
            fromCurrency: { value: fromCurrency, type: typeof fromCurrency, exists: !!fromCurrency },
            toAmount: { value: toAmount, type: typeof toAmount, exists: !!toAmount },
            toCurrency: { value: toCurrency, type: typeof toCurrency, exists: !!toCurrency },
            conversionRate: { value: conversionRate, type: typeof conversionRate, exists: !!conversionRate }
        });

        try {
            // Validate required fields
            if (!userId || !fromAmount || !fromCurrency || !toAmount || !toCurrency || !conversionRate) {
                const missingFields = [];
                if (!userId) missingFields.push('userId');
                if (!fromAmount) missingFields.push('fromAmount');
                if (!fromCurrency) missingFields.push('fromCurrency');
                if (!toAmount) missingFields.push('toAmount');
                if (!toCurrency) missingFields.push('toCurrency');
                if (!conversionRate) missingFields.push('conversionRate');
                
                log.error('Missing required fields:', missingFields);
                return res.status(400).json({
                    success: false,
                    message: `Missing required fields: ${missingFields.join(', ')}`
                });
            }

            // Validate amounts are positive
            if (fromAmount <= 0 || toAmount <= 0 || conversionRate <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Amounts and conversion rate must be positive numbers'
                });
            }

            // Validate currencies
            const validCurrencies = ['XAF', 'USD', 'EUR', 'XOF'];
            if (!validCurrencies.includes(fromCurrency.toUpperCase()) || !validCurrencies.includes(toCurrency.toUpperCase())) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid currency. Supported currencies: XAF, USD, EUR, XOF'
                });
            }

            const transaction = await paymentService.createConversionTransaction(
                userId,
                fromAmount,
                fromCurrency.toUpperCase() as Currency,
                toAmount,
                toCurrency.toUpperCase() as Currency,
                conversionRate,
                ipAddress || req.ip
            );

            return res.status(201).json({
                success: true,
                data: { transactionId: transaction.transactionId },
                message: 'Conversion transaction created successfully'
            });
        } catch (error: any) {
            log.error(`Error in createConversionTransaction controller for user ${userId}:`, error);
            next(error); // Pass error to the central error handler
        }
    }

    /**
     * [ADMIN] Get Total Transactions Count
     * @route GET /api/payments/admin/stats/transactions
     * @access Admin
     */
    public adminGetTotalTransactionsCount = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        log.info('Admin request: Get total transactions count');
        const f = readAdminFilters(req, res); if (!f) return;
        try {
            const totalTransactions = await paymentService.getTotalTransactionsCount(await statsMatch(f));
            return res.status(200).json({ success: true, data: totalTransactions, message: 'Total transactions count retrieved successfully.' });
        } catch (error) {
            if (sendFilterError(res, error)) return;
            log.error('Error in adminGetTotalTransactionsCount:', error);
            next(error);
        }
    }

    // --- END NEW STATS METHODS ---

    /**
     * [USER-FACING] Requests the latest status of a specific FeexPay transaction
     * using the payment intent's sessionId.
     * @route GET /api/payments/intents/:sessionId/feexpay-status
     * @access Public (intended for users to check their own transaction status)
     */
    public getUserFeexpayStatus = async (req: Request, res: Response) => {
        try {
            const { sessionId } = req.params;

            if (!sessionId) {
                return res.status(400).json({
                    success: false,
                    message: 'Payment intent session ID is required.'
                });
            }

            // Call the service method to get and process the FeexPay status
            const paymentIntent = await paymentService.getAndProcessFeexpayStatusBySessionId(sessionId);

            return res.status(200).json({
                success: true,
                message: 'FeexPay transaction status retrieved and payment intent updated.',
                data: {
                    sessionId: paymentIntent.sessionId,
                    status: paymentIntent.status,
                    gatewayPaymentId: paymentIntent.gatewayPaymentId,
                    amount: paymentIntent.amount,
                    currency: paymentIntent.currency,
                    updatedAt: paymentIntent.updatedAt,
                    // You can include more fields from paymentIntent as needed
                }
            });

        } catch (error: any) {
            log.error(`Error checking FeexPay status for session ${req.params.sessionId}: ${error.message}`, error);
            const statusCode = error.statusCode || 500;
            return res.status(statusCode).json({
                success: false,
                message: error.message || 'An unexpected error occurred while checking FeexPay status.',
                // Only expose stack in development for debugging
                error: process.env.NODE_ENV === 'development' ? error.stack : undefined
            });
        }
    }

    /**
     * [ADMIN] Reprocesses FeexPay payment statuses for a specific user.
     * Looks for payment intents that are PENDING_PROVIDER, PROCESSING, or ERROR and re-checks their status.
     * @route POST /api/payments/admin/reprocess-feexpay-payments/user/:userId
     * @access Admin
     */
    public adminReprocessFeexpayUserPayments = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId } = req.params;
        log.info(`Admin request: Reprocessing FeexPay user payments for userId: ${userId}`);

        try {
            if (!userId) {
                return res.status(400).json({ success: false, message: 'User ID parameter is required.' });
            }

            const results = await paymentService.reprocessFeexpayPendingStatusByUserId(userId);

            return res.status(200).json({
                success: true,
                message: 'FeexPay payment reprocessing initiated. See results for details.',
                data: results
            });
        } catch (error: any) {
            log.error(`Error in adminReprocessFeexpayUserPayments for user ${userId}:`, error);
            next(error); // Pass error to central error handler
        }
    }

    /**
     * Get crypto estimate for payment
     */
    public getCryptoEstimate = async (req: Request, res: Response) => {
        try {
            const { amount, currency, cryptoCurrency } = req.body;

            if (!amount || !currency || !cryptoCurrency) {
                return res.status(400).json({
                    success: false,
                    message: 'Amount, currency, and cryptoCurrency are required'
                });
            }

            log.info(`Getting crypto estimate: ${amount} ${currency} -> ${cryptoCurrency}`);

            const estimate = await paymentService.getCryptoPaymentEstimate(
                parseFloat(amount as string),
                currency as string,
                cryptoCurrency as string
            );

            log.info(`Crypto estimate result:`, estimate);

            res.status(200).json({
                success: true,
                data: estimate
            });

        } catch (error: any) {
            log.error(`Error getting crypto estimate: ${error.message}`, error);
            res.status(500).json({
                success: false,
                message: 'Internal server error'
            });
        }
    };

    /**
     * Create crypto payment intent
     */
    public createCryptoPayment = async (req: Request, res: Response) => {
        try {
            const { amount, cryptoCurrency, cryptoAddress, description } = req.body; // Add amount, cryptoAddress, description

            // Get userId from authenticated request
            const userId = (req as any).user?.id; // Assuming authentication middleware attaches user
            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: 'Authentication required'
                });
            }

            if (!amount || !cryptoCurrency || !cryptoAddress) {
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields: amount, cryptoCurrency, cryptoAddress'
                });
            }

            if (typeof amount !== 'number' || amount <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid amount: must be a positive number'
                });
            }

            // Minimum $10 check (as per current payment.controller.ts logic)
            if (amount < 10) {
                return res.status(400).json({
                    success: false,
                    message: 'Minimum withdrawal amount is $10 USD'
                });
            }

            const ipAddress = req.ip;
            const deviceInfo = req.headers['user-agent'] || 'unknown';

            const result = await paymentService.createCryptoPayout(
                userId,
                amount,
                cryptoCurrency,
                cryptoAddress,
                description || 'Crypto withdrawal',
                ipAddress,
                deviceInfo
            );

            if (!result.success) {
                return res.status(400).json({
                    success: false,
                    message: result.message
                });
            }

            res.json({
                success: true,
                message: result.message, // Include message from service
                data: {
                    transactionId: result.transactionId,
                    payoutId: result.payoutId,
                    status: result.status,
                    amount: result.amount, // Return amount from service
                    currency: 'USD' // Assuming USD for crypto payouts
                }
            });

        } catch (error: any) {
            log.error(`Error creating crypto payout: ${error.message}`, error);
            res.status(error?.statusCode || 500).json({
                success: false,
                message: error?.statusCode ? error.message : 'Internal server error'
            });
        }
    };

    /**
     * Get payment status
     */
    public getPaymentStatus = async (req: Request, res: Response) => {
        try {
            const { sessionId } = req.params;

            const paymentIntent = await paymentService.getPaymentIntentDetails(sessionId);

            if (!paymentIntent) {
                return res.status(404).json({
                    success: false,
                    message: 'Payment not found'
                });
            }

            res.json({
                success: true,
                status: paymentIntent.status,
                sessionId: paymentIntent.sessionId
            });

        } catch (error: any) {
            log.error(`Error getting payment status: ${error.message}`, error);
            res.status(500).json({
                success: false,
                message: 'Internal server error'
            });
        }
    };

    /**
     * Admin manual activation: checks the external reference without making the provider's
     * confirmation a condition (see createManualPaymentIntent). Refuses only a reference already
     * used and a payment the provider says belongs to another account; anything else (not
     * confirmed, amount missing or low, provider down) claims the reference alone and lets the
     * activation go through, flagged `verified: false`.
     */
    private async verifyManualReference(input: {
        provider: string; reference: string; userId: string; plan: string; adminId: string; minAmount: number; requestId: string;
    }): Promise<
        | { claimedRefs: string[]; providerVerification: Record<string, any> }
        | { refusal: { status: number; body: Record<string, any> } }
    > {
        const at = new Date().toISOString();
        if (!input.reference) {
            return { claimedRefs: [], providerVerification: { verified: false, result: 'not_checked', reason: 'NO_REFERENCE', at } };
        }
        const HARD = new Set(['REF_ALREADY_USED', 'PAID_FOR_ANOTHER_ACCOUNT']);
        let softReason = 'PROVIDER_ERROR';
        let softData: any;
        try {
            const out = await supportFinanceService.verifyExternalPayment({
                gateway: input.provider, ref: input.reference, userId: input.userId, plan: input.plan,
                by: `admin:${input.adminId}`, minAmount: input.minAmount, requestId: input.requestId,
            });
            return {
                claimedRefs: out.refs,
                providerVerification: {
                    verified: true, result: out.answer.result, providerStatus: out.answer.providerStatus,
                    amount: out.answer.amount ?? null, currency: out.answer.currency ?? null, at,
                },
            };
        } catch (err: any) {
            if (err?.code && HARD.has(err.code)) {
                return { refusal: { status: err.statusCode || 409, body: { code: err.code, message: err.message, data: err.data } } };
            }
            softReason = err?.code || 'PROVIDER_ERROR';
            softData = err?.data;
            log.warn(`Manual activation: reference ${input.reference} (${input.provider}) not confirmed (${softReason}); activating unverified`, { userId: input.userId, adminId: input.adminId });
        }
        // verifyExternalPayment released its claims: claim the reference alone, so it activates once.
        try {
            await supportFinanceService.claimExternalRef(input.provider, input.reference, `admin:${input.adminId}`, { userId: input.userId });
        } catch (claimError: any) {
            return { refusal: { status: claimError.statusCode || 409, body: { code: claimError.code || 'REF_ALREADY_USED', message: claimError.message, data: claimError.data } } };
        }
        return {
            claimedRefs: [input.reference],
            providerVerification: {
                verified: false, result: softData?.result ?? 'unverified', reason: softReason,
                providerStatus: softData?.providerStatus ?? null, amount: softData?.amount ?? null, at,
            },
        };
    }

    /**
     * [ADMIN] Manually create a payment intent for recovery purposes
     * @route POST /api/admin/payments/create-manual-intent
     * @access Admin
     */
    public createManualPaymentIntent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const {
                userId,
                amount,
                currency,
                paymentType = 'SUBSCRIPTION',
                provider = 'cinetpay',
                externalReference,
                metadata = {},
                autoMarkSucceeded = true,
                triggerWebhook = true,
                adminNote
            } = req.body;

            // Validation - Messages en français
            if (!userId) {
                res.status(400).json({
                    success: false,
                    message: 'ID utilisateur requis'
                });
                return;
            }

            // A finite positive number, or nothing is compared (NaN passed every check before).
            const amountValue = typeof amount === 'number' ? amount : (typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : NaN);
            if (!Number.isFinite(amountValue) || amountValue <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Montant valide et positif requis'
                });
                return;
            }
            // The plan priced below is exactly the plan granted: only packs with a known price.
            const MANUAL_PLANS: Record<string, { planId: string; planName: string; isUpgrade: boolean }> = {
                CLASSIQUE: { planId: 'CLASSIQUE', planName: 'Abonnement Classique', isUpgrade: false },
                CIBLE: { planId: 'CIBLE', planName: 'Abonnement Ciblé', isUpgrade: false },
                UPGRADE: { planId: 'CIBLE', planName: 'Upgrade to Ciblé', isUpgrade: true },
            };
            const requestedPlan = metadata?.subscriptionType === undefined || metadata?.subscriptionType === null || metadata?.subscriptionType === ''
                ? 'CLASSIQUE' : String(metadata.subscriptionType).toUpperCase();
            const planDef = MANUAL_PLANS[requestedPlan];
            if (!planDef) {
                res.status(400).json({ success: false, code: 'UNKNOWN_PLAN', message: `Pack ${requestedPlan} non activable manuellement (prix inconnu). Packs possibles : CLASSIQUE, CIBLE, UPGRADE.` });
                return;
            }

            if (!['cinetpay', 'feexpay', 'moneyfusion', 'nowpayments'].includes(provider)) {
                res.status(400).json({
                    success: false,
                    message: 'Fournisseur invalide. Doit être cinetpay, feexpay, moneyfusion ou nowpayments'
                });
                return;
            }

            // Déterminer la devise basée sur le fournisseur
            const finalCurrency = provider === 'nowpayments' ? 'USD' : 'XAF';
            if (currency && currency !== finalCurrency) {
                res.status(400).json({
                    success: false,
                    message: `Devise incompatible. ${provider} utilise ${finalCurrency} mais ${currency} a été fourni`
                });
                return;
            }

            log.info(`Admin créant une intention de paiement manuelle pour l'utilisateur ${userId}`, {
                amount,
                currency: finalCurrency,
                paymentType,
                provider,
                externalReference,
                adminNote
            });

            // ─── DUPLICATE-RECOVERY GUARD ─────────────────────────────────────
            // If admin is about to auto-mark this as SUCCEEDED (and re-trigger commissions),
            // first check whether the user already has a real (provider-confirmed) SUCCEEDED
            // payment intent in the last 7 days. If yes, the admin most likely doesn't realize
            // the original payment already went through — block to prevent double-distribution
            // of commissions. Admin can override by sending `force: true` in the body if they
            // are absolutely certain this is a separate payment.
            if (autoMarkSucceeded) {
                const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
                const existingReal = await paymentIntentRepository.findRecentRealSuccessByUser(userId, sevenDaysAgo);

                if (existingReal && !req.body.force) {
                    log.warn(`Blocking duplicate recovery for user ${userId}: existing real SUCCEEDED PI ${existingReal.sessionId} created at ${existingReal.createdAt}`);
                    res.status(409).json({
                        success: false,
                        message: `L'utilisateur a déjà un paiement réussi récent (session ${existingReal.sessionId}, créé le ${new Date(existingReal.createdAt).toISOString()}, montant ${existingReal.amount} ${existingReal.currency}). Vérifiez avant de procéder. Si ce nouveau paiement est réellement distinct, renvoyez la requête avec "force": true pour confirmer.`,
                        existingPayment: {
                            sessionId: existingReal.sessionId,
                            amount: existingReal.amount,
                            currency: existingReal.currency,
                            createdAt: existingReal.createdAt,
                            gatewayPaymentId: existingReal.gatewayPaymentId,
                        },
                    });
                    return;
                }
            }
            // ─── End duplicate-recovery guard ──────────────────────────────────

            // The admin activates as before the 2026-11-30 release (Sterling, 2026-12-02): the
            // reference is optional and need not be confirmed by the provider (MoneyFusion and
            // cash or agent payments often cannot be). What stays refused: a reference already used
            // for another activation, and a payment the provider says was made for another account.
            // A reference that cannot be confirmed is still claimed, so it never activates twice.
            // The route needs the admin's own authenticator code (requireAdminStepUp), and the intent
            // records whether the provider confirmed it (metadata.providerVerification).
            const reference = typeof externalReference === 'string' ? externalReference.trim() : '';
            const adminId = (req as any).user?.userId || (req as any).user?.id || 'admin';
            const planKey = requestedPlan;
            const verification = await this.verifyManualReference({
                provider, reference, userId: String(userId), plan: planKey, adminId, minAmount: amountValue,
                requestId: String(req.header('x-request-id') || 'admin'),
            });
            if ('refusal' in verification) {
                res.status(verification.refusal.status).json({ success: false, ...verification.refusal.body });
                return;
            }
            const { claimedRefs, providerVerification } = verification;

            // Fetch user information from user service including subscription info
            let userInfo = null;
            try {
                const userServiceUrl = config.services.userServiceUrl || 'http://localhost:3001/api';
                
                // Fetch user profile information
                const userResponse = await fetch(`${userServiceUrl}/users/${userId}`, {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'application/json',
                        'service-secret': config.services.serviceSecret || 'fallback-secret'
                    }
                });

                // Fetch user active subscriptions
                const subscriptionResponse = await fetch(`${userServiceUrl}/users/internal/${userId}/active-subscriptions`, {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'application/json',
                        'service-secret': config.services.serviceSecret || 'fallback-secret'
                    }
                });

                if (userResponse.ok) {
                    const userData = await userResponse.json() as any;
                    if (userData.success && userData.data) {
                        userInfo = {
                            name: userData.data.name,
                            email: userData.data.email,
                            activeSubscriptions: []
                        };

                        // Add subscription information if available
                        if (subscriptionResponse.ok) {
                            const subscriptionData = await subscriptionResponse.json() as any;
                            if (subscriptionData.success && subscriptionData.data) {
                                userInfo.activeSubscriptions = subscriptionData.data;
                            }
                        }

                        log.info(`Informations utilisateur récupérées pour ${userId}: ${userInfo.name} (${userInfo.email}) avec ${userInfo.activeSubscriptions.length} abonnement(s) actif(s)`);
                    }
                } else {
                    log.warn(`Impossible de récupérer les informations utilisateur pour ${userId}: ${userResponse.status}`);
                }
            } catch (userFetchError: any) {
                log.warn(`Erreur lors de la récupération des informations utilisateur pour ${userId}:`, userFetchError.message);
            }

            // metadata may carry notes, never where the result is sent nor what is granted
            // (plan fields and product keys are set from the priced plan only).
            const {
                callbackPath: _cb, originatingService: _os, userId: _uid, product: _p, offerId: _o, winnerFrom: _w,
                planId: _pi, planType: _pt, planName: _pn, isUpgrade: _iu, ...safeMetadata
            } = (metadata && typeof metadata === 'object') ? metadata : ({} as any);

            // Create the payment intent with proper webhook metadata
            const paymentIntent = await paymentService.createPaymentIntent({
                userId,
                amount: amountValue,
                currency: finalCurrency,
                paymentType,
                metadata: {
                    // Admin-supplied metadata first: everything below wins over it.
                    ...safeMetadata,
                    // Core subscription metadata (matches normal payment intent structure)
                    userId: userId,
                    subscriptionType: requestedPlan,
                    planId: planDef.planId,
                    planName: planDef.planName,
                    planType: planDef.planId,
                    isUpgrade: planDef.isUpgrade,
                    
                    // Service communication metadata
                    originatingService: 'user-service',
                    callbackPath: `${config.services.userServiceUrl || 'http://localhost:3001/api'}/subscriptions/webhooks/payment-confirmation`,
                    
                    // Additional metadata for admin tracking
                    isManualAdmin: true,
                    adminNote: adminNote || 'Récupération manuelle par admin',
                    createdBy: 'admin',
                    ...(reference ? { externalReference: reference } : {}),
                    providerVerification,
                    adminId: String(adminId),
                }
            }, { reuseAndLimit: false });
            if (claimedRefs.length) await supportFinanceService.bindExternalRefs(provider, claimedRefs, paymentIntent.sessionId);

            let finalIntent = paymentIntent;

            if (!autoMarkSucceeded && reference) {
                // Bind the reference now, so it cannot serve another intent.
                finalIntent = (await paymentIntentRepository.updateBySessionId(paymentIntent.sessionId, {
                    gateway: provider, gatewayPaymentId: reference,
                } as any)) || paymentIntent;
            }

            // If auto-mark as succeeded is enabled
            if (autoMarkSucceeded) {
                log.info(`Marquage automatique de l'intention de paiement ${paymentIntent.sessionId} comme réussie`);
                
                // Update the intent with provider information and mark as succeeded
                const updateData: any = {
                    status: PaymentStatus.SUCCEEDED,
                    gateway: provider === 'cinetpay' ? 'cinetpay' : 
                             provider === 'feexpay' ? 'feexpay' :
                             provider === 'moneyfusion' ? 'moneyfusion' :
                             provider === 'nowpayments' ? 'nowpayments' : 'testing',
                    paidAmount: amountValue,
                    paidCurrency: finalCurrency
                };

                if (reference) updateData.gatewayPaymentId = reference;

                // Use the payment intent repository to update the status directly
                finalIntent = await paymentIntentRepository.updateBySessionId(
                    paymentIntent.sessionId,
                    updateData
                ) as IPaymentIntent;

                if (!finalIntent) {
                    log.error(`Échec de mise à jour de l'intention de paiement ${paymentIntent.sessionId} vers réussie`);
                    throw new Error('Échec de mise à jour du statut de l\'intention de paiement');
                }

                // Déclencher le traitement de finalisation du paiement si activé (gère les abonnements, commissions, etc.)
                if (triggerWebhook && finalIntent.status === PaymentStatus.SUCCEEDED) {
                    try {
                        log.info(`Déclenchement du traitement de finalisation de paiement pour l'intention manuelle ${paymentIntent.sessionId}`);
                        
                        // Utiliser la méthode handlePaymentCompletion existante qui traite les abonnements, commissions, etc.
                        await (paymentService as any).handlePaymentCompletion(finalIntent);

                        log.info(`Traitement de finalisation de paiement réussi pour l'intention manuelle ${paymentIntent.sessionId}`);
                    } catch (completionError: any) {
                        log.error(`Erreur lors du traitement de finalisation de paiement pour l'intention manuelle ${paymentIntent.sessionId}:`, completionError);
                        // Ne pas faire échouer toute la requête si le traitement de finalisation échoue
                    }
                }
            }

            res.status(201).json({
                success: true,
                message: 'Intention de paiement manuelle créée avec succès',
                data: {
                    sessionId: finalIntent.sessionId,
                    userId: finalIntent.userId,
                    userName: userInfo?.name,
                    userEmail: userInfo?.email,
                    userActiveSubscriptions: userInfo?.activeSubscriptions || [],
                    amount: finalIntent.amount,
                    currency: finalIntent.currency,
                    status: finalIntent.status,
                    gateway: finalIntent.gateway,
                    gatewayPaymentId: finalIntent.gatewayPaymentId,
                    paymentType: finalIntent.paymentType,
                    metadata: finalIntent.metadata,
                    createdAt: finalIntent.createdAt,
                    isManualAdmin: true,
                    webhookTriggered: autoMarkSucceeded && triggerWebhook,
                    subscriptionProcessing: {
                        subscriptionType: metadata?.subscriptionType ?? requestedPlan,
                        subscriptionPlan: metadata?.subscriptionPlan,
                        webhookConfigured: !!(finalIntent.metadata?.originatingService && finalIntent.metadata?.callbackPath)
                    }
                }
            });

        } catch (error: any) {
            log.error('Erreur lors de la création de l\'intention de paiement manuelle:', error);
            next(error);
        }
    };

    /**
     * [ADMIN] Search for existing payment intent by session ID or gateway payment ID
     * @route GET /api/admin/payments/search-payment-intent/:reference
     * @access Admin
     */
    public searchPaymentIntent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { reference } = req.params;

            if (!reference) {
                res.status(400).json({
                    success: false,
                    message: 'Référence (Session ID ou Gateway Payment ID) requise'
                });
                return;
            }

            log.info(`Admin recherchant l'intention de paiement avec la référence: ${reference}`);

            // Search by session ID first, then by gateway payment ID
            let paymentIntent = await paymentIntentRepository.findBySessionId(reference);
            
            if (!paymentIntent) {
                // Try searching by gateway payment ID across all gateways
                const gateways: any[] = ['cinetpay', 'feexpay', 'nowpayments', 'testing'];
                for (const gateway of gateways) {
                    paymentIntent = await paymentIntentRepository.findByGatewayPaymentId(reference, gateway);
                    if (paymentIntent) break;
                }
            }

            if (!paymentIntent) {
                res.status(404).json({
                    success: false,
                    message: 'Intention de paiement non trouvée avec cette référence'
                });
                return;
            }

            log.info(`Intention de paiement trouvée: ${paymentIntent.sessionId}, statut: ${paymentIntent.status}`);

            // Fetch user information from user service including subscription info
            let userInfo = null;
            try {
                const userServiceUrl = config.services.userServiceUrl || 'http://localhost:3001/api';
                
                // Fetch user profile information
                const userResponse = await fetch(`${userServiceUrl}/users/${paymentIntent.userId}`, {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'application/json',
                        'service-secret': config.services.serviceSecret || 'fallback-secret'
                    }
                });

                // Fetch user active subscriptions
                const subscriptionResponse = await fetch(`${userServiceUrl}/users/internal/${paymentIntent.userId}/active-subscriptions`, {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'application/json',
                        'service-secret': config.services.serviceSecret || 'fallback-secret'
                    }
                });

                if (userResponse.ok) {
                    const userData = await userResponse.json() as any;
                    if (userData.success && userData.data) {
                        userInfo = {
                            name: userData.data.name,
                            email: userData.data.email,
                            activeSubscriptions: []
                        };

                        // Add subscription information if available
                        if (subscriptionResponse.ok) {
                            const subscriptionData = await subscriptionResponse.json() as any;
                            if (subscriptionData.success && subscriptionData.data) {
                                userInfo.activeSubscriptions = subscriptionData.data;
                            }
                        }

                        log.info(`Informations utilisateur récupérées pour ${paymentIntent.userId}: ${userInfo.name} (${userInfo.email}) avec ${userInfo.activeSubscriptions.length} abonnement(s) actif(s)`);
                    }
                } else {
                    log.warn(`Impossible de récupérer les informations utilisateur pour ${paymentIntent.userId}: ${userResponse.status}`);
                }
            } catch (userFetchError: any) {
                log.warn(`Erreur lors de la récupération des informations utilisateur pour ${paymentIntent.userId}:`, userFetchError.message);
            }

            res.status(200).json({
                success: true,
                message: 'Intention de paiement trouvée',
                data: {
                    sessionId: paymentIntent.sessionId,
                    userId: paymentIntent.userId,
                    userName: userInfo?.name,
                    userEmail: userInfo?.email,
                    userActiveSubscriptions: userInfo?.activeSubscriptions || [],
                    amount: paymentIntent.amount,
                    currency: paymentIntent.currency,
                    status: paymentIntent.status,
                    gateway: paymentIntent.gateway,
                    gatewayPaymentId: paymentIntent.gatewayPaymentId,
                    createdAt: paymentIntent.createdAt,
                    metadata: paymentIntent.metadata,
                    canRecover: paymentIntent.status !== PaymentStatus.SUCCEEDED
                }
            });

        } catch (error: any) {
            log.error('Erreur lors de la recherche d\'intention de paiement:', error);
            next(error);
        }
    };

    /**
     * [ADMIN] Recover existing payment intent by marking as succeeded and triggering webhooks
     * @route POST /api/admin/payments/recover-payment-intent
     * @access Admin
     */
    public recoverExistingPaymentIntent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const { sessionId, adminNote } = req.body;

            if (!sessionId) {
                res.status(400).json({
                    success: false,
                    message: 'Session ID requis'
                });
                return;
            }

            log.info(`Admin récupérant l'intention de paiement: ${sessionId}`, { adminNote });

            // Find the existing payment intent
            const existingIntent = await paymentIntentRepository.findBySessionId(sessionId);
            
            if (!existingIntent) {
                res.status(404).json({
                    success: false,
                    message: 'Intention de paiement non trouvée avec ce Session ID'
                });
                return;
            }

            // Check if already succeeded
            if (existingIntent.status === PaymentStatus.SUCCEEDED) {
                res.status(400).json({
                    success: false,
                    message: 'Cette intention de paiement a déjà été marquée comme réussie'
                });
                return;
            }

            log.info(`Intention de paiement trouvée: ${existingIntent.sessionId}, statut actuel: ${existingIntent.status}`);

            // As before the 2026-11-30 release (Sterling, 2026-12-02), the admin may recover an intent
            // the provider does not confirm, or one without a provider reference. Still refused: a
            // reference already used elsewhere, and a payment the provider says belongs to another
            // payment or account. The route needs the admin's own code (requireAdminStepUp) and the
            // result of the provider check is recorded (metadata.providerVerification).
            const bodyRef = typeof req.body.externalReference === 'string' ? req.body.externalReference.trim() : '';
            const reference = existingIntent.gatewayPaymentId || bodyRef;
            const adminId = (req as any).user?.userId || (req as any).user?.id || 'admin';
            const claimsNewRef = !!reference && !existingIntent.gatewayPaymentId;
            if (claimsNewRef) {
                try {
                    await supportFinanceService.claimExternalRef(existingIntent.gateway, reference, `admin:${adminId}`, { userId: String(existingIntent.userId) });
                } catch (claimError: any) {
                    res.status(claimError.statusCode || 409).json({ success: false, code: claimError.code || 'REF_ALREADY_USED', message: claimError.message, data: claimError.data });
                    return;
                }
            }
            const checkedAt = new Date().toISOString();
            let providerVerification: Record<string, any> = { verified: false, result: 'not_checked', reason: 'NO_REFERENCE', at: checkedAt };
            if (reference) {
                try {
                    const verified = await verifyPayinAtProvider(existingIntent.gateway, reference, { countryCode: existingIntent.countryCode });
                    const vd: any = verified.details || {};
                    const providerAmount = Number(verified.amount);
                    const wrongOwner = (vd.ourSessionId && String(vd.ourSessionId) !== sessionId)
                        || (vd.ownerUserId && String(vd.ownerUserId) !== String(existingIntent.userId));
                    if (verified.result === 'confirmed' && wrongOwner) {
                        if (claimsNewRef) await supportFinanceService.releaseExternalRef(existingIntent.gateway, reference);
                        res.status(422).json({ success: false, code: 'PAID_FOR_ANOTHER_ACCOUNT', message: 'Ce paiement appartient à un autre paiement ou un autre compte.' });
                        return;
                    }
                    const expected = Number(existingIntent.metadata?.mfPayinAmount ?? existingIntent.amount ?? 0);
                    const tooLow = verified.result === 'confirmed' && (!(providerAmount > 0) || providerAmount < expected - 0.01);
                    providerVerification = {
                        verified: verified.result === 'confirmed' && !tooLow,
                        result: verified.result, providerStatus: verified.providerStatus, amount: verified.amount ?? null,
                        ...(verified.result !== 'confirmed' ? { reason: 'PROVIDER_NOT_CONFIRMED' } : tooLow ? { reason: 'AMOUNT_TOO_LOW' } : {}),
                        at: checkedAt,
                    };
                } catch (verifyError: any) {
                    providerVerification = { verified: false, result: 'unverified', reason: 'PROVIDER_ERROR', at: checkedAt };
                    log.warn(`Recovery ${sessionId}: provider check failed (${verifyError?.message}); recovering unverified`);
                }
            }
            if (!providerVerification.verified) {
                log.warn(`Recovery ${sessionId} by admin ${adminId} without provider confirmation (${providerVerification.reason})`);
            }

            // One conditional write: two recoveries (or a recovery racing the real webhook) complete it once.
            const updatedIntent = await paymentIntentRepository.addWebhookEvent(sessionId, PaymentStatus.SUCCEEDED, {
                manualRecovery: true, by: adminId, providerVerification,
            });
            if (!updatedIntent) {
                res.status(409).json({ success: false, code: 'STATE_CHANGED', message: 'Cette intention a déjà été finalisée entre-temps.' });
                return;
            }
            await PaymentIntentModel.updateOne({ sessionId }, { $set: {
                paidAmount: existingIntent.amount,
                paidCurrency: existingIntent.currency,
                ...(claimsNewRef ? { gatewayPaymentId: reference } : {}),
                'metadata.recoveredBy': 'admin',
                'metadata.recoveredByAdminId': adminId,
                'metadata.recoveryDate': new Date().toISOString(),
                'metadata.recoveryNote': adminNote || `Récupération admin de l'intention ${sessionId}`,
                'metadata.originalStatus': existingIntent.status,
                'metadata.providerVerification': providerVerification,
            } });
            if (claimsNewRef) await ManualRefClaimModel.updateOne({ gateway: String(existingIntent.gateway).toLowerCase(), ref: reference }, { $set: { sessionId } });

            log.info(`Intention de paiement ${sessionId} mise à jour avec succès vers SUCCEEDED`);

            // Trigger webhook processing
            try {
                log.info(`Déclenchement du traitement de finalisation pour l'intention récupérée ${sessionId}`);
                await (paymentService as any).handlePaymentCompletion(updatedIntent);
                log.info(`Traitement de finalisation réussi pour l'intention récupérée ${sessionId}`);
            } catch (completionError: any) {
                log.error(`Erreur lors du traitement de finalisation pour l'intention récupérée ${sessionId}:`, completionError);
                // Don't fail the entire request
            }

            res.status(200).json({
                success: true,
                message: 'Intention de paiement récupérée avec succès',
                data: {
                    sessionId: updatedIntent.sessionId,
                    userId: updatedIntent.userId,
                    amount: updatedIntent.amount,
                    currency: updatedIntent.currency,
                    status: updatedIntent.status,
                    gateway: updatedIntent.gateway,
                    paymentType: updatedIntent.paymentType,
                    metadata: updatedIntent.metadata,
                    createdAt: updatedIntent.createdAt,
                    isRecovered: true,
                    webhookTriggered: true,
                    subscriptionProcessing: {
                        subscriptionType: updatedIntent.metadata?.subscriptionType || updatedIntent.metadata?.planId,
                        subscriptionPlan: updatedIntent.metadata?.subscriptionPlan || updatedIntent.metadata?.planName,
                        webhookConfigured: !!(updatedIntent.metadata?.originatingService && updatedIntent.metadata?.callbackPath)
                    }
                }
            });

        } catch (error: any) {
            log.error('Erreur lors de la récupération de l\'intention de paiement:', error);
            next(error);
        }
    };

    /**
     * Record an activation balance transaction
     * Used for: transfer-in (main → activation), transfer-out (to another user), sponsor activation
     * @route POST /api/internal/activation-transaction
     * @access Internal Service Request
     */
    public recordActivationTransaction = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
        const { userId, type, amount, description, metadata, recipientId } = req.body;

        log.info(`[PaymentController] Recording activation transaction for user ${userId}: ${type}, amount: ${amount}`);

        try {
            // Validate required fields
            if (!userId || !type || amount === undefined || !description) {
                const missingFields = [];
                if (!userId) missingFields.push('userId');
                if (!type) missingFields.push('type');
                if (amount === undefined) missingFields.push('amount');
                if (!description) missingFields.push('description');

                log.error('[PaymentController] Missing required fields for activation transaction:', missingFields);
                return res.status(400).json({
                    success: false,
                    message: `Missing required fields: ${missingFields.join(', ')}`
                });
            }

            // Validate transaction type
            const validTypes = [
                'activation_transfer_in', 'activation_transfer_out', 'sponsor_activation',
                'advertising_earnings', 'advertising_transfer_out', 'invest_transfer_out'
            ];
            if (!validTypes.includes(type)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid transaction type. Valid types: ${validTypes.join(', ')}`
                });
            }

            // Validate amount is a number
            if (typeof amount !== 'number' || isNaN(amount)) {
                return res.status(400).json({
                    success: false,
                    message: 'Amount must be a valid number'
                });
            }

            const transaction = await paymentService.recordActivationTransaction(
                userId,
                type as TransactionType,
                amount,
                description,
                metadata || {},
                recipientId,
                req.ip
            );

            log.info(`[PaymentController] Activation transaction recorded successfully: ${transaction.transactionId}`);

            return res.status(201).json({
                success: true,
                data: {
                    transactionId: transaction.transactionId,
                    type: transaction.type,
                    amount: transaction.amount,
                    status: transaction.status
                },
                message: 'Activation transaction recorded successfully'
            });
        } catch (error: any) {
            log.error(`[PaymentController] Error recording activation transaction for user ${userId}:`, error);
            next(error);
        }
    };
}

// Export singleton instance
export const paymentController = new PaymentController();
