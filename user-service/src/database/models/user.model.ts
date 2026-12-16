import { Schema, Document, Types, model, Query } from 'mongoose';
import bcrypt from 'bcrypt';
import { payoutSealPlugin } from '../../utils/payout-seal';

// Define User Roles
export enum UserRole {
    USER = 'user',
    ADMIN = 'admin', // Super admin with full access
    WITHDRAWAL_ADMIN = 'withdrawal_admin', // Sub-admin for managing withdrawals only
    TESTER = 'tester', // Tester role for testing features
    MODERATOR = 'moderator', // Reviews the Ads video-proof queue only; no money pages
    STAFF = 'staff', // Admin team member: per-module access in adminPermissions (config/admin-modules.ts)
}

/** Roles that may sign in to the admin. What each may do comes from config/admin-modules.ts. */
export const ADMIN_CAPABLE_ROLES: UserRole[] = [UserRole.ADMIN, UserRole.STAFF, UserRole.WITHDRAWAL_ADMIN, UserRole.MODERATOR];

// Define User Sex options
export enum UserSex {
    MALE = 'male',
    FEMALE = 'female',
    OTHER = 'other',
    PREFER_NOT_TO_SAY = 'prefer_not_to_say',
}

// Define notification preferences for OTP delivery
export enum NotificationPreference {
    EMAIL = 'email',
    WHATSAPP = 'whatsapp',
}

// Simple map for country codes to dialing codes relevant to the User model
const countryDialingCodesMap: { [key: string]: string } = {
    CM: '237', // Cameroon
    BJ: '229', // Benin
    CG: '242', // Congo
    GH: '233', // Ghana
    CI: '225', // Cote d'Ivoire
    SN: '221', // Senegal
    TG: '228', // Togo
    BF: '226', // Burkina Faso
    GN: '224', // Guinea
    ML: '223', // Mali
    NE: '227', // Niger
    GA: '241', // Gabon
    CD: '243', // DRC
    KE: '254', // Kenya
    // Add other countries supported by your application
};

// Interface for OTP subdocument
interface IOtp extends Document {
    code: string;
    expiration: Date;
    /**
     * Set on the codes that prove control of a new email or number. Such a
     * code confirms only that change, to that `target`; sign-in and password
     * reset ignore it, and a sign-in code can never confirm a change.
     */
    purpose?: OtpPurpose;
    target?: string;
}

/** Codes bound to one change. The support ones are issued by SBC Support (internal contact-change) and confirm only that. */
export type OtpPurpose = 'verifyEmail' | 'changeEmail' | 'changePhone' | 'changeMomo' | 'changeCrypto' | 'setupAuthenticator' | 'supportChangeEmail' | 'supportChangePhone';

// Interface defining the User document structure (FIELDS ONLY)
/** Security plan Phase 7. Only accounts holding money get a status; thresholds in config/dormancy.ts. */
export const DORMANCY_STATUSES = ['active', 'inactive', 'dormant', 'long_dormant'] as const;
export type DormancyStatus = typeof DORMANCY_STATUSES[number];
export interface IDormancy {
    /** Every member sign-in (a date only, kept for account security). */
    lastSignInAt?: Date;
    status?: DormancyStatus;
    /** Latest of: sign-in, token issue, activity signals, IP update, account creation. */
    lastSeenAt?: Date;
    /** Which date gave lastSeenAt: 'signin' | 'token' | 'activity' | 'ip' | 'created'. */
    basis?: string;
    /** All six balances in XAF (USD at DORMANCY_XAF_PER_USD). */
    heldXaf?: number;
    /** Commissions in the last 90 days but no sign-in for 90+ days. */
    commissionsNoLogin?: boolean;
    lastCommissionAt?: Date;
    lastWithdrawalAt?: Date;
    authenticator?: boolean;
    fraudFlag?: boolean;
    computedAt?: Date;
    runId?: string;
    checkedAt?: Date;
    checkedBy?: string;
    checkedNote?: string;
    /** First sign-in after being dormant / long_dormant. */
    reactivatedAt?: Date;
    reactivatedFrom?: string;
    /** Withdrawals held until then (DORMANCY_REACTIVATION_HOLD=on). */
    holdUntil?: Date;
}

