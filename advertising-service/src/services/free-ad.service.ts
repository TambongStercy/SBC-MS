import { Types } from 'mongoose';
import CampaignModel, {
    CampaignStatus,
    FreeAdCategory,
    ICampaign,
    ITargeting,
    WatermarkStatus,
} from '../database/models/campaign.model';
import CampaignParticipationModel, { ParticipationStatus } from '../database/models/campaign-participation.model';
import { newLandingPageSlug } from './campaign.service';
import { requestWatermark, getWatermarkStatus } from './clients/settings.service.client';
import { notifyFreeAdEnded } from './clients/notification.service.client';
import config from '../config';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';

const log = logger.getLogger('FreeAdService');

/**
 * Free « annonces solidaires » (Rufus, 2026-12-19): « on peut créer les annonces
 * gratuites, genre pour les avis de recherche, ou les collectes des gens qui sont
 * souvent malades… quand les gars soumettent l'image ou la vidéo, le système
 * ajoute un filigrane : avec SBC gagne l'argent avec tes vues WhatsApp ».
 *
 * Decided with Sterling the same day: diffuseurs post them as unpaid volunteers
 * (rate 0, and they do not take the day's paid-campaign slot), and every one
 * goes through the admin review queue first — a collecte is a classic scam, and
 * SBC's band would be on it.
 *
 * The lifecycle is an ordinary campaign's minus the money: PENDING_REVIEW (the
 * "reviewed without payment" status) → admin approves → APPROVED → ACTIVE →
 * offers → verification → COMPLETED at its view target, after `maxRunDays`, or
 * when the member ends it (the missing person was found).
 */

/** A member has at most one of these waiting or running. */
const OPEN_STATUSES = [CampaignStatus.PENDING_REVIEW, CampaignStatus.APPROVED, CampaignStatus.ACTIVE, CampaignStatus.PAUSED];
/** Statuses where the member may edit everything (a new creative is banded again). */
const FULLY_EDITABLE = [CampaignStatus.PENDING_REVIEW, CampaignStatus.REJECTED];
const LIVE = [CampaignStatus.ACTIVE, CampaignStatus.PAUSED];

const MAX_WATERMARK_ATTEMPTS = 3;
/** settings-service forgot the job (a restart): ask again after this. */
const LOST_JOB_AFTER_MS = 2 * 60 * 1000;
/** A video still "running" after this is treated as stuck and asked again. */
const STUCK_JOB_AFTER_MS = 30 * 60 * 1000;

export type FreeAdInput = {
    category?: string;
    title?: string;
    description?: string;
    mediaFileId?: string;
    suggestedCaption?: string;
    contactPhone?: string;
    contactWhatsapp?: string;
    targeting?: ITargeting;
};

const isCategory = (v: unknown): v is FreeAdCategory =>
    Object.values(FreeAdCategory).includes(v as FreeAdCategory);

/** A number someone can actually call: at least 8 digits once the formatting is gone. */
const isPhone = (v?: string) => Boolean(v && v.replace(/\D/g, '').length >= 8);

const ensureEnabled = () => {
    if (!config.freeAds.enabled) {
        throw new AppError('Les annonces solidaires sont fermées pour le moment.', 403);
    }
};

const assertNoOtherOpen = async (advertiserUserId: Types.ObjectId, except?: Types.ObjectId) => {
    const open = await CampaignModel.exists({
        advertiserUserId,
        isFreeAd: true,
        status: { $in: OPEN_STATUSES },
        ...(except ? { _id: { $ne: except } } : {}),
    });
    if (open) {
        throw new AppError(
            "Vous avez déjà une annonce solidaire en attente ou en cours de diffusion. Terminez-la avant d'en créer une autre.",
            409,
        );
    }
};

/** Applies a fresh SBC band to `sourceFileId` and points the campaign at the banded copy. */
const bandCreative = async (campaign: ICampaign, sourceFileId: string, attempts = 1): Promise<void> => {
    const wm = await requestWatermark(sourceFileId);
    campaign.mediaFileId = wm.fileId;
    campaign.mediaType = wm.mediaType;
    campaign.mediaMimeType = wm.mimeType;
    campaign.mediaSha256 = undefined;
    // The cached hash would describe the previous creative.
    campaign.mediaPerceptualHash = undefined;
    campaign.watermark = {
        status: wm.ready ? WatermarkStatus.READY : WatermarkStatus.PENDING,
        sourceFileId,
        requestedAt: new Date(),
        readyAt: wm.ready ? new Date() : undefined,
        attempts,
    };
};

