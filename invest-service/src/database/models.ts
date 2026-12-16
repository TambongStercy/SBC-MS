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
 * - The purchases and resale trades are the record; the counters can be recounted from them (jobs.ts).
 * - Revenue (phase 2): commissions are copied once each (`InvestEarning.movementId` unique), a
 *   distribution claims them, and every payout is one ledger reference. Amounts below one franc
 *   are kept in micro-francs as decimal strings (BigInt arithmetic, services/money.ts).
 */

export enum AccountStatus {
    DRAFT = 'draft',       // being prepared, nothing sold
    SELLING = 'selling',   // parts on sale
    PAUSED = 'paused',     // sale stopped for a while (reservations still settle)
    ACTIVE = 'active',     // sale over, the account earns for its holders
    CLOSING = 'closing',   // over: last commissions being shared (and refunds, if closed early)
    CLOSED = 'closed',     // end of life, history only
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
    /** The member's Invest wallet (revenue of their parts). */
    INVEST_WALLET = 'invest_wallet',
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
    /** openedAt + durationMonths: commissions from then on are SBC's. An early closure sets it to now. */
    endsAt?: Date | null;
    closing?: {
        kind: 'term' | 'early'; startedAt: Date; by?: string | null; reason?: string | null;
        /** Early closure: refunds worked out, then approved by an admin. */
        refundsPreparedAt?: Date | null; refundsApprovedAt?: Date | null; closedAt?: Date | null;
    } | null;
    /** Last commission read from user-service. */
    syncedAt?: Date | null;
    syncCursorAt?: Date | null;
    /** SBC's part below one franc, carried to the next distribution (micro-francs). */
    sbcCarry: string;
    sbcCarryDist?: Types.ObjectId | null;
    /** Last month the automatic distribution handled (YYYY-MM). */
    lastMonthKey?: string | null;
    /** Set by the money check when the sums do not add up: nothing is paid until they do. */
    payoutsBlocked?: { at: Date; reasons: string[] } | null;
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
    endsAt: { type: Date, default: null },
    closing: {
        type: new Schema({
            kind: { type: String, enum: ['term', 'early'], required: true },
            startedAt: { type: Date, required: true },
            by: { type: String, default: null },
            reason: { type: String, default: null },
            refundsPreparedAt: { type: Date, default: null },
            refundsApprovedAt: { type: Date, default: null },
            closedAt: { type: Date, default: null },
        }, { _id: false }),
        default: null,
    },
    syncedAt: { type: Date, default: null },
    syncCursorAt: { type: Date, default: null },
    sbcCarry: { type: String, default: '0' },
    sbcCarryDist: { type: Schema.Types.ObjectId, default: null },
    lastMonthKey: { type: String, default: null },
    payoutsBlocked: { type: new Schema({ at: Date, reasons: [String] }, { _id: false }), default: null },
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
    /** Parts put up for resale (or being sold): they cannot be listed twice. */
    listedParts: number;
    /** Revenue below one franc, carried to the next distribution (micro-francs). */
    carry: string;
    carryDist?: Types.ObjectId | null;
    /** Revenue paid to this member by this account since the start (francs). */
    received: number;
    /** Paid purchases and completed trades already counted in `parts` (each once). */
    applied: Types.ObjectId[];
    /** Trades (as buyer: in `reservedParts`) and listings (in `listedParts`) counted right now: each enters and leaves once. */
    holds: Types.ObjectId[];
    firstPaidAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const InvestHoldingSchema = new Schema<IInvestHolding>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, default: 0 },
    reservedParts: { type: Number, default: 0 },
    listedParts: { type: Number, default: 0 },
    carry: { type: String, default: '0' },
    carryDist: { type: Schema.Types.ObjectId, default: null },
    received: { type: Number, default: 0 },
    applied: { type: [Schema.Types.ObjectId], default: [], select: false },
    holds: { type: [Schema.Types.ObjectId], default: [], select: false },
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

/** What an admin opened or closed for every member (services/switches.service.ts). */
const InvestSettingSchema = new Schema<{ _id: string; mode: 'off' | 'on'; at: Date; by?: string | null }>({
    _id: { type: String },
    mode: { type: String, enum: ['off', 'on'], required: true },
    at: { type: Date, required: true },
    by: { type: String, default: null },
}, { versionKey: false });
export const InvestSetting = model('InvestSetting', InvestSettingSchema, 'invest_settings');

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

// ======================= phase 2: revenue =======================

/**
 * Who held how many parts, when. A commission is shared among those who held parts at its
 * instant: sums of these events, never the current counters. One event per purchase and per
 * side of a trade (`ref` unique); Σ delta of a member = their holding.
 */
