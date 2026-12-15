import { bindSessionKey, ingestBrowserChecks, ingestRobotChecks, sessionKeyFor } from '../../services/session-keys.service';
import { stepUp as adminStepUp } from '../../services/admin-auth.service';
import { adminAccessController } from '../controllers/admin-access.controller';
import { supportController } from '../controllers/support.controller';
import { Router, Request, Response, NextFunction } from 'express';
import {
    userController
} from '../controllers/user.controller';
import { authenticate, AuthenticatedRequest, authenticateServiceRequest } from '../middleware/auth.middleware';
import { requireActiveSubscription } from '../middleware/requireActiveSubscription.middleware';
import { authorize } from '../middleware/rbac.middleware';
import { updateLastIp } from '../middleware/ip-update.middleware';
import { UserRole, ADMIN_CAPABLE_ROLES } from '../../database/models/user.model';
import { ensureCanalLink } from '../../services/canal-de-vente.service';
import { getExtraNumbers, initiateExtraNumberPurchase, addExtraNumber, removeExtraNumber, setFeaturedNumber, getSalesPage } from '../../services/products.service';
import { recordConsents, exportUserData, deleteOwnAccount } from '../../services/privacy.service';
import logger from '../../utils/logger'; // Import logger
import { endCookieSession, openCookieSession, publicKeyOfToken, refreshCookieSession, sessionCookiesOn, setSessionPublicKey, wantsCookieSession } from '../../services/member-session.service';
import UserModel from '../../database/models/user.model';
import { uploadAvatar } from '../middleware/upload.middleware'; // Corrected import path
import { strictLimiter, mediumLimiter, generalLimiter, uploadLimiter } from '../middleware/rate-limit.middleware'; // Import limiters
import { getActivityBoard, getActivityList } from '../controllers/activity.controller';
import { blnkEnabled } from '../../services/blnk/blnk.client';
import { tripleCheck } from '../../services/blnk/blnk-sync.service';
import { isWalletCurrency } from '../../database/models/wallet-movement.model';
import { BanError, bannedBody, isBanned, unbanAccount, withdrawalBanCheck } from '../../services/account-ban.service';
import { getImpactInvitations, getImpactMembers } from '../controllers/impact.controller';
import { createInvestAccountUser, InvestAccountError, investBuyers } from '../../services/invest-account.service';
import * as investWalletApi from '../../services/invest-wallet.service';

const router = Router();
const log = logger.getLogger('UserRoutes'); // Create logger instance

// === Internal Routes (Service-to-Service) ===
const serviceRouter = Router();
serviceRouter.use(authenticateServiceRequest); // Apply service auth HERE

// Balance routes
serviceRouter.get('/:userId/balance', (req, res) => userController.getUserBalance(req, res));
serviceRouter.post('/:userId/balance', (req, res) => userController.updateUserBalance(req, res));
serviceRouter.post('/:userId/spend-balance', (req, res) => userController.spendBalance(req, res));

// SBC Live wallet — credit/debit by payment-service when paid-live charges complete or refunds happen.
serviceRouter.post('/:userId/sbc-live-balance', (req, res) => userController.updateSbcLiveBalance(req, res));

// SSO client webhook config — payment-service fetches this when firing outbound
// webhooks for SSO-driven payment events. webhookSecret is returned, so this MUST
// stay behind authenticateServiceRequest. Imported here (not in sso.routes) because
// sso.routes is public-facing (token exchange etc.) and lacks SERVICE_SECRET gating.
import { ssoController as ssoControllerForInternal } from '../controllers/sso.controller';
serviceRouter.get('/sso-clients/:clientId/webhook-config', (req, res) => ssoControllerForInternal.getWebhookConfig(req, res));

// USD Balance routes
serviceRouter.get('/:userId/usd-balance', (req, res) => userController.getUserUsdBalance(req, res));
serviceRouter.post('/:userId/usd-balance', (req, res) => userController.updateUserUsdBalance(req, res));

// Currency conversion routes
serviceRouter.post('/:userId/convert-usd-to-xaf', (req, res) => userController.convertUsdToXaf(req, res));
serviceRouter.post('/:userId/convert-xaf-to-usd', (req, res) => userController.convertXafToUsd(req, res));