export const createFreeAd = async (advertiserUserId: Types.ObjectId, input: FreeAdInput): Promise<ICampaign> => {
    ensureEnabled();
    if (!isCategory(input.category)) {
        throw new AppError("Choisissez le type d'annonce : avis de recherche, collecte pour un malade ou autre cause solidaire.", 400);
    }
    const title = input.title?.trim();
    if (!title) throw new AppError('Un titre est requis.', 400);
    if (!input.mediaFileId) throw new AppError('Une image ou une vidéo est requise.', 400);
    if (!isPhone(input.contactPhone)) {
        throw new AppError('Un numéro de téléphone à contacter est requis.', 400);
    }
    await assertNoOtherOpen(advertiserUserId);

    const campaign = new CampaignModel({
        advertiserUserId,
        title,
        description: input.description,
        suggestedCaption: input.suggestedCaption,
        landingPageSlug: newLandingPageSlug(),
        contactPhone: input.contactPhone!.trim(),
        contactWhatsapp: input.contactWhatsapp?.trim() || undefined,
        targeting: input.targeting ?? {},
        // Nothing is bought. targetUniqueViews is the reach volunteers are asked for.
        amountPaid: 0,
        pricePerUniqueView: 0,
        targetUniqueViews: config.freeAds.targetViews,
        isFreeAd: true,
        freeAdCategory: input.category,
        status: CampaignStatus.PENDING_REVIEW,
        submittedForReviewAt: new Date(),
        // Set by bandCreative; placeholders keep the document valid until then.
        mediaFileId: input.mediaFileId,
        mediaType: 'image',
    });
    await bandCreative(campaign, input.mediaFileId);
    await campaign.save();

    log.info(`Free ad ${campaign._id} (${campaign.freeAdCategory}) created by ${advertiserUserId}, watermark ${campaign.watermark?.status}`);
    return campaign;
};

/** Before review or after a refusal, everything; once live, only the audience. */
export const updateFreeAd = async (campaign: ICampaign, input: FreeAdInput): Promise<ICampaign> => {
    const live = LIVE.includes(campaign.status);
    if (!FULLY_EDITABLE.includes(campaign.status) && !live) {
        throw new AppError('Cette annonce ne peut plus être modifiée.', 400);
    }
    if (live && Object.keys(input).some(k => k !== 'targeting')) {
        throw new AppError(
            'Une annonce en diffusion ne change plus de contenu. Vous pouvez élargir le ciblage, ou la terminer et en créer une autre.',
            400,
        );
    }

    if (input.category !== undefined) {
        if (!isCategory(input.category)) throw new AppError("Type d'annonce inconnu.", 400);
        campaign.freeAdCategory = input.category;
    }
    if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title) throw new AppError('Un titre est requis.', 400);
        campaign.title = title;
    }
    if (input.description !== undefined) campaign.description = input.description;
    if (input.suggestedCaption !== undefined) campaign.suggestedCaption = input.suggestedCaption;
    if (input.contactPhone !== undefined) {
        if (!isPhone(input.contactPhone)) throw new AppError('Un numéro de téléphone à contacter est requis.', 400);
        campaign.contactPhone = input.contactPhone.trim();
    }
    if (input.contactWhatsapp !== undefined) campaign.contactWhatsapp = input.contactWhatsapp.trim() || undefined;
    if (input.targeting !== undefined) campaign.targeting = input.targeting;

    const newSource = input.mediaFileId;
    if (newSource && newSource !== campaign.mediaFileId && newSource !== campaign.watermark?.sourceFileId) {
        await bandCreative(campaign, newSource);
    }
    return campaign.save();
};

/** A refused free ad goes back to the queue. No payment involved. */
export const resubmitFreeAd = async (campaign: ICampaign): Promise<ICampaign> => {
    ensureEnabled();
    if (campaign.status !== CampaignStatus.REJECTED) {
        throw new AppError("Seule une annonce refusée peut être renvoyée en validation.", 400);
    }
    await assertNoOtherOpen(campaign.advertiserUserId, campaign._id);
    campaign.status = CampaignStatus.PENDING_REVIEW;
    campaign.submittedForReviewAt = new Date();
    campaign.rejectionReason = undefined;
    campaign.reviewedBy = undefined;
    campaign.reviewedAt = undefined;
    return campaign.save();
};

/**
 * Brings a video's band status up to date: ready, or asked again when
 * settings-service lost or stalled the job, or failed after three attempts.
 * Saves only when something changed. Never throws.
 */
