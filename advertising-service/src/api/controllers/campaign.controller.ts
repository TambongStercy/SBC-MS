import { Response } from 'express';
import { Types } from 'mongoose';
import CampaignModel, { CampaignStatus } from '../../database/models/campaign.model';
import CampaignParticipationModel from '../../database/models/campaign-participation.model';
import {
    createCampaign,
    quoteCampaign,
    campaignProgress,
    updateCampaign,
    submitForReview,
    submitMediaChange,
    cancelMediaChange,
} from '../../services/campaign.service';
import { getLeaderboard as leaderboard, campaignClickBreakdown } from '../../services/ranking.service';
import { createCampaignPaymentIntent } from '../../services/clients/payment.service.client';
import { settlePaidCampaign } from '../../services/activation.service';
import { reserveCredit, releaseCredit, availableCredit } from '../../services/credit.service';
import { outstandingAmount, releaseBalance, reserveBalance } from '../../services/balance-payment.service';
import { AuthenticatedRequest } from '../middleware/auth.middleware';
import {
    createFreeAd,
    updateFreeAd,
    resubmitFreeAd,
    refreshWatermark,
    endFreeAd,
} from '../../services/free-ad.service';
import { ICampaign, WatermarkStatus } from '../../database/models/campaign.model';
import { estimateReach, describeReach } from '../../services/reach.service';
import { AppError } from '../../utils/errors';
import config from '../../config';
import logger from '../../utils/logger';

const log = logger.getLogger('CampaignController');

const currentUserId = (req: AuthenticatedRequest): Types.ObjectId => {
    // JWTs carry both; userId is canonical, id is the fallback (see CLAUDE.md).
    const id = req.user?.userId || req.user?.id;
    if (!id) throw new AppError('Authentication required', 401);
    return new Types.ObjectId(id);
};

/** Every per-campaign route scopes by owner, so a campaign id alone leaks nothing. */
const ownedCampaign = async (req: AuthenticatedRequest) => {
    const campaign = await CampaignModel.findOne({
        _id: req.params.id,
        advertiserUserId: currentUserId(req),
        // The test campaign belongs to SBC and is managed in the admin panel.
        // It is stored against the admin's user id, so without this it would
        // appear among that admin's own campaigns — and its view counts are not
        // an annonceur-facing number.
        isTestCampaign: { $ne: true },
    });
    if (!campaign) throw new AppError('Campagne introuvable.', 404);
    return campaign;
};

/** Money routes have nothing to do on a free « annonce solidaire ». */
const refuseFreeAd = (campaign: ICampaign, what: string) => {
    if (campaign.isFreeAd) throw new AppError(`Une annonce solidaire est gratuite : ${what}.`, 400);
};

/** A video's band is made in the background; whoever looks at the ad brings its status up to date. */
const withFreshWatermark = async (campaign: ICampaign) =>
    campaign.watermark?.status === WatermarkStatus.PENDING ? refreshWatermark(campaign) : campaign;

const fail = (res: Response, err: unknown, context: string) => {
    // A Mongoose ValidationError carries the real reason (e.g. a field over its
    // maxlength). Surface it as a 400 with that message instead of the generic
    // 500 below, which told the annonceur nothing about which field was wrong.
    if (err instanceof Error && err.name === 'ValidationError') {
        const first = Object.values((err as { errors?: Record<string, { message?: string }> }).errors ?? {})[0];
        return res.status(400).json({ success: false, message: first?.message || err.message });
    }
    const status = (err as AppError)?.statusCode ?? 500;
    // Pino serializes a bare Error to {} — every 500 logged as "details: {}"
    // and the real cause was unrecoverable from the logs. Spell it out.
    if (status >= 500) {
        log.error(`${context}: ${(err as Error)?.message}`, { stack: (err as Error)?.stack });
    }
    return res.status(status).json({
        success: false,
        message: status >= 500 ? 'Une erreur est survenue.' : (err as Error).message,
    });
};