// Validation route
serviceRouter.get('/:userId/validate', (req, res) => userController.validateUser(req, res));

// Withdrawal limits route
serviceRouter.post('/:userId/withdrawal-limits/check', (req, res) => userController.checkWithdrawalLimits(req, res));

// Process successful withdrawal route
serviceRouter.post('/:userId/withdrawal/success', (req, res) => userController.processSuccessfulWithdrawal(req, res));

// Withdrawals blocked after an email/phone change (payment-service checks it before every payout)
serviceRouter.get('/:userId/withdrawal-lock', (req, res) => userController.getWithdrawalLock(req, res));
// Security plan Phase 2: A (users.balance), B (opening + movements), C (Blnk) for the withdrawal pre-check.
serviceRouter.get('/:userId/ledger-check', async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.userId)) { res.status(400).json({ success: false, message: 'userId is invalid.' }); return; }
    // XAF (default), USD, or one of the extra balances: ACTIVATION, ADVERTISING, EVENT_ORGANIZER, SBC_LIVE, INVEST.
    const q = String(req.query.currency || 'XAF').toUpperCase();
    if (!isWalletCurrency(q)) { res.status(400).json({ success: false, message: 'currency is invalid.' }); return; }
    const currency = q;
    if (!blnkEnabled()) { res.status(200).json({ success: true, data: { enabled: false } }); return; }
    try {
        res.status(200).json({ success: true, data: { enabled: true, ...(await tripleCheck(req.params.userId, currency)) } });
    } catch (err: any) {
        // Blnk unreachable: the caller decides (enforce mode refuses the payout).
        res.status(503).json({ success: false, code: 'LEDGER_UNAVAILABLE', message: err?.message ?? 'Blnk unavailable' });
    }
});
// Account suspension (2026-11-23, services/account-ban.service.ts). payment-service asks before every
// member withdrawal: a member without filleuls holding unexplained money is banned (NO_REFERRAL_BAN).
serviceRouter.post('/:userId/withdrawal-ban-check', async (req: Request, res: Response) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.userId)) { res.status(400).json({ success: false, message: 'userId is invalid.' }); return; }
    try {
        const b = req.body ?? {};
        const data = await withdrawalBanCheck(req.params.userId, { amount: b.amount, currency: b.currency, transactionId: b.transactionId, dryRun: b.dryRun === true });
        if (!data) { res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'User not found' }); return; }
        res.status(200).json({ success: true, data });
    } catch (err: any) {
        log.error(`Withdrawal ban check failed for ${req.params.userId}: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Ban check failed' });
    }
});
// Support « Lever la suspension » (members.unban + reauth in the desk): { by, reason }.
serviceRouter.post('/:userId/unban', async (req: Request, res: Response) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.userId)) { res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'userId is invalid.' }); return; }
    try {
        res.status(200).json({ success: true, data: await unbanAccount(req.params.userId, { by: req.body?.by, reason: req.body?.reason }) });
    } catch (err: any) {
        if (err instanceof BanError) { res.status(err.statusCode).json({ success: false, code: err.code, message: err.message }); return; }
        log.error(`Unban failed for ${req.params.userId}: ${err?.message ?? err}`);
        res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Unban failed' });
    }
});
// Security plan Phase 1: aggregated request signals from the gateway.
serviceRouter.post('/activity/batch', (req, res) => userController.ingestActivityBatch(req, res));
// Security plan Phase 9 (browser-only access): session keys and log-only check counts, for the gateway.
serviceRouter.get('/session-keys/:tokenHash', async (req: Request, res: Response) => {
    try {
        const k = await sessionKeyFor(req.params.tokenHash);
        if (!k) { res.status(404).json({ success: false, message: 'No key' }); return; }
        res.json({ success: true, data: k });
    } catch (err: any) {
        logger.getLogger('SessionKeys').error(`Session key lookup failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Lookup failed' });
    }
});
// Security plan Phase 3 item 6: an admin's own authenticator code before a money action (payment-service).
serviceRouter.post('/admin-step-up', async (req: Request, res: Response) => {
    try {
        const b = req.body ?? {};
        const data = await adminStepUp({ userId: b.userId, sid: b.sid, code: b.code, backupCode: b.backupCode, action: b.action },
            { ip: String(b.ip || '').slice(0, 64), userAgent: String(b.userAgent || '').slice(0, 300) });
        res.json({ success: true, data });
    } catch (err: any) {
        const status = Number(err?.statusCode) || 500;
        if (status >= 500) logger.getLogger('AdminStepUp').error(`Admin step-up failed: ${err?.message ?? err}`);
        res.status(status).json({ success: false, message: status >= 500 ? 'Vérification indisponible' : err.message, code: err?.code });
    }
});
serviceRouter.post('/browser-checks/batch', async (req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await ingestBrowserChecks(req.body?.rows) });
    } catch (err: any) {
        logger.getLogger('SessionKeys').error(`Browser checks batch failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Batch failed' });
    }
});
serviceRouter.post('/robot-checks/batch', async (req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await ingestRobotChecks(req.body?.rows) });
    } catch (err: any) {
        logger.getLogger('SessionKeys').error(`Robot checks batch failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Batch failed' });
    }
});
// Security plan Phase 11: the support desk reads the same activity figures (filtered to the agent's countries).
serviceRouter.get('/activity/board', getActivityBoard);
serviceRouter.get('/activity/list', getActivityList);
// Member authenticator (Security plan Phase 3): payment-service checks it before a withdrawal.
serviceRouter.get('/:userId/authenticator', (req, res) => userController.internalAuthenticatorStatus(req, res));
serviceRouter.post('/:userId/authenticator/verify', (req, res) => userController.internalVerifyAuthenticator(req, res));
// Gateway: per-module admin rights of a staff account (config/admin-modules.ts).
serviceRouter.get('/:userId/admin-access', (req, res) => adminAccessController.getInternalAccess(req, res));

