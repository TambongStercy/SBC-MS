import mongoose, { Schema, Document, Types } from 'mongoose';

/** What a free « annonce solidaire » is for. */
export enum FreeAdCategory {
    MISSING_PERSON = 'avis_de_recherche',
    MEDICAL_FUNDRAISER = 'collecte_sante',
    OTHER = 'autre_solidaire',
}

export const FREE_AD_CATEGORY_LABELS: Record<FreeAdCategory, string> = {
    [FreeAdCategory.MISSING_PERSON]: 'Avis de recherche',
    [FreeAdCategory.MEDICAL_FUNDRAISER]: 'Collecte pour un malade',
    [FreeAdCategory.OTHER]: 'Autre cause solidaire',
};

export enum WatermarkStatus {
    /** A video is being banded in settings-service. */
    PENDING = 'pending',
    READY = 'ready',
    /** Gave up after several attempts; the admin refuses it or the member re-uploads. */
    FAILED = 'failed',
}

export enum CampaignStatus {
    /** Created but not submitted for review. */
    DRAFT = 'draft',
    /**
     * Submitted for review WITHOUT payment. The old order (review, then pay) —
     * kept only for campaigns already in this state when pay-first shipped.
     * Nothing new ever reaches it.
     */
    PENDING_REVIEW = 'pending_review',
    /** Admin approved but unpaid. Legacy approve-then-pay flow, likewise frozen. */
    APPROVED = 'approved',
    /**
     * Paid, waiting for an admin to validate the creative.
     *
     * Rufus: « tu peux faire que les gars payent d'abord… et quand je valide ça se
     * met en marche, si je ne valide pas il peut faire le retrait — parce que je
     * vois trop d'annonceurs blagueurs. » Paying is what puts a campaign in front
     * of a human, so time is only ever spent on annonceurs who committed money.
     *
     * Payment alone NEVER activates: the creative still passes moderation before
     * it goes onto thousands of personal WhatsApp statuses.
     */
    PAID = 'paid',
    /** Admin rejected. The annonceur edits and resubmits. */
    REJECTED = 'rejected',
    /** Paid, accepting diffuseurs, accruing views. */
    ACTIVE = 'active',
    /**
     * Advertiser paused a live campaign. It stops being offered to new diffuseurs
     * and stops being topped up (allocation only runs on ACTIVE); diffuseurs
     * already in progress keep finishing and their already-posted links keep
     * working. Resuming returns it to ACTIVE. No money moves either way.
     */
    PAUSED = 'paused',
    /** Unique-view target reached. */
    COMPLETED = 'completed',
    /** Advertiser chose to bank the remaining balance instead of waiting. */
    BANKED = 'banked',
    CANCELLED = 'cancelled',
}

/**
 * What the advertiser targets. Every field maps to one already on the user model,
 * so no user-service change is needed. All are optional; omitted means "any".
 */
export interface ITargeting {
    countries?: string[];
    cities?: string[];
    regions?: string[];
    /** 'male' | 'female' | 'other', matching UserSex. */
    sex?: string[];
    minAge?: number;
    maxAge?: number;
    interests?: string[];
    professions?: string[];
    languages?: string[];
}

export interface ICampaign extends Document {
    _id: Types.ObjectId;

    /** SBC user id of the advertiser. Any member can be one. */
    advertiserUserId: Types.ObjectId;

    title: string;
    description?: string;

    /** The creative diffuseurs post. Stored in settings-service. */
    mediaFileId: string;
    mediaType: 'image' | 'video';
    mediaMimeType?: string;
    /** sha256 of the original upload. Free exact-match fast path; usually misses. */
    mediaSha256?: string;
    /**
     * dHash of the creative, the real "did they post OUR flyer" check.
     *
     * Computed lazily on first verification and cached here, so campaign creation
     * does not block on fetching the file and a creative uploaded later is still
     * covered.
     */
    mediaPerceptualHash?: string;
    /**
     * Fingerprints of the creatives this campaign showed before a replacement.
     * A diffuseur who posted an earlier creative while it was the live one still
     * posted OUR flyer, so verification matches against these too.
     */
    previousMediaPerceptualHashes?: string[];

    /**
     * A replacement creative the annonceur submitted for a live or paused
     * campaign. It waits for an admin; the current creative keeps running
     * until the replacement is approved.
     */
    pendingMedia?: {
        fileId: string;
        type: 'image' | 'video';
        mimeType?: string;
        sha256?: string;
        submittedAt: Date;
    };
    /** Why the last replacement was refused; cleared by the next submission. */
    mediaChangeRejection?: { reason: string; at: Date };

    /** Caption text suggested to diffuseurs. Their tracking link is appended. */
    suggestedCaption?: string;