/** An account suspension (services/account-ban.service.ts). */
export interface IAccountBan {
    at: Date;
    reason: 'no_referral_withdrawal' | 'manual';
    /** 'system:no-referral-rule' or the actor who set it. */
    by: string;
    details?: Record<string, unknown> | null;
    /** The account was already blocked (admin) when the ban was set: lifting the ban keeps it blocked. */
    blockedBefore?: boolean;
}

export interface IUser extends Document {
    _id: Types.ObjectId;
    name: string;
    region?: string;
    country?: string;
    city?: string;
    phoneNumber: string;
    momoNumber?: string;
    momoOperator?: string;
    whatsappGroupLink?: string;
    /** WhatsApp numbers beside phoneNumber that go into the SBC contacts file. One per paid slot. */
    extraWhatsappNumbers?: { _id?: Types.ObjectId; number: string; addedAt: Date }[];
    /** Slots for extra numbers: bought at 500 F each, 3 come with Pack Winner. */
    extraNumberSlots?: number;
    /**
     * The WhatsApp number the member wants shown (SBC Network, sales page, first
     * on their contact card): one of extraWhatsappNumbers. Unset = phoneNumber.
     * For members whose main number is banned on WhatsApp.
     */
    featuredWhatsappNumber?: string;
    /** Pack Winner canal de vente link, from the canal backend (services/canal-de-vente.service.ts). */
    canalDeVente?: { link?: string; syncedAt?: Date; lastAttemptAt?: Date; lastError?: string };
    /**
     * Consents recorded for the APDP (Benin) authorisation, deliberation
     * 2026-523 of 27 Aug 2026: the privacy policy, and the hosting of data
     * outside Benin. `version` is the policy version the member agreed to.
     */
    consents?: {
        privacy?: { acceptedAt: Date; version: string; ip?: string };
        dataTransfer?: { acceptedAt: Date; version: string; ip?: string };
    };
    /**
     * 'annonceur': signed up to advertise on SBC Ads Network only (Rufus,
     * 2026-11-13). Such an account needs no SBC pack to run campaigns, may
     * have no parrain, and gets no "relance des nouveaux" reminders.
     */
    signupIntent?: 'annonceur';
    email: string;
    password?: string; // Exists in DB but often excluded from responses
    token?: string;
    avatar?: string;
    avatarId?: string;
    blocked: boolean;
    debt: number;
    flagged: boolean;
    forceUnflagged: boolean;
    forceFlagged: boolean;
    isVerified: boolean;
    role: UserRole;
    /** Per-module admin access for role 'staff': { module: 'read' | 'write' }. */
    adminPermissions?: Record<string, 'read' | 'write'>;
    deleted: boolean;
    deletedAt?: Date;
    deletionReason?: string;
    contactsOtps: Types.DocumentArray<IOtp>;
    otps: Types.DocumentArray<IOtp>;
    /** When sign-in codes were last sent, newest last, capped to OTP_SEND_MAX_IN_WINDOW. */
    otpSendLog?: Date[];
    /**
     * Withdrawals are refused until this date: set when the email or phone
     * number changes (see utils/withdrawal-lock.ts).
     */
    withdrawalsLockedUntil?: Date;
    withdrawalLockReason?: 'email_change' | 'phone_change' | 'momo_change' | 'crypto_change' | 'authenticator_reset' | 'authenticator_setup';
    /** Security plan Phase 5: money frozen by support (withdrawals and transfers), until an approved unfreeze. */
    frozen?: { at: Date; reason?: string | null; approvalId?: string | null } | null;
    /**
     * Account suspended (2026-11-23, services/account-ban.service.ts): set with `blocked: true`.
     * `no_referral_withdrawal`: a member without any filleul asked for a withdrawal while holding
     * money the ledger cannot explain. Lifted only by support (« Lever la suspension »), which
     * moves it into `banHistory`.
     */
    ban?: IAccountBan | null;
    /**
     * SBC Invest (invest-service): this account is an investment account whose commissions are
     * shared among the holders of its parts. Created by invest-service only; it never signs in,
     * and nothing leaves it by withdrawal or transfer (lock reason `invest_account`).
     */
    investAccount?: { accountId: string; createdAt: Date } | null;
    banHistory?: (IAccountBan & { liftedAt: Date; liftedBy: string; liftReason: string })[];
    /** Security plan Phase 1 (signals), only for members who accepted the policy announcing it. */
    geo?: {
        lastCountry?: string;
        lastCountryAt?: Date;
        /** Country with the most active days over 30 days (min. 15 distinct days), recomputed nightly. */
        usualCountry?: string | null;
        usualShare?: number | null;
        usualComputedAt?: Date;
    };
    lastActiveAt?: Date;
    lastLoginAt?: Date;
    /** Security plan Phase 7: dormant accounts (services/dormancy.service.ts). */
    dormancy?: IDormancy;
    ipAddress?: string;
    ipCity?: string;
    ipRegion?: string;
    ipCountry?: string;
    ipLocation?: string;
    ipOrg?: string;
    ipLastUpdated?: Date;
    referralCode?: string;
    balance: number;
    usdBalance: number;
    /**
     * Part of `balance` held by withdrawals in flight (XAF). Available to spend
     * = balance - debt - reservedBalance. Only balancereservations moves it
     * (services/balance-reservation.service.ts).
     */
    reservedBalance?: number;
    /** Same for `usdBalance` (crypto withdrawals). */
    reservedUsdBalance?: number;
    activationBalance: number; // Dedicated balance for activating referrals' accounts (BEAC compliance)
    // Diffuseur earnings from the WhatsApp status advertising marketplace. Kept
    // separate from `balance` per product decision, and NOT directly withdrawable:
    // the user transfers to `balance` first, then withdraws through the normal
    // payout path. See docs/ADVERTISING-FEATURE-SPEC.md.
    advertisingBalance: number;
    // Organizer earnings from SBC Event (ticket sales + resale). Kept separate
    // from `balance` for accounting; only exit is the transfer-to-main flow, same
    // pattern as advertisingBalance — the withdrawal path stays untouched.
    eventOrganizerBalance: number;
    investBalance: number; // SBC Invest wallet (revenue of the member's parts); on an investment account's SBC user, the pot waiting to be shared
    sbcLiveBalance: number; // Creator earnings from SBC Live (75% of paid-live revenue after 25% SBC commission)
    // Crypto wallet information
    cryptoWalletAddress?: string;
    cryptoWalletCurrency?: string; // e.g., 'BTC', 'ETH', 'USDT'
    sex?: UserSex;
    birthDate?: Date;
    language?: string[];
    preferenceCategories?: string[];
    interests?: string[];
    profession?: string;
    shareContactInfo: boolean;
    notificationPreference: NotificationPreference;
    createdAt: Date;
    updatedAt: Date;
    passwordResetToken?: string | null;
    passwordResetTokenExpiration?: Date | null;

