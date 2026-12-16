/**
 * SBC Invest (user-service side): the SBC account behind an investment account.
 * Against a real MongoDB (the database is dropped first: never point it at real data).
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_users_invest_check \
 *     npx ts-node --transpile-only src/scripts/check-invest-account.ts
 */
import mongoose, { Types } from 'mongoose';
import UserModel from '../database/models/user.model';
import { createInvestAccountUser, InvestAccountError, investBuyers } from '../services/invest-account.service';
import { withdrawalLockStatus } from '../utils/withdrawal-lock';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_users_invest_check';
if (!/check|test/i.test(URI)) { console.error('CHECK_MONGO_URI must name a check/test database.'); process.exit(2); }

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};
const refusal = async (fn: () => Promise<unknown>): Promise<any> => { try { await fn(); return null; } catch (e) { return e; } };

async function main() {
    await mongoose.connect(URI);
    await mongoose.connection.db!.dropDatabase();
    await UserModel.syncIndexes();

    const accountId = new Types.ObjectId().toString();
    const first = await createInvestAccountUser({ accountId, name: 'SBC Invest — Compte A', referralCode: 'SBCInvest1' });
    check('created with the chosen code, lower-cased', first.created && first.referralCode === 'sbcinvest1');
    const again = await createInvestAccountUser({ accountId, name: 'SBC Invest — Compte A', referralCode: 'other' });
    check('a retry returns the same account', !again.created && again.userId === first.userId && again.referralCode === 'sbcinvest1');
    const [r1, r2] = await Promise.all([
        createInvestAccountUser({ accountId: new Types.ObjectId().toString(), name: 'Compte B' }),
        createInvestAccountUser({ accountId, name: 'Compte A' }),
    ]);
    check('concurrent creations: one account per investment account', r2.userId === first.userId && r1.userId !== first.userId);
    const taken = await refusal(() => createInvestAccountUser({ accountId: new Types.ObjectId().toString(), name: 'Compte C', referralCode: 'sbcinvest1' }));
    check('a code already used is refused', taken instanceof InvestAccountError && taken.code === 'REFERRAL_CODE_TAKEN');
    const bad = await refusal(() => createInvestAccountUser({ accountId: new Types.ObjectId().toString(), name: 'Compte D', referralCode: 'a b' }));
    check('a malformed code is refused', bad instanceof InvestAccountError && bad.code === 'BAD_REFERRAL_CODE');

    const u: any = await UserModel.findById(first.userId).select('+password').lean();
    check('unreachable email and phone, verified, contact not shared',
        u.email.endsWith('@invest.sniperbusinesscenter.invalid') && /^000\d+$/.test(u.phoneNumber) && u.isVerified === true && u.shareContactInfo === false);
    check('password stored hashed', typeof u.password === 'string' && u.password.startsWith('$2'));
    check('no parrain', !(await mongoose.connection.db!.collection('referrals').findOne({ referred: u._id })));

    const lock = withdrawalLockStatus(u);
    check('withdrawals and transfers locked (invest_account)', lock.locked && lock.reason === 'invest_account');
    check('an ordinary member is not locked', !withdrawalLockStatus({}).locked);

    const member = await UserModel.create({ name: 'Membre', email: 'membre-invest-check@gmail.com', phoneNumber: '237690000001', password: 'x'.repeat(12), country: 'cm', frozen: { at: new Date() } });
    const buyers = await investBuyers([String(member._id), first.userId, 'nope']);
    const b = buyers.find((x) => x._id === String(member._id));
    const s = buyers.find((x) => x._id === first.userId);
    check('buyers: country upper-cased, frozen flagged', b?.country === 'CM' && b.frozen === true && b.investAccount === false && b.unavailable === false);
    check('buyers: the investment account is marked', s?.investAccount === true);

    await mongoose.disconnect();
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
    process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
