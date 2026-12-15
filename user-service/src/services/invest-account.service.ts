import { randomBytes } from 'crypto';
import { Types } from 'mongoose';
import UserModel from '../database/models/user.model';
import { generateReferralCode } from '../utils/referral.utils';
import logger from '../utils/logger';

const log = logger.getLogger('InvestAccount');

/**
 * SBC Invest (invest-service): the SBC account behind an investment account.
 *
 * It is an ordinary member account as far as referrals go (its own referral code, commissions
 * credited to its balance), but nobody ever signs in to it:
 * - email at a reserved `.invalid` domain and a phone number starting `000`: no code can reach anyone;
 * - a random password nobody is told;
 * - `investAccount` set: sign-in and password-reset codes refused, and withdrawals / transfers
 *   refused on every path (lock reason `invest_account`, utils/withdrawal-lock.ts).
 * No parrain: it is SBC's own account, so its activity pays nobody above it.
 */

const CODE_RE = /^[a-z0-9]{4,20}$/;

export class InvestAccountError extends Error {
    constructor(message: string, public statusCode: number, public code: string) { super(message); }
}

const present = (u: any) => ({
    userId: String(u._id),
    name: u.name,
    referralCode: u.referralCode,
    accountId: u.investAccount?.accountId,
    createdAt: u.investAccount?.createdAt,
});

/**
 * Creates (or returns, on a retry) the SBC account of investment account `accountId`.
 * `referralCode` is optional: a readable code SBC will promote (e.g. "sbcinvest1"); otherwise
 * a random one.
 */
export const createInvestAccountUser = async (input: { accountId: string; name: string; referralCode?: string }) => {
    const accountId = String(input.accountId ?? '');
    if (!Types.ObjectId.isValid(accountId)) throw new InvestAccountError('accountId invalide.', 400, 'BAD_REQUEST');
    const name = String(input.name ?? '').trim().slice(0, 80);
    if (name.length < 3) throw new InvestAccountError('Nom trop court.', 400, 'BAD_REQUEST');

    const existing = await UserModel.findOne({ 'investAccount.accountId': accountId }).select('name referralCode investAccount').lean();
    if (existing) return { ...present(existing), created: false };

    let referralCode: string;
    if (input.referralCode) {
        referralCode = String(input.referralCode).trim().toLowerCase();
        if (!CODE_RE.test(referralCode)) {
            throw new InvestAccountError('Le code de parrainage doit faire 4 à 20 lettres ou chiffres, sans espace.', 400, 'BAD_REFERRAL_CODE');
        }
        if (await UserModel.exists({ referralCode })) {
            throw new InvestAccountError('Ce code de parrainage est déjà pris.', 409, 'REFERRAL_CODE_TAKEN');
        }
    } else {
        do { referralCode = generateReferralCode().toLowerCase(); } while (await UserModel.exists({ referralCode }));
    }

    try {
        const user = await UserModel.create({
            name,
            email: `invest-${accountId}@invest.sniperbusinesscenter.invalid`,
            // Digits only (the save hook keeps digits); "000…" is no real number anywhere.
            phoneNumber: `000${BigInt(`0x${accountId}`).toString()}`,
            password: randomBytes(32).toString('base64url'),
            referralCode,
            isVerified: true,
            shareContactInfo: false,
            investAccount: { accountId, createdAt: new Date() },
        });
        log.info(`SBC Invest account user ${user._id} created for investment account ${accountId} (code ${referralCode}).`);
        return { ...present(user), created: true };
    } catch (err: any) {
        if (err?.code === 11000) {
            // A concurrent retry created it first, or the chosen code was taken meanwhile.
            const raced = await UserModel.findOne({ 'investAccount.accountId': accountId }).select('name referralCode investAccount').lean();
            if (raced) return { ...present(raced), created: false };
            throw new InvestAccountError('Ce code de parrainage est déjà pris.', 409, 'REFERRAL_CODE_TAKEN');
        }
        throw err;
    }
};

export interface InvestBuyer {
    _id: string;
    name: string;
    country?: string;
    /** Deleted, blocked or suspended: cannot buy. */
    unavailable: boolean;
    /** Money frozen by support: cannot buy either. */
    frozen: boolean;
    /** Manages SBC Invest (super admin, or staff with the module in write): never a buyer, sees too much. */
    managesInvest: boolean;
    /** An SBC Invest account itself: never a buyer. */
    investAccount: boolean;
    createdAt?: Date;
}

/** What invest-service needs to accept a buyer (own projection, never batch-details). */
export const investBuyers = async (userIds: string[]): Promise<InvestBuyer[]> => {
    const ids = [...new Set(userIds)].filter((id) => Types.ObjectId.isValid(id)).slice(0, 200).map((id) => new Types.ObjectId(id));
    if (ids.length === 0) return [];
    const users = await UserModel.find({ _id: { $in: ids } }).select('name country deleted blocked ban frozen investAccount createdAt role adminPermissions').lean();
    return users.map((u: any) => ({
        _id: String(u._id),
        name: u.name,
        country: u.country ? String(u.country).toUpperCase() : undefined,
        unavailable: Boolean(u.deleted || u.blocked || u.ban?.at),
        frozen: Boolean(u.frozen?.at),
        managesInvest: u.role === 'admin' || (u.role === 'staff' && (u.adminPermissions?.invest ?? (u.adminPermissions as any)?.get?.('invest')) === 'write'),
        investAccount: Boolean(u.investAccount?.accountId),
        createdAt: u.createdAt,
    }));
};