    // NO METHODS DEFINED HERE - Moved to Repository/Service
}

// --- Schemas ---

const otpSchema = new Schema<IOtp>({
    code: { type: String, required: true },
    expiration: { type: Date, required: true },
    purpose: { type: String, enum: ['verifyEmail', 'changeEmail', 'changePhone', 'changeMomo', 'changeCrypto', 'setupAuthenticator', 'supportChangeEmail', 'supportChangePhone'] },
    target: { type: String },
}, { _id: false });

const UserSchema = new Schema<IUser>(
    {
        name: { type: String, required: true, trim: true },
        region: { type: String, trim: true },
        country: {
            type: String,
            trim: true,
            index: true
        },
        city: {
            type: String,
            trim: true,
            index: true
        },
        phoneNumber: { type: String, required: true, unique: true, index: true },
        momoNumber: { type: String },
        momoOperator: { type: String },
        whatsappGroupLink: { type: String, trim: true },
        extraWhatsappNumbers: {
            type: [{ number: { type: String, required: true }, addedAt: { type: Date, default: Date.now } }],
            default: undefined,
        },
        extraNumberSlots: { type: Number, default: 0 },
        featuredWhatsappNumber: { type: String },
        canalDeVente: {
            link: { type: String },
            syncedAt: { type: Date },
            lastAttemptAt: { type: Date },
            lastError: { type: String },
        },
        consents: {
            privacy: { acceptedAt: Date, version: String, ip: String },
            dataTransfer: { acceptedAt: Date, version: String, ip: String },
        },
        signupIntent: { type: String, enum: ['annonceur'], index: { sparse: true } },
        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
            index: true,
        },
        password: { type: String, required: true, select: false },
        token: { type: String, select: false },
        avatar: { type: String },
        avatarId: { type: String },
        blocked: { type: Boolean, default: false },
        debt: { type: Number, default: 0 },
        flagged: { type: Boolean, default: false },
        forceUnflagged: { type: Boolean, default: false },
        forceFlagged: { type: Boolean, default: false },
        isVerified: { type: Boolean, default: false },
        role: {
            type: String,
            enum: Object.values(UserRole),
            default: UserRole.USER,
            required: true
        },
        adminPermissions: { type: Map, of: { type: String, enum: ['read', 'write'] }, default: undefined },
        deleted: { type: Boolean, default: false, index: true },
        deletedAt: { type: Date },
        deletionReason: { type: String },
        contactsOtps: [otpSchema],
        otps: [otpSchema],
        otpSendLog: { type: [Date], default: undefined },
        withdrawalsLockedUntil: { type: Date },
        withdrawalLockReason: { type: String, enum: ['email_change', 'phone_change', 'momo_change', 'crypto_change', 'authenticator_reset', 'authenticator_setup'] },
        investAccount: {
            type: new Schema({ accountId: { type: String, required: true }, createdAt: { type: Date, required: true } }, { _id: false }),
            default: undefined,
        },
        frozen: {
            // `by: 'payout_seal'` when frozen automatically by a broken payout seal (services/payout-seal.service.ts).
            type: new Schema({ at: { type: Date, required: true }, reason: { type: String }, approvalId: { type: String }, by: { type: String } }, { _id: false }),
            default: undefined,
        },
        ban: {
            type: new Schema({
                at: { type: Date, required: true },
                reason: { type: String, enum: ['no_referral_withdrawal', 'manual'], required: true },
                by: { type: String, required: true },
                details: { type: Schema.Types.Mixed },
                blockedBefore: { type: Boolean },
            }, { _id: false }),
            default: undefined,
        },
        banHistory: {
            type: [new Schema({
                at: { type: Date }, reason: { type: String }, by: { type: String }, details: { type: Schema.Types.Mixed },
                blockedBefore: { type: Boolean }, liftedAt: { type: Date }, liftedBy: { type: String }, liftReason: { type: String },
            }, { _id: false })],
            default: undefined,
        },
        geo: {
            lastCountry: { type: String },
            lastCountryAt: { type: Date },
            usualCountry: { type: String, default: undefined },
            usualShare: { type: Number, default: undefined },
            usualComputedAt: { type: Date },
        },
        lastActiveAt: { type: Date, index: true },
        lastLoginAt: { type: Date },
        dormancy: {
            type: {
                _id: false,
                lastSignInAt: { type: Date },
                status: { type: String, enum: DORMANCY_STATUSES },
                lastSeenAt: { type: Date },
                basis: { type: String },
                heldXaf: { type: Number },
                commissionsNoLogin: { type: Boolean },
                lastCommissionAt: { type: Date },
                lastWithdrawalAt: { type: Date },
                authenticator: { type: Boolean },
                fraudFlag: { type: Boolean },
                computedAt: { type: Date },
                runId: { type: String },
                checkedAt: { type: Date },
                checkedBy: { type: String },
                checkedNote: { type: String, maxlength: 500 },
                reactivatedAt: { type: Date },
                reactivatedFrom: { type: String },
                holdUntil: { type: Date },
            },
            default: undefined,
        },
        ipAddress: { type: String },
        ipCity: { type: String, index: true },
        ipRegion: { type: String },
        ipCountry: { type: String, index: true },
        ipLocation: { type: String },
        ipOrg: { type: String },
        ipLastUpdated: { type: Date },
        referralCode: { type: String, unique: true, sparse: true, index: true, lowercase: true },
        balance: { type: Number, default: 0, required: true },
        usdBalance: { type: Number, default: 0, required: true },
        // Withdrawal reservations (see IUser). No default backfill is needed:
        // every reader uses $ifNull / ?? 0.
        reservedBalance: { type: Number, default: 0 },
        reservedUsdBalance: { type: Number, default: 0 },
        activationBalance: { type: Number, default: 0, required: true }, // For sponsoring referral activations (BEAC compliance)
        advertisingBalance: { type: Number, default: 0, required: true, min: 0 },
        eventOrganizerBalance: { type: Number, default: 0, required: true, min: 0 }, // SBC Event organizer earnings. Mongoose default handles backfill.
        investBalance: { type: Number, default: 0, min: 0 }, // SBC Invest wallet (ledger balance INVEST; services/invest-wallet.service.ts)
        sbcLiveBalance: { type: Number, default: 0, required: true }, // Creator earnings from SBC Live (75% split after 25% SBC commission). Mongoose default handles backfill — no migration script needed.
        // Crypto wallet information
        cryptoWalletAddress: { 
            type: String, 
            trim: true,
            sparse: true // Allow multiple users to have null/undefined values
        },
        cryptoWalletCurrency: { 
            type: String, 
            trim: true, 
            uppercase: true,
            enum: ['BTC', 'LTC', 'XRP', 'TRX', 'USDTSOL', 'USDTBSC', 'BNBBSC'] // Supported currencies
        },
        sex: {
            type: String,
            enum: Object.values(UserSex),
            index: true,
            lowercase: true
        },
        birthDate: {
            type: Date,
            index: true
        },
        language: [{
            type: String,
            trim: true,
            index: true
        }],
        preferenceCategories: [{
            type: String,
            trim: true,
        }],
        interests: [{
            type: String,
            trim: true,
            index: true
        }],
        profession: {
            type: String,
            trim: true,
            index: true
        },
        shareContactInfo: { type: Boolean, default: true },
        notificationPreference: {
            type: String,
            enum: Object.values(NotificationPreference),
            default: NotificationPreference.EMAIL,
            required: true
        },
        updatedAt: { type: Date, default: Date.now },
        passwordResetToken: { type: String, default: null },
        passwordResetTokenExpiration: { type: Date, default: null },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
    }
);

