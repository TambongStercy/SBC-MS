/**
 * SBC Invest, phase 1: accounts, reservations, purchases (SBC balance and Mobile Money), late
 * payments, refunds, counters. End-to-end against a real MongoDB and the real HTTP app;
 * user-service, payment-service and notification-service are one stub HTTP server that keeps
 * the real services' exactly-once-per-reference behaviour.
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_invest_check \
 *     npx ts-node --transpile-only src/scripts/check-invest-p1.ts
 *
 * The database named in CHECK_MONGO_URI is dropped at the start: never point it at real data.
 */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_invest_check';
if (!/check|test/i.test(URI)) { console.error('CHECK_MONGO_URI must name a check/test database.'); process.exit(2); }
const SECRET = 'check-service-secret-0123456789abcdef';
const JWT = 'check-jwt-secret-0123456789abcdef';

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};

// ---------------- stub of user-, payment- and notification-service ----------------
const stub = express();
stub.use(express.json());
stub.use((req, res, next) => {
    if (req.header('authorization') !== `Bearer ${SECRET}`) { res.status(401).json({ success: false }); return; }
    next();
});
const accountUsers = new Map<string, { userId: string; referralCode: string }>();
const buyers = new Map<string, { country?: string; frozen?: boolean; unavailable?: boolean }>();
const balances = new Map<string, number>();
const spends = new Map<string, { userId: string; amount: number }>();
const refunds = new Set<string>();
const deposits = new Map<string, number>();
const intents = new Map<string, { status: string; amount: number; userId: string; metadata: any }>();
const pushes: string[] = [];
let failNextSpend = false;
let sess = 0;
let userSeq = 0;

stub.post('/api/users/internal/invest/accounts', (req, res) => {
    const { accountId, referralCode } = req.body;
    if (!accountUsers.has(accountId)) {
        if (referralCode === 'taken') { res.status(409).json({ success: false, code: 'REFERRAL_CODE_TAKEN', message: 'Ce code de parrainage est déjà pris.' }); return; }
        accountUsers.set(accountId, { userId: `a${String(++userSeq).padStart(23, '0')}`, referralCode: referralCode || `inv${userSeq}` });
    }
    res.json({ success: true, data: { ...accountUsers.get(accountId), name: req.body.name } });
});
stub.post('/api/users/internal/invest/buyers', (req, res) => {
    res.json({ success: true, data: (req.body.userIds as string[]).map((id) => ({
        _id: id, name: `M${id.slice(-3)}`, country: buyers.get(id)?.country ?? 'CM', unavailable: Boolean(buyers.get(id)?.unavailable),
        frozen: Boolean(buyers.get(id)?.frozen), investAccount: [...accountUsers.values()].some((u) => u.userId === id),
    })) });
});
let usedOnce = false;
stub.post('/api/users/internal/:id/authenticator/verify', (req, res) => {
    if (req.body.action !== 'invest_purchase') { res.status(400).json({ success: false, message: 'Unknown action.' }); return; }
    if (req.body.code === '111111') { res.json({ success: true, data: { ok: true } }); return; }
    if (req.body.code === '333333' && !usedOnce) { usedOnce = true; res.json({ success: true, data: { ok: true } }); return; } // once, like the real service
    res.status(400).json({ success: false, message: 'Code incorrect.' });
});
stub.post('/api/users/internal/admin-step-up', (req, res) => {
    if (req.body.code === '222222' && req.body.sid) { res.json({ success: true, data: { until: new Date(Date.now() + 600_000).toISOString(), method: 'totp' } }); return; }
    res.status(403).json({ success: false, code: req.body.code ? 'ADMIN_CODE_INVALID' : 'ADMIN_CODE_REQUIRED', message: 'Code requis.' });
});
stub.post('/api/payments/intents', (req, res) => {
    const id = `sess-${++sess}`;
    intents.set(id, { status: 'PENDING_USER_INPUT', amount: req.body.amount, userId: req.body.userId, metadata: req.body.metadata });
    res.json({ success: true, data: { sessionId: id } });
});
stub.get('/api/internal/intents/:id', (req, res) => {
    const i = intents.get(req.params.id);
    if (!i) { res.status(404).json({ success: false }); return; }
    res.json({ success: true, data: { sessionId: req.params.id, status: i.status, amount: i.amount, currency: 'XAF', paymentType: 'INVEST_PARTS', metadata: i.metadata } });
});
stub.post('/api/internal/balance-spend', (req, res) => {
    const { userId, amount, reference } = req.body;
    if (failNextSpend) { failNextSpend = false; res.status(500).json({ success: false, message: 'boom' }); return; }
    if (spends.has(reference)) { res.json({ success: true, data: { transactionId: `t-${reference}` } }); return; }
    const b = balances.get(userId) ?? 0;
    if (b < amount) { res.status(409).json({ success: false, message: 'Solde SBC insuffisant.' }); return; }
    balances.set(userId, b - amount);
    spends.set(reference, { userId, amount });
    res.json({ success: true, data: { transactionId: `t-${reference}` } });
});
stub.post('/api/internal/balance-refund', (req, res) => {
    const s = spends.get(req.body.reference);
    if (!s) { res.json({ success: true, data: null }); return; }
    if (!refunds.has(req.body.reference)) { refunds.add(req.body.reference); balances.set(s.userId, (balances.get(s.userId) ?? 0) + s.amount); }
    res.json({ success: true, data: { transactionId: `r-${req.body.reference}` } });
});
stub.post('/api/internal/deposit', (req, res) => {
    const ref = req.body.metadata?.reference;
    if (ref && !deposits.has(ref)) { deposits.set(ref, req.body.amount); balances.set(req.body.userId, (balances.get(req.body.userId) ?? 0) + req.body.amount); }
    res.json({ success: true, data: { transactionId: `d-${ref}`, status: 'completed' } });
});
stub.post('/api/notifications/push/internal/send', (req, res) => { pushes.push(req.body.tag); res.json({ success: true, data: {} }); });

