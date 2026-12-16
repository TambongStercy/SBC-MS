import { bindAtSignIn, revokeSessionKey } from '../../services/session-keys.service';
import { endCookieSession, openCookieSession, wantsCookieSession } from '../../services/member-session.service';
import { Request, Response } from 'express';
import { userService } from '../../services/user.service';
import logger from '../../utils/logger';
import { subscriptionService } from '../../services/subscription.service';
import { SubscriptionType } from '../../database/models/subscription.model';
import { IUser } from '../../database/models/user.model';
import { PaginationOptions } from '../../types/express';
import { ContactSearchFilters, UserSex } from '../../types/contact.types';
import { isValidObjectId, Types } from 'mongoose';
import { NextFunction, Request as ExpressRequest } from 'express';
import { AppError, OtpThrottledError } from '../../utils/errors';
import { memberAuthService } from '../../services/member-auth.service';
import { normalizePhoneNumber } from '../../utils/phone.utils';
import UserModel, { UserRole } from '../../database/models/user.model';
import { AccountBannedError, bannedBody, isBanned } from '../../services/account-ban.service';
import { authorize } from '../middleware/rbac.middleware';
import { notificationService, DeliveryChannel } from '../../services/clients/notification.service.client';
import config from '../../config';
import axios from 'axios';
import { userRepository } from '../../database/repositories/user.repository';
import {
    getLeaderboard as getLeaderboardData,
    getMyRank,
    getLeaderboardForMonth,
    getLeaderboardByCountry,
    getCountryBoard,
    getMyFilleulsBoard,
} from '../../services/leaderboard.service';
import { startOfCurrentMonthDouala } from '../../database/repositories/referral.repository';
import { parseAdminFilters, AdminFilterError } from '../../utils/admin-filters';
import { doualaDay, ingestActivityBatch, ipRange, SIGNALS_POLICY_VERSION } from '../../services/activity-signals.service';
import { noteSignIn } from '../../services/dormancy.service';
import { riskEvent } from '../../utils/risk-event';
import { recordCodeStep, recordPasswordStep, signinContext } from '../../services/signin-attempts.service';
import { PRIVACY_POLICY_VERSION } from '../../config/privacy';
import { markSignupCompleted, markSignupWrongCode, recordSignupAttempt, signupContext } from '../../services/signup-attempts.service';
import { confirmEmailVerification, correctUnverifiedEmail, requestEmailVerification } from '../../services/email-verification.service';

/** Fire-and-forget: one login in the day's signals (headers set by nginx / the gateway). */
function recordLogin(userId: string, req: Request): void {
    const h = (k: string) => { const v = req.headers[k]; return typeof v === 'string' ? v : undefined; };
    const now = new Date();
    const client = h('x-sbc-client');
    const source = client === 'web' || client === 'app' ? client : 'api';
    const device = h('x-sbc-device');
    const range = ipRange(h('x-real-ip') || req.ip);
    const asn = Number(h('x-sbc-asn'));
    void ingestActivityBatch([{
        userId, day: doualaDay(now), country: h('x-sbc-geo') || 'XX', requests: 0, logins: 1,
        sources: { [source]: 0 }, devices: device ? [device] : [], ipRanges: range ? [range] : [],
        asns: Number.isInteger(asn) && asn > 0 ? [asn] : [], firstAt: now, lastAt: now,
    }]).catch(() => undefined);
}


/**
 * A refused code send. The wait goes in the body for the app's countdown and in
 * Retry-After for anything else reading the response.
 */
const sendOtpThrottled = (res: Response, error: OtpThrottledError): void => {
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
    res.status(429).json({ success: false, message: error.message, retryAfterSeconds: error.retryAfterSeconds });
};


/** Optional ledger fields a service may send with a balance change. */
function movementFromBody(body: any, defaultSource: string): { reference?: string; source: string; description?: string } {
    const clean = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
    return {
        reference: clean(body?.reference, 200),
        source: clean(body?.source, 100) || defaultSource,
        description: clean(body?.description, 500),
    };
}
const log = logger.getLogger('UserController');

// Explicitly type AuthenticatedRequest if global augmentation is unreliable
// Align with typical JWT payload structure expected by middleware
interface AuthenticatedRequest extends Request {
    user?: {
        userId: string; // Usually string representation of ObjectId
        email: string;
        role: string;
        id?: string; // Often JWT `sub` or a separate `id` field, usually string
    };
}

// Define structure for targeting criteria (match advertising-service)
interface ITargetCriteria {
    regions?: string[];
    minAge?: number;
    maxAge?: number;
    sex?: 'male' | 'female' | 'other';
    interests?: string[];
    professions?: string[];
    language?: string[];
    city?: string[];
}

/**
 * Accounts opened to advertise only (signupIntent 'annonceur'). They signed up
 * to run campaigns, not to buy a pack, so relance never mails them. A small
 * set (sparse index), cheaper than matching up to 50,000 referrals by id.
 */
async function annonceurIds(): Promise<Set<string>> {
    const rows = await UserModel.find({ signupIntent: 'annonceur' }).select('_id').lean();
    return new Set(rows.map((u: any) => String(u._id)));
}

export class UserController {
    private log = logger.getLogger('UserController');
    private subscriptionService = subscriptionService;
    private userService = userService;

    constructor() {
        // Constructor body if any
    }

    /**
     * Process user recovery after registration (async - don't block registration)
     */
    private async processUserRecovery(userId: string, email?: string, phoneNumber?: string): Promise<void> {
        try {
            if (!email && !phoneNumber) {
                log.debug('No email or phone number provided for recovery processing');
                return;
            }

            log.info(`Processing recovery for newly registered user: ${userId}`);

            const response = await axios.post(
                `${config.services.paymentService}/api/internal/recovery/process-user-registration`,
                {
                    userId,
                    email,
                    phoneNumber
                },
                {
                    headers: {
                        'Authorization': `Bearer ${config.services.serviceSecret}`,
                        'X-Service-Name': 'user-service',
                        'Content-Type': 'application/json'
                    },
                    timeout: 30000 // 30 second timeout
                }
            );

            if (response.data.success && response.data.data.restoredCount > 0) {
                log.info(`Successfully restored ${response.data.data.restoredCount} transactions for user ${userId}`);
            } else {
                log.info(`No recoverable transactions found for user ${userId}`);
            }

        } catch (error: any) {
            // Recovery failure should not affect registration success
            log.warn(`Recovery processing failed for user ${userId}: ${error.message}`);
            // Could optionally queue for retry later or send notification to admin
        }
    }

    /**
     * Get user balance
     * @route GET /api/users/:userId/balance
     */
    /**
     * [Service] Spends from the main balance (SBC Ads Network campaigns paid
     * with the balance). 409 when the balance net of debt does not cover it.
     */
    async spendBalance(req: Request, res: Response): Promise<void> {
        try {
            const amount = Number(req.body?.amount);
            if (!Number.isFinite(amount) || amount <= 0) {
                res.status(400).json({ success: false, message: 'A positive amount is required' });
                return;
            }
            const updated = await userRepository.spendBalance(req.params.userId, amount, movementFromBody(req.body, 'balance-spend'));
            if (!updated) {
                res.status(409).json({ success: false, message: 'Insufficient balance' });
                return;
            }
            res.status(200).json({ success: true, data: { balance: updated.balance } });
        } catch (error: any) {
            log.error(`Error spending balance: ${error.message}`);
            if (error?.statusCode === 409) {
                res.status(409).json({ success: false, code: error.code, message: error.message });
                return;
            }
            res.status(500).json({ success: false, message: 'Failed to spend balance' });
        }
    }

    /**
     * [Internal] Whether withdrawals are blocked after an email/phone change.
     * @route GET /api/users/internal/:userId/withdrawal-lock
     */
    async getWithdrawalLock(req: Request, res: Response): Promise<void> {
        try {
            const lock = await this.userService.getWithdrawalLock(req.params.userId);
            if (!lock) {
                res.status(404).json({ success: false, message: 'User not found' });
                return;
            }
            res.status(200).json({ success: true, data: lock });
        } catch (error: any) {
            log.error(`Error reading withdrawal lock for ${req.params.userId}: ${error.message}`);
            res.status(500).json({ success: false, message: 'Error reading withdrawal lock' });
        }
    }