// --- Middleware --- 

// Pre-validate hook for sex field normalization (runs before validation)
UserSchema.pre<IUser>('validate', function (next: any) {
    // Sex field normalization logic - always check sex field, not just when modified
    const sexValue = this.sex as any; // Cast to any to handle potential empty strings
    if (sexValue && typeof sexValue === 'string' && sexValue.trim() !== '') {
        this.sex = sexValue.toLowerCase() as any;
    } else if (sexValue === '' || (typeof sexValue === 'string' && sexValue.trim() === '')) {
        this.sex = undefined as any; // Handle empty string case to avoid enum validation error
    }

    next();
});

// Consolidated pre('save') hook for password hashing and phone normalization
UserSchema.pre<IUser>('save', async function (next: any) {
    // Phone Number Normalization Logic
    if (this.isModified('phoneNumber') && this.phoneNumber) {
        let originalPhone = this.phoneNumber;
        let cleanedPhone = this.phoneNumber.replace(/\D/g, ''); // Remove all non-digits
        const userCountry = this.country?.toUpperCase(); // Get user's selected country
        let expectedDialingCode = userCountry ? countryDialingCodesMap[userCountry] : null;

        console.log(`[DEBUG] Phone Normalization: Original: ${originalPhone}, Cleaned: ${cleanedPhone}, Country: ${userCountry}, Expected Code: ${expectedDialingCode}`);

        if (expectedDialingCode) {
            // Case 1: Cleaned phone starts with the correct dialing code
            if (cleanedPhone.startsWith(expectedDialingCode)) {
                // Check for double dialing code (e.g., 237237...)
                const doubleCode = expectedDialingCode + expectedDialingCode;
                if (cleanedPhone.startsWith(doubleCode)) {
                    this.phoneNumber = cleanedPhone.substring(expectedDialingCode.length);
                    console.log(`[DEBUG] Phone Normalization: Removed duplicate country code. New: ${this.phoneNumber}`);
                } else {
                    // Already correctly prefixed, ensure it's just the code + national number
                    this.phoneNumber = cleanedPhone;
                    console.log(`[DEBUG] Phone Normalization: Already prefixed correctly. New: ${this.phoneNumber}`);
                }
            }
            // Case 2: Cleaned phone does NOT start with the correct dialing code, so prepend it
            else {
                // Before prepending, check if it starts with *any other* known dialing code and remove it
                // This avoids issues like 229... for CM where user entered Benin number but selected Cameroon
                for (const code in countryDialingCodesMap) {
                    const otherDialingCode = countryDialingCodesMap[code];
                    if (cleanedPhone.startsWith(otherDialingCode) && otherDialingCode !== expectedDialingCode) {
                        cleanedPhone = cleanedPhone.substring(otherDialingCode.length);
                        console.log(`[DEBUG] Phone Normalization: Removed incorrect prefix ${otherDialingCode}. Intermediate: ${cleanedPhone}`);
                        break;
                    }
                }
                this.phoneNumber = expectedDialingCode + cleanedPhone;
                console.log(`[DEBUG] Phone Normalization: Prepended country code. New: ${this.phoneNumber}`);
            }
        } else {
            // No country selected or country not in map - cannot reliably determine dialing code.
            // Save cleaned version or implement more complex logic (e.g., try to guess from number).
            // For now, just save the cleaned version. This might lead to numbers without country codes.
            this.phoneNumber = cleanedPhone;
            console.log(`[DEBUG] Phone Normalization: No expected country code. Saved cleaned: ${this.phoneNumber}`);
        }

        // Final check: ensure it's not empty if original wasn't (though unlikely with replace non-digits)
        if (originalPhone && !this.phoneNumber) {
            this.phoneNumber = cleanedPhone; // Fallback to cleaned if somehow became empty
        }
    }



    // Restore Password Hashing Logic
    if (this.isModified('password') && this.password) {
        try {
            const salt = await bcrypt.genSalt(10);
            this.password = await bcrypt.hash(this.password, salt);
        } catch (err: any) {
            return next(err);
        }
    }

    next();
});

