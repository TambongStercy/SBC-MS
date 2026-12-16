/**
 * SBC Invest, phases 2 to 5: sharing the commissions, reversals, interrupted payments, Invest
 * wallet, resale, closures, money checks. End-to-end against a real MongoDB and the real HTTP
 * app; the other services are one stub that keeps user-service's once-per-reference ledger.
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_invest_check2 \
 *     npx ts-node --transpile-only src/scripts/check-invest-p2.ts
 *
 * The database named in CHECK_MONGO_URI is dropped at the start: never point it at real data.
 */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_invest_check2';
if (!/check|test/i.test(URI)) { console.error('CHECK_MONGO_URI must name a check/test database.'); process.exit(2); }
const SECRET = 'check-service-secret-0123456789abcdef';
const JWT = 'check-jwt-secret-0123456789abcdef';

let failures = 0, passes = 0;
const check = (label: string, ok: boolean, detail: unknown = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== '' ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''}`);
    if (ok) passes++; else failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r2 = (n: number) => Math.round(n * 100) / 100;

// ---------------- stub ledger ----------------
type Wallet = { XAF: number; USD: number; INVEST: number };
const wallets = new Map<string, Wallet>();
const w = (id: string) => { if (!wallets.has(id)) wallets.set(id, { XAF: 0, USD: 0, INVEST: 0 }); return wallets.get(id)!; };
const done = new Map<string, { dir: string; amount: number }>(); // `${currency}|${ref}|${dir}`
const commissions: any[] = [];
const accountUsers = new Map<string, { userId: string; referralCode: string }>();
const gone = new Set<string>(), frozen = new Set<string>(), staff = new Set<string>();
const cases: any[] = [];
let userSeq = 0, mv = 0;
/** 'down' = 500 before anything; 'lost' = applied, then no answer. */
const faults: { path: RegExp; mode: 'down' | 'lost'; left: number }[] = [];

const move = (id: string, c: keyof Wallet, delta: number, ref: string): 'applied' | 'already' | 'reversed' | 'short' | 'gone' => {
    if (gone.has(id)) return 'gone';
    const dir = delta < 0 ? 'D' : 'C', opp = delta < 0 ? 'C' : 'D';
    if (done.has(`${c}|${ref}|${dir}`)) return done.has(`${c}|${ref}|${opp}`) ? 'reversed' : 'already';
    if (delta < 0 && w(id)[c] + delta < -1e-9) return 'short';
    w(id)[c] = r2(w(id)[c] + delta);
    done.set(`${c}|${ref}|${dir}`, { dir, amount: Math.abs(delta) });
    return 'applied';
};
const earn = (user: string, amount: number, currency: 'XAF' | 'USD' = 'XAF', at = new Date()) => {
    const tx = `tx${String(++mv).padStart(6, '0')}`;
    w(user)[currency] = r2(w(user)[currency] + amount);
    commissions.push({ user, id: `${mv}`.padStart(24, '0'), reference: `deposit:${tx}`, kind: 'commission', currency, amount, at: at.toISOString() });
    return tx;
};
const takeBack = (user: string, tx: string) => {
    const c = commissions.find((x) => x.reference === `deposit:${tx}`)!;
    w(user)[c.currency as 'XAF' | 'USD'] = r2(w(user)[c.currency as 'XAF' | 'USD'] - c.amount);
    commissions.push({ ...c, id: `${++mv}`.padStart(24, '0'), reference: `commission-reversal:${tx}`, kind: 'reversal', at: new Date().toISOString() });
};

const stub = express();
stub.use(express.json());
stub.use((req, res, next) => {
    if (req.header('authorization') !== `Bearer ${SECRET}`) { res.status(401).json({ success: false }); return; }
    const f = faults.find((x) => x.left > 0 && x.path.test(req.path));
    if (f) {
        f.left--;
        if (f.mode === 'down') { res.status(500).json({ success: false }); return; }
        const json = res.json.bind(res);
        (res as any).json = () => { res.status(500); return json({ success: false, message: 'lost' }); };
    }
    next();
});
const I = '/api/users/internal/invest';
const answer = (res: express.Response, o: string, data: any = {}, code = 'INSUFFICIENT_INVEST_BALANCE') => {
    if (o === 'applied' || o === 'already') { res.json({ success: true, data: { alreadyApplied: o === 'already', ...data } }); return; }
    const [status, c] = o === 'gone' ? [404, 'USER_NOT_FOUND'] : o === 'reversed' ? [409, 'REVERSED'] : [409, code];
    res.status(status as number).json({ success: false, code: c, message: 'Refusé.' });
};
stub.post(`${I}/accounts`, (req, res) => {
    const { accountId, name } = req.body;
    if (!accountUsers.has(accountId)) accountUsers.set(accountId, { userId: `a${String(++userSeq).padStart(23, '0')}`, referralCode: `inv${userSeq}` });
    res.json({ success: true, data: { ...accountUsers.get(accountId), name } });
});
stub.post(`${I}/buyers`, (req, res) => {
    res.json({ success: true, data: (req.body.userIds as string[]).map((id) => ({ _id: id, name: `M${id.slice(-3)}`, country: 'CM', unavailable: gone.has(id), frozen: frozen.has(id), managesInvest: staff.has(id), investAccount: false })) });
});
stub.post(`${I}/commissions`, (req, res) => {
    const { userId, since, afterAt, afterId, limit } = req.body;
    let rows = commissions.filter((c) => c.user === userId).sort((a, b) => (a.at + a.id < b.at + b.id ? -1 : 1));
    rows = afterAt ? rows.filter((c) => c.at > afterAt || (c.at === afterAt && c.id > afterId)) : rows.filter((c) => c.at >= since);
    res.json({ success: true, data: rows.slice(0, limit) });
});
stub.post(`${I}/commission-totals`, (req, res) => {
    const id = req.body.userId;
    const of = (c: string, k: string) => { const x = commissions.filter((m) => m.user === id && m.currency === c && m.kind === k); return { n: x.length, total: r2(x.reduce((s, m) => s + m.amount, 0)) }; };
    res.json({ success: true, data: { xaf: { credits: of('XAF', 'commission'), debits: of('XAF', 'reversal') }, usd: { credits: of('USD', 'commission'), debits: of('USD', 'reversal') }, balance: w(id).XAF, usdBalance: w(id).USD, pot: w(id).INVEST } });
});
stub.post(`${I}/filleuls`, (_q, res) => { res.json({ success: true, data: { signups: 4, activated: 2 } }); });
stub.post(`${I}/sweep`, (req, res) => {
    const { userId, currency, amount, reference } = req.body;
    const o = move(userId, currency, -amount, reference);
    const xaf = currency === 'USD' ? r2(amount * 500) : amount;
    if (o === 'applied') w(userId).INVEST = r2(w(userId).INVEST + xaf);
    answer(res, o, { xaf }, 'INSUFFICIENT_COMMISSIONS');
});
stub.post(`${I}/pot-debit`, (req, res) => { answer(res, move(req.body.userId, 'INVEST', -req.body.amount, req.body.reference), {}, 'INSUFFICIENT_POT'); });
stub.post(`${I}/wallet/credits`, (req, res) => {
    res.json({ success: true, data: { results: req.body.items.map((i: any) => { const o = move(i.userId, 'INVEST', i.amount, i.reference); return { reference: i.reference, ok: o === 'applied' || o === 'already', alreadyApplied: o === 'already', code: o === 'gone' ? 'USER_NOT_FOUND' : undefined }; }) } });
});
stub.post(`${I}/wallet/spend`, (req, res) => { answer(res, move(req.body.userId, 'INVEST', -req.body.amount, req.body.reference)); });
stub.post(`${I}/wallet/spend-refund`, (req, res) => {
    const d = done.get(`INVEST|${req.body.reference}|D`);
    if (!d) { res.json({ success: true, data: { refunded: false, amount: 0 } }); return; }
    if (!done.has(`INVEST|${req.body.reference}|C`)) { w(req.body.userId).INVEST += d.amount; done.set(`INVEST|${req.body.reference}|C`, { dir: 'C', amount: d.amount }); }
    res.json({ success: true, data: { refunded: true, amount: d.amount } });
});
stub.post(`${I}/wallet/to-main`, (req, res) => {
    const { userId, amount, reference } = req.body;
    if (frozen.has(userId)) { res.status(403).json({ success: false, code: 'ACCOUNT_FROZEN', message: 'Vérification.' }); return; }
    const o = move(userId, 'INVEST', -amount, reference);
    if (o === 'applied') w(userId).XAF += amount;
    answer(res, o, { balance: w(userId).XAF, investBalance: w(userId).INVEST });
});
stub.get(`${I}/wallet/:id`, (req, res) => { res.json({ success: true, data: { investBalance: w(req.params.id).INVEST, balance: w(req.params.id).XAF } }); });
stub.get(`${I}/wallet/:id/movements`, (_q, res) => { res.json({ success: true, data: { movements: [{ _id: '1', direction: 'CREDIT', amount: 5, balanceAfter: 5, source: 'invest-dividends', description: 'x', at: new Date() }], next: null } }); });
stub.post('/api/users/internal/:id/authenticator/verify', (req, res) => {
    if (req.body.code === '111111') { res.json({ success: true, data: { ok: true } }); return; }
    res.status(400).json({ success: false, message: 'Code incorrect.' });
});
stub.post('/api/users/internal/admin-step-up', (req, res) => {
    if (req.body.code === '222222') { res.json({ success: true, data: {} }); return; }
    res.status(403).json({ success: false, code: 'ADMIN_CODE_REQUIRED', message: 'Code requis.' });
});
stub.post('/api/internal/balance-spend', (req, res) => {
    const o = move(req.body.userId, 'XAF', -req.body.amount, req.body.reference);
    if (o === 'short') { res.status(409).json({ success: false }); return; }
    res.json({ success: true, data: { transactionId: 't' } });
});
stub.post('/api/internal/balance-refund', (_q, res) => { res.json({ success: true, data: null }); });
stub.post('/api/internal/deposit', (req, res) => { move(req.body.userId, 'XAF', req.body.amount, req.body.metadata.reference); res.json({ success: true, data: { transactionId: 'd', status: 'completed' } }); });
stub.post('/api/support/internal/cases', (req, res) => { cases.push(req.body); res.json({ success: true }); });
stub.post('/api/notifications/push/internal/send', (_q, res) => { res.json({ success: true, data: {} }); });

const listen = (app: express.Express) => new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });

async function main() {
    const stubServer = await listen(stub);
    const stubUrl = `http://127.0.0.1:${(stubServer.address() as AddressInfo).port}`;
    Object.assign(process.env, {
        MONGODB_URI: URI, SERVICE_SECRET: SECRET, JWT_SECRET: JWT, USER_SERVICE_URL: stubUrl, PAYMENT_SERVICE_URL: stubUrl, NOTIFICATION_SERVICE_URL: stubUrl, SUPPORT_SERVICE_URL: stubUrl,
        INVEST_SALES_MODE: 'on', INVEST_RESALE_MODE: 'on', INVEST_RESALE_HOLD_DAYS: '0', INVEST_MATURITY_DAYS: '0', INVEST_PURCHASES_PER_HOUR: '1000', INVEST_JOBS_DISABLED: 'true', LOG_LEVEL: 'fatal',
    });
    /* eslint-disable @typescript-eslint/no-var-requires */
    const mongoose = require('mongoose');
    const jwt = require('jsonwebtoken');
    const axios = require('axios');
    const { config } = require('../config');
    const { createApp } = require('../server');
    const M = require('../database/models');
    const jobs = require('../services/jobs');
    const dist = require('../services/distribution.service');
    const life = require('../services/lifecycle.service');
    const resale = require('../services/resale.service');
    const checks = require('../services/checks.service');

    await mongoose.connect(URI);
    await mongoose.connection.db.dropDatabase();
    await M.buildIndexes();
    const appServer = await listen(createApp());
    const api = axios.create({ baseURL: `http://127.0.0.1:${(appServer.address() as AddressInfo).port}/api/invest`, validateStatus: () => true });
    const oid = () => new mongoose.Types.ObjectId().toString();
    const adminTok = { headers: { Authorization: `Bearer ${jwt.sign({ userId: oid(), role: 'admin', asid: 's' }, JWT)}` } };
    const as = (id: string) => ({ headers: { Authorization: `Bearer ${jwt.sign({ userId: id, role: 'user' }, JWT)}` } });
    const code = { adminCode: '222222' };
    let k = 0;
    const key = () => `key-${Date.now()}-${++k}`;

    const newAccount = async (o: Record<string, unknown> = {}) => {
        const c = await api.post('/admin/accounts', { name: `Compte ${++k}`, totalParts: 10, unitPrice: 1000, maxSharePct: 60, maxPartsPerPurchase: 6, sbcCutPct: 10, durationMonths: 12, ...o }, adminTok);
        const id = c.data.data.account._id, userId = c.data.data.account.userId;
        await api.put(`/admin/accounts/${id}/info-sheet`, { text: 'Risque de perte. '.repeat(20) }, adminTok);
        await api.post(`/admin/accounts/${id}/open`, code, adminTok);
        return { id, userId };
    };
    const buy = (u: string, a: string, parts: number, method = 'balance', extra = {}) => api.post(`/accounts/${a}/purchases`, { parts, method, infoSheetVersion: 1, authCode: '111111', idempotencyKey: key(), ...extra }, as(u));
    const member = (xaf = 100_000) => { const id = oid(); w(id).XAF = xaf; return id; };
    const prepare = (a: string) => api.post(`/admin/accounts/${a}/distributions`, {}, adminTok);
    const settleDist = async (id: string) => { for (let i = 0; i < 60; i++) { const d = await M.InvestDistribution.findById(id).lean(); if (d?.status === 'paid' && d.steps.notified) return d; await sleep(50); } return M.InvestDistribution.findById(id).lean(); };
    const approve = async (id: string) => { const r = await api.post(`/admin/distributions/${id}/approve`, code, adminTok); return r.status === 200 ? settleDist(id) : r; };
    const okBooks = async (label: string, a: string) => { const r = await api.post(`/admin/accounts/${a}/check`, {}, adminTok); check(`books add up: ${label}`, r.data.data?.ok === true, r.data.data?.reasons ?? r.data); };
    const hold = (a: string, u: string) => M.InvestHolding.findOne({ accountId: a, userId: u }).select('+applied +holds').lean();

    // ------------- 1. sharing -------------
    const A = await newAccount();
    const [m1, m2, m3] = [member(), member(), member()];
    check('end date written at opening', Boolean((await M.InvestAccount.findById(A.id).lean()).endsAt));
    check('m1 buys 3 parts', (await buy(m1, A.id, 3)).data.data?.purchase.status === 'paid');
    await sleep(5); earn(A.userId, 1000); await sleep(5);           // only m1: 3 parts of 10
    check('m2 buys 2 parts', (await buy(m2, A.id, 2)).data.data?.purchase.status === 'paid');
    await sleep(5); earn(A.userId, 777.77); earn(A.userId, 2, 'USD'); await sleep(5); // m1 3, m2 2; 2 $ = 1,000 F
    const p1 = await prepare(A.id);
    const d1 = p1.data.data;
    // per part: 1000 -> 90; 777.77 -> 69.9993; 1000 -> 90
    check('commissions counted (USD at 500 F)', d1?.totals.commissions === 2777.77 && d1.totals.commissionCount === 3, d1?.totals ?? p1.data);
    check('nothing is paid before approval', w(m1).INVEST === 0 && w(A.userId).INVEST === 0);
    check('a second distribution is refused while one is open', (await prepare(A.id)).data.code === 'DISTRIBUTION_OPEN');
    check('approval needs the admin code', (await api.post(`/admin/distributions/${d1._id}/approve`, {}, adminTok)).data.code === 'ADMIN_CODE_REQUIRED');
    const done1 = await approve(d1._id);
    check('distribution paid', done1.status === 'paid', done1.status);
    check('m1 gets 3 parts of every commission', w(m1).INVEST === 749, `${w(m1).INVEST}`);       // 270+209.9979+270 = 749.9979
    check('m2 only from the moment they bought', w(m2).INVEST === 319, `${w(m2).INVEST}`);       // 139.9986+180 = 319.9986
    check('fractions are carried, not lost', (await hold(A.id, m1)).carry === '997900' && (await hold(A.id, m2)).carry === '998600', (await hold(A.id, m1)).carry);
    check('SBC gets the rest', done1.totals.sbc === Math.floor(2777.77 - 749.9979 - 319.9986), `${done1.totals.sbc}`);
    check('the account was swept', w(A.userId).XAF === 0 && w(A.userId).USD === 0);
    await okBooks('after a distribution', A.id);
    check('nothing left to share', (await prepare(A.id)).data.code === 'NOTHING_TO_SHARE');
    earn(A.userId, 0.1); await sleep(5);
    await approve((await prepare(A.id)).data.data._id);
    check('carried fractions are paid when they reach 1 F', w(m1).INVEST === 750 && w(m2).INVEST === 320, `${w(m1).INVEST}/${w(m2).INVEST}`);

    // ------------- 2. reversals -------------
    const t1 = earn(A.userId, 500); earn(A.userId, 1000); await sleep(5);
    takeBack(A.userId, t1);
    let d = (await prepare(A.id)).data.data;
    check('a commission taken back before sharing is left out', d.totals.commissions === 1000 && d.totals.reversals === 0, d.totals);
    const t3 = commissions.filter((c) => c.user === A.userId && c.amount === 1000 && c.kind === 'commission' && c.currency === 'XAF').pop()!.reference.slice(8);
    takeBack(A.userId, t3); earn(A.userId, 2000); await sleep(5);
    check('taken back before approval: approval refused', (await approve(d._id)).data?.code === 'DISTRIBUTION_STALE');
    d = (await api.post(`/admin/distributions/${d._id}/recompute`, {}, adminTok)).data.data;
    check('worked out again without it', d.totals.commissions === 2000, d.totals);
    await approve(d._id);
    const t4 = commissions.filter((c) => c.user === A.userId && c.amount === 2000).pop()!.reference.slice(8);
    const before = w(m1).INVEST;
    w(A.userId).XAF += 2000; // support's reversal needs the money on the account: SBC tops it up here
    takeBack(A.userId, t4);
    check('taken back after payment: wallets are never debited', w(m1).INVEST === before);
    earn(A.userId, 3000); await sleep(5);
    w(A.userId).XAF -= 2000;
    d = (await prepare(A.id)).data.data;
    check('…it is deducted from the next distribution', d.totals.commissions === 3000 && d.totals.reversals === 2000 && d.totals.net === 1000 && d.totals.sweepXaf === 1000, d.totals);
    w(A.userId).XAF += 2000;
    await approve(d._id);
    w(A.userId).XAF -= 2000; // the top-up leaves
    await okBooks('after reversals', A.id);

    // ------------- 3. interrupted payments -------------
    const at = { m1: w(m1).INVEST, m2: w(m2).INVEST, pot: w(A.userId).INVEST };
    earn(A.userId, 10_000); await sleep(5);
    d = (await prepare(A.id)).data.data;
    faults.push({ path: /sweep$/, mode: 'lost', left: 1 }, { path: /pot-debit$/, mode: 'lost', left: 2 }, { path: /wallet\/credits$/, mode: 'lost', left: 1 }, { path: /wallet\/credits$/, mode: 'down', left: 1 });
    await api.post(`/admin/distributions/${d._id}/approve`, code, adminTok); await sleep(300);
    for (let i = 0; i < 8; i++) { await dist.resumeDistributions(); await sleep(20); }
    check('resumed after 5 broken answers', (await M.InvestDistribution.findById(d._id).lean()).status === 'paid');
    check('everyone paid exactly once', w(m1).INVEST - at.m1 >= 2700 && w(m1).INVEST - at.m1 <= 2701 && w(m2).INVEST - at.m2 >= 1800 && w(m2).INVEST - at.m2 <= 1801, `${w(m1).INVEST - at.m1}/${w(m2).INVEST - at.m2}`);
    await okBooks('after an interrupted payment', A.id);
    earn(A.userId, 1000); await sleep(5);
    d = (await prepare(A.id)).data.data;
    const keep = w(A.userId).XAF; w(A.userId).XAF = 10;
    await api.post(`/admin/distributions/${d._id}/approve`, code, adminTok); await sleep(300);
    check('money missing on the account: blocked, finance told', (await M.InvestDistribution.findById(d._id).lean()).status === 'blocked' && cases.some((c) => c.dedupKey === `invest-dist-blocked:${d._id}`));
    w(A.userId).XAF = keep;
    await api.post(`/admin/distributions/${d._id}/retry`, code, adminTok);
    check('relaunched by the admin once fixed', (await M.InvestDistribution.findById(d._id).lean()).status === 'paid');

    // ------------- 4. money check -------------
    await M.InvestAccount.updateOne({ _id: A.id }, { $inc: { soldParts: 1 } });
    earn(A.userId, 100); await sleep(5);
    let c = await api.post(`/admin/accounts/${A.id}/check`, {}, adminTok);
    check('a wrong counter is found', c.data.data.ok === false, c.data.data.reasons);
    check('…and blocks every payment', (await prepare(A.id)).data.code === 'PAYOUTS_BLOCKED');
    await M.InvestAccount.updateOne({ _id: A.id }, { $inc: { soldParts: -1 } });
    w(A.userId).INVEST += 50;
    c = await api.post(`/admin/accounts/${A.id}/check`, {}, adminTok);
    check('money nobody can explain in the pot is found', c.data.data.ok === false, c.data.data.reasons);
    w(A.userId).INVEST -= 50;
    await okBooks('once put right', A.id);
    check('payments open again', (await prepare(A.id)).status === 201);
    await approve((await M.InvestDistribution.findOne({ accountId: A.id, status: 'computed' }).lean())._id);

    // ------------- 5. wallet -------------
    let s = (await api.get('/me/summary', as(m1))).data.data;
    check('member summary', s.wallet === w(m1).INVEST && s.totals.parts === 3 && s.totals.invested === 3000 && s.totals.received === w(m1).INVEST, s.totals);
    const tk = key();
    const tr = await Promise.all([1, 2, 3].map(() => api.post('/me/wallet/transfer', { amount: 500, idempotencyKey: tk }, as(m1))));
    check('transfer to the SBC balance, once however often it is sent', tr.every((x) => x.status === 200) && w(m1).INVEST === s.wallet - 500 && w(m1).XAF === 97_500, `${w(m1).XAF}`);
    check('too much is refused', (await api.post('/me/wallet/transfer', { amount: 900_000, idempotencyKey: key() }, as(m1))).data.code === 'INSUFFICIENT_INVEST_BALANCE');
    check('below the minimum is refused', (await api.post('/me/wallet/transfer', { amount: 50, idempotencyKey: key() }, as(m1))).data.code === 'BAD_AMOUNT');
    config.transfersOpen = false;
    check('transfers can be closed', (await api.post('/me/wallet/transfer', { amount: 500, idempotencyKey: key() }, as(m1))).status === 423);
    config.transfersOpen = true;
    const wb = w(m1).INVEST;
    check('parts bought from the Invest wallet', (await buy(m1, A.id, 1, 'invest_wallet')).data.data?.purchase.status === 'paid' && w(m1).INVEST === wb - 1000);
    check('…refused beyond it, parts back on sale', (await buy(m3, A.id, 1, 'invest_wallet')).data.code === 'INSUFFICIENT_INVEST_BALANCE' && (await M.InvestAccount.findById(A.id).lean()).reservedParts === 0);
    w(m3).INVEST = 1000;
    faults.push({ path: /wallet\/spend$/, mode: 'lost', left: 1 });
    const lost = await buy(m3, A.id, 1, 'invest_wallet');
    check('no answer from the wallet: the purchase waits', lost.data.data?.purchase.status === 'pending');
    await M.InvestPurchase.collection.updateOne({ _id: new mongoose.Types.ObjectId(lost.data.data.purchase._id) }, { $set: { balanceAttemptAt: new Date(Date.now() - 300_000) } });
    await jobs.sweepBalancePayments();
    check('…and the job settles it, charged once', (await hold(A.id, m3)).parts === 1 && w(m3).INVEST === 0);
    const st = (await api.get('/me/statements', as(m1))).data.data.statements;
    const one = (await api.get(`/me/statements/${st[st.length - 1]._id}`, as(m1))).data.data;
    check('statements', st.length >= 5 && one.mine.amount === 749 && one.account.commissions === 2777.77 && one.account.filleuls.signups === 4, one?.mine);
    check('someone else’s statement is not readable', (await api.get(`/me/statements/${st[0]._id}`, as(m2))).status === 404);
    staff.add(m2);
    check('those who manage SBC Invest cannot buy', (await buy(m2, A.id, 1)).data.code === 'STAFF_CANNOT_BUY');
    staff.delete(m2);

    // ------------- 6. resale -------------
    const b1 = member(), b2 = member(); w(b1).INVEST = 5000; w(b2).INVEST = 5000;
    const list = (u: string, parts: number, price: number, extra = {}) => api.post('/me/listings', { accountId: A.id, parts, pricePerPart: price, authCode: '111111', idempotencyKey: key(), ...extra }, as(u));
    config.resale.mode = 'off';
    check('resale can be closed', (await list(m1, 1, 1200)).status === 423);
    config.resale.mode = 'on'; config.resale.holdDays = 90;
    check('parts must be kept 90 days', (await list(m1, 1, 1200)).data.code === 'NOT_SELLABLE');
    config.resale.holdDays = 0;
    check('price bounds', (await list(m1, 1, 99)).data.code === 'BAD_PRICE' && (await list(m1, 1, 3001)).data.code === 'BAD_PRICE');
    check('a wrong code lists nothing', (await list(m1, 1, 1200, { authCode: '000000' })).status === 400);
    // Bought before the resale existed: the holding has no `listedParts` field at all.
    await M.InvestHolding.collection.updateOne({ accountId: new mongoose.Types.ObjectId(A.id), userId: new mongoose.Types.ObjectId(m1) }, { $unset: { listedParts: 1 } });
    const both = await Promise.all([list(m1, 3, 1200), list(m1, 3, 1200)]);
    check('parts bought before the resale existed can be listed; the same parts are never listed twice', both.filter((x) => x.status === 201).length === 1 && (await hold(A.id, m1)).listedParts === 3, both.map((x) => x.status));
    const L = both.find((x) => x.status === 201)!.data.data;
    const mk = (await api.get('/market', as(b1))).data.data.listings;
    check('the market hides who sells', mk.length === 1 && !JSON.stringify(mk).includes(m1));
    const take = (u: string, id: string, parts: number, extra = {}) => api.post(`/market/${id}/buy`, { parts, infoSheetVersion: 1, authCode: '111111', idempotencyKey: key(), ...extra }, as(u));
    check('not your own offer', (await take(m1, L._id, 1)).data.code === 'OWN_LISTING');
    check('the information sheet must be accepted', (await take(b1, L._id, 1, { infoSheetVersion: 0 })).data.code === 'INFO_SHEET_CHANGED');
    const sw = w(m1).INVEST;
    const race = await Promise.all([take(b1, L._id, 2), take(b2, L._id, 2)]);
    check('two buyers, 3 parts: only one gets 2', race.filter((x) => x.status === 201).length === 1, race.map((x) => x.data.code ?? x.data.data?.status));
    const win = race[0].status === 201 ? b1 : b2, lose = win === b1 ? b2 : b1;
    check('buyer charged, seller credited minus 2 %', w(win).INVEST === 2600 && w(lose).INVEST === 5000 && w(m1).INVEST === sw + 2400 - 48, `${w(win).INVEST}/${w(m1).INVEST - sw}`);
    check('parts moved', (await hold(A.id, win)).parts === 2 && (await hold(A.id, m1)).parts === 2 && (await hold(A.id, m1)).listedParts === 1);
    check('the seller keeps what the parts cost them in proportion', (await api.get('/me/summary', as(m1))).data.data.totals.invested === 2000);
    check('the total of parts sold does not change', (await M.InvestAccount.findById(A.id).lean()).soldParts === 7);
    const [wb1, wm1] = [w(win).INVEST, w(m1).INVEST];
    await sleep(5); earn(A.userId, 1000); await sleep(5);
    await approve((await prepare(A.id)).data.data._id);
    check('new holder paid from the sale on', w(win).INVEST - wb1 === 180 && Math.abs(w(m1).INVEST - wm1 - 180) <= 1, `${w(win).INVEST - wb1}/${w(m1).INVEST - wm1}`);
    await M.InvestHolding.collection.updateMany({}, { $set: { updatedAt: new Date(0) } });
    await M.InvestPurchase.collection.updateMany({}, { $set: { updatedAt: new Date(0) } });
    check('the recount agrees after a resale', (await jobs.recountCounters()) === 0 && (await hold(A.id, win)).parts === 2);
    await okBooks('after a resale', A.id);
    // lost answers
    const lw = w(lose).INVEST;
    faults.push({ path: /wallet\/spend$/, mode: 'lost', left: 1 });
    const lt = await take(lose, L._id, 1);
    check('no answer on the buyer’s debit: waiting', lt.data.data?.status === 'pending');
    check('an offer being bought cannot be withdrawn', (await api.post(`/me/listings/${L._id}/cancel`, {}, as(m1))).data.code === 'TRADE_IN_PROGRESS');
    const age = async () => { await M.InvestTrade.collection.updateMany({ status: { $in: ['pending', 'paid'] } }, { $set: { updatedAt: new Date(0) } }); await resale.sweepResale(); };
    faults.push({ path: /wallet\/credits$/, mode: 'lost', left: 1 });
    await age();
    check('debit confirmed, seller’s credit unanswered: paid', (await M.InvestTrade.findById(lt.data.data._id).lean()).status === 'paid');
    const smid = w(m1).INVEST; await age();
    check('finished once, nobody paid twice', (await M.InvestTrade.findById(lt.data.data._id).lean()).status === 'completed' && w(lose).INVEST === lw - 1200 && w(m1).INVEST === smid);
    const Lend = await M.InvestListing.findById(L._id).lean();
    check('offer sold out', Lend.status === 'sold' && (await hold(A.id, m1)).listedParts === 0 && (await hold(A.id, m1)).holds.length === 0, Lend.status);
    // given up
    const L2 = (await list(m1, 1, 1000)).data.data;
    const b3 = member(); w(b3).INVEST = 1000;
    faults.push({ path: /wallet\/spend$/, mode: 'lost', left: 1 });
    const gu = (await take(b3, L2._id, 1)).data.data;
    await M.InvestTrade.collection.updateOne({ _id: new mongoose.Types.ObjectId(gu._id) }, { $set: { createdAt: new Date(Date.now() - 3_600_000) } });
    await age();
    check('too old: money and parts go back', (await M.InvestTrade.findById(gu._id).lean()).status === 'failed' && w(b3).INVEST === 1000 && (await M.InvestListing.findById(L2._id).lean()).available === 1 && (await hold(A.id, b3)).reservedParts === 0);
    w(b3).INVEST = 10;
    check('too little in the wallet: the offer stays whole', (await take(b3, L2._id, 1)).data.code === 'INSUFFICIENT_INVEST_BALANCE' && (await M.InvestListing.findById(L2._id).lean()).available === 1);
    check('withdrawn: the part is free again', (await api.post(`/me/listings/${L2._id}/cancel`, {}, as(m1))).data.data.status === 'cancelled' && (await hold(A.id, m1)).listedParts === 0);
    const card = (await api.get(`/internal/members/${m1}`, { headers: { Authorization: `Bearer ${SECRET}` } })).data.data;
    check('support card', card.totals.parts === 1 && card.trades.length >= 2 && card.purchases.length >= 2, card.totals);
    check('support card needs the service secret', (await api.get(`/internal/members/${m1}`, as(m1))).status === 401);

    // ------------- 7. early closure -------------
    const L3 = (await list(m1, 1, 1500)).data.data;
    earn(A.userId, 1000); await sleep(5);
    check('closing early needs a reason', (await api.post(`/admin/accounts/${A.id}/close`, { ...code, reason: 'court' }, adminTok)).data.code === 'REASON_REQUIRED');
    const cl = await api.post(`/admin/accounts/${A.id}/close`, { ...code, reason: 'Arrêt décidé par la direction de SBC.' }, adminTok);
    check('account closing, offers withdrawn', cl.data.data.status === 'closing' && (await M.InvestListing.findById(L3._id).lean()).status === 'cancelled');
    check('no more purchase', (await buy(m3, A.id, 1)).data.code === 'SALE_NOT_OPEN');
    await sleep(5); earn(A.userId, 5000); await sleep(5); // after the end: SBC's
    await life.runLifecycle();
    let fin = await M.InvestDistribution.findOne({ accountId: A.id, kind: 'final' }).lean();
    check('last distribution prepared; what came after the end is SBC’s', fin?.totals.sbcAfterEnd === 5000 && fin.totals.commissions === 6000, fin?.totals);
    await approve(String(fin._id));
    await life.runLifecycle();
    const rf = (await api.get(`/admin/accounts/${A.id}/close-refunds`, adminTok)).data.data;
    const rWin = rf.refunds.find((x: any) => x.userId === win), hWin = await hold(A.id, win);
    check('refunds: parts at their first price at most, minus revenue received', rWin.cost === 2000 && rWin.amount === 2000 - hWin.received, rWin);
    check('nothing paid before approval', rf.byStatus.paid === undefined);
    const rm1 = rf.refunds.find((x: any) => x.userId === m1);
    check('nothing for a member already repaid by their revenue', rm1.amount === 0 && rm1.status === 'none', rm1);
    const seen = async (u: string) => (await api.get(`/accounts/${A.id}`, as(u))).data.data;
    const openRefund = await seen(win);
    check('the holder sees an account closed early, its refund waiting without an amount', openRefund.account.endedEarly === true && openRefund.mine.closeRefund.status === 'waiting' && openRefund.mine.closeRefund.amount === null, openRefund.mine.closeRefund);
    const winMain = w(win).XAF;
    await api.post(`/admin/accounts/${A.id}/close-refunds/approve`, code, adminTok); await sleep(200);
    await life.runLifecycle(); await life.runLifecycle();
    check('refunded once on the SBC balance', w(win).XAF === winMain + rWin.amount, `${w(win).XAF - winMain}`);
    const paidBack = await seen(win), held = (await api.get('/me/holdings', as(win))).data.data.find((h: any) => h.accountId === A.id);
    check('then its refund paid, on the account and in the holdings', paidBack.mine.closeRefund.status === 'paid' && paidBack.mine.closeRefund.amount === rWin.amount && Boolean(paidBack.mine.closeRefund.paidAt) && held.closeRefund.amount === rWin.amount, paidBack.mine.closeRefund);
    check('a holder already repaid by the revenue sees there is nothing to refund', (await seen(m1)).mine.closeRefund.status === 'none');
    check('approved only once', (await api.post(`/admin/accounts/${A.id}/close-refunds/approve`, code, adminTok)).status === 409);
    check('account closed', (await M.InvestAccount.findById(A.id).lean()).status === 'closed');
    await okBooks('closed account', A.id);
    check('a closed account no longer keeps a member from leaving', (await api.get(`/internal/members/${m1}`, { headers: { Authorization: `Bearer ${SECRET}` } })).data.data.totals.parts === 0);
    check('its holders still see it, nobody else', (await api.get(`/accounts/${A.id}`, as(win))).status === 200 && (await api.get(`/accounts/${A.id}`, as(member()))).status === 404);

    // ------------- 8. end of term, monthly run, auto -------------
    const B = await newAccount();
    const n1 = member();
    await buy(n1, B.id, 5); await sleep(5);
    earn(B.userId, 2000); await sleep(5);
    const first = new Date('2027-02-01T06:30:00Z');
    check('monthly run prepares last month', (await dist.prepareMonthly(first)) === 1 && (await M.InvestDistribution.findOne({ accountId: B.id }).lean()).monthKey === '2027-01');
    check('…once', (await dist.prepareMonthly(first)) === 0);
    check('…not in the middle of the month', (await dist.prepareMonthly(new Date('2027-03-15T10:00:00Z'))) === 0);
    await api.post(`/admin/distributions/${(await M.InvestDistribution.findOne({ accountId: B.id }).lean())._id}/cancel`, {}, adminTok);
    check('a cancelled one gives the commissions back', (await M.InvestEarning.countDocuments({ accountId: B.id, status: 'pending' })) === 1);
    config.payoutMode = 'off';
    check('sharing can be switched off', (await prepare(B.id)).status === 423);
    config.payoutMode = 'auto';
    await M.InvestAccount.updateOne({ _id: B.id }, { $set: { endsAt: new Date() } });
    await life.runLifecycle(); await sleep(300); await dist.resumeDistributions();
    for (let i = 0; i < 4; i++) { await life.runLifecycle(); await sleep(100); }
    check('end of term: last revenue paid, then closed by itself', w(n1).INVEST === 900 && (await M.InvestAccount.findById(B.id).lean()).status === 'closed', `${w(n1).INVEST}`);
    check('no refund at the term', (await M.InvestCloseRefund.countDocuments({ accountId: B.id })) === 0);
    config.payoutMode = 'manual';

    // ------------- 9. many holders -------------
    const C = await newAccount({ totalParts: 10_000, unitPrice: 100, maxSharePct: 1, sbcCutPct: 15 });
    const N = 3000, ids = Array.from({ length: N }, () => oid()), past = new Date();
    const docs = ids.map((id, i) => ({ _id: new mongoose.Types.ObjectId(), accountId: new mongoose.Types.ObjectId(C.id), userId: new mongoose.Types.ObjectId(id), parts: 1 + (i % 3), unitPrice: 100, amount: 100 * (1 + (i % 3)), method: 'balance', status: 'paid', idempotencyKey: `s${i}`, reservedUntil: past, reservation: { holding: true, account: true, convertedAt: past, releasedAt: null }, infoSheetVersion: 1, infoSheetAcceptedAt: past, partsCreditedAt: past, settledAt: past, flags: [] }));
    await M.InvestPurchase.insertMany(docs);
    await M.InvestHolding.insertMany(docs.map((x) => ({ accountId: x.accountId, userId: x.userId, parts: x.parts, applied: [x._id] })));
    const sold = docs.reduce((n, x) => n + x.parts, 0);
    await M.InvestAccount.updateOne({ _id: C.id }, { $set: { soldParts: sold } });
    await sleep(5);
    for (let i = 0; i < 1200; i++) earn(C.userId, 137.35 + (i % 7));
    await sleep(5);
    let t0 = Date.now();
    const big = (await prepare(C.id)).data.data;
    const prep = Date.now() - t0; t0 = Date.now();
    const paid = await api.post(`/admin/distributions/${big._id}/approve`, code, adminTok);
    check('3,000 holders, 1,200 commissions: prepared', paid.status === 200 && prep < 15_000, `${prep} ms`);
    for (let i = 0; i < 200 && (await M.InvestDistribution.findById(big._id).lean()).status !== 'paid'; i++) await sleep(100);
    check('…and paid', (await M.InvestDistribution.findById(big._id).lean()).status === 'paid', `${Date.now() - t0} ms`);
    const total = ids.reduce((n, id) => n + w(id).INVEST, 0);
    check('what holders received is what the distribution says', total === big.totals.holders, `${total}`);
    await okBooks('3,000 holders', C.id);

    // ------------- revenue over time (the member app's charts) -------------
    {
        const rev = require('../services/revenue.service');
        const R = await newAccount({ totalParts: 10, sbcCutPct: 10 });
        const [old, late, none] = [member(), member(), member()];
        await buy(old, R.id, 3); await buy(late, R.id, 2);
        const ago = (d: number) => new Date(Date.now() - d * 86_400_000);
        await M.InvestAccount.collection.updateOne({ _id: new mongoose.Types.ObjectId(R.id) }, { $set: { openedAt: ago(100), createdAt: ago(100), syncCursorAt: null } }); // createdAt is immutable for mongoose
        await M.InvestPartEvent.updateOne({ accountId: R.id, userId: old }, { $set: { at: ago(90) } });
        await M.InvestPartEvent.updateOne({ accountId: R.id, userId: late }, { $set: { at: ago(20) } });
        earn(R.userId, 1000, 'XAF', ago(80)); earn(R.userId, 1000, 'XAF', ago(45)); earn(R.userId, 1000, 'XAF', ago(10)); // 90 F a part each
        const of = async (u: string, q: string) => { rev.clearRevenueCache(); return (await api.get(`/me/revenue?${q}`, as(u))).data.data; };
        const d0 = (await prepare(R.id)).data.data;
        let o = await of(old, 'period=all'), l = await of(late, `period=all&accountId=${R.id}`);
        check('chart: the first holder has every commission', o.total === 810 && o.waiting === 810, [o.total, o.waiting]);
        check('chart: a late buyer has nothing from before their purchase', l.total === 180 && l.points.every((x: any) => x.amount === 0 || new Date(x.at) > ago(20)), [l.total, l.points.filter((x: any) => x.amount)]);
        await approve(d0._id);
        check('the sharing pays exactly what the charts show', w(old).INVEST === 810 && w(late).INVEST === 180, [w(old).INVEST, w(late).INVEST]);
        o = await of(old, 'period=all');
        check('chart: nothing waits once shared', o.total === 810 && o.waiting === 0, [o.total, o.waiting]);
        const m1m = await of(old, 'period=1m'), m3m = await of(old, 'period=3m');
        check('chart: one month, by day', m1m.step === 'day' && m1m.points.length === 30 && m1m.total === 270 && m1m.previous === 270, [m1m.points.length, m1m.total, m1m.previous]);
        check('chart: three months, by week, the running total ends on the total', m3m.step === 'week' && m3m.total === 810 && m3m.points[m3m.points.length - 1].total === 810 && m3m.previous === null, [m3m.points.length, m3m.total, m3m.previous]);
        check('chart: one year, by month', (await of(old, 'period=1y')).step === 'month' && (await of(old, 'period=1y')).total === 810);
        check('chart: unknown period refused', (await api.get('/me/revenue?period=2m', as(old))).status === 400);
        check('chart: a member without parts gets zeros', (await of(none, 'period=3m')).total === 0);
        earn(R.userId, 500, 'XAF'); await sleep(5);
        await require('../services/earnings.service').syncCommissions(new mongoose.Types.ObjectId(R.id));
        rev.clearRevenueCache();
        const part = (await api.get(`/accounts/${R.id}/revenue?period=all`, as(none))).data.data;
        check('chart: one part of the account, what waits given apart', part.total === 315 && part.waiting === 45, [part.total, part.waiting]);
        const row = (await api.get('/accounts', as(none))).data.data.accounts.find((x: any) => x._id === R.id);
        check('list: 30-day figure and curve of one part', row.trend.last30 === 135 && row.trend.points.length === 12 && row.trend.points[11] === 315, row.trend);
        await approve((await prepare(R.id)).data.data._id);
    }

    // ------------- 10. admin reads -------------
    const ov = (await api.get('/admin/overview', adminTok)).data.data;
    check('overview', ov.totals.accounts === 4 && ov.totals.resales === 2 && ov.totals.resaleFees === 48 + 24, ov.totals);
    const pg = (await api.get(`/admin/accounts/${A.id}`, adminTok)).data.data;
    check('account page', pg.distributed.count >= 7 && pg.checks.length > 0 && pg.monthly.length >= 1);
    check('audit', (await api.get(`/admin/audit?accountId=${A.id}&scope=admin`, adminTok)).data.data.entries.some((e: any) => e.action === 'account.closed_early'));
    check('members cannot reach the admin', (await api.get('/admin/overview', as(m1))).status === 403);
    check('nightly check finds nothing wrong', (await checks.checkAll()) === 0);

    console.log(`\n${passes} passed, ${failures} failed`);
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
    appServer.close(); stubServer.close();
    process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