export const refreshWatermark = async (campaign: ICampaign): Promise<ICampaign> => {
    const wm = campaign.watermark;
    if (!campaign.isFreeAd || !wm || wm.status !== WatermarkStatus.PENDING) return campaign;

    try {
        const status = await getWatermarkStatus(campaign.mediaFileId);
        if (!status) return campaign; // settings-service unreachable: try again later

        const age = Date.now() - new Date(wm.requestedAt).getTime();
        if (status.state === 'ready') {
            wm.status = WatermarkStatus.READY;
            wm.readyAt = new Date();
            wm.error = undefined;
            campaign.markModified('watermark');
            await campaign.save();
            log.info(`Free ad ${campaign._id}: watermarked video ready`);
            return campaign;
        }

        const lost = status.state === 'unknown' && age > LOST_JOB_AFTER_MS;
        const stuck = status.state === 'running' && age > STUCK_JOB_AFTER_MS;
        if (status.state !== 'failed' && !lost && !stuck) return campaign;

        if (wm.attempts >= MAX_WATERMARK_ATTEMPTS) {
            wm.status = WatermarkStatus.FAILED;
            wm.error = (status.error || status.state).slice(0, 500);
            campaign.markModified('watermark');
            await campaign.save();
            log.warn(`Free ad ${campaign._id}: watermark failed for good (${wm.error})`);
            return campaign;
        }

        log.info(`Free ad ${campaign._id}: watermark ${status.state}, asking again (attempt ${wm.attempts + 1})`);
        await bandCreative(campaign, wm.sourceFileId, wm.attempts + 1);
        await campaign.save();
    } catch (err) {
        log.warn(`Free ad ${campaign._id}: watermark refresh failed: ${(err as Error).message}`);
    }
    return campaign;
};

/** Scheduler backstop for the lazy refreshes done when someone looks at the ad. */
export const sweepFreeAdWatermarks = async (): Promise<number> => {
    const pending = await CampaignModel.find({ isFreeAd: true, 'watermark.status': WatermarkStatus.PENDING }).limit(50);
    for (const campaign of pending) await refreshWatermark(campaign);
    return pending.length;
};

/** Approval refuses a free ad whose creative does not carry the band yet. */
export const assertWatermarkReady = async (campaign: ICampaign): Promise<void> => {
    if (!campaign.isFreeAd) return;
    await refreshWatermark(campaign);
    const status = campaign.watermark?.status;
    if (status === WatermarkStatus.READY) return;
    if (status === WatermarkStatus.PENDING) {
        throw new AppError('Le filigrane SBC est encore en cours sur cette vidéo (une à deux minutes). Réessayez ensuite.', 409);
    }
    throw new AppError(
        "Le filigrane SBC n'a pas pu être appliqué à ce fichier. Refusez l'annonce en demandant une autre image ou vidéo.",
        409,
    );
};

/**
 * Ends a live free ad: the member found the person or raised the money, or it ran
 * its course. Offers nobody accepted die with it; volunteers already posting
 * finish (they pay nothing and earn nothing either way).
 */
export const endFreeAd = async (campaign: ICampaign, why: 'member' | 'expired'): Promise<ICampaign> => {
    if (!campaign.isFreeAd) throw new AppError('Seule une annonce solidaire se termine ainsi.', 400);
    if (!LIVE.includes(campaign.status)) {
        throw new AppError("Cette annonce n'est pas en diffusion.", 400);
    }
    campaign.status = CampaignStatus.COMPLETED;
    campaign.completedAt = new Date();
    await campaign.save();
    await CampaignParticipationModel.updateMany(
        { campaignId: campaign._id, status: ParticipationStatus.OFFERED },
        { $set: { status: ParticipationStatus.EXPIRED } },
    );
    log.info(`Free ad ${campaign._id} ended (${why}) with ${campaign.uniqueViewsDelivered} views`);
    return campaign;
};

/** Free ads still short of their target end after `maxRunDays` live. */
export const sweepExpiredFreeAds = async (): Promise<number> => {
    const cutoff = new Date(Date.now() - config.freeAds.maxRunDays * 24 * 60 * 60 * 1000);
    const expired = await CampaignModel.find({
        isFreeAd: true,
        status: { $in: LIVE },
        activatedAt: { $lt: cutoff },
    });
    for (const campaign of expired) {
        await endFreeAd(campaign, 'expired');
        void notifyFreeAdEnded(String(campaign.advertiserUserId), campaign.title, campaign.uniqueViewsDelivered);
    }
    return expired.length;
};
