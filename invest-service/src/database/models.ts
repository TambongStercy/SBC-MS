import { Schema, Types, model } from 'mongoose';

/**
 * SBC Invest data (database sbc_invest / sbc_invest_preprod).
 *
 * Counting rule, kept without multi-document transactions (the servers run a standalone MongoDB):
 * - `InvestAccount.soldParts + reservedParts` never exceeds `totalParts`: every reservation is ONE
 *   conditional `$inc` on the account. Turning a reservation into sold parts moves n from
 *   reserved to sold in one write, so the total never grows there.
 * - A holding's parts per purchase are added once: the purchase id goes into `applied` in the
 *   same write (`applied: {$ne: id}`).
 * - The purchases are the record; the counters can be recounted from them (jobs.ts).
 */

export enum AccountStatus {
    DRAFT = 'draft',       // being prepared, nothing sold
    SELLING = 'selling',   // parts on sale
    PAUSED = 'paused',     // sale stopped for a while (reservations still settle)
    ACTIVE = 'active',     // sale over, the account earns for its holders
    CLOSED = 'closed',     // end of life (phase 2+)
}

export enum PurchaseStatus {
    PENDING = 'pending',     // parts reserved, waiting for the payment
    PAID = 'paid',           // parts belong to the buyer
    FAILED = 'failed',       // payment refused or failed: reservation released
    CANCELLED = 'cancelled', // the member gave up: reservation released
    EXPIRED = 'expired',     // not paid in time: reservation released
    REFUNDED = 'refunded',   // paid, but too late or no room any more: money back to the SBC balance
}

export enum PayMethod {
    BALANCE = 'balance',
    MOBILE_MONEY = 'mobile_money',
}

export interface IInfoSheet {
    version: number;
    text: string;
    updatedAt: Date;
    updatedBy: string;
}

export interface IInvestAccount {
    _id: Types.ObjectId;
    name: string;
    description: string;
    status: AccountStatus;
    /** The SBC account (user-service) whose commissions are shared. */
    userId?: Types.ObjectId | null;
    referralCode?: string | null;
    /** Code the admin asked for (kept until the SBC account exists). */
    requestedReferralCode?: string | null;
    totalParts: number;
    /** XAF per part. */
    unitPrice: number;
    maxPartsPerMember: number;
    maxPartsPerPurchase: number;
    /** SBC's share of the commissions before they are shared (phase 2), percent. */
    sbcCutPct: number;
    durationMonths: number;
    /** ISO 3166 alpha-2; empty = every country. Set from the legal opinion. */
    allowedCountries: string[];
    soldParts: number;
    reservedParts: number;
    infoSheet?: IInfoSheet | null;
    openedAt?: Date | null;
    saleClosedAt?: Date | null;
    createdBy: string;
    createdAt: Date;
    updatedAt: Date;
}

const InfoSheetSchema = new Schema<IInfoSheet>({
    version: { type: Number, required: true },
    text: { type: String, required: true },
    updatedAt: { type: Date, required: true },
    updatedBy: { type: String, required: true },
}, { _id: false });

const InvestAccountSchema = new Schema<IInvestAccount>({
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    status: { type: String, enum: Object.values(AccountStatus), default: AccountStatus.DRAFT, index: true },
    userId: { type: Schema.Types.ObjectId, default: null },
    referralCode: { type: String, default: null },
    requestedReferralCode: { type: String, default: null },
    totalParts: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 1 },
    maxPartsPerMember: { type: Number, required: true, min: 1 },
    maxPartsPerPurchase: { type: Number, required: true, min: 1 },
    sbcCutPct: { type: Number, required: true, min: 0, max: 100 },
    durationMonths: { type: Number, required: true, min: 1 },
    allowedCountries: { type: [String], default: [] },
    soldParts: { type: Number, default: 0 },
    reservedParts: { type: Number, default: 0 },
    infoSheet: { type: InfoSheetSchema, default: null },
    openedAt: { type: Date, default: null },
    saleClosedAt: { type: Date, default: null },
    createdBy: { type: String, required: true },
}, { timestamps: true });
InvestAccountSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } } });
export const InvestAccount = model<IInvestAccount>('InvestAccount', InvestAccountSchema, 'invest_accounts');

export interface IInvestHolding {
    _id: Types.ObjectId;
    accountId: Types.ObjectId;
    userId: Types.ObjectId;
    parts: number;
    reservedParts: number;
    /** Paid purchases already counted in `parts` (each added once). */
    applied: Types.ObjectId[];
    firstPaidAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const InvestHoldingSchema = new Schema<IInvestHolding>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, default: 0 },
    reservedParts: { type: Number, default: 0 },
    applied: { type: [Schema.Types.ObjectId], default: [], select: false },
    firstPaidAt: { type: Date, default: null },
}, { timestamps: true });
InvestHoldingSchema.index({ accountId: 1, userId: 1 }, { unique: true });
InvestHoldingSchema.index({ userId: 1 });
InvestHoldingSchema.index({ accountId: 1, parts: -1, _id: 1 });
export const InvestHolding = model<IInvestHolding>('InvestHolding', InvestHoldingSchema, 'invest_holdings');