const listen = (app: express.Express) => new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });

async function main() {
    const stubServer = await listen(stub);
    const stubUrl = `http://127.0.0.1:${(stubServer.address() as AddressInfo).port}`;
    Object.assign(process.env, {
        MONGODB_URI: URI, SERVICE_SECRET: SECRET, JWT_SECRET: JWT, USER_SERVICE_URL: stubUrl, PAYMENT_SERVICE_URL: stubUrl,
        NOTIFICATION_SERVICE_URL: stubUrl, INVEST_SALES_MODE: 'off', INVEST_JOBS_DISABLED: 'true', LOG_LEVEL: 'fatal',
    });
    /* eslint-disable @typescript-eslint/no-var-requires */
    const mongoose = require('mongoose');
    const jwt = require('jsonwebtoken');
    const axios = require('axios');
    const { config } = require('../config');
    const { createApp } = require('../server');
    const models = require('../database/models');
    const jobs = require('../services/jobs');
    const { InvestAccount, InvestHolding, InvestPurchase, PurchaseStatus } = models;

    await mongoose.connect(URI);
    await mongoose.connection.db.dropDatabase();
    await Promise.all([InvestAccount.syncIndexes(), InvestHolding.syncIndexes(), InvestPurchase.syncIndexes()]);
    const appServer = await listen(createApp());
    const base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
    const api = axios.create({ baseURL: base, validateStatus: () => true });

    const oid = () => new mongoose.Types.ObjectId().toString();
    const ADMIN = oid();
    const adminTok = jwt.sign({ userId: ADMIN, role: 'admin', asid: 'sess-admin' }, JWT, { expiresIn: '1h' });
    const tok = (id: string) => jwt.sign({ userId: id, role: 'user' }, JWT, { expiresIn: '1h' });
    const as = (t: string) => ({ headers: { Authorization: `Bearer ${t}` } });
    let k = 0;
    const key = () => `key-${Date.now()}-${++k}`;
    const callback = (sessionId: string, status: string, secret = SECRET) =>
        api.post('/api/invest/internal/payment-confirmation', { sessionId, status }, { headers: { Authorization: `Bearer ${secret}` } });
    const acc = async (id: string) => (await InvestAccount.findById(id).lean())!;
    const holding = async (a: string, u: string) => InvestHolding.findOne({ accountId: a, userId: u }).lean();

    // ---------- admin: create, edit, sheet, open ----------
    let r = await api.post('/api/invest/admin/accounts', { name: 'Compte test', totalParts: 100, unitPrice: 1000, maxSharePct: 10 }, as(tok(oid())));
    check('a member token cannot use admin routes', r.status === 403);
    r = await api.post('/api/invest/admin/accounts', { name: 'Compte test', description: 'Un compte', totalParts: 100, unitPrice: 1000, maxSharePct: 10, referralCode: 'taken' }, as(adminTok));
    check('create: account kept as draft when the referral code is taken', r.status === 201 && r.data.data.provisioning === 'failed' && r.data.data.account.userId === null, JSON.stringify(r.data).slice(0, 200));
    const A1 = r.data.data.account._id;
    check('create: per-member cap = 10% of 100 parts', r.data.data.account.maxPartsPerMember === 10 && r.data.data.account.maxPartsPerPurchase === 10);
    r = await api.post(`/api/invest/admin/accounts/${A1}/provision`, { referralCode: 'sbcinvest1' }, as(adminTok));
    check('provision retry creates the SBC account with the chosen code', r.status === 200 && r.data.data.referralCode === 'sbcinvest1' && !!r.data.data.userId);
    const A1_USER = r.data.data.userId;
    r = await api.post(`/api/invest/admin/accounts/${A1}/open`, { adminCode: '222222' }, as(adminTok));
    check('open refused without an information sheet', r.status === 409 && r.data.code === 'INFO_SHEET_MISSING');
    r = await api.put(`/api/invest/admin/accounts/${A1}/info-sheet`, { text: 'x'.repeat(250) }, as(adminTok));
    check('information sheet version 1', r.status === 200 && r.data.data.infoSheet.version === 1);
    r = await api.post(`/api/invest/admin/accounts/${A1}/open`, {}, as(adminTok));
    check('open needs the admin code', r.status === 403 && r.data.code === 'ADMIN_CODE_REQUIRED');
    r = await api.post(`/api/invest/admin/accounts/${A1}/open`, { adminCode: '222222' }, as(adminTok));
    check('open with the admin code', r.status === 200 && r.data.data.status === 'selling');
    r = await api.patch(`/api/invest/admin/accounts/${A1}`, { unitPrice: 500 }, as(adminTok));
    check('terms locked once on sale', r.status === 409 && r.data.code === 'TERMS_LOCKED');
    r = await api.patch(`/api/invest/admin/accounts/${A1}`, { description: 'Nouvelle description' }, as(adminTok));
    check('description still editable on sale', r.status === 200 && r.data.data.description === 'Nouvelle description');

    // ---------- sales gate ----------
    const M1 = oid();
    balances.set(M1, 10_000);
    const buy = (m: string, a: string, body: Record<string, unknown>) =>
        api.post(`/api/invest/accounts/${a}/purchases`, { idempotencyKey: key(), infoSheetVersion: 1, ...body }, as(tok(m)));
    r = await buy(M1, A1, { parts: 3, method: 'balance', authCode: '111111' });
    check('sales off: refused (423)', r.status === 423 && r.data.code === 'SALES_CLOSED');
    // The admin opens and closes the sales; until then the .env decides.
    const sw = (what: string, body: object) => api.post(`/api/invest/admin/settings/${what}`, body, as(adminTok));
    r = await sw('sales', { open: true });
    check('switch: needs the admin code', r.status === 403 && r.data.code === 'ADMIN_CODE_REQUIRED', r.data);
    r = await sw('sales', { open: true, adminCode: '222222' });
    check('switch: an admin opens the sales to everyone', r.status === 200 && r.data.data.sales === 'on' && Boolean(r.data.data.salesChange?.at), r.data);
    check('switch: members see it', (await api.get('/api/invest/accounts', as(tok(M1)))).data.data?.salesOpen === true);
    r = await sw('sales', { open: false, adminCode: '222222' });
    check('switch: closing needs a reason', r.status === 400 && r.data.code === 'REASON_REQUIRED', r.data);
    r = await sw('sales', { open: false, reason: 'Pause pour vérification.', adminCode: '222222' });
    check('switch: closed again, resale untouched', r.status === 200 && r.data.data.sales === 'off' && r.data.data.resale.mode === 'off', r.data);
    check('switch: members no longer see it', (await api.get('/api/invest/accounts', as(tok(M1)))).data.data?.salesOpen === false);
    check('switch: the purchase itself is refused', (await buy(M1, A1, { parts: 1, method: 'balance', authCode: '111111' })).data.code === 'SALES_CLOSED');
    check('switch: a member cannot use it', (await api.post('/api/invest/admin/settings/sales', { open: true, adminCode: '222222' }, as(tok(M1)))).status === 403);
    check('switch: unknown one refused', (await sw('payouts', { open: true, adminCode: '222222' })).status === 404);
    check('switch: both changes are in the journal', (await api.get('/api/invest/admin/audit?scope=admin', as(adminTok))).data.data.entries.filter((e: any) => /^sales\.(opened|closed)_to_all$/.test(e.action)).length === 2);
    await require('../database/models').InvestSetting.deleteMany({}); await require('../services/switches.service').refreshSwitches();
    config.sales.mode = 'allowlist';
    r = await buy(M1, A1, { parts: 3, method: 'balance', authCode: '111111' });
    check('allowlist: a member not listed is refused', r.status === 423);
    config.sales.mode = 'on';
    r = await api.get('/api/invest/accounts', as(tok(M1)));
    check('member list shows the account without its referral code', r.status === 200 && r.data.data.accounts.length === 1 && r.data.data.accounts[0].referralCode === undefined && r.data.data.salesOpen === true && r.data.data.holder === false);

    // ---------- balance purchase ----------
    r = await buy(M1, A1, { parts: 3, method: 'balance' });
    check('balance purchase needs the authenticator code', r.status === 403 && r.data.code === 'AUTHENTICATOR_CODE_REQUIRED');
    r = await buy(M1, A1, { parts: 3, method: 'balance', authCode: '999999' });
    check('a wrong code is refused before anything is reserved', r.status === 400 && (await acc(A1)).reservedParts === 0);
    r = await buy(M1, A1, { parts: 3, method: 'balance', authCode: '111111', infoSheetVersion: 0 });
    check('an old information sheet is refused', r.status === 409 && r.data.code === 'INFO_SHEET_CHANGED');
    const k1 = key();
    r = await api.post(`/api/invest/accounts/${A1}/purchases`, { idempotencyKey: k1, infoSheetVersion: 1, parts: 3, method: 'balance', authCode: '111111' }, as(tok(M1)));
    check('balance purchase paid', r.status === 201 && r.data.data.purchase.status === 'paid', JSON.stringify(r.data).slice(0, 200));
    r = await api.post(`/api/invest/accounts/${A1}/purchases`, { idempotencyKey: k1, infoSheetVersion: 1, parts: 3, method: 'balance', authCode: '111111' }, as(tok(M1)));
    check('same key → same purchase, debited once', r.status === 201 && balances.get(M1) === 7000 && spends.size === 1);
    let a = await acc(A1);
    let h = await holding(A1, M1);
    check('counters: 3 sold, 0 reserved; holding 3', a.soldParts === 3 && a.reservedParts === 0 && h?.parts === 3 && h?.reservedParts === 0);

    r = await buy(M1, A1, { parts: 8, method: 'balance', authCode: '111111' });
    check('member cap: 7 more at most', r.status === 409 && r.data.code === 'MEMBER_CAP_REACHED' && r.data.details.remaining === 7);
    check('cap refusal leaves nothing reserved', (await acc(A1)).reservedParts === 0 && (await holding(A1, M1))?.reservedParts === 0);

    const M2 = oid();
    balances.set(M2, 1500);
    r = await buy(M2, A1, { parts: 2, method: 'balance', authCode: '111111' });
    check('insufficient balance → refused, parts released', r.status === 409 && r.data.code === 'INSUFFICIENT_BALANCE' && (await acc(A1)).reservedParts === 0);

    buyers.set(M2, { frozen: true });
    r = await buy(M2, A1, { parts: 1, method: 'mobile_money' });
    check('frozen member refused', r.status === 403 && r.data.code === 'ACCOUNT_FROZEN');
    buyers.set(M2, { country: 'FR' });
    await InvestAccount.updateOne({ _id: A1 }, { $set: { allowedCountries: ['CM', 'CI'] } });
    r = await buy(M2, A1, { parts: 1, method: 'mobile_money' });
    check('country outside the list refused', r.status === 403 && r.data.code === 'COUNTRY_NOT_ALLOWED');
    buyers.delete(M2);
    r = await buy(A1_USER, A1, { parts: 1, method: 'mobile_money' });
    check('the investment account itself cannot buy', r.status === 403);

    // ---------- Mobile Money purchase + callbacks ----------
    r = await buy(M2, A1, { parts: 4, method: 'mobile_money' });
    const p2 = r.data.data.purchase._id;
    const s2 = r.data.data.sessionId;
    check('Mobile Money purchase: 4 parts reserved, intent opened', r.status === 201 && r.data.data.purchase.status === 'pending' && !!s2 && (await acc(A1)).reservedParts === 4);
    check('the intent calls back invest-service directly', intents.get(s2)!.metadata.callbackPath.endsWith('/api/invest/internal/payment-confirmation') && intents.get(s2)!.metadata.investPurchaseId === p2);
    r = await buy(M2, A1, { parts: 1, method: 'mobile_money' });
    check('one waiting purchase per member and account', r.status === 409 && r.data.code === 'PURCHASE_PENDING' && r.data.details.purchaseId === p2);
    r = await callback(s2, 'PROCESSING');
    check('an intermediate status leaves the reservation alone', r.data.data.outcome === 'ignored' && (await InvestPurchase.findById(p2).lean()).status === 'pending');
    r = await callback(s2, 'SUCCEEDED', 'wrong-secret');
    check('callback without the service secret refused', r.status === 401);
    r = await callback(s2, 'SUCCEEDED');
    check('a success the intent does not confirm is ignored', r.data.data.handled === false && (await InvestPurchase.findById(p2).lean()).status === 'pending');
    intents.get(s2)!.status = 'SUCCEEDED';
    await Promise.all([callback(s2, 'SUCCEEDED'), callback(s2, 'SUCCEEDED'), callback(s2, 'SUCCEEDED')]);
    a = await acc(A1);
    h = await holding(A1, M2);
    const p2doc = await InvestPurchase.findById(p2).lean();
    check('three callbacks at once: paid once', p2doc.status === 'paid' && a.soldParts === 7 && a.reservedParts === 0 && h?.parts === 4 && h?.reservedParts === 0, `sold ${a.soldParts} reserved ${a.reservedParts} holding ${h?.parts}`);
    r = await callback(s2, 'FAILED');
    check('a late FAILED never undoes a paid purchase', (await InvestPurchase.findById(p2).lean()).status === 'paid');

    // ---------- expiry, cancel, late payments ----------
    const M3 = oid();
    r = await buy(M3, A1, { parts: 5, method: 'mobile_money' });
    const p3 = r.data.data.purchase._id;
    const s3 = r.data.data.sessionId;
    await InvestPurchase.updateOne({ _id: p3 }, { $set: { reservedUntil: new Date(Date.now() - 1000) } });
    await jobs.expireReservations();
    check('unpaid reservation expires and is released', (await InvestPurchase.findById(p3).lean()).status === 'expired' && (await acc(A1)).reservedParts === 0 && (await holding(A1, M3))?.reservedParts === 0);
    intents.get(s3)!.status = 'SUCCEEDED';
    await callback(s3, 'SUCCEEDED');
    a = await acc(A1);
    check('late payment with room left → parts (late)', (await InvestPurchase.findById(p3).lean()).status === 'paid' && a.soldParts === 12 && (await holding(A1, M3))?.parts === 5);

    const M4 = oid();
    r = await buy(M4, A1, { parts: 2, method: 'mobile_money' });
    const p4 = r.data.data.purchase._id;
    const s4 = r.data.data.sessionId;
    r = await api.post(`/api/invest/me/purchases/${p4}/cancel`, {}, as(tok(M1)));
    check('another member cannot cancel it', r.status === 404);
    r = await api.post(`/api/invest/me/purchases/${p4}/cancel`, {}, as(tok(M4)));
    check('member cancels: parts back on sale', r.data.data.status === 'cancelled' && (await acc(A1)).reservedParts === 0);
    // Fill the account to the last part, then M4's payment arrives anyway.
    const fillers: string[] = [];
    for (let i = 0; (await acc(A1)).soldParts < 100; i++) {
        const m = oid();
        fillers.push(m);
        const left = 100 - (await acc(A1)).soldParts;
        const rr = await buy(m, A1, { parts: Math.min(10, left), method: 'mobile_money' });
        intents.get(rr.data.data.sessionId)!.status = 'SUCCEEDED';
        await callback(rr.data.data.sessionId, 'SUCCEEDED');
    }
    check('account sold out at exactly 100', (await acc(A1)).soldParts === 100);
    intents.get(s4)!.status = 'SUCCEEDED';
    await callback(s4, 'SUCCEEDED');
    await callback(s4, 'SUCCEEDED');
    const p4doc = await InvestPurchase.findById(p4).lean();
    check('late payment with no parts left → refunded to the SBC balance once', p4doc.status === 'refunded' && deposits.get(`invest-refund:${p4}`) === 2000 && balances.get(M4) === 2000 && (await acc(A1)).soldParts === 100);
    r = await buy(oid(), A1, { parts: 1, method: 'mobile_money' });
    check('sold out: new purchase refused', r.status === 409 && r.data.code === 'NOT_ENOUGH_PARTS');

    // ---------- concurrency: 40 members rush 20 parts ----------
    r = await api.post('/api/invest/admin/accounts', { name: 'Compte rush', totalParts: 20, unitPrice: 500, maxSharePct: 50 }, as(adminTok));
    const A2 = r.data.data.account._id;
    await api.put(`/api/invest/admin/accounts/${A2}/info-sheet`, { text: 'y'.repeat(250) }, as(adminTok));
    r = await api.post(`/api/invest/admin/accounts/${A2}/open`, { adminCode: '222222' }, as(adminTok));
    check('second account opened', r.status === 200, JSON.stringify(r.data).slice(0, 200));
    const rush = Array.from({ length: 40 }, () => oid());
    const results = await Promise.all(rush.map((m) => buy(m, A2, { parts: 3, method: 'mobile_money' })));
    const ok = results.filter((x: any) => x.status === 201).length;
    a = await acc(A2);
    check('rush: never more reserved than exists', a.reservedParts + a.soldParts <= 20 && ok === 6 && a.reservedParts === 18, `ok ${ok} reserved ${a.reservedParts}`);
    const one = results.find((x: any) => x.status === 409);
    check('rush: the others are told how many are left', one?.data.code === 'NOT_ENOUGH_PARTS' && one?.data.details.available === 2);

    // ---------- unknown balance outcome → sweeper ----------
    const M5 = oid();
    balances.set(M5, 5000);
    failNextSpend = true;
    r = await buy(M5, A2, { parts: 2, method: 'balance', authCode: '111111' });
    const p5 = r.data.data.purchase._id;
    check('balance outcome unknown: purchase stays pending', r.status === 201 && r.data.data.purchase.status === 'pending');
    await InvestPurchase.updateOne({ _id: p5 }, { $set: { balanceAttemptAt: new Date(Date.now() - 5 * 60_000) } });
    await jobs.sweepBalancePayments();
    check('sweeper pays it once with the same reference', (await InvestPurchase.findById(p5).lean()).status === 'paid' && balances.get(M5) === 4000);

    // ---------- recount ----------
    await InvestAccount.updateOne({ _id: A2 }, { $set: { soldParts: 7, reservedParts: 0 } });
    await InvestPurchase.updateMany({ accountId: A2 }, { $set: { updatedAt: new Date(Date.now() - 10 * 60_000) } }, { timestamps: false });
    await InvestHolding.updateOne({ accountId: A2, userId: M5 }, { $set: { parts: 9 } });
    await jobs.recountCounters();
    check('a holding that just changed is not touched', (await holding(A2, M5))?.parts === 9);
    await InvestHolding.collection.updateOne({ accountId: new mongoose.Types.ObjectId(A2), userId: new mongoose.Types.ObjectId(M5) }, { $set: { updatedAt: new Date(0) } });
    const off = await jobs.recountCounters();
    a = await acc(A2);
    check('recount repairs counters from the purchases when quiet', off >= 1 && a.soldParts === 2 && a.reservedParts === 18 && (await holding(A2, M5))?.parts === 2, `sold ${a.soldParts} reserved ${a.reservedParts}`);
    check('recount leaves a sound account alone', (await jobs.recountCounters()) === 0);

    // ---------- member reads, admin reads ----------
    r = await api.get('/api/invest/me/holdings', as(tok(M1)));
    check('my holdings', r.status === 200 && r.data.data[0].parts === 3 && r.data.data[0].sharePct === 3);
    r = await api.get('/api/invest/me/purchases', as(tok(M1)));
    check('my purchases', r.status === 200 && r.data.data.purchases.length >= 1);
    r = await api.get(`/api/invest/admin/accounts/${A1}/holders`, as(adminTok));
    check('admin holders, biggest first, with names', r.status === 200 && r.data.data.holders[0].parts === 10 && !!r.data.data.holders[0].name);
    r = await api.get(`/api/invest/admin/accounts/${A1}`, as(adminTok));
    check('admin detail: collected amount = paid purchases', r.status === 200 && r.data.data.amountCollected === 100 * 1000, String(r.data.data.amountCollected));

    // ---------- the same tap sent twice at once ----------
    r = await api.post('/api/invest/admin/accounts', { name: 'Compte double', totalParts: 100, unitPrice: 1000 }, as(adminTok));
    const A3 = r.data.data.account._id;
    await api.put(`/api/invest/admin/accounts/${A3}/info-sheet`, { text: 'x'.repeat(250) }, as(adminTok));
    await api.post(`/api/invest/admin/accounts/${A3}/open`, { adminCode: '222222' }, as(adminTok));
    for (const [label, extra] of [['Mobile Money', { method: 'mobile_money' }], ['balance', { method: 'balance', authCode: '333333' }]] as const) {
        const M = oid();
        balances.set(M, 5000);
        const body = { idempotencyKey: key(), infoSheetVersion: 1, parts: 1, ...extra };
        const taps = await Promise.all([1, 2, 3].map(() => api.post(`/api/invest/accounts/${A3}/purchases`, body, as(tok(M)))));
        const ids = new Set(taps.map((t: any) => t.data?.data?.purchase?._id));
        check(`${label}: three identical taps at once → one purchase, same answer`,
            taps.every((t: any) => t.status === 201) && ids.size === 1 && (await InvestPurchase.countDocuments({ userId: M })) === 1
            && (label === 'Mobile Money' || balances.get(M) === 4000), taps.map((t: any) => `${t.status}${t.data?.code ?? ''}`).join(' '));
    }
    r = await api.post(`/api/invest/admin/accounts/${A1}/close-sale`, { adminCode: '222222' }, as(adminTok));
    check('closing a sale needs a reason', r.status === 400 && r.data.code === 'REASON_REQUIRED');
    r = await api.post(`/api/invest/admin/accounts/${A1}/close-sale`, { adminCode: '222222', reason: 'Toutes les parts sont vendues.' }, as(adminTok));
    check('sale closed → account active', r.status === 200 && r.data.data.status === 'active');
    check('pushes sent for paid and refunded purchases', pushes.some((t) => t === `invest-paid-${p2}`) && pushes.some((t) => t === `invest-refund-${p4}`));

    appServer.close();
    stubServer.close();
    await mongoose.disconnect();
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
    process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