// Pre-validate hook for findOneAndUpdate operations
UserSchema.pre<Query<any, IUser>>('findOneAndUpdate', function (next: any) {
    const update = this.getUpdate() as any;

    // Check if sex field is being updated and normalize it
    if (update && update.sex !== undefined) {
        const sexValue = update.$set?.sex !== undefined ? update.$set.sex : update.sex;
        if (sexValue && typeof sexValue === 'string' && sexValue.trim() !== '') {
            const normalizedSex = sexValue.toLowerCase();
            if (update.$set && update.$set.sex !== undefined) {
                update.$set.sex = normalizedSex;
            } else {
                update.sex = normalizedSex;
            }
        } else if (sexValue === '' || (typeof sexValue === 'string' && sexValue.trim() === '')) {
            // Handle empty string case - set to undefined to avoid enum validation error
            if (update.$set && update.$set.sex !== undefined) {
                update.$set.sex = undefined;
            } else {
                update.sex = undefined;
            }
        }
    }

    this.setUpdate(update);
    next();
});

// Hash password on update if modified
UserSchema.pre<Query<any, IUser>>('findOneAndUpdate', async function (next: any) {
    const update = this.getUpdate() as any; // Get the update operations

    // Check if password is being updated and is a string
    if (update && update.password && typeof update.password === 'string') {
        try {
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(update.password, salt);
            // Update the password in the $set operator or directly if not using $set
            if (update.$set && update.$set.password) {
                update.$set.password = hashedPassword;
            } else {
                update.password = hashedPassword;
            }
            this.setUpdate(update); // Apply the modified update
        } catch (err: any) {
            return next(err);
        }
    }

    next();
});

