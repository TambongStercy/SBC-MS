/**
 * Asserts the 50,000 F rule (SBC, 2026-12-17): a fraud-engine hold, and so the ID + selfie
 * check, refuses a withdrawal only for an account that already completed one withdrawal of
 * at least IDENTITY_CHECK_MIN_WITHDRAWAL_XAF. Through assertWithdrawalsNotLocked, which every
 * withdrawal path calls. Real MongoDB (a throwaway local database, dropped at the end);
 * user-service is stubbed, risk-service is a local fake that always answers `hold`.
 *
 *   npx ts-node --transpile-only src/scripts/check-identity-after-50k.ts
 */
const DB = `mongodb://127.0.0.1:27017/sbc_identity_check_${process.pid}`;
Object.assign(process.env, {
    NODE_ENV: 'development', PORT: '3003', HOST: '0.0.0.0', MONGODB_URI_PROD: DB, MONGODB_URI_DEV: DB, JWT_SECRET: 'check',
    FEEXPAY_API_KEY: 'check', FEEXPAY_SHOP_ID: 'check', MONEYFUSION_API_URL: 'http://localhost/unused', NOWPAYMENTS_API_KEY: 'check',
    PAYMENT_SERVICE_BASE_URL: 'http://localhost:3003', FRONTEND_URL: 'http://localhost:3000', SERVICE_SECRET: 'check-risk-secret',
    USER_SERVICE_URL: 'http://localhost/unused', ADVERTISING_SERVICE_URL: 'http://localhost/unused', TOMBOLA_SERVICE_URL: 'http://localhost/unused',
    NOTIFICATION_SERVICE_URL: 'http://localhost/unused', PRODUCT_SERVICE_URL: 'http://localhost/unused',
    LEDGER_TRIPLE_CHECK: 'off', NO_REFERRAL_BAN: 'off', RISK_MODE: 'enforce',
});
delete process.env.SUPPORT_SERVICE_URL;
delete process.env.RISK_FAIL_OPEN;
delete process.env.IDENTITY_CHECK_MIN_WITHDRAWAL_XAF;
import http from 'http';
import { AddressInfo } from 'net';
import mongoose from 'mongoose';

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};

const main = async () => {
    await mongoose.connect(DB);
    const paymentService = (await import('../services/payment.service')).default as any;
    const { default: Tx } = await import('../database/models/transaction.model') as any;
    const { userServiceClient } = await import('../services/clients/user.service.client');
    (userServiceClient as any).getWithdrawalLock = async () => ({ locked: false });

    const asked: any[] = [];
    const fake = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            asked.push(JSON.parse(raw || '{}'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, data: { decision: 'hold', score: 90, reasons: [{ rule: 'shared_payout_number', points: 40, detail: 'Numéro partagé' }] } }));
        });
    }).listen(0);
    process.env.RISK_SERVICE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

    const run = async (userId: any, audience: 'member' | 'admin' = 'member', attempt: any = {}) => {
        try { await paymentService.assertWithdrawalsNotLocked(userId, audience, attempt); return null; } catch (e: any) { return e; }
    };
    let n = 0;
    /** A new member with these past transactions; XAF amounts are gross (net + 2.5 %), as stored. */
    const member = async (...rows: any[]) => {
        const userId = new mongoose.Types.ObjectId();
        if (rows.length) await Tx.collection.insertMany(rows.map(r => ({
            transactionId: `T${process.pid}-${++n}`, userId, type: 'withdrawal', status: 'completed', currency: 'XAF', deleted: false, createdAt: new Date('2026-06-01'), ...r,
        })));
        return userId;
    };
    const net = (f: number) => ({ amount: f * 1.025, fee: parseFloat((f * 0.025).toFixed(2)) });

    const passes = async (label: string, id: any) => check(`not asked: ${label}`, !(await run(id)) && !(await run(id, 'admin')));
    const held = async (label: string, id: any) => {
        const e = await run(id);
        const a = await run(id, 'admin');
        check(`asked: ${label}`, e?.statusCode === 403 && e?.code === 'RISK_HOLD' && a?.statusCode === 403, e?.message);
    };

    const never = await member();
    await passes('never withdrew', never);
    check('not asked: risk-service still consulted, without `enforced` (no « retrait refusé » case)', asked.length === 2 && asked.every(a => !a.enforced));
    check('not asked: the withdrawal being requested does not count', !(await run(never, 'member', { amount: 500000, currency: 'XAF', amountXaf: 500000 })));
    await passes('one withdrawal of 49,000 F (50,225 F with fees)', await member(net(49000)));
    await passes('three withdrawals of 30,000 F (no adding up)', await member(net(30000), net(30000), net(30000)));
    for (const status of ['failed', 'cancelled', 'rejected_by_admin', 'expired', 'pending', 'processing', 'pending_admin_approval', 'pending_otp_verification']) await passes(`200,000 F ${status}`, await member({ ...net(200000), status }));
    await passes('a 200,000 F deposit', await member({ amount: 200000, type: 'deposit' }));
    await passes('a deleted 200,000 F withdrawal', await member({ ...net(200000), deleted: true }));
    await passes('a 200,000 F direct payout made by this admin', await member({ ...net(200000), metadata: { adminDirectPayout: true } }));
    await passes('99 USD crypto withdrawal', await member({ amount: 99, fee: 2.48, currency: 'USD' }));

    await held('one withdrawal of exactly 50,000 F', await member(net(50000)));
    await held('50,000 F with no fee stored', await member({ amount: 50000 }));
    await held('200,000 F once, then small ones', await member(net(200000), net(1000), net(2000)));
    await held('100 USD crypto withdrawal', await member({ amount: 100, fee: 2.5, currency: 'USD' }));
    check('asked: risk-service told it is enforced (case for support)', asked[asked.length - 1].enforced === true);

    process.env.IDENTITY_CHECK_MIN_WITHDRAWAL_XAF = '0';
    await held('setting at 0 = every account, as before', never);
    process.env.IDENTITY_CHECK_MIN_WITHDRAWAL_XAF = '100000';
    await passes('setting at 100,000: 60,000 F is under it', await member(net(60000)));
    process.env.IDENTITY_CHECK_MIN_WITHDRAWAL_XAF = 'abc';
    await held('unreadable setting = 50,000', await member(net(50000)));
    delete process.env.IDENTITY_CHECK_MIN_WITHDRAWAL_XAF;

    const exists = Tx.exists;
    Tx.exists = async () => { throw new Error('db down'); };
    await held('past withdrawals unreadable → hold kept', never);
    Tx.exists = exists;

    fake.close();
    process.env.RISK_SERVICE_URL = 'http://127.0.0.1:9';
    check('risk-service down: an account under the rule still withdraws', !(await run(never)));
    const big = await member(net(80000));
    check('risk-service down: an account over it is refused 503', (await run(big))?.statusCode === 503);

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
};

main().catch(async e => { console.error(e); await mongoose.connection.dropDatabase().catch(() => {}); process.exit(1); });