    async getUserBalance(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;

            // Verify the user exists
            const user = await this.userService.getUserProfile(userId);
            if (!user) {
                res.status(404).json({ success: false, message: 'User not found' });
                return;
            }

            const { netXaf, netUsd, debtXaf } = await this.userService.getEffectiveBalances(userId);

            res.status(200).json({
                success: true,
                data: {
                    balance: netXaf,
                    usdBalance: netUsd,
                    debt: debtXaf
                }
            });
        } catch (error: any) {
            log.error(`Error getting user balance: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error retrieving user balance'
            });
        }
    }

    /**
     * Update user balance
     * @route POST /api/users/:userId/balance
     */
    async updateUserBalance(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { amount } = req.body;

            // Validate input
            if (amount === undefined || isNaN(Number(amount))) {
                res.status(400).json({
                    success: false,
                    message: 'Valid amount is required'
                });
                return;
            }

            const numericAmount = Number(amount);

            // Update balance (optional reference/source from the caller make it idempotent and traceable in the ledger)
            const newBalance = await this.userService.updateBalance(userId, numericAmount, movementFromBody(req.body, 'payment-service'));

            if (newBalance === null) {
                res.status(404).json({
                    success: false,
                    message: 'User not found'
                });
                return;
            }

            res.status(200).json({
                success: true,
                balance: newBalance
            });
        } catch (error: any) {
            log.error(`Error updating user balance: ${error.message}`);
            if (error?.statusCode === 409) {
                res.status(409).json({ success: false, code: error.code, message: error.message });
                return;
            }
            res.status(500).json({
                success: false,
                message: 'Error updating user balance'
            });
        }
    }

    /**
     * Update SBC Live balance (service-to-service only).
     * Positive amount = credit, negative = debit. Used by payment-service when
     * a paid-live charge completes (75% creator share) or when an admin issues
     * a refund. Returns 404 if user not found, 409 if a debit would push the
     * balance negative.
     * @route POST /api/users/internal/:userId/sbc-live-balance
     */
    async updateSbcLiveBalance(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { amount, reference } = req.body;
            if (amount === undefined || isNaN(Number(amount))) {
                res.status(400).json({ success: false, message: 'Valid amount is required' });
                return;
            }
            const numericAmount = Number(amount);
            // Optional (payment-service since 2026-11-23): makes a replay move nothing.
            const ref = typeof reference === 'string' && /^[\w:.\-]{3,150}$/.test(reference) ? reference : undefined;
            const updated = await userRepository.updateSbcLiveBalance(userId, numericAmount, ref);
            if (updated === null) {
                if (numericAmount < 0) {
                    res.status(409).json({ success: false, message: 'Insufficient SBC Live balance' });
                } else {
                    res.status(404).json({ success: false, message: 'User not found' });
                }
                return;
            }
            res.status(200).json({
                success: true,
                data: { userId, sbcLiveBalance: updated.sbcLiveBalance },
            });
        } catch (error: any) {
            log.error(`Error updating SBC Live balance for user ${req.params.userId}: ${error.message}`);
            res.status(500).json({ success: false, message: 'Error updating SBC Live balance' });
        }
    }

    /**
     * Get user USD balance
     * @route GET /api/users/:userId/usd-balance
     */
    async getUserUsdBalance(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { netUsd } = await this.userService.getEffectiveBalances(userId);

            if (netUsd === null || netUsd === undefined) {
                res.status(404).json({
                    success: false,
                    message: 'User not found'
                });
                return;
            }

            res.status(200).json({
                success: true,
                usdBalance: netUsd
            });
        } catch (error: any) {
            log.error(`Error getting user USD balance: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error getting user USD balance'
            });
        }
    }

    /**
     * Update user USD balance
     * @route POST /api/users/:userId/usd-balance
     */
    async updateUserUsdBalance(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { amount } = req.body;

            // Validate input
            if (amount === undefined || isNaN(Number(amount))) {
                res.status(400).json({
                    success: false,
                    message: 'Valid amount is required'
                });
                return;
            }

            const numericAmount = Number(amount);

            // Update USD balance
            const newUsdBalance = await this.userService.updateUsdBalance(userId, numericAmount, movementFromBody(req.body, 'payment-service'));

            if (newUsdBalance === null) {
                res.status(404).json({
                    success: false,
                    message: 'User not found'
                });
                return;
            }

            res.status(200).json({
                success: true,
                usdBalance: newUsdBalance
            });
        } catch (error: any) {
            log.error(`Error updating user USD balance: ${error.message}`);
            if (error?.statusCode === 409) {
                res.status(409).json({ success: false, code: error.code, message: error.message });
                return;
            }
            res.status(500).json({
                success: false,
                message: 'Error updating user USD balance'
            });
        }
    }

    /**
     * Convert USD to XAF balance
     * @route POST /api/users/:userId/convert-usd-to-xaf
     */
    async convertUsdToXaf(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { usdAmount } = req.body;

            // Validate input
            if (usdAmount === undefined || isNaN(Number(usdAmount)) || Number(usdAmount) <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid USD amount is required'
                });
                return;
            }

            const numericUsdAmount = Number(usdAmount);
            const result = await this.userService.convertUsdToXaf(userId, numericUsdAmount);

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: result.message,
                convertedAmount: result.convertedAmount
            });
        } catch (error: any) {
            log.error(`Error converting USD to XAF: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error converting USD to XAF'
            });
        }
    }

    /**
     * Convert XAF to USD balance
     * @route POST /api/users/:userId/convert-xaf-to-usd
     */
    async convertXafToUsd(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { xafAmount } = req.body;

            // Validate input
            if (xafAmount === undefined || isNaN(Number(xafAmount)) || Number(xafAmount) <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid XAF amount is required'
                });
                return;
            }

            const numericXafAmount = Number(xafAmount);
            const result = await this.userService.convertXafToUsd(userId, numericXafAmount);

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: result.message,
                convertedAmount: result.convertedAmount
            });
        } catch (error: any) {
            log.error(`Error converting XAF to USD: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error converting XAF to USD'
            });
        }
    }

    /**
     * Convert user's own USD to XAF balance
     * @route POST /api/users/convert-usd-to-xaf
     */
    async convertOwnUsdToXaf(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user!.id;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found.' });
                return;
            }
            const { usdAmount } = req.body;

            // Validate input
            if (usdAmount === undefined || isNaN(Number(usdAmount)) || Number(usdAmount) <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid USD amount is required'
                });
                return;
            }

            const numericUsdAmount = Number(usdAmount);
            const result = await this.userService.convertUsdToXaf(userId, numericUsdAmount);

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: result.message,
                convertedAmount: result.convertedAmount
            });
        } catch (error: any) {
            log.error(`Error converting user's USD to XAF: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error converting USD to XAF'
            });
        }
    }

    /**
     * Convert user's own XAF to USD balance
     * @route POST /api/users/convert-xaf-to-usd
     */
    async convertOwnXafToUsd(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user!.id;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found.' });
                return;
            }
            const { xafAmount } = req.body;

            // Validate input
            if (xafAmount === undefined || isNaN(Number(xafAmount)) || Number(xafAmount) <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid XAF amount is required'
                });
                return;
            }

            const numericXafAmount = Number(xafAmount);
            const result = await this.userService.convertXafToUsd(userId, numericXafAmount);

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: result.message,
                convertedAmount: result.convertedAmount
            });
        } catch (error: any) {
            log.error(`Error converting user's XAF to USD: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error converting XAF to USD'
            });
        }
    }

    /**
     * Check crypto withdrawal limits for the authenticated user
     * @route POST /api/users/crypto/check-limits
     */
    async checkCryptoWithdrawalLimits(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user!.id;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found.' });
                return;
            }

            const { usdAmount, amount, currency } = req.body;

            // Support both usdAmount and amount/currency formats
            let finalAmount: number;
            if (usdAmount !== undefined) {
                finalAmount = Number(usdAmount);
            } else if (amount !== undefined && currency === 'USD') {
                finalAmount = Number(amount);
            } else {
                res.status(400).json({
                    success: false,
                    message: 'Valid USD amount is required. Use either "usdAmount" or "amount" with "currency": "USD"'
                });
                return;
            }

            // Validate input
            if (isNaN(finalAmount) || finalAmount <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid USD amount is required'
                });
                return;
            }

            const numericUsdAmount = finalAmount;
            const result = await this.userService.checkCryptoWithdrawalLimits(userId, numericUsdAmount);

            res.status(200).json({
                success: true,
                data: result
            });
        } catch (error: any) {
            log.error(`Error checking crypto withdrawal limits: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error checking crypto withdrawal limits'
            });
        }
    }

    /**
     * Process successful withdrawal (internal service call)
     * @route POST /api/users/internal/:userId/withdrawal/success
     */
    async processSuccessfulWithdrawal(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { amount, currency } = req.body;

            // Validate input
            if (amount === undefined || isNaN(Number(amount)) || Number(amount) <= 0) {
                res.status(400).json({
                    success: false,
                    message: 'Valid amount is required'
                });
                return;
            }

            if (!currency || !['USD', 'XAF'].includes(currency)) {
                res.status(400).json({
                    success: false,
                    message: 'Valid currency (USD or XAF) is required'
                });
                return;
            }

            const numericAmount = Number(amount);
            const result = await this.userService.processSuccessfulWithdrawal(userId, numericAmount, currency);

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: `Withdrawal of ${numericAmount} ${currency} processed successfully`
            });
        } catch (error: any) {
            log.error(`Error processing successful withdrawal: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error processing withdrawal'
            });
        }
    }

    /**
     * Update user's crypto wallet information
     * @route PUT /api/users/crypto/wallet
     */
    async updateCryptoWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user!.id;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found.' });
                return;
            }

            const { cryptoWalletAddress, cryptoWalletCurrency } = req.body;

            // Validate input
            if (!cryptoWalletAddress || !cryptoWalletCurrency) {
                res.status(400).json({
                    success: false,
                    message: 'Crypto wallet address and currency are required'
                });
                return;
            }

            const validCurrencies = ['BTC', 'LTC', 'XRP', 'TRX', 'USDTSOL', 'USDTBSC', 'BNBBSC'];
            if (!validCurrencies.includes(cryptoWalletCurrency.toUpperCase())) {
                res.status(400).json({
                    success: false,
                    message: `Invalid currency. Supported currencies: ${validCurrencies.join(', ')}`
                });
                return;
            }

            const result = await this.userService.updateUserCryptoWallet(userId, cryptoWalletAddress.trim(), cryptoWalletCurrency.toUpperCase());

            if (!result.success) {
                res.status(400).json({
                    success: false,
                    message: result.message
                });
                return;
            }

            res.status(200).json({
                success: true,
                message: 'Crypto wallet information updated successfully'
            });
        } catch (error: any) {
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, code: (error as any).code });
                return;
            }
            log.error(`Error updating crypto wallet: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error updating crypto wallet information'
            });
        }
    }

    /**
     * Get user's crypto wallet information
     * @route GET /api/users/crypto/wallet
     */
    async getCryptoWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user!.id;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found.' });
                return;
            }

            const result = await this.userService.getUserCryptoWallet(userId);

            res.status(200).json({
                success: true,
                data: result
            });
        } catch (error: any) {
            log.error(`Error getting crypto wallet: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error retrieving crypto wallet information'
            });
        }
    }

    /**
     * Validate user exists and is active
     * @route GET /api/users/:userId/validate
     */
    async validateUser(req: Request, res: Response): Promise<Response> {
        try {
            const userId = req.params.userId;

            // Get user details to validate and return user data
            const user = await userRepository.findById(userId);

            if (!user || user.blocked || user.deleted) {
                return res.status(200).json({
                    success: true,
                    valid: false,
                    data: null
                });
            }

            // Return user data with essential fields for service-to-service communication
            return res.status(200).json({
                success: true,
                valid: true,
                data: {
                    _id: user._id.toString(),
                    name: user.name,
                    email: user.email,
                    phoneNumber: user.phoneNumber,
                    avatar: user.avatar,
                    country: user.country,
                    city: user.city,
                    region: user.region,
                    role: user.role // IMPORTANT: Include role for admin checks
                }
            });
        } catch (error: any) {
            log.error(`Error validating user: ${error.message}`);
            return res.status(500).json({
                success: false,
                message: 'Error validating user',
                valid: false
            });
        }
    }

    /**
     * Check user withdrawal limits
     * @route POST /api/users/:userId/withdrawal-limits/check
     */
    async checkWithdrawalLimits(req: Request, res: Response): Promise<void> {
        try {
            const userId = req.params.userId;
            const { amount, currency } = req.body;

            // Validate input
            if (amount === undefined || isNaN(Number(amount))) {
                res.status(400).json({
                    success: false,
                    message: 'Valid amount is required',
                    allowed: false,
                    // data: {
                    //     amount: 0,
                    //     dailyLimit: 0,
                    //     dailyRemaining: 0
                    // }
                });
                return;
            }

            const numericAmount = Number(amount);
            const withdrawalCurrency = currency || 'XAF'; // Default to XAF if not specified

            // Check withdrawal limits with currency support
            const result = await this.userService.checkWithdrawalLimits(userId, numericAmount, withdrawalCurrency);

            res.status(200).json({
                success: true,
                data: {
                    ...result
                }
            });
        } catch (error: any) {
            log.error(`Error checking withdrawal limits: ${error.message}`);
            res.status(500).json({
                success: false,
                message: 'Error checking withdrawal limits',
                allowed: false,
                // data: {
                //     amount: 0,
                //     dailyLimit: 0,
                //     dailyRemaining: 0
                // }
            });
        }
    }

    /**
     * Register a new user
     * @route POST /api/users/register
     */
    async register(req: Request, res: Response): Promise<void> {
        // Security plan Phase 11: every sign-up form sent is recorded with its outcome (buffered, after the answer).
        const signup = signupContext(req);
        try {
            log.info('Registering a new user');

            // Normalize sex field to lowercase if it exists
            const registrationData = { ...req.body };
            if (registrationData.sex && typeof registrationData.sex === 'string' && registrationData.sex.trim() !== '') {
                registrationData.sex = registrationData.sex.toLowerCase();
            } else if (registrationData.sex === '' || (typeof registrationData.sex === 'string' && registrationData.sex.trim() === '')) {
                registrationData.sex = undefined; // Handle empty string case
            }

            // --- Phone Number Normalization ---
            if (registrationData.phoneNumber && typeof registrationData.phoneNumber === 'string') {
                const normalizedPhone = normalizePhoneNumber(registrationData.phoneNumber, registrationData.country);
                if (normalizedPhone) {
                    registrationData.phoneNumber = normalizedPhone;
                    log.info(`Phone number normalized during registration to: ${normalizedPhone}`);
                } else {
                    log.warn(`Phone number normalization failed for registration. Raw: ${registrationData.phoneNumber}, Country: ${registrationData.country}`);
                    res.status(400).json({ success: false, message: 'Invalid phone number or country code provided. Please ensure the phone number matches the selected country.' });
                    recordSignupAttempt(signup, { reason: 'invalid_phone', step: 'form' });
                    return;
                }
            } else if (registrationData.phoneNumber) { // If phoneNumber is present but not a string or country missing for normalization
                log.warn(`Phone number provided for registration but country code missing or phone not a string. Raw: ${registrationData.phoneNumber}, Country: ${registrationData.country}`);
                res.status(400).json({ success: false, message: 'A valid phone number and country code are required for phone number registration.' });
                recordSignupAttempt(signup, { reason: 'invalid_phone', step: 'form' });
                return;
            }
            // --- End Phone Number Normalization ---

            // Now returns { message, userId }
            const result = await this.userService.registerUser(registrationData, req.ip);

            // Process recovery after successful registration (async - don't wait for completion)  
            // Temporarily disabled to avoid conflicts with existing recovery mechanism
            // this.processUserRecovery(result.userId, registrationData.email, registrationData.phoneNumber);

            const token = (result as any).token as string | undefined;
            if (token) {
                // No code at sign-up (email verified after payment): the session opens now.
                const { user, grant } = await this.startSession(req, res, result.userId, token);
                res.status(200).json({ success: true, data: { message: result.message, userId: result.userId, ...grant, user } });
                recordLogin(String(result.userId), req);
            } else {
                res.status(200).json({ success: true, data: result }); // 200 OK, indicating next step is needed
            }
            recordSignupAttempt(signup, { userId: result.userId });
            if (token) markSignupCompleted(String(result.userId));
            // Security plan Phases 4 and 8: fraud engine (sign-up bursts) and KYC level 1, in the background.
            // The network (/24 + user agent) and device go along only once the member accepted the
            // policy that announces these signals (as Phase 1); risk-service keeps them as HMACs.
            const signalsOk = (registrationData as any).consents?.privacy === true && PRIVACY_POLICY_VERSION >= SIGNALS_POLICY_VERSION();
            riskEvent('signup', result.userId, signalsOk ? {
                ipRange: ipRange(req.ip),
                userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || undefined,
                device: typeof req.headers['x-sbc-device'] === 'string' ? req.headers['x-sbc-device'] : undefined,
                // network number from the gateway's own lookup (free IP files): hosting/VPN rule
                asn: Number(req.headers['x-sbc-asn']) || undefined,
                // Cloudflare marks Tor exit nodes with the country T1 (rule tor_network)
                tor: String(req.headers['x-sbc-geo'] || '').toUpperCase() === 'T1' || undefined,
            } : {});
        } catch (error: any) {
            log.error('Error registering a new user', error);
            res.status(400).json({ success: false, message: error.message });
            recordSignupAttempt(signup, { error });
        }
    }

    /**
     * Login a user with email or phone number
     * @route POST /api/users/login
     */
    async login(req: Request, res: Response): Promise<void> {
        // Declare variables outside try block so they're accessible in catch
        let email: string | undefined;
        let normalizedPhone: string | null | undefined;
        // Security plan Phase 1: every sign-in attempt is recorded, success or not.
        const signin = signinContext(req);
        const typed = () => (typeof req.body?.email === 'string' && req.body.email) || (typeof req.body?.phoneNumber === 'string' && req.body.phoneNumber) || null;
        
        try {
            const { email: reqEmail, phoneNumber, password } = req.body;
            email = reqEmail; // Assign to outer scope variable
            
            // Validate that at least one identifier is provided
            if (!email && !phoneNumber) {
                res.status(400).json({ 
                    success: false, 
                    message: 'Email or phone number is required' 
                });
                recordPasswordStep(signin, null, 'invalid');
                return;
            }
            
            // Normalize phone number if provided
            if (phoneNumber && typeof phoneNumber === 'string') {
                // Try to normalize without country code first (user might have entered full number)
                const normalized = normalizePhoneNumber(phoneNumber, undefined);
                if (!normalized) {
                    log.warn(`Phone number normalization failed for login. Raw: ${phoneNumber}`);
                    res.status(400).json({ 
                        success: false, 
                        message: 'Invalid phone number format. Please include country code (e.g., 237670123456)' 
                    });
                    recordPasswordStep(signin, typed(), 'invalid');
                    return;
                }
                normalizedPhone = normalized;
                log.info(`Phone number normalized during login to: ${normalizedPhone}`);
            }
            
            // Now returns { message, userId }
            const result = await this.userService.loginUser(email, normalizedPhone || '', password, req.ip);
            if (result.token) {
                // Unpaid and unverified account: the password is enough (email verified after payment).
                const { user, grant } = await this.startSession(req, res, result.userId, result.token);
                res.status(200).json({ success: true, data: { message: result.message, userId: result.userId, otpSent: false, ...grant, user } });
                recordPasswordStep(signin, normalizedPhone || email || typed(), 'signed_in', result.userId);
                recordLogin(String(result.userId), req);
                return;
            }
            res.status(200).json({ success: true, data: result }); // 200 OK, indicating next step is needed
            recordPasswordStep(signin, normalizedPhone || email || typed(), 'code_sent', (result as any)?.userId ? String((result as any).userId) : null);
        } catch (error: any) {
            // Suspended account, right password (services/account-ban.service.ts): member app contract.
            if (error instanceof AccountBannedError) {
                recordPasswordStep(signin, normalizedPhone || email || typed(), 'blocked');
                res.status(403).json(bannedBody());
                return;
            }
            // Check if the error is due to user not found (potential recovery case)
            const isUserNotFound = error.message?.startsWith('USER_NOT_FOUND:');
            const isWrongPassword = error.message?.startsWith('WRONG_PASSWORD:');
            recordPasswordStep(signin, normalizedPhone || email || typed(),
                isUserNotFound ? 'unknown_account' : isWrongPassword ? 'wrong_password'
                    : /blocked|bloqu|inactive|deleted/i.test(String(error?.message)) ? 'blocked'
                    : /required|invalid/i.test(String(error?.message)) ? 'invalid' : 'error');
            
            if (isUserNotFound && (email || normalizedPhone)) {
                // Check if this email/phone has already been recovered to avoid suggesting duplicate recovery
                try {
                    const checkRecoveryResponse = await axios.post(
                        `${config.services.paymentService}/recovery/check-login`,
                        {
                            email: email || undefined,
                            phoneNumber: normalizedPhone || undefined
                        },
                        {
                            headers: {
                                'Authorization': `Bearer ${config.services.serviceSecret}`,
                                'Content-Type': 'application/json',
                                'X-Service-Name': 'user-service'
                            },
                            timeout: 5000
                        }
                    );

                    // If recovery endpoint returns recoverable transactions, suggest recovery
                    if (checkRecoveryResponse.status === 200 && checkRecoveryResponse.data?.data?.hasRecoverableTransactions) {
                        res.status(404).json({ 
                            success: false, 
                            message: error.message.replace('USER_NOT_FOUND: ', ''),
                            errorType: 'USER_NOT_FOUND',
                            checkRecovery: {
                                email: email || undefined,
                                phoneNumber: normalizedPhone || undefined
                            }
                        });
                        return;
                    }
                } catch (recoveryCheckError: any) {
                    this.log.warn(`Failed to check recovery status for login: ${recoveryCheckError.message}`);
                    // Continue with normal error handling if recovery check fails
                }
                
                // If no recoverable transactions found or recovery check failed, return normal error
                res.status(404).json({ 
                    success: false, 
                    message: error.message.replace('USER_NOT_FOUND: ', ''),
                    errorType: 'USER_NOT_FOUND'
                    // No checkRecovery field - don't suggest recovery
                });
            } else if (isWrongPassword) {
                // Wrong password for existing user - don't check recovery
                res.status(401).json({ 
                    success: false, 
                    message: error.message.replace('WRONG_PASSWORD: ', ''),
                    errorType: 'WRONG_PASSWORD'
                });
            } else {
                // Other login errors (validation errors, blocked account, etc.)
                res.status(401).json({ success: false, message: error.message });
            }
        }
    }

    /** What the code step does once a session is granted: device key, sign-in date, profile. */
    private async startSession(req: Request, res: Response, userId: string, token: string) {
        const grant = await this.grantSession(req, res, userId, token);
        await noteSignIn(String(userId), { country: req.header('x-sbc-geo'), deviceId: req.header('x-sbc-device') });
        return { user: await this.userService.getUserProfile(String(userId)), grant };
    }

    /**
     * Security plan Phase 9: how a granted session reaches the browser. A web app that asks for
     * it (`X-SBC-Session: cookie`, SESSION_COOKIES=on) gets HttpOnly cookies and no token in the
     * body (`session: 'cookie'`); every other client gets the token as before. Either way the
     * browser's signing key is bound to the token it will use.
     */
    private async grantSession(req: Request, res: Response, userId: string, token: string): Promise<{ token?: string; session?: 'cookie' }> {
        if (wantsCookieSession(req)) {
            try {
                const u = await UserModel.findById(userId).select('email role').lean();
                if (u) {
                    await openCookieSession(req, res, u as any, { publicKey: req.body?.devicePublicKey });
                    return { session: 'cookie' };
                }
            } catch (err: any) {
                this.log.error(`Cookie session for ${userId} failed, token in the body instead: ${err?.message ?? err}`);
            }
        }
        await bindAtSignIn(token, String(userId), req.body?.devicePublicKey, req.header('x-sbc-device'));
        return { token };
    }

    /** @route POST /users/me/verify-email/request — the code to the account's email (after payment). */
    async requestEmailVerification(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'Le code n’a pas pu être envoyé. Réessayez.', id => requestEmailVerification(id));
    }

    /** @route POST /users/me/verify-email/confirm { code } */
    async confirmEmailVerification(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'La vérification a échoué. Réessayez.', id => confirmEmailVerification(id, req.body?.code));
    }

    /** @route POST /users/me/verify-email/correct { email, password } — only while never verified. */
    async correctUnverifiedEmail(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'L’adresse n’a pas pu être corrigée. Réessayez.',
            id => correctUnverifiedEmail(id, req.body || {}, (e: string) => this.userService.isValidEmailDomain(e)));
    }

    /**
     * Verify OTP provided after registration or login
     * @route POST /api/users/verify-otp
     */
    async verifyOtp(req: Request, res: Response): Promise<void> {
        try {
            const { userId, otpCode } = req.body;
            if (!userId || !otpCode) {
                res.status(400).json({ success: false, message: 'User ID and OTP code are required' });
                return;
            }

            // Use 'otps' type for general login/registration verification
            const result = await this.userService.validateOtp(userId, 'otps', otpCode);
            // Ensure userId is a string before passing
            const userProfile = await this.userService.getUserProfile(userId.toString());

            recordCodeStep(signinContext(req), String(userId), !!(result.isValid && result.newToken));
            // A code asked before the suspension must not open a session (only said once the code matched).
            if (result.isValid && result.newToken && isBanned(await UserModel.findById(userId).select('ban').lean() as any)) {
                res.status(403).json(bannedBody());
                return;
            }
            if (result.isValid && result.newToken) {
                // If valid and a new token was generated, return it
                this.log.info(`OTP verification successful for userId: ${userId}`);
                // Security plan Phase 9: the session (cookies or token), the browser's signing key bound to it.
                const grant = await this.grantSession(req, res, String(userId), result.newToken);
                // Security plan Phase 7: the sign-in date; a dormant account coming back is held before it gets its token.
                await noteSignIn(String(userId), { country: req.header('x-sbc-geo'), deviceId: req.header('x-sbc-device') });
                res.status(200).json({ success: true, message: 'Verification successful', data: { ...grant, user: userProfile } });
                // Security plan Phase 1: a sign-in counts in the day's signals (consenting members only).
                recordLogin(String(userId), req);
                // Phase 11: the first code entered completes a sign-up (matches nothing on later sign-ins).
                markSignupCompleted(String(userId));
            } else {
                // If invalid or no token generated (e.g., wrong otpType used)
                this.log.warn(`OTP verification failed for userId: ${userId}`);
                markSignupWrongCode(String(userId));
                res.status(401).json({ success: false, message: 'Invalid or expired OTP code' });
            }
        } catch (error: any) {
            this.log.error(`Error in verifyOtp for userId: ${req.body?.userId}: ${error.message}`);
            res.status(500).json({ success: false, message: 'Internal server error during OTP verification' });
        }
    }

    /**
     * Get current user profile
     * @route GET /api/users/me
     */
    async getMe(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            // User ID is attached by the authenticate middleware
            if (!req.user || !req.user.userId) {
                // This should technically not happen if middleware is applied correctly
                res.status(401).json({ success: false, message: 'Authentication error: User ID not found in token payload' });
                return;
            }

            const userId = req.user.userId;
            // Suspended member: the database decides here (the auth middleware's Redis flag fails open).
            if (isBanned(await UserModel.findById(userId).select('ban').lean() as any)) {
                res.status(403).json(bannedBody());
                return;
            }
            // Ensure userId is a string before passing
            const userProfile = await this.userService.getUserProfile(userId.toString());

            if (!userProfile) {
                res.status(404).json({ success: false, message: 'User profile not found' });
                return;
            }

            res.status(200).json({ success: true, data: userProfile });
        } catch (error: any) {
            this.log.error(`Error fetching user profile for userId: ${req.user?.userId}: ${error.message}`);
            res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * Logout a user
     * @route POST /api/users/logout
     */
    async logout(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            if (!req.user?.userId) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }
            await this.userService.logoutUser(req.user.userId);
            // Security plan Phase 9: this token's browser key stops working; a cookie session ends.
            const auth = req.header('authorization') || '';
            if (auth.startsWith('Bearer ')) await revokeSessionKey(auth.slice(7));
            await endCookieSession(req, res, (req.user as any)?.sid ?? null);
            res.status(200).json({ success: true, message: 'Logout successful' });
        } catch (error: any) {
            log.error("Error in logout", error);
            res.status(500).json({ success: false, message: 'Logout failed' });
        }
    }

    /**
     * Get user's affiliator
     * @route GET /api/users/affiliator
     */
    async getAffiliator(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }

            const affiliator = await this.userService.getAffiliator(userId);

            if (!affiliator) {
                res.status(404).json({ success: false, message: 'Affiliator not found for this user' });
                return;
            }

            res.status(200).json({ success: true, data: affiliator });
        } catch (error: any) {
            log.error("Error in getAffiliator", error);
            res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * Modify user profile (Protected Route)
     * Allows users to update their own profile information.
     * @route PUT /api/users/me
     */
    async modify(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Unauthorized' });
                return;
            }


            // Extract updatable fields from request body
            const {
                name,
                region,
                country,
                city,
                phoneNumber,
                momoNumber,
                momoOperator,
                whatsappGroupLink,
                avatar,
                sex,
                birthDate,
                language,
                preferenceCategories,
                interests,
                profession,
                shareContactInfo,
                referralCode,
                notificationPreference
            } = req.body;

            // Construct update object with only the fields provided
            const updateData: Record<string, any> = {};
            if (name !== undefined) updateData.name = name;
            if (region !== undefined) updateData.region = region;
            // `country` is read but never saved: members cannot change it (support does).
            void country;
            if (city !== undefined) updateData.city = city;
            if (phoneNumber !== undefined) {
                // --- Phone Number Normalization for Update ---
                // Normalized with the account's own country (the body's country is ignored).
                let countryForNormalization: string | undefined;
                {
                    const currentUser = await this.userService.getUserProfile(userId); // Fetch current profile
                    if (currentUser && currentUser.country) {
                        countryForNormalization = currentUser.country;
                    }
                }

                if (phoneNumber && typeof phoneNumber === 'string' && countryForNormalization) {
                    const normalizedPhone = normalizePhoneNumber(phoneNumber, countryForNormalization);
                    if (normalizedPhone) {
                        updateData.phoneNumber = normalizedPhone;
                        log.info(`Phone number normalized during profile update for user ${userId} to: ${normalizedPhone}`);
                    } else {
                        log.warn(`Phone number normalization failed during profile update for user ${userId}. Raw: ${phoneNumber}, Country: ${countryForNormalization}`);
                        res.status(400).json({ success: false, message: 'Invalid phone number or country code provided for update. Please ensure the phone number matches the selected country.' });
                        return;
                    }
                } else if (phoneNumber && typeof phoneNumber === 'string' && !countryForNormalization) {
                    // Phone provided but couldn't determine country for normalization
                    log.warn(`Phone number update for user ${userId} provided, but country code could not be determined for normalization. Raw: ${phoneNumber}`);
                    res.status(400).json({ success: false, message: 'Country code is required to update the phone number.' });
                    return;
                } else if (phoneNumber) { // phone number present but not a string
                    log.warn(`Invalid phone number format provided for update by user ${userId}: ${phoneNumber}`);
                    res.status(400).json({ success: false, message: 'Invalid phone number format.' });
                    return;
                }
                // If phoneNumber is explicitly set to null or empty string to remove it, that's handled by the service/model.
                // Normalization is only for non-empty string inputs.
                // --- End Phone Number Normalization ---
            } else {
                // If phoneNumber is not in updateData, but was included in destructuring, assign it to keep existing logic flow
                if (req.body.phoneNumber !== undefined) updateData.phoneNumber = req.body.phoneNumber;
            }
            if (momoNumber !== undefined) updateData.momoNumber = momoNumber;
            if (momoOperator !== undefined) updateData.momoOperator = momoOperator;
            if (whatsappGroupLink !== undefined) updateData.whatsappGroupLink = whatsappGroupLink;
            if (avatar !== undefined) updateData.avatar = avatar;
            if (sex !== undefined) {
                if (typeof sex === 'string' && sex.trim() !== '') {
                    updateData.sex = sex.toLowerCase(); // Consider validation against enum
                } else if (sex === '' || (typeof sex === 'string' && sex.trim() === '')) {
                    updateData.sex = undefined; // Handle empty string case
                } else {
                    updateData.sex = sex;
                }
            }
            if (birthDate !== undefined) {
                // Basic validation: Check if it's a valid date string/number
                const parsedDate = new Date(birthDate);
                if (!isNaN(parsedDate.getTime())) {
                    updateData.birthDate = parsedDate;
                } else {
                    log.warn(`Invalid birthDate format provided by user ${userId}: ${birthDate}`);
                    // Optionally return a 400 error here
                    // return res.status(400).json({ success: false, message: 'Invalid birthDate format.' });
                }
            }
            if (language !== undefined) {
                // Basic validation: Ensure it's an array of strings
                if (Array.isArray(language) && language.every(l => typeof l === 'string')) {
                    updateData.language = language;
                } else {
                    log.warn(`Invalid language format provided by user ${userId}: ${language}`);
                    // Optionally return a 400 error here
                }
            }
            if (preferenceCategories !== undefined) updateData.preferenceCategories = preferenceCategories; // Consider validation
            if (interests !== undefined) updateData.interests = interests; // Consider validation
            if (profession !== undefined) updateData.profession = profession; // Consider validation
            if (shareContactInfo !== undefined) updateData.shareContactInfo = shareContactInfo;
            if (referralCode !== undefined) updateData.referralCode = referralCode;
            if (notificationPreference !== undefined) {
                // Validate notification preference
                const validPreferences = ['email', 'whatsapp'];
                if (validPreferences.includes(notificationPreference)) {
                    updateData.notificationPreference = notificationPreference;
                } else {
                    log.warn(`Invalid notificationPreference provided by user ${userId}: ${notificationPreference}`);
                    res.status(400).json({ success: false, message: `Invalid notification preference. Must be one of: ${validPreferences.join(', ')}.` });
                    return;
                }
            }

            // Check if there is anything to update
            if (Object.keys(updateData).length === 0) {
                res.status(400).json({ success: false, message: 'No valid fields provided for update' });
                return;
            }

            log.info(`Updating user profile for userId: ${userId} with data: ${JSON.stringify(updateData)}`);

            // Call the service to perform the update
            const updatedUser = await this.userService.updateUserProfile(userId, updateData);

            if (!updatedUser) {
                // This might happen if the user was deleted between token validation and update
                res.status(404).json({ success: false, message: 'User not found' });
                return;
            }

            // Return the updated profile (excluding sensitive fields)
            res.status(200).json({ success: true, data: updatedUser });

        } catch (error: any) {
            log.error(`Error modifying user profile: ${error.message}`);
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, code: (error as any).code });
                return;
            }
            // Handle specific errors, e.g., duplicate phone number if changed
            if (error.message.includes('duplicate key') && error.message.includes('phoneNumber')) {
                res.status(409).json({ success: false, message: 'Phone number is already in use.' });
            } else {
                res.status(500).json({ success: false, message: 'Failed to update profile' });
            }
        }
    }

    /**
     * Get users referred by the current user, optionally filtered by level and name.
     * @route GET /api/users/get-refered-users
     */
    async getReferredUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }

            // Extract query parameters
            const { level: levelQuery, name: nameFilter, page: pageQuery = '1', limit: limitQuery = '10', type: typeQuery = undefined, subType: subTypeQuery = undefined } = req.query;

            // Validate level and type
            let level = levelQuery ? parseInt(levelQuery as string, 10) : undefined;

            // Validate type parameter and set level accordingly
            if (typeQuery) {
                if (!['direct', 'indirect', 'all'].includes(typeQuery as string)) {
                    res.status(400).json({ success: false, message: 'Invalid type parameter. Must be direct, indirect, or all.' });
                    return;
                }

                // Set level based on type if not explicitly provided
                if (!levelQuery) {
                    if (typeQuery === 'direct') {
                        level = 1;
                    } else if (typeQuery === 'indirect') {
                        // For indirect, we need to handle both level 2 and 3 differently
                        // Don't set a specific level here, handle it in the service call
                        level = undefined;
                    }
                }
            }

            // Validate level if explicitly provided
            if (level !== undefined && (isNaN(level) || ![1, 2, 3].includes(level))) {
                res.status(400).json({ success: false, message: 'Invalid level parameter. Must be 1, 2, or 3.' });
                return;
            }

            // Validate subType parameter
            let subType: string | undefined = undefined;
            if (subTypeQuery) {
                // Use spread operator to correctly combine string literals with enum values
                const validSubTypes: string[] = [...Object.values(SubscriptionType), 'all', 'none', 'upgradable'];
                if (!validSubTypes.includes(subTypeQuery as string)) {
                    res.status(400).json({ success: false, message: `Invalid subType parameter. Must be one of: ${validSubTypes.join(', ')}.` });
                    return;
                }
                subType = subTypeQuery as string;
            }

            // Validate pagination
            const page = parseInt(pageQuery as string, 10) || 1;
            const limit = parseInt(limitQuery as string, 10) || 10;

            // Call the CORRECT service method with filters
            const result = await this.userService.getReferredUsersInfoPaginated(
                userId,
                level,
                nameFilter as string | undefined, // Pass name filter
                page,
                limit,
                subType, // Pass subType
                typeQuery as string | undefined // Pass type parameter for indirect handling
            );
            res.status(200).json({ success: true, data: result });
        } catch (error: any) {
            log.error("Error in getReferredUsers controller", error);
            res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * Get referral statistics
     * @route GET /api/users/get-referals
     */
    async getReferredUsersInfo(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }

            // Get referral statistics for the user
            const referralStats = await this.userService.getReferralStats(userId);

            res.status(200).json({
                success: true,
                data: {
                    ...referralStats,
                },
                message: 'Referral statistics retrieved successfully'
            });
        } catch (error: any) {
            log.error("Error in getReferredUsersInfo", error);
            res.status(500).json({ success: false, message: error.message || 'Internal server error' });
        }
    }

    /**
     * Get user products
     * @route GET /api/users/get-products
     */
    async getUserProducts(req: AuthenticatedRequest, res: Response): Promise<void> {
        // Should likely call ProductService
        res.status(501).json({ success: false, message: 'Get User Products: Not Implemented Yet (requires Product Service)' });
    }

    /**
     * Get specific user product
     * @route GET /api/users/get-product
     */
    async getUserProduct(req: AuthenticatedRequest, res: Response): Promise<void> {
        // Should likely call ProductService
        res.status(501).json({ success: false, message: 'Get User Product: Not Implemented Yet (requires Product Service)' });
    }

    /**
     * Get user information by affiliation code
     * @route GET /api/users/get-affiliation
     */
    async getAffiliation(req: Request, res: Response): Promise<void> {
        try {
            const { referralCode } = req.query;

            if (!referralCode || typeof referralCode !== 'string') {
                res.status(400).json({ success: false, message: 'Valid referral code is required' });
                return;
            }

            const user = await this.userService.getUserByReferralCode(referralCode);

            if (!user) {
                res.status(404).json({ success: false, message: 'No user found with this referral code' });
                return;
            }

            // Return only the necessary information
            res.status(200).json({
                success: true,
                data: {
                    name: user.name,
                    email: user.email
                }
            });
        } catch (error: any) {
            log.error(`Error getting affiliation information: ${error.message}`);
            res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * Export filtered contacts as VCF (blazingly fast using cached file)
     * Access controlled by subscription type.
     * @route GET /api/contacts/export
     */
    async exportContacts(req: AuthenticatedRequest, res: Response): Promise<void> {
        this.log.info('Request received for exporting contacts (cached VCF)');
        // Ensure email is available in the authenticated request for sending emails
        if (!req.user || !req.user.userId || !req.user.email) {
            this.log.warn('Export contacts failed: Missing user ID or email in authenticated request');
            res.status(401).json({ success: false, message: 'Authentication error' });
            return;
        }
        const userId = req.user.userId;
        const userEmail = req.user.email; // Get user's email from authenticated request

        try {
            // --- Subscription Check ---
            const activeSubTypes = await this.subscriptionService.getActiveSubscriptionTypes(userId);
            if (!activeSubTypes || activeSubTypes.length === 0) {
                this.log.warn(`User ${userId} attempted contact export without active subscription.`);
                res.status(403).json({ success: false, message: 'Active subscription required to export contacts.' });
                return;
            }
            const hasCible = activeSubTypes.includes(SubscriptionType.CIBLE);
            const hasClassique = activeSubTypes.includes(SubscriptionType.CLASSIQUE);
            // --- End Subscription Check ---

            // Import VCF cache service
            const { vcfCacheService } = await import('../../services/vcf-cache.service');

            // --- Check for query parameters (filters) ---
            const hasFilters = Object.keys(req.query).length > 0;

            if (hasFilters) {
                // If user provided filters, fall back to the old dynamic generation method
                this.log.info(`User ${userId} requested filtered export, using dynamic generation`);
                return this.exportContactsWithFilters(req, res);
            }

            // --- Use Cached VCF File for unfiltered exports ---
            this.log.info(`User ${userId} requested unfiltered export, using cached VCF file`);

            try {
                // Ensure we have a fresh VCF file (regenerate if older than 60 minutes)
                await vcfCacheService.ensureFreshVCFFile(60);

                // Get the cached VCF content
                const vcfContent = await vcfCacheService.getVCFContent();

                if (!vcfContent || vcfContent.trim().length === 0) {
                    this.log.warn('Cached VCF file is empty, falling back to dynamic generation');
                    return this.exportContactsWithFilters(req, res);
                }

                // Get file stats for logging
                const stats = await vcfCacheService.getFileStats();
                this.log.info(`Serving cached VCF file to user ${userId}. Contacts: ${stats.contactCount}, Size: ${stats.size} bytes`);

                // ASYNC: Send the VCF file as an email attachment in the background
                // This call is not awaited so it doesn't block the HTTP response for the download.
                // Any errors here are logged but do not prevent the file from being downloaded.
                this.userService.sendContactsVcfEmail(userId, userEmail, vcfContent, 'SBC_all_contacts.vcf')
                    .catch(emailError => log.error(`Background VCF email send failed for user ${userId}:`, emailError));
                // // ASYNC: Send the VCF file as a WhatsApp attachment, fallback to email
                // this.userService.sendContactsVcfWhatsappOrEmail(userId, userEmail, vcfContent, 'SBC_all_contacts.vcf')
                //     .catch(emailError => log.error(`Background VCF WhatsApp/email send failed for user ${userId}:`, emailError));


                // Set headers for VCF download (original behavior)
                res.setHeader('Content-Type', 'text/vcard');
                res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
                res.setHeader('Content-Length', Buffer.byteLength(vcfContent, 'utf8'));
                res.status(200).send(vcfContent);
                return;

            } catch (cacheError: any) {
                this.log.error(`Error using cached VCF file for user ${userId}:`, cacheError);
                this.log.info('Falling back to dynamic generation');
                return this.exportContactsWithFilters(req, res);
            }

        } catch (error: any) {
            this.log.error(`Error in exportContacts for user ${userId}:`, error);
            res.status(500).json({ success: false, message: 'Failed to export contacts.' });
        }
    }

    /**
     * Export contacts with filters (optimized with popular filter cache)
     * Used as fallback when filters are applied or cached file is unavailable
     */
    private async exportContactsWithFilters(req: AuthenticatedRequest, res: Response): Promise<void> {
        // Ensure email is available in the authenticated request
        const userId = req.user!.userId;
        const userEmail = req.user!.email;

        try {
            // Get subscription types (already validated in main method)
            const activeSubTypes = await this.subscriptionService.getActiveSubscriptionTypes(userId);
            const hasCible = activeSubTypes.includes(SubscriptionType.CIBLE);
            const hasClassique = activeSubTypes.includes(SubscriptionType.CLASSIQUE);

            // Extract and format filters (same logic as search)
            const extractedFilters: ContactSearchFilters = this.extractContactFilters(req.query);

            // Try to get cached result for popular filter combinations
            const { popularFiltersCacheService } = await import('../../services/popular-filters-cache.service');
            const cachedResult = await popularFiltersCacheService.getCachedResult(extractedFilters);

            if (cachedResult) {
                this.log.info(`Serving cached filter result to user ${userId}. Filter: ${JSON.stringify(extractedFilters)}`);

                // ASYNC: Send the VCF file as an email attachment in the background
                // This call is not awaited so it doesn't block the HTTP response for the download.
                // Any errors here are logged but do not prevent the file from being downloaded.
                this.userService.sendContactsVcfEmail(userId, userEmail, cachedResult, `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
                    .catch(emailError => log.error(`Background VCF email send failed for user ${userId}:`, emailError));

                // ASYNC: Send the VCF file as a WhatsApp attachment, fallback to email
                // this.userService.sendContactsVcfWhatsappOrEmail(userId, userEmail, cachedResult, `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
                //     .catch(emailError => log.error(`Background VCF WhatsApp/email send failed for user ${userId}:`, emailError));

                // Set headers for VCF download (original behavior)
                res.setHeader('Content-Type', 'text/vcard');
                res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
                res.setHeader('Content-Length', Buffer.byteLength(cachedResult, 'utf8'));
                res.status(200).send(cachedResult);
                return;
            }

            // --- Filter Validation ---
            const queryFilters = req.query;
            const allowedFilters: (keyof ContactSearchFilters)[] = ['country']; // Base allowed for CLASSIQUE
            let useAdvancedFilters = false;

            if (hasCible) {
                // CIBLE allows all filters
                useAdvancedFilters = true;
                // No need to restrict filters here
            } else if (hasClassique) {
                // CLASSIQUE only allows 'country'
                for (const key in queryFilters) {
                    if (Object.prototype.hasOwnProperty.call(queryFilters, key)) {
                        // Allow same keys as search endpoint for CLASSIQUE users
                        const allowedKeys = ['country', 'page', 'limit', 'sortBy', 'sortOrder', 'startDate', 'endDate', 'name', 'search'];
                        if (!allowedKeys.includes(key)) {
                            this.log.warn(`User ${userId} (CLASSIQUE) attempted export with disallowed filter: ${key}`);
                            res.status(403).json({ success: false, message: `Your current plan only allows filtering by country. Filter '${key}' is not permitted.` });
                            return;
                        }
                    }
                }
            } else {
                // Should have been caught by the initial check, but defensive programming
                res.status(403).json({ success: false, message: 'Active subscription required.' });
                return;
            }
            // --- End Filter Validation ---


            console.log('Filter: ', extractedFilters)
            // Add the requirement that contacts must have an active subscription
            const finalFilters: ContactSearchFilters = {
                ...extractedFilters
            };

            this.log.info(`Exporting contacts for user ${userId} with filters: ${JSON.stringify(finalFilters)}`);

            const allContacts: Partial<IUser>[] = [];
            await this.userService.findAllUsersByCriteriaInBatches(
                finalFilters,
                true, // Pass the flag here for active subscriptions
                500,  // Example batch size, can be configured
                async (batch) => {
                    allContacts.push(...batch);
                }
            );

            this.log.info(`Found ${allContacts.length} contacts to export for user ${userId}`);

            if (allContacts.length === 0) {
                // ASYNC: Send an email even if no contacts were found, indicating an empty file.
                this.userService.sendContactsVcfEmail(userId, userEmail, '', `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
                    .catch(emailError => log.error(`Background VCF email send failed for user ${userId} (empty result):`, emailError));
                // this.userService.sendContactsVcfWhatsappOrEmail(userId, userEmail, '', `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
                //     .catch(emailError => log.error(`Background VCF WhatsApp/email send failed for user ${userId} (empty result):`, emailError));

                res.setHeader('Content-Type', 'text/vcard');
                res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
                res.status(200).send('');
                return;
            }

            // Generate VCF string
            let vcfString = '';
            const filtersApplied = req.query;

            for (const userContact of allContacts) {
                // Cast the contact to IUser here to access properties safely
                const contact = userContact as IUser;

                const vCardLines = [
                    'BEGIN:VCARD',
                    'VERSION:3.0',
                    // FN and N: Use contact name, append " SBC"
                    `FN;CHARSET=UTF-8:${contact.name || 'Unknown'} SBC`,
                    `N;CHARSET=UTF-8:;${contact.name || 'Unknown'} SBC;;;`,
                    // UID: Use contact ID
                    `UID;CHARSET=UTF-8:${contact._id?.toString() || ''}`,
                    // TEL: Use phone number (add prefix if needed, assumes it's stored with prefix)
                    `TEL;TYPE=CELL:${contact.phoneNumber || ''}`,
                    // REV: Use createdAt timestamp in ISO format
                    `REV:${contact.createdAt ? new Date(contact.createdAt).toISOString() : new Date().toISOString()}`
                ];

                // --- Conditional Fields ---
                // Always add Country if available
                if (contact.country) {
                    vCardLines.push(`X-COUNTRY:${contact.country}`);
                }

                // Add Region if filtered and available
                if (filtersApplied.region && contact.region) {
                    vCardLines.push(`X-REGION:${contact.region}`);
                }

                // Add City if filtered
                if (filtersApplied.city && (contact.city || contact.ipCity)) {
                    vCardLines.push(`X-CITY:${contact.city || contact.ipCity}`);
                }

                // Add Gender if filtered
                if (filtersApplied.sex && contact.sex) {
                    let genderVcf = 'O'; // Other/Unknown
                    if (contact.sex === 'male') genderVcf = 'M';
                    if (contact.sex === 'female') genderVcf = 'F';
                    vCardLines.push(`GENDER:${genderVcf}`);
                }

                // Add Birthday if age was filtered
                if ((filtersApplied.minAge || filtersApplied.maxAge) && contact.birthDate) {
                    try {
                        const bday = new Date(contact.birthDate);
                        // Format as YYYY-MM-DD
                        const formattedBday = bday.toISOString().split('T')[0];
                        vCardLines.push(`BDAY:${formattedBday}`);
                    } catch (e) { /* Ignore invalid date */ }
                }

                // Add Language if filtered
                if (filtersApplied.language && contact.language) {
                    // Assuming language is stored as a string, potentially needs mapping to standard codes if not
                    vCardLines.push(`LANG:${contact.language}`);
                }

                // Add Profession/Title if filtered
                if (filtersApplied.profession && contact.profession) {
                    vCardLines.push(`TITLE:${contact.profession}`);
                }

                // Add Interests/Categories if filtered
                if (filtersApplied.interests && Array.isArray(contact.interests) && contact.interests.length > 0) {
                    vCardLines.push(`CATEGORIES:${contact.interests.join(',')}`);
                }
                // --- End Conditional Fields ---

                vCardLines.push('END:VCARD');
                vcfString += vCardLines.join('\r\n') + '\r\n'; // Use CRLF line endings for VCF
            }

            // Cache the result for popular filter combinations
            try {
                await popularFiltersCacheService.cacheResult(extractedFilters, vcfString, allContacts.length);
            } catch (cacheError: any) {
                this.log.warn('Failed to cache filter result:', cacheError);
            }

            // ASYNC: Send the VCF file as an email attachment in the background
            // This call is not awaited so it doesn't block the HTTP response for the download.
            // Any errors here are logged but do not prevent the file from being downloaded.
            this.userService.sendContactsVcfEmail(userId, userEmail, vcfString, `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
                .catch(emailError => log.error(`Background VCF email send failed for user ${userId}:`, emailError));

            // ASYNC: Send the VCF file as a WhatsApp attachment, fallback to email
            // this.userService.sendContactsVcfWhatsappOrEmail(userId, userEmail, vcfString, `SBC_filtered_contacts_${new Date().toISOString().slice(0, 10)}.vcf`)
            //     .catch(emailError => log.error(`Background VCF WhatsApp/email send failed for user ${userId}:`, emailError));

            // Set headers for VCF download (original behavior)
            res.setHeader('Content-Type', 'text/vcard');
            res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
            res.setHeader('Content-Length', Buffer.byteLength(vcfString, 'utf8'));
            res.status(200).send(vcfString);

        } catch (error: any) {
            this.log.error(`Error exporting contacts for user ${userId}:`, error);
            res.status(500).json({ success: false, message: 'Failed to export contacts.' });
        }
    }

    /**
     * Get referrer IDs for commission calculation based on user ID and date range.
     * @route GET /api/users/:userId/referrers
     */
    async getReferrerIdsForCommission(req: Request, res: Response): Promise<void> {
        const { userId } = req.params;
        if (!isValidObjectId(userId)) {
            res.status(400).json({ success: false, message: 'Invalid userId format' });
            return;
        }

        try {
            const referrers = await this.userService.getReferrerIds(userId);
            res.status(200).json({ success: true, data: referrers });
        } catch (error) {
            log.error(`Error getting referrer IDs for user ${userId}:`, error);
            res.status(500).json({ success: false, message: 'Failed to get referrer IDs' });
        }
    }

    /**
     * Check if two users have a direct (level 1) referral relationship.
     * @route POST /api/users/internal/check-direct-referral
     */
    async checkDirectReferralRelationship(req: Request, res: Response): Promise<void> {
        const { user1Id, user2Id } = req.body;

        if (!user1Id || !user2Id) {
            res.status(400).json({ success: false, message: 'Both user1Id and user2Id are required' });
            return;
        }

        if (!isValidObjectId(user1Id) || !isValidObjectId(user2Id)) {
            res.status(400).json({ success: false, message: 'Invalid userId format' });
            return;
        }

        try {
            const hasDirectReferral = await this.userService.checkDirectReferralRelationship(user1Id, user2Id);
            res.status(200).json({ success: true, data: { hasDirectReferral } });
        } catch (error) {
            log.error(`Error checking direct referral relationship between ${user1Id} and ${user2Id}:`, error);
            res.status(500).json({ success: false, message: 'Failed to check referral relationship' });
        }
    }

    /**
     * Handles internal request to find users based on criteria.
     * POST /internal/users/find-by-criteria
     */
    async findUsersByCriteria(req: Request, res: Response, next: NextFunction): Promise<void> {
        const criteria: ITargetCriteria = req.body;
        const callingService = req.header('X-Service-Name') || 'Unknown Service';

        // Basic validation (could be more robust)
        if (!criteria || typeof criteria !== 'object' || Object.keys(criteria).length === 0) {
            log.warn('Received invalid criteria payload for user search.', { criteria });
            res.status(400).json({ success: false, message: 'Invalid or empty criteria provided.' });
            return;
        }

        log.info(`Received request from ${callingService} to find users by criteria.`);
        log.debug('Criteria:', criteria);

        try {
            // Limit results internally to prevent excessively large responses
            const MAX_RESULTS = 10000; // Example limit, adjust as needed
            const userIds = await this.userService.findUserIdsByCriteria(criteria, MAX_RESULTS);

            log.info(`Found ${userIds.length} user IDs matching criteria for ${callingService}.`);
            res.status(200).json({
                success: true,
                message: 'User IDs retrieved successfully.',
                data: {
                    userIds: userIds, // Return only the IDs
                },
            });
        } catch (error: any) {
            log.error(`Error finding users by criteria for ${callingService}:`, error);
            // Use generic error handler since AppError is not available
            next(error);
        }
    }

    /**
     * Search for contact users with filtering.
     * Access controlled by subscription type.
     * @route GET /api/contacts/search
     */
    async searchContactUsers(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        this.log.info('Request received for searching contacts');
        if (!req.user || !req.user.userId) {
            this.log.warn('Contact search failed: Missing user ID in authenticated request');
            res.status(401).json({ success: false, message: 'Authentication error' });
            return;
        }
        const userId = req.user.userId;

        try {
            // --- Subscription Check ---
            const activeSubTypes = await this.subscriptionService.getActiveSubscriptionTypes(userId);
            if (!activeSubTypes || activeSubTypes.length === 0) {
                this.log.warn(`User ${userId} attempted contact search without active subscription.`);
                res.status(403).json({ success: false, message: 'Active subscription required to search contacts.' });
                return;
            }
            const hasCible = activeSubTypes.includes(SubscriptionType.CIBLE);
            const hasClassique = activeSubTypes.includes(SubscriptionType.CLASSIQUE);
            // --- End Subscription Check ---

            // --- Filter Validation ---
            const queryFilters = req.query;
            const allowedFilters = ['country', 'page', 'limit', 'startDate', 'endDate', 'name', 'search']; // Base allowed for CLASSIQUE + pagination
            let useAdvancedFilters = false;

            if (hasCible) {
                // CIBLE allows all filters
                useAdvancedFilters = true;
                // No specific filter restriction needed here, service layer will handle validation of values
            } else if (hasClassique) {
                // CLASSIQUE only allows 'country' + pagination
                for (const key in queryFilters) {
                    if (Object.prototype.hasOwnProperty.call(queryFilters, key)) {
                        if (!allowedFilters.includes(key as keyof ContactSearchFilters)) {
                            this.log.warn(`User ${userId} (CLASSIQUE) attempted search with disallowed filter: ${key}`);
                            res.status(403).json({ success: false, message: `Your current plan only allows filtering by country. Filter '${key}' is not permitted.` });
                            return;
                        }
                    }
                }
            } else {
                // Should have been caught by the initial check
                res.status(403).json({ success: false, message: 'Active subscription required.' });
                return;
            }
            // --- End Filter Validation ---

            // Extract pagination and filters
            const { page = 1, limit = 10 } = req.query;
            const pagination: PaginationOptions = {
                page: parseInt(page as string, 10) || 1,
                limit: parseInt(limit as string, 10) || 10,
            };
            const filters: ContactSearchFilters = this.extractContactFilters(queryFilters);

            // Add the requirement that contacts must have an active subscription
            const finalFilters: ContactSearchFilters = {
                ...filters,
                requireActiveSubscription: true // Add flag for service layer
            };

            this.log.debug(`Searching contacts for user ${userId} with filters: ${JSON.stringify(finalFilters)}, pagination: ${JSON.stringify(pagination)}`);

            // Call service to find users based on criteria
            const result = await this.userService.findUsersByCriteria(finalFilters, pagination);

            res.status(200).json({
                success: true,
                data: result.users,
                pagination: {
                    page: result.page,
                    limit: result.limit,
                    totalCount: result.totalCount,
                    totalPages: result.totalPages,
                },
            });

        } catch (error: any) {
            this.log.error(`Error searching contact users for user ${userId}:`, error);
            next(error); // Pass to global error handler
        }
    }

    /**
     * Helper to extract and structure filters from query parameters.
     */
    private extractContactFilters(query: any): ContactSearchFilters {
        const filters: ContactSearchFilters = {};
        if (query.country) filters.country = query.country as string;
        if (query.region) filters.region = query.region as string;
        if (query.city) filters.city = query.city as string;
        if (query.minAge) filters.minAge = parseInt(query.minAge as string, 10);
        if (query.maxAge) filters.maxAge = parseInt(query.maxAge as string, 10);
        if (query.sex && Object.values(UserSex).includes(query.sex.toLowerCase() as UserSex)) filters.sex = query.sex.toLowerCase() as UserSex;
        if (query.language) filters.language = query.language as string;
        if (query.profession) filters.profession = query.profession as string;
        // Handle interests which can be a single value or an array
        if (query.interests) {
            filters.interests = Array.isArray(query.interests) ? query.interests : [query.interests];
        }
        if (query.name) filters.name = query.name as string;
        if (query.search) filters.name = query.search as string;

        // Add date filters
        if (query.startDate) { // Accept startDate
            const startDate = new Date(query.startDate as string);
            if (!isNaN(startDate.getTime())) {
                filters.registrationDateStart = startDate;
            } else {
                this.log.warn(`Invalid startDate format provided: ${query.startDate}`);
                // Optionally throw an error or handle as a bad request
            }
        } else if (query.registrationDateStart) { // Keep existing logic as fallback
            const startDate = new Date(query.registrationDateStart as string);
            if (!isNaN(startDate.getTime())) {
                filters.registrationDateStart = startDate;
            } else {
                this.log.warn(`Invalid registrationDateStart format provided: ${query.registrationDateStart}`);
            }
        }

        if (query.endDate) { // Accept endDate
            const endDate = new Date(query.endDate as string);
            if (!isNaN(endDate.getTime())) {
                // To make the endDate inclusive of the whole day
                endDate.setHours(23, 59, 59, 999);
                filters.registrationDateEnd = endDate;
            } else {
                this.log.warn(`Invalid endDate format provided: ${query.endDate}`);
                // Optionally throw an error or handle as a bad request
            }
        } else if (query.registrationDateEnd) { // Keep existing logic as fallback
            const endDate = new Date(query.registrationDateEnd as string);
            if (!isNaN(endDate.getTime())) {
                endDate.setHours(23, 59, 59, 999);
                filters.registrationDateEnd = endDate;
            }
            else {
                this.log.warn(`Invalid registrationDateEnd format provided: ${query.registrationDateEnd}`);
            }
        }

        // Add simple validation/sanitization if needed (e.g., check NaN for ages)
        if (isNaN(filters.minAge as number)) delete filters.minAge;
        if (isNaN(filters.maxAge as number)) delete filters.maxAge;

        return filters;
    }

    /**
     * Get details for multiple users by their IDs
     * @route POST /api/users/internal/batch-details
     */
    async getUsersDetailsByIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds } = req.body;

            if (!Array.isArray(userIds) || userIds.length === 0) {
                res.status(400).json({
                    success: false,
                    message: 'An array of user IDs must be provided in the request body.',
                });
                return;
            }

            // Validate each ID - optional but good practice
            const invalidIds = userIds.filter(id => !isValidObjectId(id));
            if (invalidIds.length > 0) {
                res.status(400).json({
                    success: false,
                    message: `Invalid user IDs found: ${invalidIds.join(', ')}`,
                });
                return;
            }

            // Convert valid string IDs to ObjectIds if needed by the service (service handles this now)
            const usersDetails = await this.userService.getUsersByIds(userIds);

            res.status(200).json({
                success: true,
                data: usersDetails,
            });
        } catch (error: any) {
            this.log.error(`Error getting user details by IDs: ${error.message}`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to retrieve user details.',
            });
        }
    }

    /**
     * [Internal] Get the SBC Event ticket-holder projection for one or more users.
     * @route POST /api/users/internal/event-details
     * Body: { userIds: string[] }
     */
    async getEventDetailsByIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds } = req.body;

            if (!Array.isArray(userIds) || userIds.length === 0) {
                res.status(400).json({ success: false, message: 'An array of user IDs must be provided.' });
                return;
            }

            const invalidIds = userIds.filter(id => !isValidObjectId(id));
            if (invalidIds.length > 0) {
                res.status(400).json({ success: false, message: `Invalid user IDs found: ${invalidIds.join(', ')}` });
                return;
            }

            const details = await this.userService.getEventDetailsByIds(userIds);
            res.status(200).json({ success: true, data: details });
        } catch (error: any) {
            this.log.error(`Error getting event user details by IDs: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to retrieve event user details.' });
        }
    }

    /**
     * [Internal] Relance subset (with country) for one or more users.
     * @route POST /api/users/internal/relance-details
     * Body: { userIds: string[] }
     */
    async filterForAnnouncement(req: Request, res: Response): Promise<void> {
        try {
            const { userIds, filter } = req.body ?? {};
            if (!Array.isArray(userIds) || typeof filter !== 'object' || filter === null) {
                res.status(400).json({ success: false, message: 'userIds (array) and filter (object) are required.' });
                return;
            }
            const matched = await this.userService.filterForAnnouncement(userIds.slice(0, 200000), filter);
            res.status(200).json({ success: true, data: { userIds: matched } });
        } catch (error: any) {
            this.log.error(`Error filtering users for an announcement: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to filter users.' });
        }
    }

    async getRelanceDetailsByIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds } = req.body;
            if (!Array.isArray(userIds) || userIds.length === 0 || userIds.some(id => !isValidObjectId(id))) {
                res.status(400).json({ success: false, message: 'A non-empty array of valid user IDs must be provided.' });
                return;
            }
            const details = await this.userService.getRelanceDetailsByIds(userIds);
            res.status(200).json({ success: true, data: details });
        } catch (error: any) {
            this.log.error(`Error getting relance user details by IDs: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to retrieve relance user details.' });
        }
    }

    /**
     * [Internal] Get the SBCLOVE demographic subset for one or more users.
     * @route POST /api/users/internal/sbclove-details
     * Body: { userIds: string[] }
     */
    async getSbcloveDetailsByIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds } = req.body;

            if (!Array.isArray(userIds) || userIds.length === 0) {
                res.status(400).json({
                    success: false,
                    message: 'An array of user IDs must be provided in the request body.',
                });
                return;
            }

            const invalidIds = userIds.filter(id => !isValidObjectId(id));
            if (invalidIds.length > 0) {
                res.status(400).json({
                    success: false,
                    message: `Invalid user IDs found: ${invalidIds.join(', ')}`,
                });
                return;
            }

            const details = await this.userService.getSbcloveDetailsByIds(userIds);
            res.status(200).json({ success: true, data: details });
        } catch (error: any) {
            this.log.error(`Error getting SBCLOVE user details by IDs: ${error.message}`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to retrieve SBCLOVE user details.',
            });
        }
    }

    /**
     * SBC Event: resolve an invited team member / juror from an email or phone.
     * Returns only what the inviter needs to recognise the person — a masked
     * contact, never the full email or number.
     * @route POST /api/users/internal/event-member-lookup  { contact: string }
     */
    async lookupEventMember(req: Request, res: Response): Promise<void> {
        try {
            const contact = typeof req.body?.contact === 'string' ? req.body.contact.trim().slice(0, 200) : '';
            if (!contact) {
                res.status(400).json({ success: false, message: '`contact` is required.' });
                return;
            }
            const matches = await this.userService.findEventMemberByContact(contact);
            if (matches.length !== 1) {
                res.status(200).json({ success: true, data: { found: false, ambiguous: matches.length > 1 } });
                return;
            }
            const u: any = matches[0];
            const mask = (s?: string) => (s ? (s.includes('@') ? s.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : `•••${s.slice(-3)}`) : undefined);
            res.status(200).json({
                success: true,
                data: { found: true, userId: String(u._id), name: u.name, avatar: u.avatar, contactHint: contact.includes('@') ? mask(u.email) : mask(u.phoneNumber) },
            });
        } catch (error: any) {
            this.log.error(`Error looking up event member: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to look up member.' });
        }
    }

    /**
     * SBCLOVE admin search over its own members.
     * @route POST /api/users/internal/sbclove-search  { userIds: string[], q: string }
     */
    async searchSbcloveMemberIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds, q } = req.body;
            const term = typeof q === 'string' ? q.trim().slice(0, 100) : '';
            if (!Array.isArray(userIds) || !term) {
                res.status(400).json({ success: false, message: '`userIds` (array) and `q` (string) are required.' });
                return;
            }
            if (userIds.some(id => !isValidObjectId(id))) {
                res.status(400).json({ success: false, message: 'Invalid user IDs in `userIds`.' });
                return;
            }
            const ids = userIds.length ? await this.userService.searchSbcloveMemberIds(userIds, term) : [];
            res.status(200).json({ success: true, data: { userIds: ids } });
        } catch (error: any) {
            this.log.error(`Error searching SBCLOVE members: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to search SBCLOVE members.' });
        }
    }

    /**
     * Targeting projection for advertising-service.
     * @route POST /api/users/internal/advertising-details
     */
    async getAdvertisingDetailsByIds(req: Request, res: Response): Promise<void> {
        try {
            const { userIds } = req.body;

            if (!Array.isArray(userIds) || userIds.length === 0) {
                res.status(400).json({
                    success: false,
                    message: 'An array of user IDs must be provided in the request body.',
                });
                return;
            }

            const invalidIds = userIds.filter(id => !isValidObjectId(id));
            if (invalidIds.length > 0) {
                res.status(400).json({
                    success: false,
                    message: `Invalid user IDs found: ${invalidIds.join(', ')}`,
                });
                return;
            }

            const details = await this.userService.getAdvertisingDetailsByIds(userIds);
            res.status(200).json({ success: true, data: details });
        } catch (error: any) {
            this.log.error(`Error getting advertising user details by IDs: ${error.message}`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to retrieve advertising user details.',
            });
        }
    }

    /**
     * [Internal] Get user IDs filtered by country code.
     * @route GET /api/users/internal/ids-by-country?country=CM
     */
    async getUserIdsByCountry(req: Request, res: Response): Promise<void> {
        try {
            const { country } = req.query;

            if (!country || typeof country !== 'string' || !/^[A-Za-z]{2}$/.test(country.trim())) {
                res.status(400).json({ success: false, message: 'Code pays ISO-2 requis (ex. CM).' });
                return;
            }

            // Any case; legacy names ("Cameroun", "Congo-Brazzaville") are matched too.
            const users = await this.userService.getUserIdsByCountry(country.trim().toUpperCase());
            res.status(200).json({ success: true, data: users });
        } catch (error: any) {
            this.log.error(`Error getting user IDs by country: ${error.message}`, error);
            res.status(500).json({ success: false, message: 'Failed to retrieve user IDs.' });
        }
    }

    /**
     * [Internal] Find user IDs matching a search term (name, email, phone).
     * @route GET /api/users/internal/search-ids?q=<searchTerm>
     */
    async findUserIdsBySearchTerm(req: Request, res: Response, next: NextFunction): Promise<void> {
        const searchTerm = req.query.q as string | undefined;

        if (!searchTerm || searchTerm.trim() === '') {
            res.status(400).json({ success: false, message: 'Search query parameter \'q\' is required.' });
            return;
        }

        this.log.info(`Internal request to find user IDs matching search term: "${searchTerm}"`);
        try {
            const userIds = await this.userService.findUserIdsBySearchTerm(searchTerm.trim());
            res.status(200).json({ success: true, data: { userIds } });
        } catch (error) {
            this.log.error(`Error finding user IDs by search term '${searchTerm}':`, error);
            // Pass to generic error handler
            next(error);
        }
    }

    /**
     * Upload/Update User Avatar
     * @route PUT /api/users/me/avatar
     */
    public uploadAvatar = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        log.info(`Request to upload avatar for user ${req.user?.userId}`);
        try {
            if (!req.file) {
                throw new AppError('No avatar file uploaded.', 400);
            }
            if (!req.user?.userId) {
                throw new AppError('User ID not found in authenticated request.', 401);
            }

            const file = req.file;
            const userId = req.user.userId;

            // Call the service method to handle upload and update
            const updatedUser = await this.userService.updateAvatar(
                userId,
                file.buffer,
                file.mimetype,
                file.originalname
            );

            res.status(200).json({
                success: true,
                message: 'Avatar updated successfully',
                data: { avatar: updatedUser.avatar } // Return new avatar URL
            });
        } catch (error) {
            log.error(`Error uploading avatar for user ${req.user?.userId}:`, error);
            next(error); // Pass error to global error handler
        }
    }

    /**
     * Proxy route to get user avatar
     * @route GET /api/users/avatar/:fileId
     */
    public getAvatar = async (req: Request, res: Response, next: NextFunction) => {
        const { fileId } = req.params;
        log.info(`Request to proxy avatar with fileId: ${fileId}`);
        try {
            if (!fileId) {
                throw new AppError('File ID is required', 400);
            }
            // Get the stream from settings service via user service
            const { stream, contentType } = await this.userService.getAvatarStream(fileId);

            // Set content type header
            if (contentType) {
                res.setHeader('Content-Type', contentType);
            }
            // Set caching headers (optional but recommended)
            res.setHeader('Cache-Control', 'public, max-age=86400'); // Cache for 1 day

            // Pipe the stream to the response
            stream.pipe(res);

            // Handle stream errors
            stream.on('error', (err) => {
                log.error(`Error streaming avatar ${fileId}:`, err);
                // Avoid sending headers again if already sent
                if (!res.headersSent) {
                    next(new AppError('Failed to stream avatar file', 500));
                }
            });

        } catch (error) {
            log.error(`Error proxying avatar ${fileId}:`, error);
            next(error);
        }
    }

    /**
     * Get public user profile by ID
     * @route GET /api/users/:userId
     * @access Authenticated Users
     */
    async viewUserProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { userId } = req.params;

            if (!userId || !isValidObjectId(userId)) {
                res.status(400).json({ success: false, message: 'Valid User ID parameter is required' });
                return;
            }

            const profile = await this.userService.getPublicUserProfile(userId);

            if (!profile) {
                // Could be not found, deleted, blocked, or sharing disabled
                res.status(404).json({ success: false, message: 'User profile not found or not accessible' });
                return;
            }

            res.status(200).json({ success: true, data: profile });
        } catch (error: any) {
            log.error(`Error viewing user profile: ${error.message}`);
            next(error); // Pass to central error handler
        }
    }

    /**
     * Resend OTP code using user's preferred notification method
     * @route POST /api/users/resend-otp
     */
    async resendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { identifier, email, purpose, channel } = req.body;

            // Support both new 'identifier' field and legacy 'email' field
            const userIdentifier = identifier || email;

            // Basic validation
            if (!userIdentifier || typeof userIdentifier !== 'string') {
                res.status(400).json({ success: false, message: 'Valid email address or phone number is required.' });
                return;
            }

            // Optional: Validate purpose against a known list
            const validPurposes = ['login', 'register', 'forgotPassword', 'changeEmail'];
            if (!purpose || typeof purpose !== 'string' || !validPurposes.includes(purpose)) {
                res.status(400).json({ success: false, message: `Valid purpose is required (${validPurposes.join(', ')}).` });
                return;
            }

            // Validate channel override if provided
            const validChannels = ['email', 'whatsapp'];
            if (channel && (!validChannels.includes(channel))) {
                res.status(400).json({ success: false, message: `Valid channel is required (${validChannels.join(', ')}) or omit to use user preference.` });
                return;
            }

            // Call the service method with optional channel override
            await this.userService.resendOtp(userIdentifier, purpose, channel);

            // Send a generic success response to prevent leaking information about account existence
            const channelMessage = channel ? ` via ${channel}` : ' using your preferred notification method';
            res.status(200).json({
                success: true,
                message: `If an account with this identifier exists, an OTP has been sent${channelMessage}.`
            });

        } catch (error: any) {
            if (error instanceof OtpThrottledError) {
                sendOtpThrottled(res, error);
                return;
            }
            // Catch potential unexpected errors from the service layer
            this.log.error(`Unexpected error during OTP resend for identifier ${req.body?.identifier || req.body?.email}:`, error);
            // Still send a generic message, but log the internal error
            res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
        }
    }

    /**
     * Request OTP for password reset using user's preferred notification method
     * With fallback from WhatsApp to email if WhatsApp fails
     * @route POST /api/users/request-password-reset
     */
    async requestPasswordResetOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { identifier, email, channel } = req.body;

            // Support both new 'identifier' field and legacy 'email' field
            const userIdentifier = identifier || email;

            if (!userIdentifier) {
                throw new AppError('Email address or phone number is required for password reset OTP.', 400);
            }

            // Validate channel override if provided
            const validChannels = ['email', 'whatsapp'];
            if (channel && (!validChannels.includes(channel))) {
                throw new AppError(`Valid channel is required (${validChannels.join(', ')}) or omit to use user preference.`, 400);
            }

            await this.userService.requestPasswordResetOtp(userIdentifier, channel);

            // Update message to inform about potential fallback
            let channelMessage;
            if (channel === 'whatsapp') {
                channelMessage = ' via WhatsApp (with email fallback if WhatsApp is unavailable)';
            } else if (channel === 'email') {
                channelMessage = ' via email';
            } else {
                channelMessage = ' using your preferred notification method (with email fallback if WhatsApp is unavailable)';
            }

            res.status(200).json({
                success: true,
                message: `If your account is registered, a password reset OTP has been sent${channelMessage}.`
            });
        } catch (error) {
            if (error instanceof OtpThrottledError) {
                sendOtpThrottled(res, error);
                return;
            }
            next(error);
        }
    }

    /**
     * @route POST /users/verify-password-reset-otp
     * @description Verifies the password reset OTP and returns a temporary password reset token.
     * @access Public
     */
    async verifyPasswordResetOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { email, otpCode } = req.body;
            if (!email || !otpCode) {
                throw new AppError('Email and OTP code are required.', 400);
            }

            const { passwordResetToken } = await this.userService.verifyPasswordResetOtpAndGenerateToken(email, otpCode);
            res.status(200).json({ success: true, message: 'OTP verified. Use the provided token to reset your password.', data: { passwordResetToken } });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Request OTP to verify a new email address (Requires Authentication)
     * @route POST /api/users/request-change-email
     */
    async requestChangeEmailOtp(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required.' });
                return;
            }

            const { newEmail } = req.body;
            if (!newEmail || typeof newEmail !== 'string' || !newEmail.includes('@')) {
                res.status(400).json({ success: false, message: 'Valid new email address is required.' });
                return;
            }

            await this.userService.requestChangeEmailOtp(userId, newEmail, req.body?.password, req.body?.authCode);

            // Return success message indicating OTP sent to the NEW email
            res.status(200).json({ success: true, message: `An OTP has been sent to ${newEmail} to verify the change.` });

        } catch (error: any) {
            log.error(`[Controller] Error requesting change email OTP for user ${req.user?.userId}:`, error);
            // If AppError, use its message and status, otherwise generic 500
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, ...((error as any).code ? { code: (error as any).code } : {}) });
            } else {
                res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
            }
        }
    }

    /**
     * @route POST /users/internal/activity/batch (service: the gateway)
     * Security plan Phase 1: aggregated request signals, stored for consenting members only.
     */
    async ingestActivityBatch(req: Request, res: Response): Promise<void> {
        try {
            const r = await ingestActivityBatch(req.body?.records || []);
            res.status(200).json({ success: true, data: r });
        } catch (error: any) {
            log.error('[Controller] Activity batch failed:', error);
            res.status(500).json({ success: false, message: 'Activity batch failed.' });
        }
    }

    /** Runs a member action and answers with the service's result; AppError → its status, message and code. */
    private async memberAction(req: AuthenticatedRequest, res: Response, failMessage: string, run: (userId: string) => Promise<unknown>): Promise<void> {
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json({ success: false, message: 'Authentication required.' });
            return;
        }
        try {
            const data = await run(userId);
            res.status(200).json({ success: true, data });
        } catch (error: any) {
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, ...((error as any).code ? { code: (error as any).code } : {}) });
                return;
            }
            log.error(`[Controller] ${failMessage} (user ${userId}):`, error);
            res.status(500).json({ success: false, message: failMessage });
        }
    }

    /**
     * @route POST /users/me/momo/change { momoNumber, momoOperator, password, code }
     * `code` comes from the member's authenticator app (or is a backup code).
     * 403 AUTHENTICATOR_REQUIRED when the member has none yet.
     */
    async changeMomo(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'Le changement n’a pas pu être enregistré. Réessayez.', id => this.userService.changeMomo(id, req.body || {}));
    }

    /** @route POST /users/crypto/wallet/change { cryptoWalletCurrency, cryptoWalletAddress, password, code } */
    async changeCryptoWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'Le changement n’a pas pu être enregistré. Réessayez.', id => this.userService.changeCryptoWallet(id, req.body || {}));
    }

    /**
     * The old e-mailed-code routes (request-change / confirm-change), kept so
     * an app opened before the update gets a clear answer instead of a 404.
     */
    async retiredChangeCodeRoute(_req: AuthenticatedRequest, res: Response): Promise<void> {
        res.status(410).json({
            success: false,
            code: 'APP_UPDATE_REQUIRED',
            message: 'Rechargez la page : le changement se confirme maintenant avec votre mot de passe et le code de l’application d’authentification.',
        });
    }

    /** @route GET /users/me/authenticator */
    async getAuthenticatorStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'Le statut n’a pas pu être lu. Réessayez.', id => memberAuthService.status(id));
    }

    /** @route POST /users/me/authenticator/setup/request { password } (no password: resend while a code is live) */
    async requestAuthenticatorSetup(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'Le code n’a pas pu être envoyé. Réessayez.', id => memberAuthService.requestSetup(id, req.body || {}));
    }

    /** @route POST /users/me/authenticator/setup/start { code } → QR code + secret */
    async startAuthenticatorSetup(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'La configuration n’a pas pu démarrer. Réessayez.', id => memberAuthService.startSetup(id, req.body || {}));
    }

    /** @route POST /users/me/authenticator/setup/confirm { code } → 10 backup codes, shown once */
    async confirmAuthenticatorSetup(req: AuthenticatedRequest, res: Response): Promise<void> {
        return this.memberAction(req, res, 'La configuration n’a pas pu être terminée. Réessayez.', id => memberAuthService.confirmSetup(id, req.body || {}));
    }

    /** @route GET /users/internal/:userId/authenticator (service) → { enabled } */
    async internalAuthenticatorStatus(req: Request, res: Response): Promise<void> {
        try {
            const enabled = await memberAuthService.isEnabled(req.params.userId);
            res.status(200).json({ success: true, data: { enabled } });
        } catch (error: any) {
            log.error(`[Controller] Authenticator status failed for ${req.params.userId}:`, error);
            res.status(500).json({ success: false, message: 'Authenticator status unavailable.' });
        }
    }

    /**
     * @route POST /users/internal/:userId/authenticator/verify { code, action } (service)
     * payment-service confirms a withdrawal with it; event-service a juror's scores
     * (SBC Impact Challenge final). Answers 200 { ok: true } or the refusal's
     * status/message/code (400 wrong, 429 locked, 403 none).
     */
    async internalVerifyAuthenticator(req: Request, res: Response): Promise<void> {
        const action = ['withdrawal', 'impact_jury', 'invest_purchase'].includes(req.body?.action) ? req.body.action as 'withdrawal' | 'impact_jury' | 'invest_purchase' : null;
        if (!action) {
            res.status(400).json({ success: false, message: 'Unknown action.' });
            return;
        }
        try {
            const r = await memberAuthService.verifyCode(req.params.userId, req.body?.code, action);
            res.status(200).json({ success: true, data: { ok: true, ...r } });
        } catch (error: any) {
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, ...((error as any).code ? { code: (error as any).code } : {}) });
                return;
            }
            log.error(`[Controller] Authenticator verify failed for ${req.params.userId}:`, error);
            res.status(500).json({ success: false, message: 'Authenticator check unavailable.' });
        }
    }

    /**
     * @route POST /users/reset-password
     * @description Resets the user's password using either OTP or a temporary password reset token.
     * @access Public
     */
    async resetPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { email, otpCode, passwordResetToken, newPassword } = req.body;

            if (!email || !newPassword) {
                throw new AppError('Email and new password are required.', 400);
            }
            if (!otpCode && !passwordResetToken) {
                throw new AppError('Either OTP code or password reset token is required.', 400);
            }

            await this.userService.resetPassword(email, newPassword, otpCode, passwordResetToken, req.body?.authCode);
            res.status(200).json({ success: true, message: 'Password has been reset successfully.' });
        } catch (error) {
            next(error);
        }
    }

    /**
     * Handles the email change confirmation request.
     */
    async confirmChangeEmail(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        try {
            // User ID comes from the authenticated request middleware
            const userId = req.user?.userId; // Or req.user?._id depending on auth middleware
            const { newEmail, otpCode } = req.body;

            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required.' });
                return;
            }
            if (!newEmail || !otpCode) {
                res.status(400).json({ success: false, message: 'New email and OTP are required.' });
                return;
            }

            await this.userService.confirmChangeEmail(userId, newEmail, otpCode);

            res.status(200).json({ success: true, message: 'Email change confirmed successfully.' });

        } catch (error) {
            log.error('Email change confirmation failed:', error);
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message });
            } else {
                res.status(500).json({ success: false, message: 'An internal error occurred during email change confirmation.' });
            }
        }
    }

    /**
     * Request OTP to verify a new phone number (Requires Authentication)
     * @route POST /api/users/request-change-phone
     */
    async requestChangePhoneOtp(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required.' });
                return;
            }

            const { newPhoneNumber } = req.body;
            if (!newPhoneNumber || typeof newPhoneNumber !== 'string') {
                res.status(400).json({ success: false, message: 'Valid new phone number is required.' });
                return;
            }

            await this.userService.requestChangePhoneOtp(userId, newPhoneNumber, req.body?.authCode);

            // Return success message indicating OTP sent to the NEW phone number
            res.status(200).json({ success: true, message: `An OTP has been sent to ${newPhoneNumber} via WhatsApp to verify the change.` });

        } catch (error: any) {
            log.error(`[Controller] Error requesting change phone OTP for user ${req.user?.userId}:`, error);
            // If AppError, use its message and status, otherwise generic 500
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message, ...((error as any).code ? { code: (error as any).code } : {}) });
            } else {
                res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
            }
        }
    }

    /**
     * Handles the phone number change confirmation request.
     * @route POST /api/users/confirm-change-phone
     */
    async confirmChangePhone(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        try {
            // User ID comes from the authenticated request middleware
            const userId = req.user?.userId;
            const { newPhoneNumber, otpCode } = req.body;

            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required.' });
                return;
            }
            if (!newPhoneNumber || !otpCode) {
                res.status(400).json({ success: false, message: 'New phone number and OTP are required.' });
                return;
            }

            await this.userService.confirmChangePhone(userId, newPhoneNumber, otpCode);

            res.status(200).json({ success: true, message: 'Phone number change confirmed successfully.' });

        } catch (error) {
            log.error('Phone number change confirmation failed:', error);
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message });
            } else {
                res.status(500).json({ success: false, message: 'An internal error occurred during phone number change confirmation.' });
            }
        }
    }

    /**
     * Check user existence
     * @route POST /api/users/check-existence
     */
    async checkExistence(req: Request, res: Response): Promise<void> {
        try {
            const { email, phoneNumber } = req.body;

            // Validate input
            if (!email && !phoneNumber) {
                res.status(400).json({ success: false, message: 'Either email or phoneNumber must be provided' });
                return;
            }

            // Call the service method. For a phone lookup that matches, `data`
            // also carries a `maskedEmail` so the signup chat can tell the owner
            // which address they already registered with.
            const data = await this.userService.checkExistence(email, phoneNumber);

            res.status(200).json({ success: true, data });
        } catch (error: any) {
            log.error(`Error checking user existence: ${error.message}`);
            res.status(500).json({ success: false, message: 'Internal server error' });
        }
    }

    /**
     * [ADMIN] Fixes referral hierarchy for specified users and retroactively distributes commissions.
     * This is a sensitive operation and should be restricted to ADMINs.
     * @route POST /api/users/admin/fix-referrals
     * @access Admin Only
     */
    async adminFixReferrals(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
        try {
            // Ensure only admins can access this endpoint
            if (!req.user || req.user.role !== UserRole.ADMIN) {
                res.status(403).json({ success: false, message: 'Access Denied: Admin role required.' });
                return;
            }

            const { usersToFix, bugStartDate, bugEndDate } = req.body; // usersToFix is an array of { userIdentifier, correctReferrerIdentifier }

            if (!Array.isArray(usersToFix) || usersToFix.length === 0) {
                res.status(400).json({ success: false, message: '`usersToFix` (array of user-referrer pairs) is required.' });
                return;
            }

            // Optional: Validate individual entries in usersToFix array (e.g., both identifiers are strings)
            for (const entry of usersToFix) {
                if (typeof entry.userIdentifier !== 'string' || typeof entry.correctReferrerIdentifier !== 'string') {
                    res.status(400).json({ success: false, message: 'Each `usersToFix` entry must contain `userIdentifier` and `correctReferrerIdentifier` as strings.' });
                    return;
                }
            }

            let parsedBugStartDate: Date | undefined;
            if (bugStartDate) {
                parsedBugStartDate = new Date(bugStartDate);
                if (isNaN(parsedBugStartDate.getTime())) {
                    res.status(400).json({ success: false, message: 'Invalid `bugStartDate` format.' });
                    return;
                }
            }

            let parsedBugEndDate: Date | undefined;
            if (bugEndDate) {
                parsedBugEndDate = new Date(bugEndDate);
                if (isNaN(parsedBugEndDate.getTime())) {
                    res.status(400).json({ success: false, message: 'Invalid `bugEndDate` format.' });
                    return;
                }
                // Make end date inclusive of the entire day
                parsedBugEndDate.setHours(23, 59, 59, 999);
            }


            log.info(`Admin ${req.user.userId} calling fixReferralAndCommissions with ${usersToFix.length} entries.`);
            const result = await this.userService.fixReferralAndCommissions(
                usersToFix,
                parsedBugStartDate,
                parsedBugEndDate,
                req.user.userId // Pass admin's ID for logging/auditing
            );

            res.status(200).json(result);

        } catch (error: any) {
            log.error(`[Controller] Error in adminFixReferrals:`, error);
            if (error instanceof AppError) {
                res.status(error.statusCode).json({ success: false, message: error.message });
            } else {
                res.status(500).json({ success: false, message: 'An internal error occurred during the referral fix operation.' });
            }
        }
    }

    // NEW: Get User Active Subscriptions (Internal Route)
    async getUserActiveSubscriptions(req: Request, res: Response): Promise<void> {
        const { userId } = req.params;
        try {
            if (!userId) {
                res.status(400).json({ success: false, message: 'User ID is required.' });
                return;
            }
            const activeSubscriptions = await this.userService.getUserSubscriptionInfo(userId);
            res.status(200).json({ success: true, data: activeSubscriptions });
        } catch (error: any) {
            this.log.error(`Error getting active subscriptions for user ${userId}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to retrieve active subscriptions.' });
        }
    }

    // Lightweight variant of the above — returns just the SubscriptionType[] array
    // rather than the full user profile. Used by other services (e.g. settings)
    // when they only need the tier list for a subscription-gated feature.
    async getActiveSubscriptionTypes(req: Request, res: Response): Promise<void> {
        const { userId } = req.params;
        try {
            if (!userId) {
                res.status(400).json({ success: false, message: 'User ID is required.' });
                return;
            }
            const types = await this.subscriptionService.getActiveSubscriptionTypes(userId);
            res.status(200).json({ success: true, data: types });
        } catch (error: any) {
            this.log.error(`Error getting active subscription types for user ${userId}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to retrieve active subscription types.' });
        }
    }

    // NEW: Get Referral Stats (Internal Route for Payment Service)
    async getReferralStats(req: Request, res: Response): Promise<void> {
        const { userId } = req.params;
        try {
            if (!userId) {
                res.status(400).json({ success: false, message: 'User ID is required.' });
                return;
            }

            // Import referral stats service
            const { getReferralStats } = await import('../../services/referral-stats.service');
            const stats = await getReferralStats(userId);

            res.status(200).json({ success: true, data: stats });
        } catch (error: any) {
            this.log.error(`Error getting referral stats for user ${userId}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to retrieve referral stats.' });
        }
    }

    // NEW: Find User by Email (Internal Route)
    async findUserByEmail(req: Request, res: Response): Promise<void> {
        const { email } = req.body;
        try {
            if (!email) {
                res.status(400).json({ success: false, message: 'Email is required.' });
                return;
            }

            const user = await this.userService.findUserByEmail(email);
            if (user) {
                res.status(200).json({ 
                    success: true, 
                    data: { 
                        id: user._id.toString(), 
                        email: user.email, 
                        phoneNumber: user.phoneNumber 
                    } 
                });
            } else {
                res.status(404).json({ success: false, message: 'User not found.' });
            }
        } catch (error: any) {
            this.log.error(`Error finding user by email ${email}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to find user by email.' });
        }
    }

    // NEW: Find User by Phone Number (Internal Route)
    async findUserByPhoneNumber(req: Request, res: Response): Promise<void> {
        const { phoneNumber } = req.body;
        try {
            if (!phoneNumber) {
                res.status(400).json({ success: false, message: 'Phone number is required.' });
                return;
            }

            const user = await this.userService.findUserByPhoneNumber(phoneNumber);
            if (user) {
                res.status(200).json({ 
                    success: true, 
                    data: { 
                        id: user._id.toString(), 
                        email: user.email, 
                        phoneNumber: user.phoneNumber 
                    } 
                });
            } else {
                res.status(404).json({ success: false, message: 'User not found.' });
            }
        } catch (error: any) {
            this.log.error(`Error finding user by phone ${phoneNumber}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to find user by phone number.' });
        }
    }

    // NEW: Find User by Momo Number (Internal Route)
    async findUserByMomoNumber(req: Request, res: Response): Promise<void> {
        const { momoNumber } = req.body;
        try {
            if (!momoNumber) {
                res.status(400).json({ success: false, message: 'Momo number is required.' });
                return;
            }

            const user = await this.userService.findUserByMomoNumber(momoNumber);
            if (user) {
                res.status(200).json({ 
                    success: true, 
                    data: { 
                        id: user._id.toString(), 
                        email: user.email, 
                        phoneNumber: user.phoneNumber 
                    } 
                });
            } else {
                res.status(404).json({ success: false, message: 'User not found.' });
            }
        } catch (error: any) {
            this.log.error(`Error finding user by momo number ${momoNumber}:`, error);
            res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to find user by momo number.' });
        }
    }

    /**
     * Get conversion history for the authenticated user
     * @route GET /api/users/conversions
     */
    async getConversionHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'User not authenticated' });
                return;
            }

            const { page = '1', limit = '20' } = req.query;

            // Call payment service to get conversion transactions
            const response = await axios.get(`${config.services.paymentService}/api/transactions/conversions`, {
                headers: {
                    'Authorization': `Bearer ${req.headers.authorization?.replace('Bearer ', '')}`,
                    'X-Internal-Service': 'user-service'
                },
                params: {
                    page,
                    limit
                }
            });

            if (response.data.success) {
                res.status(200).json({
                    success: true,
                    data: response.data.data,
                    message: 'Conversion history retrieved successfully'
                });
            } else {
                res.status(500).json({
                    success: false,
                    message: 'Failed to retrieve conversion history'
                });
            }
        } catch (error: any) {
            this.log.error('Error getting conversion history:', error);
            res.status(500).json({
                success: false,
                message: 'Failed to retrieve conversion history'
            });
        }
    }

    /**
     * Get unpaid referrals for a user (for relance feature)
     * @route GET /api/users/internal/:userId/unpaid-referrals
     * @query since - ISO date string to filter referrals created after this date (default: 30 days ago)
     */
    async getUnpaidReferrals(req: Request, res: Response): Promise<void> {
        try {
            const { userId } = req.params;
            const { since } = req.query;

            if (!userId) {
                res.status(400).json({
                    success: false,
                    message: 'User ID is required'
                });
                return;
            }

            // Default to 30 days ago if no 'since' provided (optimization for users with many referrals)
            let sinceDate: Date;
            if (since && typeof since === 'string') {
                sinceDate = new Date(since);
            } else {
                sinceDate = new Date();
                sinceDate.setDate(sinceDate.getDate() - 30);
            }

            this.log.info(`Getting unpaid referrals for user ${userId} since ${sinceDate.toISOString()}`);

            // Get referrals created after sinceDate (unpaid = subType 'none')
            const result = await this.userService.getReferredUsersInfoPaginated(
                userId,
                1,         // level - LEVEL 1 ONLY (direct referrals for relance)
                undefined, // nameFilter
                1,         // page
                10000,     // limit
                'none',    // subType - users with no subscriptions
                undefined, // type
                sinceDate  // since - only referrals created after this date
            );

            const annonceurs = await annonceurIds();
            const unpaidReferrals = result.referredUsers.filter(user => !annonceurs.has(String(user._id))).map(user => ({
                _id: user._id,
                name: user.name,
                email: user.email,
                phoneNumber: user.phoneNumber,
                country: user.country,
                gender: user.gender,
                profession: user.profession,
                age: user.age,
                activeSubscriptionTypes: user.activeSubscriptionTypes || [],
                createdAt: user.createdAt
            }));

            this.log.info(`Found ${unpaidReferrals.length} unpaid referrals for user ${userId} since ${sinceDate.toISOString()}`);

            res.status(200).json({
                success: true,
                data: unpaidReferrals
            });
        } catch (error: any) {
            this.log.error(`Error getting unpaid referrals for user ${req.params.userId}:`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to get unpaid referrals'
            });
        }
    }

    /**
     * Get all referrals for campaign filtering (includes subscribed and non-subscribed)
     * @route GET /api/users/internal/:userId/referrals-for-campaign
     * @query dateFrom - ISO date string to filter referrals created after this date
     * @query dateTo - ISO date string to filter referrals created before this date
     */
    async getReferralsForCampaign(req: Request, res: Response): Promise<void> {
        try {
            const { userId } = req.params;
            const { dateFrom, dateTo } = req.query;

            if (!userId) {
                res.status(400).json({
                    success: false,
                    message: 'User ID is required'
                });
                return;
            }

            // Parse date filters if provided
            let sinceDate: Date | undefined;
            let untilDate: Date | undefined;

            if (dateFrom && typeof dateFrom === 'string') {
                sinceDate = new Date(dateFrom);
            }
            if (dateTo && typeof dateTo === 'string') {
                untilDate = new Date(dateTo);
            }

            this.log.info(`Getting referrals for campaign for user ${userId}, dateFrom: ${sinceDate?.toISOString()}, dateTo: ${untilDate?.toISOString()}`);

            // Get referrals with optional date filtering at the database level
            // IMPORTANT: Only get level 1 (direct) referrals for campaigns/relance
            const result = await this.userService.getReferredUsersInfoPaginated(
                userId,
                1,         // level - LEVEL 1 ONLY (direct referrals for campaigns/relance)
                undefined, // nameFilter
                1,         // page
                50000,     // limit - increased to handle large accounts
                undefined, // subType - NO FILTER, get everyone
                undefined, // type
                sinceDate, // since - filter by registration date
                untilDate  // until - filter by registration date (new parameter)
            );

            const annonceurs = await annonceurIds();
            const allReferrals = result.referredUsers.filter(user => !annonceurs.has(String(user._id))).map(user => ({
                _id: user._id,
                name: user.name,
                email: user.email,
                phoneNumber: user.phoneNumber,
                country: user.country,
                gender: user.gender,
                profession: user.profession,
                age: user.age,
                activeSubscriptionTypes: user.activeSubscriptionTypes || [],
                createdAt: user.createdAt
            }));

            this.log.info(`Found ${allReferrals.length} referrals for campaign for user ${userId}`);

            res.status(200).json({
                success: true,
                data: allReferrals
            });
        } catch (error: any) {
            this.log.error(`Error getting referrals for campaign for user ${req.params.userId}:`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to get referrals for campaign'
            });
        }
    }

    /**
     * Check if user has active RELANCE subscription
     * @route GET /api/users/internal/:userId/has-relance-subscription
     */
    async hasRelanceSubscription(req: Request, res: Response): Promise<void> {
        try {
            const { userId } = req.params;

            if (!userId) {
                res.status(400).json({
                    success: false,
                    message: 'User ID is required'
                });
                return;
            }

            const { subscriptionService } = await import('../../services/subscription.service');
            const { SubscriptionType } = await import('../../database/models/subscription.model');
            const activeSubTypes = await subscriptionService.getActiveSubscriptionTypes(userId);
            const hasRelance = activeSubTypes.includes(SubscriptionType.RELANCE);

            res.status(200).json({
                success: true,
                data: { hasRelance }
            });
        } catch (error: any) {
            this.log.error(`Error checking RELANCE subscription for user ${req.params.userId}:`, error);
            res.status(500).json({
                success: false,
                message: 'Failed to check RELANCE subscription'
            });
        }
    }

    /**
     * Monthly affiliate leaderboard ("Classement Général").
     *
     * The response is identical for every caller, which is what makes the
     * single global cache in leaderboard.service valid. Subscriber-gated at the
     * route, matching its siblings /get-refered-users and /get-referals — it
     * exposes other members' names and earnings.
     *
     * @route GET /api/users/leaderboard
     */
    async getLeaderboard(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const [top, me] = await Promise.all([
                getLeaderboardData(),
                req.user?.userId ? getMyRank(req.user.userId) : Promise.resolve(null),
            ]);
            res.status(200).json({
                success: true,
                // `top` stays the shared cached array; `me` is the caller's own
                // standing, derived from the same snapshot.
                data: { top, me },
                message: 'Leaderboard retrieved successfully'
            });
        } catch (error: any) {
            log.error("Error in getLeaderboard", error);
            res.status(500).json({ success: false, message: error.message || 'Internal server error' });
        }
    }

    /**
     * "Classement par pays" for the current month.
     *
     * @route GET /api/users/leaderboard/countries
     * Subscriber-gated like /leaderboard: it names other members.
     */
    async getCountryLeaderboard(_req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const data = await getCountryBoard();
            res.status(200).json({ success: true, data, message: 'Country leaderboard retrieved successfully' });
        } catch (error: any) {
            log.error("Error in getCountryLeaderboard", error);
            res.status(500).json({ success: false, message: error.message || 'Internal server error' });
        }
    }

    /**
     * "Top de mes filleuls": the caller's direct filleuls ranked by their own paid
     * direct filleuls this month.
     *
     * @route GET /api/users/leaderboard/filleuls
     */
    async getMyFilleulsLeaderboard(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                res.status(401).json({ success: false, message: 'Authentication required.' });
                return;
            }
            const data = await getMyFilleulsBoard(userId);
            res.status(200).json({ success: true, data, message: 'Filleuls leaderboard retrieved successfully' });
        } catch (error: any) {
            log.error("Error in getMyFilleulsLeaderboard", error);
            res.status(500).json({ success: false, message: error.message || 'Internal server error' });
        }
    }

    /**
     * Admin-only: the board for a past month.
     *
     *   GET /api/users/admin/leaderboard?month=YYYY-MM
     *   GET /api/users/admin/leaderboard?month=YYYY-MM&country=CM
     *   GET /api/users/admin/leaderboard?month=YYYY-MM&groupBy=country
     */
    async getLeaderboardForMonthAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            const raw = String(req.query.month ?? '');
            const m = /^(\d{4})-(\d{2})$/.exec(raw);
            if (!m) {
                res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
                return;
            }
            const year = Number(m[1]);
            const month = Number(m[2]);
            if (month < 1 || month > 12) {
                res.status(400).json({ success: false, message: 'month must be between 01 and 12' });
                return;
            }
            // Build the window from a mid-month instant so the Douala offset
            // cannot tip it into a neighbouring month.
            const monthStart = startOfCurrentMonthDouala(new Date(Date.UTC(year, month - 1, 15, 12)));

            // ?country is validated like every admin list (ISO-2, 400 otherwise) and
            // matches legacy spellings. from/to do not apply: the board IS a month.
            let country = '';
            try {
                country = parseAdminFilters(req.query as Record<string, unknown>).country ?? '';
            } catch (e) {
                if (e instanceof AdminFilterError) {
                    res.status(400).json({ success: false, message: e.message });
                    return;
                }
                throw e;
            }
            const groupByCountry = String(req.query.groupBy ?? '') === 'country';

            // Three shapes: one country's board, every country's board, or global.
            const data = groupByCountry
                ? await getLeaderboardByCountry(monthStart)
                : await getLeaderboardForMonth(monthStart, 10, country || undefined);

            res.status(200).json({
                success: true,
                data,
                meta: { month: raw, country: country || null, groupedByCountry: groupByCountry },
                message: 'Leaderboard retrieved successfully'
            });
        } catch (error: any) {
            log.error("Error in getLeaderboardForMonthAdmin", error);
            res.status(500).json({ success: false, message: error.message || 'Internal server error' });
        }
    }
}

// Export singleton instance
export const userController = new UserController();
