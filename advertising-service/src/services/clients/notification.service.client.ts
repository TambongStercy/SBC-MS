import axios from 'axios';
import config from '../../config';
import logger from '../../utils/logger';
import { getUserProfile } from './user.service.client';

const log = logger.getLogger('NotificationServiceClient');

/** Matches notification-service POST /api/notifications/internal/create. */
interface InternalNotificationPayload {
    userId: string;
    type: string;
    channel: string;
    recipient?: string;
    data: {
        subject?: string;
        body: string;
        templateId?: string;
        variables?: Record<string, unknown>;
        relatedData?: Record<string, unknown>;
    };
}

const client = axios.create({
    baseURL: config.services.notificationService,
    timeout: 5000,
    headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.services.serviceSecret}`,
        'X-Service-Name': 'advertising-service',
    },
});

/**
 * Best-effort send. Never throws.
 *
 * A campaign must not fail because an email did not go out — a diffuseur who
 * misses a reminder still has their grace budget, but one whose verification blew
 * up because of a mail server has lost a day for nothing.
 */
const send = async (payload: InternalNotificationPayload): Promise<boolean> => {
    try {
        // The route lives under the /notifications router — POSTing /internal/create
        // at the API root 404s silently (verified on preprod 2026-08-09; every
        // advertising email had been failing since launch because of it).
        const { data } = await client.post('/notifications/internal/create', payload);
        if (data?.success) return true;
        log.warn('Notification service responded with failure', { userId: payload.userId });
        return false;
    } catch (err) {
        log.error(`Notification send failed for ${payload.userId}: ${(err as Error).message}`);
        return false;
    }
};

/**
 * The phone side of every Ads Network notification. Best-effort, never throws.
 * Category "ads": users can turn it off, and it waits out the night.
 */
const push = async (userId: string, title: string, body: string, url: string) => {
    try {
        await client.post('/notifications/push/internal/send', { userId, category: 'ads', title, body, url, tag: `ads-${title}` });
    } catch (err) {
        log.warn(`Push failed for ${userId}: ${(err as Error).message}`);
    }
};

/** The email's first paragraph is its summary — that is the push text. */
const summary = (body: string) => {
    const first = body.split(/\n\s*\n/)[0].trim();
    return first.length > 180 ? `${first.slice(0, 177)}…` : first;
};

/** The page the email's button opens, as an app path; the diffuseur space otherwise. */
const pathOf = (ctaUrl: unknown) => {
    try { return typeof ctaUrl === 'string' ? new URL(ctaUrl).pathname : '/ads-network/diffuseur'; } catch { return '/ads-network/diffuseur'; }
};

const email = async (userId: string, subject: string, body: string, relatedData?: Record<string, unknown>) => {
    // Every Ads Network email also reaches the phone, even for a user without an email address.
    void push(userId, subject, summary(body), pathOf(relatedData?.ctaUrl));
    // notification-service refuses an email without its address (400): it does
    // not resolve userId → email itself. Fetching it here is what every other
    // consumer does — and skipping it meant no advertising mail ever sent.
    const profile = await getUserProfile(userId).catch(() => null);
    if (!profile?.email) {
        log.warn(`No email address for user ${userId}; notification "${subject}" not sent`);
        return false;
    }
    return send({
        userId,
        type: 'system',
        channel: 'email',
        recipient: profile.email,
        data: { subject, body, relatedData },
    });
};

/** French throughout: the diffuseur audience is Cameroon and francophone Africa. */
export const notifyCampaignOffer = (
    userId: string,
    campaignTitle: string,
    expectedViews: number,
    /**
     * Days this campaign runs. Was a literal 3 in the text, so the 1-day test
     * campaign's offer email promised three days — and, since the test campaign
     * forecasts no views, « environ 0 vues sur 3 jours ».
     */
    days: number = config.campaign.durationDays,
) =>
    email(
        userId,
        '📢 Nouvelle campagne disponible',
        `✨ Une nouvelle campagne est disponible pour vous : « ${campaignTitle} ».\n\n`
        + `Elle est proposée à plusieurs diffuseurs et les premiers à accepter l'obtiennent. `
        + (expectedViews > 0
            ? `Vous pourriez gagner environ ${expectedViews} vues sur ${days} jour${days > 1 ? 's' : ''}.\n\n`
            : `Elle se publie sur ${days} jour${days > 1 ? 's' : ''}.\n\n`)
        + `Connectez-vous à SBC pour l'accepter.`,
        { campaignTitle, ctaLabel: 'Voir la campagne', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

/**
 * Sent while the current status is still alive. Once it expires the views are
 * unrecoverable, so this is the single most valuable notification in the flow.
 */
export const notifyVerificationDue = (
    userId: string,
    campaignTitle: string,
    day: number,
    hoursLeft: number,
) =>
    email(
        userId,
        '⏰ Vérifiez votre publication maintenant',
        `Votre publication du jour ${day} pour « ${campaignTitle} » expire dans environ ${hoursLeft}h.\n\n`
        + `Connectez votre WhatsApp sur SBC dès maintenant pour que vos vues soient comptées. `
        + `Une fois le statut expiré, les vues de cette journée ne peuvent plus être récupérées.`,
        { campaignTitle, day, ctaLabel: 'Vérifier maintenant', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

/**
 * Sent the moment a day becomes postable.
 *
 * Days are 24h apart, so without this a diffuseur has to keep opening the app to
 * find out whether their next day has opened — and a day they forget is a day
 * nobody pays them for.
 */
export const notifyDayOpened = (userId: string, campaignTitle: string, day: number) =>
    email(
        userId,
        `🚀 Jour ${day} disponible`,
        `Vous pouvez maintenant publier le jour ${day} de « ${campaignTitle} ».\n\n`
        + `Publiez-le sur votre statut WhatsApp, puis vérifiez-le depuis SBC pour que vos `
        + `vues soient comptées.\n\n`
        + `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur`,
        {
            campaignTitle,
            day,
            ctaLabel: 'Publier le jour ' + day,
            ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur`,
        },
    );

export const notifyDayDue = (
    userId: string,
    campaignTitle: string,
    day: number,
    graceRemaining: number,
    /** A free « annonce solidaire »: there are no gains to lose. */
    volunteer = false,
) =>
    email(
        userId,
        `📅 Jour ${day} à publier`,
        `Il est temps de publier le jour ${day} de « ${campaignTitle} ».\n\n`
        + (volunteer
            ? 'Cette annonce solidaire compte sur vous : publiez-la dès que possible.'
            : graceRemaining > 0
                ? `Il vous reste ${graceRemaining} jour(s) de report. Au-delà, vos gains sur cette campagne seront annulés.`
                : `Attention : vous n'avez plus de jour de report. Publiez aujourd'hui, sinon vos gains sur cette campagne seront annulés.`),
        { campaignTitle, day, graceRemaining, ctaLabel: `Publier le jour ${day}`, ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

export const notifyCampaignCompleted = (userId: string, campaignTitle: string, totalViews: number, earned: number) =>
    email(
        userId,
        '🎉 Campagne terminée',
        `🎊 Bravo ! Vous avez terminé les 3 jours de « ${campaignTitle} ».\n\n`
        + `Total : ${totalViews} vues vérifiées, ${earned} FCFA.\n\n`
        + `💰 Vos gains seront crédités sur votre solde publicitaire.`,
        { campaignTitle, totalViews, earned, ctaLabel: 'Voir mes gains', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

/**
 * The test-campaign twin of notifyCampaignForfeited.
 *
 * The paid message announces cancelled earnings; the test campaign has none,
 * and the diffuseur gets it offered again — telling them their gains were
 * cancelled would be both false and discouraging.
 */
export const notifyTestCampaignForfeited = (userId: string) =>
    email(
        userId,
        '🔄 Campagne test à recommencer',
        `Votre campagne test n'a pas été terminée dans les délais.\n\n`
        + `Aucun souci : elle vous sera reproposée automatiquement, et rien n'a été retenu contre vous. `
        + `Pensez à publier chaque jour et à vérifier votre statut avant qu'il n'expire — c'est ce qui `
        + `mesure votre audience et débloque les campagnes rémunérées.`,
        {
            ctaLabel: 'Ouvrir mon espace diffuseur',
            ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur`,
        },
    );

export const notifyCampaignForfeited = (userId: string, campaignTitle: string) =>
    email(
        userId,
        '😞 Campagne non terminée',
        `Votre campagne « ${campaignTitle} » n'a pas été terminée dans les délais et vos gains ont été annulés.\n\n`
        + `Pour vos prochaines campagnes, pensez à publier chaque jour et à vérifier votre statut avant qu'il n'expire.`,
        { campaignTitle },
    );

/** The test campaign is what replaces a diffuseur's self-declared average. */
export const notifyTestCampaignCompleted = (userId: string, measuredAverageViews: number) =>
    email(
        userId,
        '🏆 Félicitations, votre profil diffuseur est validé',
        `🎉 Vous avez terminé votre campagne test.\n\n`
        + `Votre moyenne vérifiée est de ${measuredAverageViews} vues par publication. `
        + `Elle sera utilisée pour vous proposer des campagnes adaptées à votre audience.`,
        { measuredAverageViews, ctaLabel: 'Ouvrir mon espace diffuseur', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

export const notifyReferralUnlocked = (userId: string, rate: number) =>
    email(
        userId,
        '💎 Commission parrainage débloquée',
        `🌟 Vous avez atteint 100 campagnes terminées.\n\n`
        + `Vous gagnez désormais ${Math.round(rate * 100)}% sur les campagnes lancées par les annonceurs que vous avez invités. `
        + `Continuez à faire des campagnes pour conserver cet avantage.`,
        { rate },
    );

export const notifyReferralSuspended = (userId: string) =>
    email(
        userId,
        '⚠️ Commission parrainage suspendue',
        `Votre commission parrainage est suspendue : aucune campagne terminée ce mois-ci alors que des campagnes vous ont été proposées.\n\n`
        + `Terminez une campagne pour la réactiver. Vous n'avez pas besoin de recommencer les 100 campagnes.`,
    );

export const notifyCampaignApproved = (userId: string, campaignTitle: string) => {
    // Straight to the annonceur dashboard, where the "Payer et lancer" button is.
    // An approval that does not say where to pay leaves the annonceur hunting for
    // it, and the campaign sits unpaid.
    const dashboardUrl = `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur`;

    return email(
        userId,
        '✅ Votre campagne est validée',
        `🚀 Bonne nouvelle : votre campagne « ${campaignTitle} » a été validée par notre équipe.\n\n`
        + `Il ne reste qu'une étape — le paiement. Rendez-vous sur votre espace annonceur `
        + `et cliquez sur « Payer et lancer » :\n\n${dashboardUrl}\n\n`
        + `Dès le paiement confirmé, votre campagne sera proposée aux diffuseurs.`,
        {
            campaignTitle,
            // The notification service turns these into the button when the email
            // is rendered as HTML.
            ctaLabel: 'Payer et lancer ma campagne',
            ctaUrl: dashboardUrl,
        },
    );
};

/** The reason is the whole point of this mail: without it nothing can be corrected. */
export const notifyCampaignRejected = (userId: string, campaignTitle: string, reason: string) =>
    email(
        userId,
        '❌ Votre campagne n\'a pas été validée',
        `Votre campagne « ${campaignTitle} » n'a pas été validée.\n\n`
        + `Motif : ${reason}\n\n`
        + `Vous pouvez la modifier et la soumettre à nouveau depuis votre espace annonceur :\n\n`
        + `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur`,
        {
            campaignTitle,
            reason,
            ctaLabel: 'Modifier ma campagne',
            ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur`,
        },
    );

export const notifyAdvertiserCampaignComplete = (userId: string, campaignTitle: string, uniqueViews: number) =>
    email(
        userId,
        '🎯 Votre campagne est terminée',
        `Votre campagne « ${campaignTitle} » a atteint son objectif : ${uniqueViews} vues uniques vérifiées.\n\n`
        + `Consultez votre tableau de bord pour le détail par diffuseur.`,
        {
            campaignTitle, uniqueViews,
            ctaLabel: 'Voir les résultats',
            ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur`,
        },
    );

/** Under pay-first, approving a paid campaign starts it; this is the "it is live" message. */
export const notifyCampaignLive = (userId: string, campaignTitle: string) =>
    email(
        userId,
        '🚀 Votre campagne est en ligne',
        `« ${campaignTitle} » est maintenant proposée aux diffuseurs.\n\n`
        + `Suivez ses vues depuis votre espace annonceur.`,
        { campaignTitle, ctaLabel: 'Suivre ma campagne', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur` },
    );

/** A video proof the team checked by hand: the diffuseur was waiting on it, with money attached. */
export const notifyManualVerificationApproved = (userId: string, day: number, views: number, earned: number) =>
    email(
        userId,
        `✅ Jour ${day} validé`,
        `Votre preuve du jour ${day} a été validée : ${views} vues${earned > 0 ? `, ${earned} FCFA` : ''}.`,
        { day, views, earned, ctaLabel: 'Voir ma campagne', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

export const notifyManualVerificationRejected = (userId: string, day: number, reason: string) =>
    email(
        userId,
        `❌ Jour ${day} refusé`,
        `Votre preuve du jour ${day} n'a pas été validée. Motif : ${reason}`,
        { day, reason, ctaLabel: 'Voir ma campagne', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

const annonceurUrl = () => `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur`;

export const notifyMediaChangeApproved = (userId: string, campaignTitle: string) =>
    email(
        userId,
        '✅ Nouveau visuel validé',
        `Le nouveau visuel de votre campagne « ${campaignTitle} » a été validé. `
        + `Les diffuseurs publient désormais celui-ci.`,
        { campaignTitle, ctaLabel: 'Voir ma campagne', ctaUrl: annonceurUrl() },
    );

/** The reason is what lets them send a visual that will pass. */
export const notifyMediaChangeRejected = (userId: string, campaignTitle: string, reason: string) =>
    email(
        userId,
        '❌ Nouveau visuel non validé',
        `Le nouveau visuel proposé pour « ${campaignTitle} » n'a pas été validé. `
        + `Votre campagne continue avec le visuel actuel.\n\nMotif : ${reason}`,
        { campaignTitle, reason, ctaLabel: 'Proposer un autre visuel', ctaUrl: annonceurUrl() },
    );

/** Diffuseurs in progress post the creative again each day, so they must switch. */
export const notifyCreativeUpdated = (userId: string, campaignTitle: string) =>
    email(
        userId,
        '🔄 Nouveau visuel pour votre campagne',
        `Le visuel de la campagne « ${campaignTitle} » a changé. `
        + `Pour vos prochains jours, téléchargez et publiez le nouveau visuel depuis l'application.`,
        { campaignTitle, ctaLabel: 'Voir le nouveau visuel', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

// --- Free « annonces solidaires » ---

const FREE_AD_KIND: Record<string, string> = {
    avis_de_recherche: 'un avis de recherche',
    collecte_sante: 'une collecte pour un malade',
    autre_solidaire: 'une cause solidaire',
};

/**
 * A diffuseur is asked to post a free ad. It pays nothing, so the message says
 * so up front: an offer read as paid work and then found to be unpaid would cost
 * more goodwill than it raises.
 */
export const notifyFreeAdOffer = (userId: string, campaignTitle: string, category?: string) =>
    email(
        userId,
        '🤝 Annonce solidaire à partager',
        `Une annonce solidaire vous est proposée : « ${campaignTitle} »`
        + `${category && FREE_AD_KIND[category] ? ` (${FREE_AD_KIND[category]})` : ''}.\n\n`
        + `Elle n'est pas rémunérée : vous la publiez en statut pour aider. Elle ne prend pas la place `
        + `de vos campagnes payées, et vous pouvez la refuser.\n\n`
        + `Ouvrez votre espace diffuseur pour l'accepter.`,
        { campaignTitle, ctaLabel: 'Voir l\'annonce', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/diffuseur` },
    );

/** A free ad ran its maximum days without reaching its view goal. */
export const notifyFreeAdEnded = (userId: string, campaignTitle: string, uniqueViews: number) =>
    email(
        userId,
        '🤝 Votre annonce solidaire est terminée',
        `Votre annonce « ${campaignTitle} » a fini sa diffusion : ${uniqueViews} vues vérifiées.\n\n`
        + `Si vous avez encore besoin d'aide, vous pouvez créer une nouvelle annonce solidaire.`,
        { campaignTitle, uniqueViews, ctaLabel: 'Voir mon annonce', ctaUrl: `${config.appBaseUrl.replace(/\/$/, '')}/ads-network/annonceur` },
    );