export interface IInvestPartEvent {
    _id: Types.ObjectId; accountId: Types.ObjectId; userId: Types.ObjectId;
    delta: number;
    /** What these parts cost the member (francs; negative when they leave). */
    cost: number;
    at: Date; ref: string;
}
const InvestPartEventSchema = new Schema<IInvestPartEvent>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    delta: { type: Number, required: true },
    cost: { type: Number, required: true },
    at: { type: Date, required: true },
    ref: { type: String, required: true, unique: true },
}, { versionKey: false });
InvestPartEventSchema.index({ accountId: 1, userId: 1, at: 1 });
InvestPartEventSchema.index({ userId: 1, accountId: 1 });
export const InvestPartEvent = model<IInvestPartEvent>('InvestPartEvent', InvestPartEventSchema, 'invest_part_events');

/**
 * pending → assigned (claimed by a distribution) → distributed.
 * A commission taken back before it is shared: reversed (its reversal: matched).
 * A reversal arriving after: pending, deducted from the next distribution.
 * `new`: a reversal whose commission is in a distribution not approved yet.
 */
export type EarningStatus = 'new' | 'pending' | 'assigned' | 'distributed' | 'reversed' | 'matched';
export interface IInvestEarning {
    _id: Types.ObjectId; accountId: Types.ObjectId;
    /** The ledger movement in user-service: each one is copied once. */
    movementId: string;
    reference: string;
    kind: 'commission' | 'reversal';
    currency: 'XAF' | 'USD';
    amount: number;
    /** In francs, at most 2 decimals (USD at 500 F). */
    xaf: number;
    at: Date; maturesAt: Date;
    status: EarningStatus;
    distributionId?: Types.ObjectId | null;
}
const InvestEarningSchema = new Schema<IInvestEarning>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    movementId: { type: String, required: true, unique: true },
    reference: { type: String, required: true },
    kind: { type: String, enum: ['commission', 'reversal'], required: true },
    currency: { type: String, enum: ['XAF', 'USD'], required: true },
    amount: { type: Number, required: true },
    xaf: { type: Number, required: true },
    at: { type: Date, required: true },
    maturesAt: { type: Date, required: true },
    status: { type: String, enum: ['new', 'pending', 'assigned', 'distributed', 'reversed', 'matched'], required: true },
    distributionId: { type: Schema.Types.ObjectId, default: null },
}, { timestamps: true, versionKey: false });
InvestEarningSchema.index({ accountId: 1, status: 1, maturesAt: 1 });
InvestEarningSchema.index({ accountId: 1, reference: 1 });
InvestEarningSchema.index({ distributionId: 1, at: 1 }, { partialFilterExpression: { distributionId: { $type: 'objectId' } } });
InvestEarningSchema.index({ accountId: 1, at: 1 });
export const InvestEarning = model<IInvestEarning>('InvestEarning', InvestEarningSchema, 'invest_earnings');

export enum DistributionStatus {
    COMPUTING = 'computing', // being worked out (holds the account's single slot)
    COMPUTED = 'computed',   // waiting for an admin
    APPROVED = 'approved',   // about to be paid
    PAYING = 'paying',
    BLOCKED = 'blocked',     // a money move was refused: an admin looks, then relaunches
    PAID = 'paid',
}
export const OPEN_DISTRIBUTION = [DistributionStatus.COMPUTING, DistributionStatus.COMPUTED, DistributionStatus.APPROVED, DistributionStatus.PAYING, DistributionStatus.BLOCKED];