    /**
     * The test campaign: created by an admin, not bought by an annonceur.
     *
     * Its purpose is measuring a new diffuseur's real audience before they are
     * given work someone paid for. So it skips payment entirely, skips the
     * moderation queue (the admin who creates it is the reviewer), and pays the
     * diffuseur nothing — the reward is being ranked accurately afterwards.
     *
     * One at a time. Enforced by a partial unique index below.
     */
    isTestCampaign?: boolean;

    /**
     * A free « annonce solidaire » (Rufus, 2026-12-19): avis de recherche, a
     * collecte for a sick person. Never paid for, reviewed by an admin like any
     * campaign (it waits in PENDING_REVIEW, the "reviewed without payment" status),
     * offered to diffuseurs as unpaid volunteer work (rate 0 on every day), and
     * its creative is the SBC-banded copy made by settings-service — `mediaFileId`
     * IS that copy, so verification hashes what diffuseurs actually post.
     */
    isFreeAd?: boolean;
    freeAdCategory?: FreeAdCategory;
    watermark?: {
        status: WatermarkStatus;
        /** What the member uploaded, kept to retry or to redo after an edit. */
        sourceFileId: string;
        requestedAt: Date;
        readyAt?: Date;
        attempts: number;
        error?: string;
    };

    /**
     * Video shown on the test campaign's landing page, above « Je m'inscris ».
     * Stored in settings-service like every other upload.
     */
    landingVideoFileId?: string;

    // --- Landing page ---
    landingPageSlug: string;
    contactWhatsapp?: string;
    contactPhone?: string;
    websiteUrl?: string;

    targeting: ITargeting;

    // --- Commercials, frozen at purchase so later config changes can't restate history ---
    amountPaid: number;
    pricePerUniqueView: number;
    targetUniqueViews: number;

    // --- Live counters ---
    /** Day-1 views across all diffuseurs. These are what the advertiser paid for. */
    uniqueViewsDelivered: number;
    /** Day-2 and day-3 views. Free to the advertiser, still paid to diffuseurs. */
    repeatViewsDelivered: number;
    clicksTotal: number;

    status: CampaignStatus;
    /**
     * Set when the advertiser banks an unfilled campaign.
     *
     * Doubles as the remaining balance of that credit: spending it on a later
     * campaign decrements this, so a partly-used voucher stays usable. Never cash —
     * Rufus's rule is credit toward a future campaign only.
     */
    bankedAmount?: number;

    /**
     * Credit taken from banked campaigns to reduce what this one costs.
     *
     * Held as a reservation from the moment the payment session opens: the credit
     * is already decremented from the vouchers, so two campaigns cannot spend the
     * same credit while both sit on a payment page. Released by the scheduler if
     * the payment never lands.
     */
    creditApplied?: number;
    creditSources?: Array<{ campaignId: Types.ObjectId; amount: number }>;
    creditReservedAt?: Date;
    /** Part of the price paid from the SBC balance (taken at reservation, given back if the campaign is never paid). */
    balanceApplied?: number;
    balanceReservedAt?: Date;
    /** One per reservation; payment-service keys the debit and its refund on it. */
    balanceRef?: string;
    /** Balance part given back before any payment came; taken again if a late payment arrives. */
    balanceReleasedAmount?: number;
    /** The payment session opened last; a failure of an older one leaves the balance part alone. */
    pendingPaymentSessionId?: string;
    /** Every mobile-money session opened for this campaign, with the amount it asked for. */
    paymentSessions?: Array<{ sessionId: string; amount: number; paidAt?: Date }>;
    /** Mobile money received so far. The campaign moves only once credit + balance + this cover the price. */
    mobileMoneyPaid?: number;

    // --- Moderation ---
    // A creative goes onto thousands of people's personal WhatsApp statuses, so
    // nothing reaches ACTIVE without a human having looked at it.
    submittedForReviewAt?: Date;
    reviewedBy?: Types.ObjectId;
    reviewedAt?: Date;
    /** Required on rejection — without it the annonceur cannot fix anything. */
    rejectionReason?: string;

    /** payment-service session. The link between a campaign and the money for it. */
    paymentSessionId?: string;
    paidAt?: Date;

    activatedAt?: Date;
    pausedAt?: Date;
    completedAt?: Date;
    /** Set once the advertiser's referrer has been paid. Guards double payment. */
    referralCommissionPaidAt?: Date;
    referralCommissionAmount?: number;
    createdAt: Date;
    updatedAt: Date;
}

const TargetingSchema = new Schema<ITargeting>({
    countries: [{ type: String, uppercase: true, trim: true }],
    cities: [{ type: String, trim: true }],
    regions: [{ type: String, trim: true }],
    sex: [{ type: String, trim: true }],
    minAge: { type: Number, min: 0 },
    maxAge: { type: Number, min: 0 },
    interests: [{ type: String, trim: true }],
    professions: [{ type: String, trim: true }],
    languages: [{ type: String, trim: true }],
}, { _id: false });