// --- Soft Delete Query Middleware --- 
// Middleware to automatically filter out soft-deleted documents for find operations
const softDeleteMiddleware = function (this: Query<any, IUser>, next: any) {
    // Check if the query is explicitly looking for deleted documents
    // Mongoose types might be tricky here, using `_conditions` is less safe but common
    const conditions = this.getFilter();
    if (!(conditions.deleted === true || conditions.deleted?.$eq === true)) {
        // If not explicitly searching for deleted, add the filter
        this.where({ deleted: { $ne: true } });
    }
    next();
};


UserSchema.pre('find', softDeleteMiddleware);
UserSchema.pre('findOne', softDeleteMiddleware);
UserSchema.pre('countDocuments', softDeleteMiddleware);
UserSchema.pre('findOneAndUpdate', softDeleteMiddleware);
UserSchema.pre('updateMany', softDeleteMiddleware); // Be careful with updateMany, ensure it doesn't bypass logic
UserSchema.pre('updateOne', softDeleteMiddleware); // Be careful with updateOne

// Aggregate pipelines might need manual filtering for deleted status
// UserSchema.pre('aggregate', function(next) { ... });

// --- Soft Delete Operation Middleware (Interception) --- 
// Intercept delete operations to perform soft delete instead
// Note: These might not be triggered by repository methods like findByIdAndUpdate used for soft delete.
// They are more for direct model calls like user.remove() or UserModel.deleteOne()