export interface IInvestDistribution {
    _id: Types.ObjectId; accountId: Types.ObjectId; seq: number;
    kind: 'monthly' | 'manual' | 'final';
    monthKey?: string | null;
    status: DistributionStatus;
    from: Date; to: Date;
    /** A commission of it was taken back meanwhile: work it out again. */
    stale: boolean;
    totals: {
        commissions: number; commissionCount: number; reversals: number; net: number;
        sweepXaf: number; sweepUsd: number;
        /** SBC: its cut + unsold parts + commissions after the end. */
        sbc: number; sbcCut: number; sbcUnsold: number; sbcAfterEnd: number;
        holders: number; holderCount: number; perPart: number;
    };
    /** Micro-francs, exact. */
    micro: { net: string; holders: string; sbc: string; sbcCarryIn: string; sbcCarryOut: string; perPart: string };
    sbcCutPct: number; totalParts: number;
    filleuls?: { signups: number; activated: number } | null;
    createdBy?: string | null; approvedBy?: string | null; approvedAt?: Date | null; paidAt?: Date | null;
    steps: { sweptXaf?: Date | null; sweptUsd?: Date | null; sbcPaid?: Date | null; potPaid?: Date | null; carried?: Date | null; notified?: Date | null };
    undeliverable: number;
    lease?: Date | null;
    blockedReason?: string | null;
    createdAt: Date; updatedAt: Date;
}
const opt = { type: Date, default: null };
const InvestDistributionSchema = new Schema<IInvestDistribution>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    seq: { type: Number, required: true },
    kind: { type: String, enum: ['monthly', 'manual', 'final'], required: true },
    monthKey: { type: String, default: null },
    status: { type: String, enum: Object.values(DistributionStatus), required: true },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    stale: { type: Boolean, default: false },
    totals: { type: Schema.Types.Mixed, default: {} },
    micro: { type: Schema.Types.Mixed, default: {} },
    sbcCutPct: { type: Number, required: true },
    totalParts: { type: Number, required: true },
    filleuls: { type: Schema.Types.Mixed, default: null },
    createdBy: { type: String, default: null },
    approvedBy: { type: String, default: null },
    approvedAt: opt, paidAt: opt,
    steps: { sweptXaf: opt, sweptUsd: opt, sbcPaid: opt, potPaid: opt, carried: opt, notified: opt },
    undeliverable: { type: Number, default: 0 },
    lease: opt,
    blockedReason: { type: String, default: null },
}, { timestamps: true });
InvestDistributionSchema.index({ accountId: 1, seq: 1 }, { unique: true });
InvestDistributionSchema.index({ accountId: 1 }, { name: 'one_open_per_account', unique: true, partialFilterExpression: { status: { $in: OPEN_DISTRIBUTION } } });
InvestDistributionSchema.index({ accountId: 1, monthKey: 1 }, { name: 'one_per_month', unique: true, partialFilterExpression: { monthKey: { $type: 'string' } } });
InvestDistributionSchema.index({ status: 1, updatedAt: 1 });
export const InvestDistribution = model<IInvestDistribution>('InvestDistribution', InvestDistributionSchema, 'invest_distributions');

/** One holder's line of a distribution (their monthly statement). */
export interface IInvestPayout {
    _id: Types.ObjectId; distributionId: Types.ObjectId; accountId: Types.ObjectId; userId: Types.ObjectId;
    /** Parts held at the end of the period. */
    parts: number;
    micro: string; carryIn: string; carryOut: string;
    /** Whole francs paid to the Invest wallet. */
    amount: number;
    /** none: less than one franc, all carried. undeliverable: the account no longer exists. */
    status: 'pending' | 'paid' | 'none' | 'undeliverable';
    attempts: number; lastError?: string | null; paidAt?: Date | null; createdAt: Date;
}
const InvestPayoutSchema = new Schema<IInvestPayout>({
    distributionId: { type: Schema.Types.ObjectId, required: true },
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, required: true },
    micro: { type: String, required: true },
    carryIn: { type: String, required: true },
    carryOut: { type: String, required: true },
    amount: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'paid', 'none', 'undeliverable'], required: true },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    paidAt: { type: Date, default: null },
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false });
InvestPayoutSchema.index({ distributionId: 1, userId: 1 }, { unique: true });
InvestPayoutSchema.index({ distributionId: 1, status: 1, _id: 1 });
InvestPayoutSchema.index({ distributionId: 1, amount: -1, _id: 1 });
InvestPayoutSchema.index({ userId: 1, _id: -1 });
InvestPayoutSchema.index({ accountId: 1, userId: 1 });
export const InvestPayout = model<IInvestPayout>('InvestPayout', InvestPayoutSchema, 'invest_payouts');

/** Early closure: what each holder is given back (price of the parts − revenue received, if positive). */
export interface IInvestCloseRefund {
    _id: Types.ObjectId; accountId: Types.ObjectId; userId: Types.ObjectId;
    parts: number; cost: number; received: number; amount: number;
    status: 'prepared' | 'approved' | 'paid' | 'none';
    attempts: number; lastError?: string | null; paidAt?: Date | null;
}
const InvestCloseRefundSchema = new Schema<IInvestCloseRefund>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, required: true },
    cost: { type: Number, required: true },
    received: { type: Number, required: true },
    amount: { type: Number, required: true },
    status: { type: String, enum: ['prepared', 'approved', 'paid', 'none'], required: true },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    paidAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
InvestCloseRefundSchema.index({ accountId: 1, userId: 1 }, { unique: true });
InvestCloseRefundSchema.index({ accountId: 1, status: 1 });
InvestCloseRefundSchema.index({ userId: 1 });
export const InvestCloseRefund = model<IInvestCloseRefund>('InvestCloseRefund', InvestCloseRefundSchema, 'invest_close_refunds');

