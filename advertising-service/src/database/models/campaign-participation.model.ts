import mongoose, { Schema, Document, Types } from 'mongoose';

export enum ParticipationStatus {
    /** Sent to the diffuseur, awaiting their answer. */
    OFFERED = 'offered',
    DECLINED = 'declined',
    /** Offer withdrawn because the campaign filled first. */
    EXPIRED = 'expired',
    /** Accepted, posting in progress. */
    IN_PROGRESS = 'in_progress',
    /** All required days posted and verified. Earnings credited. */
    COMPLETED = 'completed',
    /** Days missed and the grace period ran out. Nothing credited. */
    FORFEITED = 'forfeited',
}

export enum DayStatus {
    PENDING = 'pending',
    POSTED = 'posted',
    VERIFIED = 'verified',
    /** Verification ran and rejected it (wrong flyer, missing link, no status). */
    FAILED = 'failed',
    /** The 24h window closed with nothing posted. */
    MISSED = 'missed',
}

/**
 * One campaign day for one diffuseur.
 *
 * Day 1 views are "unique" and billed to the advertiser. Days 2-3 are "repeat":
 * free to the advertiser, still paid to the diffuseur at the declining rate.
 */
export interface IDayProof {
    day: number;
    status: DayStatus;

    /**
     * Earliest this day may be posted: 24h after the previous day's post (day 1
     * opens on acceptance). Recorded rather than derived so the diffuseur can be
     * shown exactly when their next window opens.
     */
    windowOpensAt?: Date;
    /**
     * Informational nudge target, 24h after the window opens. Not a hard deadline —
     * the only hard ones are day1Deadline and completionDeadline.
     */
    dueAt?: Date;

    /**
     * Reminder stamps. Set whether or not delivery succeeded, so a mail outage
     * cannot turn into a reminder on every scheduler tick once it recovers.
     */
    /** Set when we told the diffuseur this day had become available to post. */
    dayOpenedNotifiedAt?: Date;
    dayReminderSentAt?: Date;
    verificationReminderSentAt?: Date;

    /** WhatsApp status message id. Globally unique, so one post is claimed once. */
    statusMessageId?: string;
    postedAt?: Date;
    verifiedAt?: Date;

    captionCaptured?: string;
    /** Whether the caption contained this diffuseur's tracking link. */
    trackingLinkPresent?: boolean;
    mediaSha256?: string;
    /** dHash of what was actually posted. */
    mediaPerceptualHash?: string;
    /** Differing bits vs the campaign creative. Lower is more similar. */
    mediaDistance?: number;
    /**
     * Whether the posted media is the campaign creative.
     *
     * undefined means "could not check" — an unhashable format or an unreachable
     * creative — and is deliberately distinct from false. Refusing to pay because
     * we could not process something would punish the diffuseur for our limitation.
     */
    mediaMatches?: boolean;

    /**
     * Read receipts. This is the number WhatsApp shows, and what we pay on.
     *
     * Viewer identities are deliberately NOT stored, not even hashed. They would
     * only serve shared-audience fraud detection, and at 1 F/view an attacker
     * would need real WhatsApp accounts to make that pay. These are third parties
     * who never signed up for SBC, so the right amount to keep is none.
     */
    viewCount: number;
    /** Recipients reached. Always >= viewCount. NOT what we pay on. */
    deliveredCount: number;

    ratePerView: number;
    earnedAmount: number;

    failureReason?: string;
}

export interface ICampaignParticipation extends Document {
    _id: Types.ObjectId;
    campaignId: Types.ObjectId;
    diffuseurUserId: Types.ObjectId;
    diffuseurProfileId: Types.ObjectId;

    status: ParticipationStatus;

    /** Unique per (campaign, diffuseur). Doubles as their SBC affiliate link. */
    trackingCode: string;

    /**
     * A free « annonce solidaire » posted as unpaid volunteer work. Kept on the
     * participation so the daily paid slot, newcomer priority and trust can tell
     * it apart without looking the campaign up.
     */
    volunteer?: boolean;

    /**
     * Views this diffuseur was forecast to bring, frozen when the offer was made.
     *
     * This is what the slot reserves against the campaign target, so the campaign
     * stops being offered around once enough forecast reach is committed — rather
     * than being re-offered every scheduler tick until the first views land.
     * Snapshotted rather than read back from the profile so a later re-measure
     * cannot retroactively change what a live campaign thought it had booked.
     */
    expectedViews: number;