// Internal route to get referrer IDs for commission
serviceRouter.get('/:userId/referrers', (req, res) => userController.getReferrerIdsForCommission(req, res));

// Internal route to find users by criteria
serviceRouter.post('/find-by-criteria', (req, res, next) => userController.findUsersByCriteria(req, res, next));

// Internal route to get multiple users by IDs
serviceRouter.post('/batch-details', (req, res) => userController.getUsersDetailsByIds(req, res));

// Internal route to get the SBCLOVE demographic subset for one or more users
serviceRouter.post('/sbclove-details', (req, res) => userController.getSbcloveDetailsByIds(req, res));

// SBC Support (docs/support/CONTRACT.md §2.1): member card, search, contact change.
serviceRouter.post('/support-details', (req, res) => supportController.details(req, res));
serviceRouter.post('/support-search', (req, res) => supportController.search(req, res));
serviceRouter.post('/support/contact-change', (req, res) => supportController.contactChange(req, res));
// Security plan Phase 5: actions approved in support, and the conflict-of-interest check.
serviceRouter.post('/support/related', (req, res) => supportController.related(req, res));
serviceRouter.post('/support/authenticator-reset', (req, res) => supportController.authenticatorReset(req, res));
serviceRouter.post('/support/freeze', (req, res) => supportController.freeze(req, res));
serviceRouter.post('/support/momo-change', (req, res) => supportController.momoChange(req, res));
// SBC Event: resolve an invited team member / juror from an email or phone (masked projection)
serviceRouter.post('/event-member-lookup', (req, res) => userController.lookupEventMember(req, res));
// SBCLOVE admin search: which of the given members match a name/email/phone/city term
serviceRouter.post('/sbclove-search', (req, res) => userController.searchSbcloveMemberIds(req, res));

// Internal route to get the relance subset (notification-service). Carries country,
// which gates SMS relance to Cameroon; batch-details does not.
serviceRouter.post('/relance-details', (req, res) => userController.getRelanceDetailsByIds(req, res));

// Internal: of the members with push on, those a targeted announcement picks (notification-service).
serviceRouter.post('/filter-for-announcement', (req, res) => userController.filterForAnnouncement(req, res));

// Internal route to get the advertising targeting subset (advertising-service).
// Campaign targeting runs on these fields; batch-details carries none of them.
serviceRouter.post('/advertising-details', (req, res) => userController.getAdvertisingDetailsByIds(req, res));

// Internal route to get the SBC Event ticket-holder subset (event-service).
serviceRouter.post('/event-details', (req, res) => userController.getEventDetailsByIds(req, res));

