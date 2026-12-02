import { Router } from 'express';
import { PaymentController } from '../controllers/payment.controller';
import { validatePaymentIntent, validatePaymentDetails } from '../middleware/validation';
import { authenticate, requireAdmin, requireServiceCaller } from '../middleware/auth.middleware';
import { requireSsoScope } from '../middleware/sso-auth.middleware';
import { requireAdminStepUp } from '../middleware/admin-step-up.middleware';
import adminController from '../controllers/admin.controller';
import { sbcLiveRefundController } from '../controllers/sbc-live-refund.controller';
import { conversionSummary, failureCsv, failureList, paymentAlerts } from '../../services/payment-conversion.service';

const router = Router();
const adminRouter = Router();
const paymentController = new PaymentController();

// --- Admin Routes --- 
adminRouter.use(authenticate);
adminRouter.use(requireAdmin);

adminRouter.get('/transactions', paymentController.adminListTransactions);

// --- Admin Stats Sub-Router ---
const statsRouter = Router();
statsRouter.get('/total-withdrawals', paymentController.adminGetTotalWithdrawals);
statsRouter.get('/total-revenue', paymentController.adminGetTotalRevenue);
statsRouter.get('/monthly-revenue', paymentController.adminGetMonthlyRevenue);
statsRouter.get('/activity-overview', paymentController.adminGetActivityOverview);

adminRouter.use('/stats', statsRouter); // Mount stats routes under /admin/stats
// --- End Admin Stats ---

adminRouter.post('/reprocess-feexpay-payments/user/:userId', paymentController.adminReprocessFeexpayUserPayments);

// Live gateway balances from payment providers
adminRouter.get('/gateway-balances/live', adminController.getGatewayBalances);

// Manual payment intent creation for recovery (activation). Needs the admin's own code (2026-12-02).
adminRouter.post('/create-manual-intent', requireAdminStepUp('manual_activation'), paymentController.createManualPaymentIntent);

// Search and recover existing payment intents
adminRouter.get('/search-payment-intent/:reference', paymentController.searchPaymentIntent);
adminRouter.post('/recover-payment-intent', requireAdminStepUp('manual_recovery'), paymentController.recoverExistingPaymentIntent);

// SBC Live refund queue — admin approves/rejects refund requests filed by SBC Live
// (or by SBC admin directly). See SbcLiveRefundService for the policy.
adminRouter.get('/sbc-live-refunds', sbcLiveRefundController.listRefunds);
adminRouter.post('/sbc-live-refunds/:id/decision', sbcLiveRefundController.decideRefund);

// Security plan Phase 10: payment conversion (funnel, providers, countries, failures). Read-only.
adminRouter.get('/conversion/summary', async (req, res) => {
    try { res.json({ success: true, data: await conversionSummary(req.query as any) }); }
    catch (err: any) { res.status(500).json({ success: false, message: err?.message || 'Conversion figures unavailable' }); }
});
adminRouter.get('/conversion/alerts', async (_req, res) => {
    try { res.json({ success: true, data: await paymentAlerts() }); }
    catch (e: any) { res.status(500).json({ success: false, message: e?.message || 'Erreur' }); }
});
adminRouter.get('/conversion/failures', async (req, res) => {
    try {
        if (req.query.format === 'csv') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="paiements-echecs.csv"');
            res.send('\ufeff' + await failureCsv(req.query as any));
            return;
        }
        res.json({ success: true, data: await failureList(req.query as any) });
    } catch (err: any) { res.status(500).json({ success: false, message: err?.message || 'Failure list unavailable' }); }
});

router.use('/admin', adminRouter);

// --- Existing Public/General Routes --- 

// Render the custom payment page
router.get('/page/:sessionId', paymentController.renderPaymentPage);
// Same as above due to errors in the frontend
router.get('/process/:sessionId', paymentController.renderPaymentPage);

// Create a new payment intent (returns URL to custom payment page)
// Sandbox checkout (preprod only — both handlers 404 unless the sandbox is active)
router.get('/sandbox/checkout/:sessionId', paymentController.renderSandboxCheckout);
router.post('/sandbox/checkout/:sessionId/resolve', paymentController.resolveSandboxCheckout);

// Service-only. Only our services create intents, and the body carries
// metadata.callbackPath / originatingService: payment-service later POSTs the
// result there WITH the service secret, and the receiver trusts that metadata.
// Open to the public, anyone could set their own amount and callback (pay 100 F,
// get a subscription) or point the callback at their own server and receive the
// secret. Members never call this; the app goes through each service.
router.post('/intents', requireServiceCaller, validatePaymentIntent, paymentController.createPaymentIntent);

// Submit payment details and initiate provider payment
router.post('/intents/:sessionId/submit', validatePaymentDetails, paymentController.submitPaymentDetails);

// SSO-driven payment intent — used by third-party apps (SBC Live) to charge users
// via SBC's providers. Requires an SSO access token with payments.write scope.
// See PaymentController.createSsoPaymentIntent for the two supported shapes
// (paid-live with beneficiaryUserId, or feature subscription with subscriptionType).
router.post('/sso/intents', requireSsoScope(['payments.write']), paymentController.createSsoPaymentIntent);

// SSO refund request — third-party files a refund. SBC admin reviews via the
// /admin/sbc-live-refunds endpoints above. Same payments.write scope.
router.post('/sso/refund-requests', requireSsoScope(['payments.write']), sbcLiveRefundController.requestRefund);

// Check payment status (useful especially for Lygos polling)
router.get('/intents/:sessionId/status', paymentController.getPaymentStatus);

// NEW Public FeexPay Status Endpoint (using sessionId)
router.get('/intents/:sessionId/feexpay-status', paymentController.getUserFeexpayStatus);

// Route for Feexpay payment webhook endpoint
router.post('/webhooks/feexpay', paymentController.handleFeexpayWebhook);

// Route for CinetPay payment webhook endpoint
router.post('/webhooks/cinetpay', paymentController.handleCinetPayWebhook);

// Webhook for CinetPay Transfer (Payout) status updates
router.post('/webhooks/cinetpay/transfer-status', paymentController.handleCinetpayTransferWebhook);

// Route for NOWPayments crypto webhook endpoint
router.post('/webhooks/nowpayments', paymentController.handleNowPaymentsWebhook);

// Route for NOWPayments payout webhook endpoint
router.post('/webhooks/nowpayments/payout', paymentController.handleNowPaymentsPayoutWebhook);

// Route for MoneyFusion payment webhook
router.post('/webhooks/moneyfusion', paymentController.handleMoneyFusionPayinWebhook);

// Route for MoneyFusion payout webhook
router.post('/webhooks/moneyfusion/payout', paymentController.handleMoneyFusionPayoutWebhook);

// --- Crypto Payment Routes ---

// Get available cryptocurrencies
router.get('/crypto/currencies', paymentController.getAvailableCryptoCurrencies);

// Get crypto payment estimate
router.post('/crypto-estimate', paymentController.getCryptoEstimate);
router.get('/crypto/estimate', paymentController.getCryptoPaymentEstimate);

// Create crypto payment intent
router.post('/crypto-payment', paymentController.createCryptoPayment);

// Get payment status
router.get('/status/:sessionId', paymentController.getPaymentStatus);

// Create crypto payout (requires authentication)
router.post('/crypto/payout', authenticate, paymentController.createCryptoPayout);

// Debug NOWPayments connection
router.get('/crypto/debug', paymentController.debugNowPayments);

export default router; 