    offeredAt: Date;
    acceptedAt?: Date;
    startedAt?: Date;
    /**
     * Post day 1 by here or the offer is dropped: acceptedAt + 24h. Stops someone
     * accepting and sitting on a slot other diffuseurs could have used.
     */
    day1Deadline?: Date;
    /**
     * Finish every day by here: day-1 post + durationDays + graceDays. Anchored to
     * the day-1 POST, so posting promptly is not punished.
     */
    completionDeadline?: Date;
    completedAt?: Date;

    days: IDayProof[];

    /** Denormalised for allocation and payout without re-summing days. */
    totalViews: number;
    uniqueViews: number;
    repeatViews: number;
    totalEarned: number;
    clicksGenerated: number;

    /** Set only once earnings actually move. Nothing is paid before completion. */
    creditedAt?: Date;

    createdAt: Date;
    updatedAt: Date;
}

const DayProofSchema = new Schema<IDayProof>({
    day: { type: Number, required: true, min: 1 },
    status: { type: String, enum: Object.values(DayStatus), default: DayStatus.PENDING },

    windowOpensAt: { type: Date },
    dueAt: { type: Date },
    dayOpenedNotifiedAt: { type: Date },
    dayReminderSentAt: { type: Date },
    verificationReminderSentAt: { type: Date },

    statusMessageId: { type: String },
    postedAt: { type: Date },
    verifiedAt: { type: Date },

    captionCaptured: { type: String },
    trackingLinkPresent: { type: Boolean },
    mediaSha256: { type: String },
    mediaPerceptualHash: { type: String },
    mediaDistance: { type: Number },
    mediaMatches: { type: Boolean },

    viewCount: { type: Number, default: 0, min: 0 },
    deliveredCount: { type: Number, default: 0, min: 0 },

    ratePerView: { type: Number, required: true, min: 0 },
    earnedAmount: { type: Number, default: 0, min: 0 },

    failureReason: { type: String },
}, { _id: false });

const CampaignParticipationSchema = new Schema<ICampaignParticipation>({
    campaignId: { type: Schema.Types.ObjectId, required: true, index: true },
    diffuseurUserId: { type: Schema.Types.ObjectId, required: true, index: true },
    diffuseurProfileId: { type: Schema.Types.ObjectId, required: true, index: true },

    status: {
        type: String,
        enum: Object.values(ParticipationStatus),
        default: ParticipationStatus.OFFERED,
        index: true,
    },

    trackingCode: { type: String, required: true, unique: true, index: true },
    volunteer: { type: Boolean },

    expectedViews: { type: Number, default: 0, min: 0 },

    offeredAt: { type: Date, default: Date.now },
    acceptedAt: { type: Date },
    startedAt: { type: Date },
    day1Deadline: { type: Date },
    completionDeadline: { type: Date },
    completedAt: { type: Date },

    days: { type: [DayProofSchema], default: [] },

    totalViews: { type: Number, default: 0, min: 0 },
    uniqueViews: { type: Number, default: 0, min: 0 },
    repeatViews: { type: Number, default: 0, min: 0 },
    totalEarned: { type: Number, default: 0, min: 0 },
    clicksGenerated: { type: Number, default: 0, min: 0 },

    creditedAt: { type: Date },
}, { timestamps: true });

// A diffuseur may only be offered a given campaign once.
CampaignParticipationSchema.index({ campaignId: 1, diffuseurUserId: 1 }, { unique: true });

// Enforces the one-campaign-per-diffuseur-per-day rule and drives their dashboard.
CampaignParticipationSchema.index({ diffuseurUserId: 1, status: 1, startedAt: -1 });

// A WhatsApp status post can only ever back one participation-day. Sparse because
// most day entries have no id until they are posted.
CampaignParticipationSchema.index({ 'days.statusMessageId': 1 }, { unique: true, sparse: true });

// Sweeps for participations past either deadline.
CampaignParticipationSchema.index({ status: 1, completionDeadline: 1 });
CampaignParticipationSchema.index({ status: 1, day1Deadline: 1 });

const CampaignParticipationModel = mongoose.model<ICampaignParticipation>(
    'CampaignParticipation',
    CampaignParticipationSchema,
);
export default CampaignParticipationModel;