// SBC Impact Challenge (event-service): qualification counter and candidate profile subset.
serviceRouter.post('/impact/invitations', getImpactInvitations);
serviceRouter.post('/impact/members', getImpactMembers);

// SBC Invest (invest-service): the SBC account of an investment account, and who may buy parts.
serviceRouter.post('/invest/accounts', async (req: Request, res: Response) => {
    try {
        const b = req.body ?? {};
        const data = await createInvestAccountUser({ accountId: b.accountId, name: b.name, referralCode: b.referralCode || undefined });
        res.status(data.created ? 201 : 200).json({ success: true, data });
    } catch (err: any) {
        if (err instanceof InvestAccountError) { res.status(err.statusCode).json({ success: false, code: err.code, message: err.message }); return; }
        logger.getLogger('InvestAccount').error(`invest account creation failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Création impossible.' });
    }
});
serviceRouter.post('/invest/buyers', async (req: Request, res: Response) => {
    try {
        const ids = req.body?.userIds;
        if (!Array.isArray(ids)) { res.status(400).json({ success: false, message: 'userIds (array) is required.' }); return; }
        res.json({ success: true, data: await investBuyers(ids.map(String)) });
    } catch (err: any) {
        logger.getLogger('InvestAccount').error(`invest buyers failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Failed to load members.' });
    }
});

// SBC Invest, the money side (services/invest-wallet.service.ts): the account's commissions, its pot, members' Invest wallets.
const investRoute = (fn: (b: any) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
        res.json({ success: true, data: await fn({ ...(req.body ?? {}), ...req.query, ...req.params }) });
    } catch (err: any) {
        if (err instanceof InvestAccountError) { res.status(err.statusCode).json({ success: false, code: err.code, message: err.message }); return; }
        logger.getLogger('InvestWallet').error(`${req.path} failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Opération impossible.' });
    }
};
serviceRouter.post('/invest/commissions', investRoute(investWalletApi.investCommissions));
serviceRouter.post('/invest/commission-totals', investRoute((b) => investWalletApi.investCommissionTotals(b.userId)));
serviceRouter.post('/invest/filleuls', investRoute(investWalletApi.investFilleuls));
serviceRouter.post('/invest/sweep', investRoute(investWalletApi.investSweep));
serviceRouter.post('/invest/pot-debit', investRoute(investWalletApi.investPotDebit));
serviceRouter.post('/invest/wallet/credits', investRoute(investWalletApi.investCreditBatch));
serviceRouter.post('/invest/wallet/spend', investRoute(investWalletApi.investSpend));
serviceRouter.post('/invest/wallet/spend-refund', investRoute(investWalletApi.investSpendRefund));
serviceRouter.post('/invest/wallet/to-main', investRoute(investWalletApi.investToMain));
serviceRouter.get('/invest/wallet/:userId', investRoute((b) => investWalletApi.investWallet(b.userId)));
serviceRouter.get('/invest/wallet/:userId/movements', investRoute(investWalletApi.investWalletMovements));

// Internal route to search user IDs by name/email/phone
serviceRouter.get('/search-ids', (req, res, next) => userController.findUserIdsBySearchTerm(req, res, next));

// NEW: Internal route to get active subscriptions for a user
serviceRouter.get('/:userId/active-subscriptions', (req, res) => userController.getUserActiveSubscriptions(req, res));

// Lightweight: just the SubscriptionType[] array. Used by settings-service
// for subscription-gated formations.
serviceRouter.get('/:userId/active-subscription-types', (req, res) => userController.getActiveSubscriptionTypes(req, res));

// NEW: Internal route to get referral stats (for payment service)
serviceRouter.get('/:userId/referral-stats', (req, res) => userController.getReferralStats(req, res));

// NEW: Internal route to check direct referral relationship (for chat service)
serviceRouter.post('/check-direct-referral', (req, res) => userController.checkDirectReferralRelationship(req, res));

// NEW: Internal routes for finding users by different identifiers
serviceRouter.post('/find-by-email', (req, res) => userController.findUserByEmail(req, res));
serviceRouter.post('/find-by-phone', (req, res) => userController.findUserByPhoneNumber(req, res));
serviceRouter.post('/find-by-momo', (req, res) => userController.findUserByMomoNumber(req, res));

// Relance-specific endpoints (for notification service)
serviceRouter.get('/:userId/unpaid-referrals', (req, res) => userController.getUnpaidReferrals(req, res));
serviceRouter.get('/:userId/referrals-for-campaign', (req, res) => userController.getReferralsForCampaign(req, res));
serviceRouter.get('/:userId/has-relance-subscription', (req, res) => userController.hasRelanceSubscription(req, res));

// Internal route to get user IDs filtered by country
serviceRouter.get('/ids-by-country', (req, res) => userController.getUserIdsByCountry(req, res));

// Mount the service router under a dedicated path *before* user auth middleware
router.use('/internal', serviceRouter);

// === Public routes ===
router.post('/check-existence', mediumLimiter, (req, res) => userController.checkExistence(req, res));
router.post('/register', mediumLimiter, (req, res) => userController.register(req, res));
router.post('/login', strictLimiter, (req, res) => userController.login(req, res));
router.post('/verify-otp', strictLimiter, (req, res) => userController.verifyOtp(req, res));
// Resend OTP Route (Public, but rate limited)
router.post('/resend-otp', mediumLimiter, (req, res, next) => userController.resendOtp(req, res, next));
// Lagacy route for password reset(same as request-password-reset-otp)
router.post('/request-password-reset', mediumLimiter, (req, res, next) => userController.requestPasswordResetOtp(req, res, next));
// Request OTP for Password Reset (Public, but rate limited)
router.post('/request-password-reset-otp', mediumLimiter, (req, res, next) => userController.requestPasswordResetOtp(req, res, next));
// NEW: Verify OTP for Password Reset and get token (Public, rate limited)
router.post('/verify-password-reset-otp', strictLimiter, (req, res, next) => userController.verifyPasswordResetOtp(req, res, next));
// COMPLETE Password Reset (Public, rate limited)
router.post('/reset-password', strictLimiter, (req, res, next) => userController.resetPassword(req, res, next));

// Security plan Phase 9: cookie sessions (SESSION_COOKIES=on). Refresh and logout are read from
// the refresh cookie, so they work after the short access token has expired.
router.post('/session/refresh', generalLimiter, async (req: Request, res: Response) => {
    if (!sessionCookiesOn()) { res.status(404).json({ success: false, message: 'Not found' }); return; }
    try {
        const outcome = await refreshCookieSession(req, res);
        if (outcome === 'refreshed' || outcome === 'grace') { res.status(200).json({ success: true, data: { session: 'cookie' } }); return; }
        if (outcome === 'banned') { res.status(403).json(bannedBody()); return; }
        res.status(401).json({ success: false, code: 'SESSION_ENDED', message: 'Session expirée. Reconnectez-vous.' });
    } catch (err: any) {
        log.error(`Session refresh failed: ${err?.message ?? err}`);
        res.status(503).json({ success: false, message: 'Réessayez dans un instant.' });
    }
});
router.post('/session/logout', generalLimiter, async (req: Request, res: Response) => {
    try { await endCookieSession(req, res, null); } catch (err: any) { log.warn(`Session logout: ${err?.message ?? err}`); }
    res.status(200).json({ success: true });
});

// Get user information by affiliation code
router.get('/get-affiliation', (req, res) => userController.getAffiliation(req, res));

// Pack Winner sales page (/p/<referralCode>), public. 404 for anyone without Pack Winner.
router.get('/sales-page/:code', generalLimiter, async (req: Request, res: Response) => {
    try {
        res.status(200).json({ success: true, data: await getSalesPage(req.params.code) });
    } catch (err: any) {
        const status = err?.status === 404 ? 404 : 500;
        if (status === 500) log.error(`Sales page ${req.params.code} failed: ${err?.message ?? err}`);
        res.status(status).json({ success: false, message: status === 404 ? 'Page introuvable.' : 'Une erreur est survenue.' });
    }
});

// --- Avatar Proxy Route (Public) ---
router.get('/avatar/:fileId', (req, res, next) => userController.getAvatar(req, res, next));
// --- End Avatar Proxy ---

// === Authenticated User Routes ===

// Apply user authenticate and IP update middleware ONLY to subsequent routes
router.use(authenticate as any, updateLastIp as any);
router.use(generalLimiter); // Apply general limiter to all authenticated user routes

router.get('/me', (req, res) => userController.getMe(req as AuthenticatedRequest, res));
router.post('/logout', (req, res) => userController.logout(req as AuthenticatedRequest, res));
router.get('/affiliator', (req, res) => userController.getAffiliator(req as AuthenticatedRequest, res));
router.put('/me', (req, res) => userController.modify(req as AuthenticatedRequest, res));

// --- Extra WhatsApp numbers (Rufus: 500 F per number, 3 with Pack Winner) ---
// They go into the SBC contacts file beside the member's main number.
const extraNumbers = (fn: (userId: string, req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
    try {
        res.status(200).json({ success: true, data: await fn(userId, req) });
    } catch (err: any) {
        const status = err?.status && err.status < 500 ? err.status : 500;
        if (status === 500) logger.getLogger('ExtraNumbers').error(`Extra numbers request failed for ${userId}: ${err?.message ?? err}`);
        res.status(status).json({ success: false, message: status === 500 ? 'Une erreur est survenue. Réessayez.' : err.message });
    }
};
router.get('/me/extra-numbers', extraNumbers(userId => getExtraNumbers(userId)));
router.post('/me/extra-numbers/purchase', extraNumbers((userId, req) =>
    initiateExtraNumberPurchase(userId, req.body?.paymentMethod === 'crypto' ? 'crypto' : 'traditional')));
router.post('/me/extra-numbers', extraNumbers((userId, req) => addExtraNumber(userId, req.body?.number)));
router.delete('/me/extra-numbers/:id', extraNumbers((userId, req) => removeExtraNumber(userId, req.params.id)));
// Which number is shown on SBC Network and the sales page: { number } (an extra) or { number: null } (the main one).
router.put('/me/extra-numbers/featured', extraNumbers((userId, req) => setFeaturedNumber(userId, req.body?.number ?? null)));

// Pack Winner canal de vente link (created on the canal backend by SBC, never by the browser).
router.get('/me/canal-de-vente', extraNumbers(async userId => ({ link: await ensureCanalLink(userId) })));

// --- Data protection (APDP Benin, deliberation 2026-523): consent, download, erasure ---
// Security plan Phase 9: a token issued before signing existed gets its browser key once (first binding wins).
router.post('/me/session-key', async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).user?.userId;
    const auth = req.header('authorization') || '';
    if (!userId || !auth.startsWith('Bearer ')) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
    try {
        // A cookie session keeps the key for every later access token too.
        const sid = ((req as AuthenticatedRequest).user as any)?.sid;
        if (sid && !(await setSessionPublicKey(String(sid), userId, req.body?.publicKey))) {
            res.status(409).json({ success: false, data: { status: 'exists' } });
            return;
        }
        const r = await bindSessionKey({ token: auth.slice(7), userId, publicKey: req.body?.publicKey, deviceId: req.header('x-sbc-device'), late: true });
        res.status(r === 'bound' ? 201 : r === 'exists' ? 409 : 400).json({ success: r === 'bound', data: { status: r } });
    } catch (err: any) {
        logger.getLogger('SessionKeys').error(`Late session key for ${userId} failed: ${err?.message ?? err}`);
        res.status(500).json({ success: false, message: 'Une erreur est survenue.' });
    }
});
// Security plan Phase 9: an app still holding a Bearer token in localStorage swaps it for a cookie
// session (once, at start-up). The browser key bound to that token moves to the session.
router.post('/session/adopt', async (req: Request, res: Response) => {
    const u = (req as AuthenticatedRequest).user as any;
    const auth = req.header('authorization') || '';
    if (!u?.userId || !auth.startsWith('Bearer ')) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
    if (!wantsCookieSession(req) || u.sid || u.asid) { res.status(200).json({ success: true, data: { session: 'bearer' } }); return; }
    try {
        const user = await UserModel.findById(u.userId).select('email role blocked deleted ban').lean();
        if (isBanned(user as any)) { res.status(403).json(bannedBody()); return; }
        if (!user || (user as any).blocked || (user as any).deleted) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
        const publicKey = await publicKeyOfToken(auth.slice(7));
        await openCookieSession(req, res, user as any, { publicKey, origin: 'adopted' });
        res.status(200).json({ success: true, data: { session: 'cookie', keyKept: !!publicKey } });
    } catch (err: any) {
        log.error(`Session adopt for ${u.userId} failed: ${err?.message ?? err}`);
        res.status(200).json({ success: true, data: { session: 'bearer' } });
    }
});
router.post('/me/consents', extraNumbers((userId, req) => recordConsents(userId, req.body ?? {}, req.ip)));
router.get('/me/data-export', async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
    try {
        const data = await exportUserData(userId);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="mes-donnees-sbc.json"');
        res.status(200).send(JSON.stringify(data, null, 2));
    } catch (err: any) {
        log.error(`Data export failed for ${userId}: ${err?.message ?? err}`);
        res.status(err?.status === 404 ? 404 : 500).json({ success: false, message: 'Le téléchargement a échoué. Réessayez.' });
    }
});
router.post('/me/delete-account', strictLimiter, extraNumbers((userId, req) => deleteOwnAccount(userId, req.body?.password)));

// --- Avatar Upload Route ---
// Apply upload limiter before the upload middleware
// Support both PUT and POST methods for avatar upload
router.put('/me/avatar', uploadLimiter, uploadAvatar, (req, res, next) => userController.uploadAvatar(req as AuthenticatedRequest, res, next));
router.post('/me/avatar', uploadLimiter, uploadAvatar, (req, res, next) => userController.uploadAvatar(req as AuthenticatedRequest, res, next));
// --- End Avatar Upload ---

// --- Paywalled routes (require active subscription) ---
// These mirror the frontend's <RequireSubscription /> guarded pages: Mes Filleuls,
// product listings, wallet (currency conversion + crypto). An authenticated but
// unactivated user can still hit /me, /affiliator, /logout etc. above — those stay
// open so the user can complete their profile and reach the abonnement page.
router.get('/get-refered-users', requireActiveSubscription as any, (req, res) => userController.getReferredUsers(req as AuthenticatedRequest, res));
router.get('/get-referals', requireActiveSubscription as any, (req, res) => userController.getReferredUsersInfo(req as AuthenticatedRequest, res));
// Monthly affiliate leaderboard. MUST stay above router.get('/:userId', ...)
// below, or Express matches this as userId === 'leaderboard' and it 404s with
// a confusing "user not found".
router.get('/leaderboard', requireActiveSubscription as any, (req, res) => userController.getLeaderboard(req as AuthenticatedRequest, res));
router.get('/leaderboard/countries', requireActiveSubscription as any, (req, res) => userController.getCountryLeaderboard(req as AuthenticatedRequest, res));
router.get('/leaderboard/filleuls', requireActiveSubscription as any, (req, res) => userController.getMyFilleulsLeaderboard(req as AuthenticatedRequest, res));
// Admin-only past-month board. Registered above '/:userId' like its sibling.
router.get('/admin/leaderboard', authorize(ADMIN_CAPABLE_ROLES) as any, (req, res) => userController.getLeaderboardForMonthAdmin(req as AuthenticatedRequest, res));
router.get('/get-products', requireActiveSubscription as any, (req, res) => userController.getUserProducts(req as AuthenticatedRequest, res));
router.get('/get-product', requireActiveSubscription as any, (req, res) => userController.getUserProduct(req as AuthenticatedRequest, res));

// --- Currency Conversion Routes (paywalled — frontend Wallet is RequireSubscription) ---
router.post('/convert-usd-to-xaf', requireActiveSubscription as any, mediumLimiter, (req, res) => userController.convertOwnUsdToXaf(req as AuthenticatedRequest, res));
router.post('/convert-xaf-to-usd', requireActiveSubscription as any, mediumLimiter, (req, res) => userController.convertOwnXafToUsd(req as AuthenticatedRequest, res));
router.get('/conversions', requireActiveSubscription as any, generalLimiter, (req, res) => userController.getConversionHistory(req as AuthenticatedRequest, res));

// --- Crypto Withdrawal Routes (paywalled) ---
router.post('/crypto/check-limits', requireActiveSubscription as any, mediumLimiter, (req, res) => userController.checkCryptoWithdrawalLimits(req as AuthenticatedRequest, res));

// --- Crypto Wallet Management Routes (paywalled) ---
router.get('/crypto/wallet', requireActiveSubscription as any, (req, res) => userController.getCryptoWallet(req as AuthenticatedRequest, res));
router.put('/crypto/wallet', requireActiveSubscription as any, mediumLimiter, (req, res) => userController.updateCryptoWallet(req as AuthenticatedRequest, res));
// Setting or changing the wallet: password + emailed code; replacing one locks withdrawals 48 h.
// PUT above only accepts the wallet already saved (409 CRYPTO_CHANGE_NEEDS_CODE otherwise).
router.post('/crypto/wallet/change', requireActiveSubscription as any, mediumLimiter, (req, res) => userController.changeCryptoWallet(req as AuthenticatedRequest, res));
router.post('/crypto/wallet/request-change', (req, res) => userController.retiredChangeCodeRoute(req as AuthenticatedRequest, res));
router.post('/crypto/wallet/confirm-change', (req, res) => userController.retiredChangeCodeRoute(req as AuthenticatedRequest, res));

// --- Public Profile View Route ---
router.get('/:userId', (req, res, next) => userController.viewUserProfile(req, res, next));
// --- End Public Profile View ---

// Request OTP for Email Change (Authenticated)
// Checks the account password, so it is limited like sign-in.
router.post('/request-change-email', strictLimiter, (req, res, next) => userController.requestChangeEmailOtp(req as AuthenticatedRequest, res, next));
// COMPLETE Email Change (Authenticated, rate limited)
router.post('/confirm-change-email', mediumLimiter, (req, res, next) => userController.confirmChangeEmail(req as AuthenticatedRequest, res, next));

// Request OTP for Phone Change (Authenticated)
router.post('/request-change-phone', (req, res, next) => userController.requestChangePhoneOtp(req as AuthenticatedRequest, res, next));
// COMPLETE Phone Change (Authenticated, rate limited)
router.post('/confirm-change-phone', mediumLimiter, (req, res, next) => userController.confirmChangePhone(req as AuthenticatedRequest, res, next));
// Mobile Money number that receives withdrawals: password + code to the account email (Security plan Phase 0).
// Email verified after payment (services/email-verification.service.ts): no pack needed.
router.post('/me/verify-email/request', strictLimiter, (req, res) => userController.requestEmailVerification(req as AuthenticatedRequest, res));
router.post('/me/verify-email/confirm', strictLimiter, (req, res) => userController.confirmEmailVerification(req as AuthenticatedRequest, res));
router.post('/me/verify-email/correct', strictLimiter, (req, res) => userController.correctUnverifiedEmail(req as AuthenticatedRequest, res));
router.post('/me/momo/change', mediumLimiter, (req, res) => userController.changeMomo(req as AuthenticatedRequest, res));
router.post('/me/momo/request-change', (req, res) => userController.retiredChangeCodeRoute(req as AuthenticatedRequest, res));
router.post('/me/momo/confirm-change', (req, res) => userController.retiredChangeCodeRoute(req as AuthenticatedRequest, res));
// Member authenticator app (Security plan Phase 3). No subscription needed to set it up.
router.get('/me/authenticator', (req, res) => userController.getAuthenticatorStatus(req as AuthenticatedRequest, res));
router.post('/me/authenticator/setup/request', strictLimiter, (req, res) => userController.requestAuthenticatorSetup(req as AuthenticatedRequest, res));
router.post('/me/authenticator/setup/start', strictLimiter, (req, res) => userController.startAuthenticatorSetup(req as AuthenticatedRequest, res));
router.post('/me/authenticator/setup/confirm', mediumLimiter, (req, res) => userController.confirmAuthenticatorSetup(req as AuthenticatedRequest, res));

// === Admin Routes ===
// Apply admin authorization middleware for these routes
router.post('/admin/fix-referrals', authenticate as any, authorize([UserRole.ADMIN]) as any, (req, res, next) => userController.adminFixReferrals(req as AuthenticatedRequest, res, next));

// Sub-admin management routes (for withdrawal admins)
import subAdminRoutes from './sub-admin.routes';
router.use('/sub-admins', subAdminRoutes);

export default router; 