/**
 * Shows what an amount buys, before any money moves. Advertisers see the headline
 * "X vues uniques + Y vues répétées" here.
 */
export const getQuote = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const amount = Number(req.query.amount);
        if (!Number.isFinite(amount)) throw new AppError('Montant invalide.', 400);

        const quote = quoteCampaign(amount);
        // Shown alongside the quote so an annonceur sitting on banked credit knows
        // what they will actually be charged before they commit to a budget.
        const credit = await availableCredit(currentUserId(req));

        return res.json({
            success: true,
            data: {
                amount: quote.amount,
                uniqueViews: quote.uniqueViews,
                repeatViews: quote.repeatViews,
                totalViews: quote.totalViews,
                availableCredit: credit,
                amountDue: Math.max(0, quote.amount - credit),
                message: `${quote.amount} FCFA = ${quote.uniqueViews} vues uniques + ${quote.repeatViews} vues répétées`,
            },
        });
    } catch (err) {
        return fail(res, err, 'getQuote');
    }
};

export const create = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const userId = currentUserId(req);
        const {
            title, description, mediaFileId, mediaType, mediaMimeType, mediaSha256,
            suggestedCaption, contactWhatsapp, contactPhone, websiteUrl, targeting, amount,
        } = req.body;

        if (!title || !mediaFileId || !mediaType) {
            throw new AppError('title, mediaFileId et mediaType sont requis.', 400);
        }
        if (mediaType !== 'image' && mediaType !== 'video') {
            throw new AppError("mediaType doit être 'image' ou 'video'.", 400);
        }

        const campaign = await createCampaign({
            advertiserUserId: userId,
            title, description, mediaFileId, mediaType, mediaMimeType, mediaSha256,
            suggestedCaption, contactWhatsapp, contactPhone, websiteUrl, targeting,
            amount: Number(amount),
        });

        return res.status(201).json({
            success: true,
            data: {
                ...campaign.toObject(),
                landingPageUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/a/${campaign.landingPageSlug}`,
                progress: campaignProgress(campaign),
            },
        });
    } catch (err) {
        return fail(res, err, 'createCampaign');
    }
};

export const listMine = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const userId = currentUserId(req);
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(50, Number(req.query.limit) || 20);

        const filter: Record<string, unknown> = {
            advertiserUserId: userId,
            isTestCampaign: { $ne: true },
        };
        if (req.query.status) filter.status = req.query.status;

        const [items, total] = await Promise.all([
            CampaignModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
            CampaignModel.countDocuments(filter),
        ]);

        const fresh = await Promise.all(items.map(withFreshWatermark));
        return res.json({
            success: true,
            data: fresh.map(c => ({ ...c.toObject(), progress: campaignProgress(c) })),
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (err) {
        return fail(res, err, 'listMine');
    }
};

export const getOne = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await withFreshWatermark(await ownedCampaign(req));

        return res.json({
            success: true,
            data: {
                ...campaign.toObject(),
                landingPageUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/a/${campaign.landingPageSlug}`,
                progress: campaignProgress(campaign),
            },
        });
    } catch (err) {
        return fail(res, err, 'getCampaign');
    }
};

/** Editing a draft or a rejected campaign. The service enforces which statuses allow it. */
export const update = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const owned = await ownedCampaign(req);
        const campaign = owned.isFreeAd
            ? await updateFreeAd(owned, req.body ?? {})
            : await updateCampaign(owned, req.body);
        return res.json({
            success: true,
            data: { ...campaign.toObject(), progress: campaignProgress(campaign) },
        });
    } catch (err) {
        return fail(res, err, 'updateCampaign');
    }
};

/**
 * Sends a campaign to moderation. Nothing an annonceur can do puts a creative in
 * front of diffuseurs without an admin having approved it first.
 */