export interface IInvestPurchase {
    _id: Types.ObjectId;
    accountId: Types.ObjectId;
    userId: Types.ObjectId;
    parts: number;
    unitPrice: number;
    amount: number;
    method: PayMethod;
    status: PurchaseStatus;
    /** One per tap: a double tap or a network retry returns the same purchase. */
    idempotencyKey: string;
    reservedUntil: Date;
    reservation: {
        holding: boolean;
        account: boolean;
        convertedAt?: Date | null;
        releasedAt?: Date | null;
    };
    infoSheetVersion: number;
    infoSheetAcceptedAt: Date;
    paymentSessionId?: string | null;
    balanceRef?: string | null;
    balanceAttemptAt?: Date | null;
    /** Lease of the one process settling this purchase. */
    settlingAt?: Date | null;
    partsCreditedAt?: Date | null;
    settledAt?: Date | null;
    providerStatus?: string | null;
    reconciledAt?: Date | null;
    refund?: { reason: string; reference: string; claimedAt: Date; at?: Date | null; uncertain?: boolean } | null;
    flags: string[];
    ipHash?: string;
    uaHash?: string;
    createdAt: Date;
    updatedAt: Date;
}

const InvestPurchaseSchema = new Schema<IInvestPurchase>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true },
    amount: { type: Number, required: true },
    method: { type: String, enum: Object.values(PayMethod), required: true },
    status: { type: String, enum: Object.values(PurchaseStatus), default: PurchaseStatus.PENDING },
    idempotencyKey: { type: String, required: true },
    reservedUntil: { type: Date, required: true },
    reservation: {
        holding: { type: Boolean, default: false },
        account: { type: Boolean, default: false },
        convertedAt: { type: Date, default: null },
        releasedAt: { type: Date, default: null },
    },
    infoSheetVersion: { type: Number, required: true },
    infoSheetAcceptedAt: { type: Date, required: true },
    paymentSessionId: { type: String, default: null },
    balanceRef: { type: String, default: null },
    balanceAttemptAt: { type: Date, default: null },
    settlingAt: { type: Date, default: null },
    partsCreditedAt: { type: Date, default: null },
    settledAt: { type: Date, default: null },
    providerStatus: { type: String, default: null },
    reconciledAt: { type: Date, default: null },
    refund: {
        type: new Schema({
            reason: { type: String, required: true },
            reference: { type: String, required: true },
            claimedAt: { type: Date, required: true },
            at: { type: Date, default: null },
            uncertain: { type: Boolean, default: false },
        }, { _id: false }),
        default: null,
    },
    flags: { type: [String], default: [] },
    ipHash: { type: String },
    uaHash: { type: String },
}, { timestamps: true });
InvestPurchaseSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
InvestPurchaseSchema.index({ paymentSessionId: 1 }, { unique: true, partialFilterExpression: { paymentSessionId: { $type: 'string' } } });
InvestPurchaseSchema.index({ userId: 1, createdAt: -1 });
InvestPurchaseSchema.index({ accountId: 1, status: 1, createdAt: -1 });
InvestPurchaseSchema.index({ status: 1, reservedUntil: 1 });
// One open purchase per member and account: a second tap with another key cannot reserve twice.
InvestPurchaseSchema.index({ accountId: 1, userId: 1 }, { name: 'one_pending_per_member', unique: true, partialFilterExpression: { status: 'pending' } });
InvestPurchaseSchema.index({ 'refund.claimedAt': 1, status: 1 }, { partialFilterExpression: { 'refund.claimedAt': { $exists: true } } });
export const InvestPurchase = model<IInvestPurchase>('InvestPurchase', InvestPurchaseSchema, 'invest_purchases');

/** Append-only record of who did what (admins, members, the system). */
const InvestAuditSchema = new Schema({
    actor: { role: { type: String, required: true }, userId: { type: String } },
    action: { type: String, required: true },
    accountId: { type: Schema.Types.ObjectId },
    purchaseId: { type: Schema.Types.ObjectId },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    reason: { type: String },
    at: { type: Date, default: () => new Date() },
}, { versionKey: false });
InvestAuditSchema.index({ accountId: 1, at: -1 });
InvestAuditSchema.index({ action: 1, at: -1 });
export const InvestAudit = model('InvestAudit', InvestAuditSchema, 'invest_audit');

/** Leader lease: with several processes, one runs the jobs. */
const JobLockSchema = new Schema({
    _id: { type: String },
    owner: { type: String, required: true },
    until: { type: Date, required: true },
}, { versionKey: false });
export const JobLock = model('InvestJobLock', JobLockSchema, 'invest_job_locks');

/** Counter checks: what the recount found (kept for the admin and the alerting). */
const CounterCheckSchema = new Schema({
    accountId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    counters: { soldParts: Number, reservedParts: Number },
    computed: { soldParts: Number, reservedParts: Number },
    holdingsOff: { type: Number, default: 0 },
    repaired: { type: Boolean, default: false },
}, { versionKey: false });
CounterCheckSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 86_400 });
export const CounterCheck = model('InvestCounterCheck', CounterCheckSchema, 'invest_counter_checks');