// UserSchema.pre<IUser>('remove', function(next) { ... }); // For document.remove()
// UserSchema.pre<Query<any, IUser>>('findOneAndDelete', function(next) { ... });
// UserSchema.pre<Query<any, IUser>>('deleteOne', function(next) { ... });
// UserSchema.pre<Query<any, IUser>>('deleteMany', function(next) { ... });


// --- Model Export ---
// Security plan Phase 7: the « Comptes dormants » list (status [+ country], biggest first, cursor).
UserSchema.index(
    { 'dormancy.status': 1, country: 1, 'dormancy.heldXaf': -1, _id: -1 },
    { name: 'dormancy_list', partialFilterExpression: { 'dormancy.status': { $exists: true } } },
);
UserSchema.index(
    { 'dormancy.status': 1, 'dormancy.heldXaf': -1, _id: -1 },
    { name: 'dormancy_list_all', partialFilterExpression: { 'dormancy.status': { $exists: true } } },
);

// SBC Invest: one user account per investment account, found by its invest-service id.
UserSchema.index({ 'investAccount.accountId': 1 }, { name: 'invest_account', unique: true, partialFilterExpression: { 'investAccount.accountId': { $exists: true } } });

// Payout seal (utils/payout-seal.ts): every write of the MoMo / crypto destination through this model
// reseals it; a change made directly in the database is caught before the next withdrawal.
UserSchema.add({ payoutSeal: { type: Schema.Types.Mixed, select: false, default: undefined } } as any);
UserSchema.plugin(payoutSealPlugin);

const UserModel = model<IUser>('User', UserSchema);

export default UserModel; 