export const submit = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const owned = await ownedCampaign(req);
        const campaign = owned.isFreeAd ? await resubmitFreeAd(owned) : await submitForReview(owned);
        log.info(`Campaign ${campaign._id} submitted for review`);
        return res.json({
            success: true,
            data: {
                status: campaign.status,
                submittedForReviewAt: campaign.submittedForReviewAt,
                message: 'Votre campagne est en attente de validation par notre équipe.',
            },
        });
    } catch (err) {
        return fail(res, err, 'submitCampaign');
    }
};

/**
 * Opens the payment session.
 *
 * Pay-first: a DRAFT (or previously refused) campaign is paid for BEFORE it is
 * reviewed — paying is what puts it in the moderation queue. APPROVED is still
 * accepted for campaigns left mid-flight by the old review-then-pay order.
 *
 * Paying never skips moderation: the money moves the campaign to PAID, and only
 * an admin's validation activates it.
 */
const PAYABLE_STATUSES = [
    CampaignStatus.DRAFT,
    CampaignStatus.REJECTED,
    CampaignStatus.APPROVED,
    CampaignStatus.PENDING_REVIEW,
];

export const pay = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);
        refuseFreeAd(campaign, 'il n\'y a rien à payer');

        // Paid once is paid. REJECTED is a payable status — that is how an
        // annonceur pays after fixing a refusal — but a campaign that was already
        // paid for and THEN refused would land back on the pay button and charge
        // them a second time for the same campaign. Status alone cannot tell those
        // two apart; paidAt can.
        if (campaign.paidAt) {
            throw new AppError(
                'Cette campagne a déjà été payée. Modifiez-la si nécessaire, puis renvoyez-la '
                + 'en validation — aucun nouveau paiement n\'est demandé.',
                400,
            );
        }

        if (!PAYABLE_STATUSES.includes(campaign.status)) {
            throw new AppError(
                campaign.status === CampaignStatus.PAID
                    ? 'Cette campagne est déjà payée et attend la validation de notre équipe.'
                    : `Une campagne au statut « ${campaign.status} » ne peut pas être payée.`,
                400,
            );
        }

        // Banked credit from earlier unfilled campaigns comes off the price first.
        // Rufus's rule: it comes back as credit toward a new campaign, never cash.
        const credit = await reserveCredit(campaign);
        // Mobile money already received for it (a payment that left something to
        // pay) counts like credit.
        const afterCredit = Math.max(0, campaign.amountPaid - credit - (campaign.mobileMoneyPaid ?? 0));

        // Then the SBC balance, when the annonceur asked for it (Rufus: « payer ou
        // compléter la campagne avec son solde SBC »). A reservation from an
        // earlier attempt is reused, never taken twice.
        let fromBalance = campaign.balanceApplied ?? 0;
        if (req.body?.useBalance === true && afterCredit > 0) {
            try {
                fromBalance = await reserveBalance(campaign, afterCredit);
            } catch (err) {
                await releaseCredit(campaign).catch(() => { });
                throw err;
            }
        }
        const due = outstandingAmount({ ...campaign.toObject(), creditApplied: credit, balanceApplied: fromBalance });

        // A simultaneous tap may have settled it from the balance meanwhile.
        if ((await CampaignModel.findById(campaign._id).select('paidAt').lean())?.paidAt) {
            throw new AppError('Cette campagne vient d\'être payée.', 409);
        }

        if (due === 0) {
            // Fully covered by credit and/or balance — this campaign has already been
            // paid for, so there is nothing for a payment provider to do.
            const result = await settlePaidCampaign(campaign._id);
            const covered = fromBalance > 0 && credit > 0 ? 'Votre crédit et votre solde SBC couvrent'
                : fromBalance > 0 ? 'Votre solde SBC couvre' : 'Votre crédit couvre';

            log.info(`Campaign ${campaign._id} settled from ${credit} XAF of credit and ${fromBalance} XAF of balance: ${result.status}`);
            return res.json({
                success: true,
                data: {
                    sessionId: null,
                    amount: 0,
                    creditApplied: credit,
                    balanceApplied: fromBalance,
                    status: result.status,
                    message: result.status === 'active'
                        ? `${covered} entièrement cette campagne. Elle est lancée.`
                        : `${covered} entièrement cette campagne. Elle passe en validation.`,
                },
            });
        }

        try {
            const intent = await createCampaignPaymentIntent({
                userId: String(campaign.advertiserUserId),
                amount: due,
                campaignId: String(campaign._id),
                campaignTitle: campaign.title,
            });

            await CampaignModel.updateOne(
                { _id: campaign._id },
                {
                    $set: { pendingPaymentSessionId: intent.sessionId },
                    $push: { paymentSessions: { sessionId: intent.sessionId, amount: due } },
                },
            );
            log.info(`Payment session ${intent.sessionId} opened for campaign ${campaign._id} (${due} XAF due, ${credit} from credit, ${fromBalance} from balance)`);

            return res.json({
                success: true,
                // Only the session id: the frontend builds the payment page URL from it
                // (SBCApiService.generatePaymentUrl), same as subscriptions and tombola.
                data: { sessionId: intent.sessionId, amount: due, creditApplied: credit, balanceApplied: fromBalance },
            });
        } catch (err) {
            // No payment session means nothing will ever consume the reservations,
            // and no callback will arrive to tell us so. Hand them back now rather
            // than leaving the annonceur to wait out the sweep.
            await releaseCredit(campaign).catch(() => { });
            await releaseBalance(campaign).catch(() => { });
            throw err;
        }
    } catch (err) {
        return fail(res, err, 'payCampaign');
    }
};

