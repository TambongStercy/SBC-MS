/**
 * Member « Vérifier ce paiement » (support recheck), the two cases added 2026-12-09:
 *  (A) a SUCCEEDED payment user-service never accepted (no creditedAt): the paid
 *      callback is sent again, once the provider confirms it;
 *  (B) a FAILED payment the provider confirms: reopened, completed through the
 *      provider's real handler (its amount check included), or put back to FAILED.
 * MoneyFusion's status endpoint and user-service's callback are local stand-ins;
 * nothing leaves the machine. The database is dropped before and after.
 *
 *   RECHECK_TEST_DB=mongodb://127.0.0.1:27017/sbc_payment_recheck_test \
 *     npx ts-node --transpile-only src/scripts/check-recheck-recover.ts
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
process.env.PORT = process.env.PORT || '59994';
process.env.HOST = process.env.HOST || '127.0.0.1';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'check-jwt';
process.env.SERVICE_SECRET = process.env.SERVICE_SECRET || 'check-secret';
process.env.FEEXPAY_API_KEY = process.env.FEEXPAY_API_KEY || 'check';
process.env.FEEXPAY_SHOP_ID = process.env.FEEXPAY_SHOP_ID || 'check';
process.env.NOWPAYMENTS_API_KEY = process.env.NOWPAYMENTS_API_KEY || 'check';
process.env.MONGODB_URI_PROD = process.env.MONGODB_URI_PROD || 'mongodb://127.0.0.1:27017/sbc_unused_test';
process.env.MONGODB_URI_DEV = process.env.MONGODB_URI_DEV || 'mongodb://127.0.0.1:27017/sbc_unused_test';
for (const v of ['USER_SERVICE_URL', 'NOTIFICATION_SERVICE_URL', 'SETTINGS_SERVICE_URL', 'PRODUCT_SERVICE_URL',
    'ADVERTISING_SERVICE_URL', 'TOMBOLA_SERVICE_URL', 'PAYMENT_SERVICE_BASE_URL', 'MONEYFUSION_API_URL', 'CINETPAY_BASE_URL', 'FEEXPAY_BASE_URL']) {
    process.env[v] = process.env[v] || 'http://127.0.0.1:1';
}
process.env.MONEYFUSION_STATUS_URL = 'http://mf.check.invalid/paiementNotif';
delete process.env.PAYMENT_SANDBOX_ENABLED;
delete process.env.MONEYFUSION_PAYIN_TRUST_WEBHOOK_SINCE;
delete process.env.PAYIN_CALLBACK_RESEND_SINCE; // the default cutoff (2026-12-01) is what is checked

import assert from 'assert';
import http from 'http';
import express from 'express';
import axios from 'axios';
import mongoose from 'mongoose';

const DB = process.env.RECHECK_TEST_DB || 'mongodb://127.0.0.1:27017/sbc_payment_recheck_test';
if (!/_test$/.test(new URL(DB).pathname.slice(1))) {
    console.error(`Refusing to run against ${DB}: the database name must end in _test`);
    process.exit(2);
}

let passed = 0;
const ok = (label: string) => { passed++; console.log(`ok  ${label}`); };
const listen = (app: express.Express) => new Promise<{ server: http.Server; port: number }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as any).port }));
});

const main = async () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    // user-service stand-in: records paid callbacks, answers what the test sets.
    const callbacks: any[] = [];
    let callbackAnswer = 200;
    const userApp = express();
    userApp.use(express.json());
    userApp.post('/api/subscriptions/webhooks/payment-confirmation', (req, res) => {
        assert.strictEqual(req.header('authorization'), `Bearer ${process.env.SERVICE_SECRET}`);
        callbacks.push(req.body);
        res.status(callbackAnswer).json({ success: callbackAnswer < 300 });
    });
    const userSrv = await listen(userApp);
    const callbackPath = `http://127.0.0.1:${userSrv.port}/api/subscriptions/webhooks/payment-confirmation`;

    // support-service stand-in (cases opened by the MoneyFusion handler).
    const cases: any[] = [];
    const supportApp = express();
    supportApp.use(express.json());
    supportApp.post('/api/support/internal/cases', (req, res) => { cases.push(req.body); res.json({ success: true, data: { created: true } }); });
    const supportSrv = await listen(supportApp);
    process.env.SUPPORT_SERVICE_URL = `http://127.0.0.1:${supportSrv.port}`;

    await mongoose.connect(DB);
    await mongoose.connection.dropDatabase();
    const PaymentIntentModel = require('../database/models/PaymentIntent').default;
    const { PaymentStatus, PaymentGateway } = require('../database/interfaces/IPaymentIntent');
    await PaymentIntentModel.syncIndexes();
    const { supportFinanceService } = require('../services/support-finance.service');

    // MoneyFusion status endpoint: answer per tokenPay.
    const mf = new Map<string, any>();
    const realGet = axios.get;
    (axios as any).get = async (url: string, cfg?: any) => {
        if (url.startsWith(process.env.MONEYFUSION_STATUS_URL!)) {
            const token = decodeURIComponent(url.split('/').pop()!);
            const data = mf.get(token);
            if (!data) return { data: { statut: false } };
            return { data: { statut: true, data } };
        }
        if (url.startsWith('http://127.0.0.1')) return realGet(url, cfg);
        throw new Error(`unexpected GET ${url}`);
    };
    const paid = (sessionId: string, montant = 2085.5, frais = 64.5) => ({ statut: 'paid', Montant: montant, frais, personal_Info: [{ sessionId, userId: 'u1' }] });

    let n = 0;
    const makeIntent = async (o: { status: string; createdAt?: Date; failure?: any; metadata?: any; mf?: any }) => {
        n++;
        const sessionId = `sess_check_${n}_${Date.now()}`;
        const token = `mf_token_${n}_${Date.now()}`;
        await PaymentIntentModel.create({
            sessionId, userId: 'u1', paymentType: 'SUBSCRIPTION', amount: 2150, currency: 'XAF',
            gateway: PaymentGateway.MONEYFUSION, gatewayPaymentId: token, status: o.status,
            ...(o.failure ? { failure: o.failure } : {}),
            metadata: {
                userId: 'u1', planId: 'CLASSIQUE', originatingService: 'user-service', callbackPath, mfPayinAmount: 2150,
                ...(o.metadata || {}),
            },
        });
        if (o.createdAt) await PaymentIntentModel.collection.updateOne({ sessionId }, { $set: { createdAt: o.createdAt } });
        if (o.mf !== undefined) mf.set(token, typeof o.mf === 'function' ? o.mf(sessionId) : o.mf);
        return { sessionId, token };
    };
    const doc = (sessionId: string) => PaymentIntentModel.findOne({ sessionId }).lean();
    const failure = { group: 'member', code: 'cancelled', step: 'provider_result', at: new Date('2026-12-05T10:00:00Z') };

    // (1) FAILED, MoneyFusion says paid and the amount matches → SUCCEEDED, callback once, credited.
    {
        callbacks.length = 0; callbackAnswer = 200;
        const { sessionId } = await makeIntent({ status: PaymentStatus.FAILED, failure, mf: (s: string) => paid(s) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-1');
        const d = await doc(sessionId);
        assert.strictEqual(r.result, 'confirmed');
        assert.strictEqual(d.status, PaymentStatus.SUCCEEDED);
        assert.strictEqual(r.recovered, true);
        assert.strictEqual(r.applied, true);
        assert.strictEqual(r.credited, true);
        assert.strictEqual(callbacks.length, 1);
        assert.strictEqual(callbacks[0].sessionId, sessionId);
        assert.strictEqual(callbacks[0].status, PaymentStatus.SUCCEEDED);
        assert.ok(d.metadata.creditedAt);
        assert.ok(!d.failure, 'failure cleared');
        assert.strictEqual(d.failureHistory.length, 1);
        assert.strictEqual(d.failureHistory[0].code, 'cancelled');
        assert.strictEqual(d.metadata.recoveredFromFailed.requestId, 'rid-1');
        assert.strictEqual(d.paidAmount, 2085.5);
        // A second recheck changes nothing and sends nothing.
        const again = await supportFinanceService.recheckPayin(sessionId, 'rid-1b');
        assert.strictEqual(again.applied, false);
        assert.strictEqual(again.recovered, false);
        assert.strictEqual(again.callbackResent, false);
        assert.strictEqual(callbacks.length, 1);
        ok('(1) FAILED payment confirmed by MoneyFusion: completed through the handler, one callback, credited; a second recheck does nothing');
    }

    // (2) FAILED, MoneyFusion says paid but too little → handler refuses, FAILED and its failure put back, case opened.
    {
        callbacks.length = 0; cases.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.FAILED, failure, mf: (s: string) => paid(s, 1000, 30) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-2');
        const d = await doc(sessionId);
        assert.strictEqual(r.result, 'confirmed');
        assert.strictEqual(d.status, PaymentStatus.FAILED);
        assert.strictEqual(r.recovered, false);
        assert.strictEqual(r.applied, false);
        assert.strictEqual(callbacks.length, 0);
        assert.strictEqual(d.failure.code, 'cancelled', 'failure restored');
        assert.strictEqual((d.failureHistory || []).length, 0, 'no duplicate in the history');
        assert.strictEqual(d.metadata.recoveredFromFailed.outcome, 'not_applied');
        assert.ok(d.metadata.mfReview, 'sent to review by the handler');
        await new Promise((res) => setTimeout(res, 300));
        assert.ok(cases.some((c) => c.type === 'amount_mismatch' && c.subject?.sessionId === sessionId), 'amount case opened');
        ok('(2) FAILED payment "paid" for too little: the handler refuses it, FAILED and its reason come back, a case is opened');
    }

    // (3) FAILED, MoneyFusion says failed → untouched.
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.FAILED, failure, mf: { statut: 'failure' } });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-3');
        const d = await doc(sessionId);
        assert.strictEqual(r.result, 'failed');
        assert.strictEqual(d.status, PaymentStatus.FAILED);
        assert.ok(!d.metadata.recoveredFromFailed);
        assert.strictEqual(callbacks.length, 0);
        ok('(3) FAILED payment MoneyFusion also calls failed: nothing changes');
    }

    // (4) SUCCEEDED, never credited, recent: callback refused once, then accepted on the next recheck.
    {
        callbacks.length = 0; callbackAnswer = 500;
        const { sessionId } = await makeIntent({ status: PaymentStatus.SUCCEEDED, mf: (s: string) => paid(s) });
        const r1 = await supportFinanceService.recheckPayin(sessionId, 'rid-4a');
        assert.strictEqual(r1.callbackResent, true);
        assert.strictEqual(r1.credited, false);
        assert.strictEqual(r1.applied, false);
        assert.strictEqual(callbacks.length, 1);
        assert.ok(!(await doc(sessionId)).metadata.creditedAt);
        callbackAnswer = 200;
        const r2 = await supportFinanceService.recheckPayin(sessionId, 'rid-4b');
        assert.strictEqual(r2.callbackResent, true);
        assert.strictEqual(r2.credited, true);
        assert.strictEqual(callbacks.length, 2);
        assert.ok((await doc(sessionId)).metadata.creditedAt);
        const r3 = await supportFinanceService.recheckPayin(sessionId, 'rid-4c');
        assert.strictEqual(r3.callbackResent, false);
        assert.strictEqual(r3.credited, true);
        assert.strictEqual(callbacks.length, 2, 'never sent once credited');
        ok('(4) SUCCEEDED payment never credited: callback sent again on each recheck until user-service accepts it, then never');
    }

    // (5) SUCCEEDED, never credited, but MoneyFusion does not confirm → nothing sent.
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.SUCCEEDED, mf: { statut: 'pending' } });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-5');
        assert.strictEqual(r.result, 'pending');
        assert.strictEqual(r.callbackResent, false);
        assert.strictEqual(r.credited, undefined, 'no callback by this recheck: unknown');
        assert.strictEqual(callbacks.length, 0);
        ok('(5) SUCCEEDED payment not credited, provider not confirming: no callback');
    }

    // (6) SUCCEEDED before the cutoff (no stamp existed then) → never resent, credited unknown.
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.SUCCEEDED, createdAt: new Date('2026-11-20T10:00:00Z'), mf: (s: string) => paid(s) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-6');
        assert.strictEqual(r.callbackResent, false);
        assert.strictEqual(r.credited, undefined);
        assert.strictEqual(callbacks.length, 0);
        ok('(6) SUCCEEDED payment from before PAYIN_CALLBACK_RESEND_SINCE: never resent, credited unknown');
    }

    // (7) SUCCEEDED for another service → not resent by the member check.
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.SUCCEEDED, metadata: { originatingService: 'event-service' }, mf: (s: string) => paid(s) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-7');
        assert.strictEqual(r.callbackResent, false);
        assert.strictEqual(callbacks.length, 0);
        ok('(7) SUCCEEDED payment of another service: not resent');
    }

    // (8) Two rechecks of the same FAILED-but-paid payment at once → one completion, one callback.
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.FAILED, failure, mf: (s: string) => paid(s) });
        const rs = await Promise.all([1, 2, 3].map((i) => supportFinanceService.recheckPayin(sessionId, `rid-8-${i}`)));
        const d = await doc(sessionId);
        assert.strictEqual(d.status, PaymentStatus.SUCCEEDED);
        assert.strictEqual(callbacks.length, 1, 'one callback');
        assert.ok(rs.filter((r: any) => r.recovered).length <= 1);
        assert.ok(rs.every((r: any) => r.credited !== false), 'a losing recheck never reports « not credited »');
        assert.strictEqual(d.failureHistory.length, 1);
        ok('(8) three rechecks at once on a FAILED-but-paid payment: completed once, one callback');
    }

    // (9) Still pending, MoneyFusion says paid → completed as before (regression).
    {
        callbacks.length = 0;
        const { sessionId } = await makeIntent({ status: PaymentStatus.PENDING_PROVIDER, mf: (s: string) => paid(s) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-9');
        assert.strictEqual((await doc(sessionId)).status, PaymentStatus.SUCCEEDED);
        assert.strictEqual(r.applied, true);
        assert.strictEqual(r.recovered, false);
        assert.strictEqual(r.credited, true);
        assert.strictEqual(callbacks.length, 1);
        ok('(9) pending payment confirmed: completed by the handler as before');
    }

    // (10) PAYIN_CALLBACK_RESEND_SINCE=off → no resend at all.
    {
        callbacks.length = 0;
        process.env.PAYIN_CALLBACK_RESEND_SINCE = 'off';
        const { sessionId } = await makeIntent({ status: PaymentStatus.SUCCEEDED, mf: (s: string) => paid(s) });
        const r = await supportFinanceService.recheckPayin(sessionId, 'rid-10');
        assert.strictEqual(r.callbackResent, false);
        assert.strictEqual(r.credited, undefined);
        assert.strictEqual(callbacks.length, 0);
        delete process.env.PAYIN_CALLBACK_RESEND_SINCE;
        ok('(10) PAYIN_CALLBACK_RESEND_SINCE=off turns the resend off');
    }

    // (11) Sandbox (preprod): MoneyFusion's sandbox answer carries no raw reply; the handler asks the
    // sandbox itself, so a FAILED-but-paid and a pending payment both complete.
    {
        const config = require('../config').default;
        config.sandboxEnabled = true;
        try {
            callbacks.length = 0; callbackAnswer = 200;
            const sbx = () => `SBX-success-${Date.now() - 60_000}-${Math.random().toString(36).slice(2, 8)}`;
            const failedOne = await makeIntent({ status: PaymentStatus.FAILED, failure });
            await PaymentIntentModel.updateOne({ sessionId: failedOne.sessionId }, { $set: { gatewayPaymentId: sbx() } });
            const r1 = await supportFinanceService.recheckPayin(failedOne.sessionId, 'rid-11a');
            assert.strictEqual(r1.result, 'confirmed');
            assert.strictEqual(r1.recovered, true);
            assert.strictEqual((await doc(failedOne.sessionId)).status, PaymentStatus.SUCCEEDED);
            const pendingOne = await makeIntent({ status: PaymentStatus.PENDING_PROVIDER });
            await PaymentIntentModel.updateOne({ sessionId: pendingOne.sessionId }, { $set: { gatewayPaymentId: sbx() } });
            const r2 = await supportFinanceService.recheckPayin(pendingOne.sessionId, 'rid-11b');
            assert.strictEqual(r2.applied, true);
            assert.strictEqual((await doc(pendingOne.sessionId)).status, PaymentStatus.SUCCEEDED);
            assert.strictEqual(callbacks.length, 2);
        } finally {
            config.sandboxEnabled = false;
        }
        ok('(11) sandbox MoneyFusion (no raw answer): FAILED-but-paid recovered and pending completed');
    }

    // (12) A real MoneyFusion reference whose status answer has no raw reply is never replayed.
    {
        callbacks.length = 0;
        const { sessionId, token } = await makeIntent({ status: PaymentStatus.PENDING_PROVIDER });
        const pv = require('../services/provider-verification.service');
        const real = pv.verifyPayinAtProvider;
        const sf = require('../services/support-finance.service');
        // Stand-in answer without details (as if the provider module had returned none).
        const realGet2 = (axios as any).get;
        (axios as any).get = async (url: string, cfg?: any) => url.includes(token)
            ? { data: { statut: true, data: { statut: 'paid', Montant: 2085.5, frais: 64.5 } } }
            : realGet2(url, cfg);
        try {
            // Drop `raw` by replaying through the private method with an answer lacking details.
            await (sf.supportFinanceService as any).replayHandler(await doc(sessionId), { result: 'confirmed', provider: 'moneyfusion', providerStatus: 'paid', providerRef: token }, 'rid-12');
            assert.strictEqual((await doc(sessionId)).status, PaymentStatus.PENDING_PROVIDER, 'not applied without the status answer');
            assert.strictEqual(callbacks.length, 0);
        } finally {
            (axios as any).get = realGet2;
            void real;
        }
        ok('(12) real MoneyFusion reference without a status answer: not replayed');
    }

    console.log(`\nALL PASSED (${passed})`);
    for (const s of [userSrv.server, supportSrv.server]) s.close();
};

main().then(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    process.exit(0);
}).catch(async (err) => {
    console.error('FAILED:', err);
    await mongoose.connection.dropDatabase().catch(() => undefined);
    process.exit(1);
});
