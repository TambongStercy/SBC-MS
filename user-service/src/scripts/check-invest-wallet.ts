/**
 * SBC Invest (user-service, phase 2): commission reads, sweep to the pot, payments to holders,
 * Invest wallet spend / refund / transfer, and the exclusions (boards, dormancy, deletion).
 * Against a real MongoDB (the database is dropped first: never point it at real data).
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_users_invest_wallet_check \
 *     npx ts-node --transpile-only src/scripts/check-invest-wallet.ts
 */
import http from 'http';
import { AddressInfo } from 'net';
import mongoose, { Types } from 'mongoose';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_users_invest_wallet_check';
if (!/check|test/i.test(URI)) { console.error('CHECK_MONGO_URI must name a check/test database.'); process.exit(2); }

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};
const refusal = async (fn: () => Promise<unknown>): Promise<any> => { try { await fn(); return null; } catch (e) { return e; } };

async function main() {
    const recorded: any[] = [];
    let parts = 0;
    const stub = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (req.url?.includes('/activation-transaction')) { recorded.push(JSON.parse(b)); res.statusCode = 201; res.end(JSON.stringify({ success: true, data: { transactionId: 't1' } })); return; }
            if (req.url?.includes('/api/invest/internal/members/')) { res.end(JSON.stringify({ success: true, data: { totals: { parts, reservedParts: 0 } } })); return; }
            res.statusCode = 404; res.end('{}');
        });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    process.env.PAYMENT_SERVICE_URL = `${url}/api`;
    process.env.PAYMENT_SERVICE_URL_DEV = `${url}/api`;
    process.env.INVEST_SERVICE_URL = url;
    const config = (await import('../config')).default;
    (config.services as any).paymentService = `${url}/api`;
    const UserModel = (await import('../database/models/user.model')).default;
    const { WalletMovementModel } = await import('../database/models/wallet-movement.model');
    const { walletLedger } = await import('../services/wallet-ledger.service');
    const { createInvestAccountUser, investBuyers } = await import('../services/invest-account.service');
    const w = await import('../services/invest-wallet.service');
    const { runDormancyPass } = await import('../services/dormancy.service');
    const { counterpartFor } = await import('../services/blnk/blnk-sync.service');

    await mongoose.connect(URI);
    await mongoose.connection.db!.dropDatabase();
    await UserModel.syncIndexes();
    await WalletMovementModel.syncIndexes();

    const acc = await createInvestAccountUser({ accountId: new Types.ObjectId().toString(), name: 'SBC Invest — Compte A' });
    let n = 0;
    const mk = (extra: Record<string, unknown> = {}) => UserModel.create({ name: `Membre ${++n}`, email: `m${n}-invest-wallet@gmail.com`, phoneNumber: `23769000010${n}`, password: 'x'.repeat(12), country: 'CM', ...extra });
    const a: any = await mk(), b: any = await mk(), frozen: any = await mk({ frozen: { at: new Date() } });
    const commission = (id: string, amount: number, currency: 'XAF' | 'USD' = 'XAF') => walletLedger.applyInc({ userId: acc.userId, currency, delta: amount, reference: `deposit:${id}`, source: 'commission' });
    await commission('TX00000001', 1000);
    await commission('TX00000002', 2500);
    await commission('TX00000003', 2, 'USD');
    await walletLedger.applyInc({ userId: acc.userId, currency: 'XAF', delta: 500, reference: 'deposit:OTHER', source: 'deposit' });
    await walletLedger.applyInc({ userId: acc.userId, currency: 'XAF', delta: -1000, reference: 'commission-reversal:TX00000001', source: 'commission-reversal' });

    const rows = await w.investCommissions({ userId: acc.userId });
    check('commissions and reversals only, in order', rows.length === 4 && rows.map((r) => r.kind).join() === 'commission,commission,commission,reversal', rows.map((r) => r.kind).join());
    const page2 = await w.investCommissions({ userId: acc.userId, afterAt: new Date(rows[1].at).toISOString(), afterId: rows[1].id });
    check('cursor continues after the last one read', page2.length === 2 && page2[0].currency === 'USD');
    check('a member is not an investment account', (await refusal(() => w.investCommissions({ userId: String(a._id) })))?.code === 'NOT_INVEST_ACCOUNT');
    const t = await w.investCommissionTotals(acc.userId);
    check('totals per currency', t.xaf.credits.total === 3500 && t.xaf.debits.total === 1000 && t.usd.credits.total === 2 && t.balance === 3000, JSON.stringify(t));

    const sweepIn = { userId: acc.userId, currency: 'XAF', amount: 2500, reference: 'invest-sweep:abcdef12:XAF' };
    const sw = await Promise.all([w.investSweep(sweepIn), w.investSweep(sweepIn)]);
    const usd = await w.investSweep({ userId: acc.userId, currency: 'USD', amount: 2, reference: 'invest-sweep:abcdef12:USD' });
    const u1: any = await UserModel.findById(acc.userId).lean();
    check('sweep twice at once moves once', sw.filter((s) => !s.alreadyApplied).length === 1 && u1.balance === 500 && u1.investBalance === 3500, `main ${u1.balance} pot ${u1.investBalance}`);
    check('USD commissions converted at 500 F', usd.xaf === 1000 && u1.usdBalance === 0);
    check('sweep beyond the balance refused', (await refusal(() => w.investSweep({ ...sweepIn, amount: 900, reference: 'invest-sweep:abcdef13:XAF' })))?.code === 'INSUFFICIENT_COMMISSIONS');

    await w.investPotDebit({ userId: acc.userId, amount: 500, reference: 'invest-dist:abcdef12:sbc', source: 'invest-sbc-share' });
    const again = await w.investPotDebit({ userId: acc.userId, amount: 500, reference: 'invest-dist:abcdef12:sbc', source: 'invest-sbc-share' });
    check('pot debit replay moves nothing', again.alreadyApplied && ((await UserModel.findById(acc.userId).lean()) as any).investBalance === 3000);
    check('pot never goes below zero', (await refusal(() => w.investPotDebit({ userId: acc.userId, amount: 3001, reference: 'invest-dist:abcdef12:pot', source: 'invest-dividends' })))?.code === 'INSUFFICIENT_POT');
    await w.investPotDebit({ userId: acc.userId, amount: 3000, reference: 'invest-dist:abcdef12:pot', source: 'invest-dividends' });

    const items = [
        { userId: String(a._id), amount: 2000, reference: `invest-dist:abcdef12:${a._id}` },
        { userId: String(b._id), amount: 1000, reference: `invest-dist:abcdef12:${b._id}` },
        { userId: new Types.ObjectId().toString(), amount: 5, reference: 'invest-dist:abcdef12:ghostmember' },
    ];
    const c1 = await w.investCreditBatch({ items, source: 'invest-dividends' });
    const c2 = await w.investCreditBatch({ items, source: 'invest-dividends' });
    check('holders credited once; an unknown one fails alone', c1.results[0].ok && c1.results[1].ok && !c1.results[2].ok && c1.results[2].code === 'USER_NOT_FOUND'
        && c2.results[0].alreadyApplied === true && (await w.investWallet(String(a._id))).investBalance === 2000);

    const spend = { userId: String(a._id), amount: 1500, reference: 'invest-purchase:abcdef123456' };
    await w.investSpend(spend);
    check('spend replay moves nothing', (await w.investSpend(spend)).alreadyApplied && (await w.investWallet(String(a._id))).investBalance === 500);
    check('spend beyond the wallet refused', (await refusal(() => w.investSpend({ ...spend, reference: 'invest-purchase:abcdef999999' })))?.code === 'INSUFFICIENT_INVEST_BALANCE');
    const r1 = await w.investSpendRefund({ userId: String(a._id), reference: spend.reference });
    const r2 = await w.investSpendRefund({ userId: String(a._id), reference: spend.reference });
    check('refund once, however often asked', r1.refunded && r2.refunded && (await w.investWallet(String(a._id))).investBalance === 2000);
    check('a refunded spend cannot be replayed', (await refusal(() => w.investSpend(spend)))?.code === 'REVERSED');
    check('refund of a spend that never happened moves nothing', !(await w.investSpendRefund({ userId: String(a._id), reference: 'invest-purchase:neverhappened' })).refunded);
    await w.investCreditBatch({ items: [{ userId: String(frozen._id), amount: 300, reference: 'invest-dist:abcdef12:frozen' }], source: 'invest-dividends' });
    check('a frozen account receives but cannot spend or transfer',
        (await refusal(() => w.investSpend({ userId: String(frozen._id), amount: 100, reference: 'invest-purchase:frozen0001' })))?.code === 'ACCOUNT_FROZEN'
        && (await refusal(() => w.investToMain({ userId: String(frozen._id), amount: 100, reference: 'invest-transfer:frozen0001' })))?.code === 'ACCOUNT_FROZEN');

    const transfers = await Promise.all(Array.from({ length: 6 }, (_, i) => w.investToMain({ userId: String(a._id), amount: 700, reference: `invest-transfer:concurrent${i}` }).then(() => 'ok', (e) => e.code)));
    const ua: any = await UserModel.findById(a._id).lean();
    check('six transfers of 700 on 2,000: two pass', transfers.filter((x) => x === 'ok').length === 2 && ua.balance === 1400 && ua.investBalance === 600, transfers.join());
    await new Promise((r) => setTimeout(r, 200));
    check('each transfer recorded once in the history', recorded.filter((r) => r.type === 'invest_transfer_out').length === 2);
    check('decimals and negative amounts refused', (await refusal(() => w.investToMain({ userId: String(a._id), amount: 10.5, reference: 'invest-transfer:decimal01' })))?.code === 'BAD_AMOUNT'
        && (await refusal(() => w.investToMain({ userId: String(a._id), amount: -5, reference: 'invest-transfer:negative01' })))?.code === 'BAD_AMOUNT');

    // Ledger: opening 0 + movements = balance, for both balances of each account.
    let off = 0;
    for (const u of await UserModel.find({}).lean() as any[]) {
        for (const [cur, f] of [['XAF', 'balance'], ['INVEST', 'investBalance']]) {
            const [g] = await WalletMovementModel.aggregate([{ $match: { userId: u._id, currency: cur, status: 'APPLIED' } }, { $group: { _id: null, s: { $sum: { $cond: [{ $eq: ['$direction', 'CREDIT'] }, '$amount', { $multiply: ['$amount', -1] }] } } } }]);
            if (Math.abs((g?.s ?? 0) - (u[f] ?? 0)) > 0.001) off++;
        }
    }
    check('every balance equals its ledger', off === 0, `${off} off`);
    check('Blnk: invest movements have their own counterpart', counterpartFor({ source: 'invest-transfer', reference: 'invest-transfer:x', direction: 'CREDIT' as any, currency: 'XAF' }) === '@Invest'
        && counterpartFor({ source: 'invest-dividends', reference: 'inv:x', direction: 'CREDIT' as any, currency: 'INVEST' }) === '@Invest');
    const mv = await w.investWalletMovements({ userId: String(a._id) });
    check('wallet history', mv.movements.length === 5 && mv.movements[0].direction === 'DEBIT', String(mv.movements.length));

    // exclusions
    await UserModel.updateOne({ _id: acc.userId }, { $set: { balance: 5000, createdAt: new Date('2024-01-01') } });
    await runDormancyPass(new Date());
    check('never dormant', !((await UserModel.findById(acc.userId).lean()) as any).dormancy?.status);
    check('a holder of an Invest balance cannot be deleted', (await refusal(() => w.assertNoInvestStake(String(a._id))))?.code === 'INVEST_STAKE');
    parts = 3;
    const free: any = await mk();
    check('nor a holder of parts', (await refusal(() => w.assertNoInvestStake(String(free._id))))?.code === 'INVEST_STAKE');
    parts = 0;
    check('a member with neither can', (await refusal(() => w.assertNoInvestStake(String(free._id)))) === null);
    check('nor the SBC account itself', (await refusal(() => w.assertNoInvestStake(acc.userId)))?.code === 'INVEST_ACCOUNT');
    const staff: any = await mk({ role: 'staff', adminPermissions: { invest: 'write' } }), reader: any = await mk({ role: 'staff', adminPermissions: { invest: 'read' } });
    const bs = await investBuyers([String(staff._id), String(reader._id), String(a._id)]);
    const m = (id: any) => bs.find((x) => x._id === String(id))?.managesInvest;
    check('staff who manage the module are marked', m(staff._id) === true && m(reader._id) === false && m(a._id) === false);

    stub.close();
    await mongoose.disconnect();
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
    process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