/**
 * Per-diffuseur breakdown: views delivered against clicks generated. This is what
 * lets an advertiser pick better diffuseurs next time, and it is the reason the
 * tracking link exists at all.
 */
export const getPerformance = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);

        const participations = await CampaignParticipationModel
            .find({ campaignId: campaign._id })
            .select('diffuseurUserId status uniqueViews repeatViews totalViews clicksGenerated trackingCode')
            .lean();

        const byDiffuseur = await campaignClickBreakdown(campaign._id);

        return res.json({
            success: true,
            data: {
                progress: campaignProgress(campaign),
                diffuseurs: participations.map(p => ({
                    diffuseurUserId: p.diffuseurUserId,
                    status: p.status,
                    uniqueViews: p.uniqueViews,
                    repeatViews: p.repeatViews,
                    totalViews: p.totalViews,
                    clicks: p.clicksGenerated,
                    clicksByAction: byDiffuseur.get(String(p.diffuseurUserId)) ?? {},
                    // Ratio of people who acted, not just saw. The quality signal.
                    clickThroughRate: p.totalViews > 0
                        ? Number((p.clicksGenerated / p.totalViews).toFixed(4))
                        : 0,
                })),
            },
        });
    } catch (err) {
        return fail(res, err, 'getPerformance');
    }
};

/**
 * An unfilled campaign leaves the advertiser with unspent budget. They choose:
 * bank it as credit, or keep waiting. Recorded either way because it feeds the
 * recommendation system.
 */
/**
 * Cancels a campaign that has not yet been paid.
 *
 * Only pre-money statuses: an active campaign is closed via decideUnfilled
 * (bank), which settles the budget — cancelling would orphan it. Cancelling an
 * approved campaign forfeits the approval: re-launching means a new review.
 * Any credit reserved by an abandoned payment attempt is released on the spot
 * rather than waiting for the stale-reservation sweep.
 */