const CampaignSchema = new Schema<ICampaign>({
    advertiserUserId: { type: Schema.Types.ObjectId, required: true, index: true },

    title: { type: String, required: true, trim: true, maxlength: 300 },
    description: { type: String, trim: true, maxlength: 2000 },

    mediaFileId: { type: String, required: true },
    mediaType: { type: String, enum: ['image', 'video'], required: true },
    mediaMimeType: { type: String },
    mediaSha256: { type: String, index: true },
    mediaPerceptualHash: { type: String },
    previousMediaPerceptualHashes: { type: [String], default: undefined },
    pendingMedia: {
        type: new Schema({
            fileId: { type: String, required: true },
            type: { type: String, enum: ['image', 'video'], required: true },
            mimeType: { type: String },
            sha256: { type: String },
            submittedAt: { type: Date, required: true },
        }, { _id: false }),
        default: undefined,
    },
    mediaChangeRejection: {
        type: new Schema({
            reason: { type: String, trim: true, maxlength: 1000, required: true },
            at: { type: Date, required: true },
        }, { _id: false }),
        default: undefined,
    },

    suggestedCaption: { type: String, trim: true, maxlength: 700 },

    isTestCampaign: { type: Boolean },
    isFreeAd: { type: Boolean, index: true, sparse: true },
    freeAdCategory: { type: String, enum: Object.values(FreeAdCategory) },
    watermark: {
        type: new Schema({
            status: { type: String, enum: Object.values(WatermarkStatus), required: true },
            sourceFileId: { type: String, required: true },
            requestedAt: { type: Date, required: true },
            readyAt: { type: Date },
            attempts: { type: Number, default: 1, min: 0 },
            error: { type: String, maxlength: 500 },
        }, { _id: false }),
        default: undefined,
    },
    landingVideoFileId: { type: String },

    landingPageSlug: { type: String, required: true, unique: true, index: true },
    contactWhatsapp: { type: String, trim: true },
    contactPhone: { type: String, trim: true },
    websiteUrl: { type: String, trim: true },

    targeting: { type: TargetingSchema, default: () => ({}) },

    amountPaid: { type: Number, required: true, min: 0 },
    pricePerUniqueView: { type: Number, required: true, min: 0 },
    targetUniqueViews: { type: Number, required: true, min: 1 },

    uniqueViewsDelivered: { type: Number, default: 0, min: 0 },
    repeatViewsDelivered: { type: Number, default: 0, min: 0 },
    clicksTotal: { type: Number, default: 0, min: 0 },

    status: {
        type: String,
        enum: Object.values(CampaignStatus),
        default: CampaignStatus.DRAFT,
        index: true,
    },
    bankedAmount: { type: Number, min: 0 },

    creditApplied: { type: Number, min: 0 },
    creditSources: [{
        _id: false,
        campaignId: { type: Schema.Types.ObjectId, required: true },
        amount: { type: Number, required: true, min: 0 },
    }],
    creditReservedAt: { type: Date },
    balanceApplied: { type: Number, min: 0 },
    balanceReservedAt: { type: Date },
    balanceRef: { type: String },
    balanceReleasedAmount: { type: Number, min: 0 },
    pendingPaymentSessionId: { type: String },
    paymentSessions: [{
        _id: false,
        sessionId: { type: String, required: true },
        amount: { type: Number, required: true, min: 0 },
        paidAt: { type: Date },
    }],
    mobileMoneyPaid: { type: Number, min: 0 },

    submittedForReviewAt: { type: Date },
    reviewedBy: { type: Schema.Types.ObjectId },
    reviewedAt: { type: Date },
    rejectionReason: { type: String, trim: true, maxlength: 1000 },

    paymentSessionId: { type: String, index: true, sparse: true },
    paidAt: { type: Date },

    activatedAt: { type: Date },
    pausedAt: { type: Date },
    completedAt: { type: Date },
    referralCommissionPaidAt: { type: Date },
    referralCommissionAmount: { type: Number, min: 0 },
}, { timestamps: true });

// The allocation engine's hot query: active campaigns still short of target.
CampaignSchema.index({ status: 1, createdAt: -1 });

// At most one live test campaign. Partial, so ordinary campaigns — which carry
// no isTestCampaign at all — are not forced into a single-document collection.
CampaignSchema.index(
    { isTestCampaign: 1 },
    { unique: true, partialFilterExpression: { isTestCampaign: true, status: CampaignStatus.ACTIVE } },
);

const CampaignModel = mongoose.model<ICampaign>('Campaign', CampaignSchema);
export default CampaignModel;