/** Result of the money check of one account (services/checks.service.ts). */
const MoneyCheckSchema = new Schema({
    accountId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    ok: { type: Boolean, required: true },
    reasons: { type: [String], default: [] },
    figures: { type: Schema.Types.Mixed },
}, { versionKey: false });
MoneyCheckSchema.index({ accountId: 1, at: -1 });
MoneyCheckSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 86_400 });
export const MoneyCheck = model('InvestMoneyCheck', MoneyCheckSchema, 'invest_money_checks');

// ======================= phase 5: resale =======================

export interface IInvestListing {
    _id: Types.ObjectId; accountId: Types.ObjectId; sellerId: Types.ObjectId;
    parts: number;
    /** Still for sale (parts of a purchase in progress are already out). */
    available: number;
    pricePerPart: number;
    status: 'opening' | 'open' | 'sold' | 'cancelled';
    idempotencyKey: string;
    /** Trades taking parts of it right now. */
    holds: Types.ObjectId[];
    /** Parts given back to the seller at the end (0 when all sold), then when that was done. */
    releasedParts?: number | null;
    releasedAt?: Date | null;
    closedReason?: string | null;
    createdAt: Date; updatedAt: Date;
}
const InvestListingSchema = new Schema<IInvestListing>({
    accountId: { type: Schema.Types.ObjectId, required: true },
    sellerId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, required: true, min: 1 },
    available: { type: Number, required: true, min: 0 },
    pricePerPart: { type: Number, required: true, min: 1 },
    status: { type: String, enum: ['opening', 'open', 'sold', 'cancelled'], required: true },
    idempotencyKey: { type: String, required: true },
    holds: { type: [Schema.Types.ObjectId], default: [] },
    releasedParts: { type: Number, default: null },
    releasedAt: { type: Date, default: null },
    closedReason: { type: String, default: null },
}, { timestamps: true });
InvestListingSchema.index({ sellerId: 1, idempotencyKey: 1 }, { unique: true });
InvestListingSchema.index({ accountId: 1, status: 1, pricePerPart: 1, _id: 1 });
InvestListingSchema.index({ status: 1, _id: -1 });
InvestListingSchema.index({ sellerId: 1, _id: -1 });
export const InvestListing = model<IInvestListing>('InvestListing', InvestListingSchema, 'invest_listings');

export interface IInvestTrade {
    _id: Types.ObjectId; listingId: Types.ObjectId; accountId: Types.ObjectId;
    sellerId: Types.ObjectId; buyerId: Types.ObjectId;
    parts: number; pricePerPart: number; amount: number; fee: number;
    status: 'pending' | 'paid' | 'completed' | 'failed';
    idempotencyKey: string; infoSheetVersion: number; infoSheetAcceptedAt: Date;
    attemptAt?: Date | null;
    /** Failed: its holds were given back. */
    releasedAt?: Date | null;
    /** Instant the parts change hands: commissions before it are the seller's. */
    executedAt?: Date | null;
    /** The seller's own cost of these parts (average), written once. */
    sellerCost?: number | null;
    failure?: string | null; completedAt?: Date | null;
    createdAt: Date; updatedAt: Date;
}
const InvestTradeSchema = new Schema<IInvestTrade>({
    listingId: { type: Schema.Types.ObjectId, required: true },
    accountId: { type: Schema.Types.ObjectId, required: true },
    sellerId: { type: Schema.Types.ObjectId, required: true },
    buyerId: { type: Schema.Types.ObjectId, required: true },
    parts: { type: Number, required: true, min: 1 },
    pricePerPart: { type: Number, required: true },
    amount: { type: Number, required: true },
    fee: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'paid', 'completed', 'failed'], required: true },
    idempotencyKey: { type: String, required: true },
    infoSheetVersion: { type: Number, required: true },
    infoSheetAcceptedAt: { type: Date, required: true },
    attemptAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    executedAt: { type: Date, default: null },
    sellerCost: { type: Number, default: null },
    failure: { type: String, default: null },
    completedAt: { type: Date, default: null },
}, { timestamps: true });
InvestTradeSchema.index({ buyerId: 1, idempotencyKey: 1 }, { unique: true });
InvestTradeSchema.index({ listingId: 1 });
InvestTradeSchema.index({ accountId: 1, _id: -1 });
InvestTradeSchema.index({ status: 1, createdAt: 1 });
InvestTradeSchema.index({ sellerId: 1, _id: -1 });
InvestTradeSchema.index({ buyerId: 1, _id: -1 });
export const InvestTrade = model<IInvestTrade>('InvestTrade', InvestTradeSchema, 'invest_trades');

/** Unique indexes are what make every money step single: built before anything is served. */
export const buildIndexes = () => Promise.all([
    InvestAccount, InvestHolding, InvestPurchase, InvestPartEvent, InvestEarning, InvestDistribution, InvestPayout, InvestCloseRefund,
    InvestListing, InvestTrade,
].map((m: any) => m.syncIndexes()));