export const cancel = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);

        const cancellable = [
            CampaignStatus.DRAFT,
            CampaignStatus.PENDING_REVIEW,
            CampaignStatus.APPROVED,
            CampaignStatus.REJECTED,
        ];
        if (!cancellable.includes(campaign.status)) {
            throw new AppError(
                'Seule une campagne non payée peut être annulée. Une campagne en diffusion se clôture depuis son tableau de bord.',
                400,
            );
        }

        // Mobile money cannot be handed back automatically: once some was received
        // the campaign is completed, not cancelled.
        if ((campaign.mobileMoneyPaid ?? 0) > 0) {
            throw new AppError(
                `Un paiement Mobile Money de ${campaign.mobileMoneyPaid} F a déjà été reçu pour cette campagne. `
                + 'Complétez le paiement pour la lancer, ou contactez le support.',
                400,
            );
        }
        await releaseCredit(campaign);
        await releaseBalance(campaign);
        campaign.status = CampaignStatus.CANCELLED;
        await campaign.save();

        log.info(`Campaign ${campaign._id} cancelled by advertiser before payment`);
        return res.json({ success: true, data: { status: campaign.status } });
    } catch (err) {
        return fail(res, err, 'cancel');
    }
};

/**
 * Pauses a live campaign. It stops being offered to new diffuseurs and stops
 * being topped up (allocation only runs on ACTIVE). Diffuseurs already in
 * progress keep finishing and their posted links keep working; no money moves.
 */
export const pause = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);
        if (campaign.status !== CampaignStatus.ACTIVE) {
            throw new AppError('Seule une campagne en diffusion peut être mise en pause.', 400);
        }
        campaign.status = CampaignStatus.PAUSED;
        campaign.pausedAt = new Date();
        await campaign.save();
        log.info(`Campaign ${campaign._id} paused by advertiser ${campaign.advertiserUserId}`);
        return res.json({ success: true, data: { status: campaign.status } });
    } catch (err) {
        return fail(res, err, 'pause');
    }
};

/** Resumes a paused campaign back to ACTIVE; allocation picks it up again. */
export const resume = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);
        if (campaign.status !== CampaignStatus.PAUSED) {
            throw new AppError('Seule une campagne en pause peut être relancée.', 400);
        }
        campaign.status = CampaignStatus.ACTIVE;
        campaign.pausedAt = undefined;
        await campaign.save();
        log.info(`Campaign ${campaign._id} resumed by advertiser ${campaign.advertiserUserId}`);
        return res.json({ success: true, data: { status: campaign.status } });
    } catch (err) {
        return fail(res, err, 'resume');
    }
};

export const decideUnfilled = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { decision } = req.body;
        if (decision !== 'bank' && decision !== 'wait') {
            throw new AppError("decision doit être 'bank' ou 'wait'.", 400);
        }

        const campaign = await ownedCampaign(req);
        refuseFreeAd(campaign, 'terminez-la avec « Terminer l\'annonce »');
        if (campaign.status !== CampaignStatus.ACTIVE) {
            throw new AppError('Seule une campagne active peut être clôturée.', 400);
        }

        if (decision === 'wait') {
            return res.json({ success: true, data: { status: campaign.status, message: 'Campagne toujours active.' } });
        }

        const delivered = campaign.uniqueViewsDelivered * campaign.pricePerUniqueView;
        const remaining = Math.max(0, campaign.amountPaid - delivered);

        campaign.status = CampaignStatus.BANKED;
        campaign.bankedAmount = remaining;
        campaign.completedAt = new Date();
        await campaign.save();

        // Un-accepted offers die with the campaign. Left alive, they sat on
        // diffuseur dashboards and accepting one hit « n'est plus active » —
        // the offer card just vanished (Sterling, 2026-08-13; same disease the
        // test-campaign retire had). Runs in progress finish and are paid.
        await CampaignParticipationModel.updateMany(
            { campaignId: campaign._id, status: 'offered' },
            { $set: { status: 'expired' } },
        );

        log.info(`Campaign ${campaign._id} banked with ${remaining} FCFA credit for advertiser ${campaign.advertiserUserId}`);

        return res.json({
            success: true,
            data: { status: campaign.status, bankedAmount: remaining },
        });
    } catch (err) {
        return fail(res, err, 'decideUnfilled');
    }
};

/**
 * Public classement of diffuseurs by reach, clicks and reliability.
 *
 * Advertisers use this to pick who to target, which is the point of tracking
 * clicks at all — reach alone does not tell them who delivers results.
 */
export const getLeaderboard = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { entries, total } = await leaderboard({
            page: Number(req.query.page) || 1,
            limit: Number(req.query.limit) || 50,
            sortBy: req.query.sortBy as 'views' | 'clicks' | 'trust' | undefined,
            measuredOnly: req.query.measuredOnly === 'true',
        });

        return res.json({
            success: true,
            data: entries,
            pagination: { total, page: Number(req.query.page) || 1 },
        });
    } catch (err) {
        return fail(res, err, 'getLeaderboard');
    }
};

/**
 * How far a given targeting actually reaches, before any money is spent.
 *
 * Called live as the annonceur edits their filters, so they find out that "Gabon
 * + RDC, femmes 25-50" reaches two people while they can still change it — not
 * after paying and waiting a day for nothing to happen.
 */
export const reach = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { targeting, amount, targetUniqueViews } = req.body ?? {};

        // Accept either the money or the views: the form knows the budget the
        // annonceur typed, the campaign knows the views it bought.
        const target = typeof targetUniqueViews === 'number'
            ? targetUniqueViews
            : amount != null
                ? quoteCampaign(Number(amount)).uniqueViews
                : undefined;

        const estimate = await estimateReach(targeting ?? {}, target);
        return res.json({
            success: true,
            data: { ...estimate, message: describeReach(estimate) },
        });
    } catch (err) {
        return fail(res, err, 'reach');
    }
};

/**
 * Proposes a new creative for a live or paused campaign. It is reviewed by an
 * admin before replacing the current one, which keeps running meanwhile.
 */
export const requestMediaChange = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);
        refuseFreeAd(campaign, 'pour changer de visuel, terminez-la et créez-en une nouvelle');
        const { mediaFileId, mediaType, mediaMimeType, mediaSha256 } = req.body ?? {};
        const updated = await submitMediaChange(campaign, { mediaFileId, mediaType, mediaMimeType, mediaSha256 });
        log.info(`Campaign ${updated._id}: new creative submitted for review by ${updated.advertiserUserId}`);
        return res.json({ success: true, data: { pendingMedia: updated.pendingMedia } });
    } catch (err) {
        return fail(res, err, 'requestMediaChange');
    }
};

/** Withdraws a creative replacement that has not been reviewed yet. */
export const withdrawMediaChange = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await ownedCampaign(req);
        await cancelMediaChange(campaign);
        return res.json({ success: true });
    } catch (err) {
        return fail(res, err, 'withdrawMediaChange');
    }
};

/**
 * POST /campaigns/free — a free « annonce solidaire ». Goes straight to the
 * review queue; `mediaFileId` is the member's upload, the campaign keeps the
 * SBC-banded copy.
 */
export const createFree = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const {
            category, title, description, mediaFileId, suggestedCaption,
            contactPhone, contactWhatsapp, targeting,
        } = req.body ?? {};
        const campaign = await createFreeAd(currentUserId(req), {
            category, title, description, mediaFileId, suggestedCaption,
            contactPhone, contactWhatsapp, targeting,
        });
        return res.status(201).json({
            success: true,
            data: {
                ...campaign.toObject(),
                landingPageUrl: `${config.publicBaseUrl.replace(/\/$/, '')}/a/${campaign.landingPageSlug}`,
                progress: campaignProgress(campaign),
                message: 'Votre annonce solidaire est en attente de validation par notre équipe.',
            },
        });
    } catch (err) {
        return fail(res, err, 'createFree');
    }
};

/** POST /campaigns/:id/end — the member stops a live free ad (the person was found, the money raised). */
export const endFree = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const campaign = await endFreeAd(await ownedCampaign(req), 'member');
        return res.json({ success: true, data: { status: campaign.status, uniqueViewsDelivered: campaign.uniqueViewsDelivered } });
    } catch (err) {
        return fail(res, err, 'endFree');
    }
};
