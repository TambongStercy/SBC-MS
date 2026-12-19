/**
 * Asserts free « annonces solidaires » (Rufus, 2026-12-19).
 *
 * Nobody pays, nobody is paid, every one is reviewed, and the creative that goes
 * out is the SBC-banded copy. Volunteer posts never take a diffuseur's paid slot
 * for the day, never cost trust, and never count as "already had paid work".
 *
 * Needs a Mongo instance. Uses its own database and drops it afterwards.
 * settings-service, user-service and notifications are stubbed.
 *
 *   npx ts-node src/scripts/check-free-ads.ts
 */
import mongoose, { Types } from 'mongoose';
import CampaignModel, { CampaignStatus, FreeAdCategory, WatermarkStatus } from '../database/models/campaign.model';
import CampaignParticipationModel, { DayStatus, ParticipationStatus } from '../database/models/campaign-participation.model';
import DiffuseurProfileModel from '../database/models/diffuseur-profile.model';
import * as settingsClient from '../services/clients/settings.service.client';
import * as userClient from '../services/clients/user.service.client';
import * as notifier from '../services/clients/notification.service.client';
import config from '../config';

const DB = process.env.FREE_ADS_TEST_DB || 'mongodb://127.0.0.1:27017/sbc_advertising_free_ads_check';

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};

// --- Stubs ---
const sent: string[] = [];
for (const name of Object.keys(notifier)) {
    if (name.startsWith('notify')) (notifier as any)[name] = async () => { sent.push(name); return true; };
}
(userClient as any).getUserProfiles = async (ids: string[]) =>
    ids.map(id => ({
        _id: id, name: 'Test', country: 'CM', city: 'Douala', region: 'Littoral',
        sex: 'male', birthDate: '1995-01-01', language: ['fr'], interests: [], profession: 'x',
    }));
const credits: unknown[] = [];
(userClient as any).creditAdvertisingEarnings = async (args: unknown) => { credits.push(args); return {}; };

let wmCounter = 0;
const watermarkRequests: string[] = [];
const watermarkState = new Map<string, { state: string; error?: string }>();
(settingsClient as any).requestWatermark = async (source: string) => {
    watermarkRequests.push(source);
    const video = /\.mp4$/.test(source);
    const fileId = `watermarked/${++wmCounter}_${source.replace(/\W/g, '_')}.${video ? 'mp4' : 'jpg'}`;
    watermarkState.set(fileId, { state: video ? 'running' : 'ready' });
    return { fileId, mimeType: video ? 'video/mp4' : 'image/jpeg', mediaType: video ? 'video' : 'image', ready: !video };
};
(settingsClient as any).getWatermarkStatus = async (fileId: string) => watermarkState.get(fileId) ?? { state: 'unknown' };

/* eslint-disable @typescript-eslint/no-var-requires */
const freeAds = require('../services/free-ad.service');
const { allocateCampaign } = require('../services/allocation.service');
const { approve } = require('../api/controllers/admin.controller');
const { pay, decideUnfilled, endFree } = require('../api/controllers/campaign.controller');
const { forfeitExpired } = require('../services/verification.service');
const { creditParticipation } = require('../services/payout.service');
/* eslint-enable @typescript-eslint/no-var-requires */

const admin = new Types.ObjectId();

/** Calls an Express handler and returns { status, body }. */
const call = async (handler: Function, req: Record<string, unknown>) => {
    let status = 200;
    let body: any;
    const res: any = {
        status(code: number) { status = code; return res; },
        json(payload: unknown) { body = payload; return res; },
    };
    await handler({ user: { userId: String(admin), role: 'admin' }, params: {}, body: {}, query: {}, ...req }, res);
    return { status, body };
};

const statusOf = async (fn: () => Promise<unknown>): Promise<number | undefined> => {
    try { await fn(); return undefined; } catch (err) { return (err as { statusCode?: number }).statusCode; }
};

let lid = 0;
const diffuseur = async (over: Record<string, unknown> = {}) =>
    DiffuseurProfileModel.create({
        userId: new Types.ObjectId(),
        declaredAverageViews: 100,
        measuredAverageViews: 100,
        hasCompletedTestCampaign: true,
        whatsappLid: `lid${lid++}`,
        ...over,
    });

const AD = {
    category: FreeAdCategory.MISSING_PERSON,
    title: 'Avis de recherche — Paul, 12 ans',
    description: 'Disparu le 12/12 à Douala.',
    mediaFileId: 'paul.jpg',
    contactPhone: '+237 699 00 00 00',
};

const main = async () => {
    await mongoose.connect(DB);
    await mongoose.connection.dropDatabase();
    await CampaignParticipationModel.syncIndexes();

    // --- Creating one ---
    const member = new Types.ObjectId();
    check('a type is required',
        await statusOf(() => freeAds.createFreeAd(member, { ...AD, category: undefined })) === 400);
    check('a phone number to call is required',
        await statusOf(() => freeAds.createFreeAd(member, { ...AD, contactPhone: '12' })) === 400);

    const ad = await freeAds.createFreeAd(member, AD);
    check('it waits for review, never paid for',
        ad.status === CampaignStatus.PENDING_REVIEW && ad.amountPaid === 0 && !ad.paidAt && ad.isFreeAd === true);
    check('its creative is the banded copy, not the upload',
        ad.mediaFileId.startsWith('watermarked/') && ad.watermark.sourceFileId === 'paul.jpg'
        && ad.watermark.status === WatermarkStatus.READY);
    check('it aims at the configured reach', ad.targetUniqueViews === config.freeAds.targetViews);

    check('one open free ad per member',
        await statusOf(() => freeAds.createFreeAd(member, { ...AD, mediaFileId: 'other.jpg' })) === 409);
    check('there is nothing to pay',
        (await call(pay, { params: { id: String(ad._id) }, user: { userId: String(member) } })).status === 400);

    // --- Paid and volunteer work are counted apart ---
    const busyWithPaid = await diffuseur();
    const free1 = await diffuseur();
    const paid = await CampaignModel.create({
        advertiserUserId: new Types.ObjectId(), title: 'Campagne payée', mediaFileId: 'p.jpg', mediaType: 'image',
        landingPageSlug: `paid${Date.now()}`, amountPaid: 6000, pricePerUniqueView: 3, targetUniqueViews: 100,
        status: CampaignStatus.ACTIVE, activatedAt: new Date(),
    });
    await allocateCampaign(paid._id);
    const paidHolder = await CampaignParticipationModel.findOne({ campaignId: paid._id });
    check('the paid campaign went to one diffuseur', Boolean(paidHolder));

    // --- Approving it starts it ---
    const approved = await call(approve, { params: { id: String(ad._id) } });
    const live = await CampaignModel.findById(ad._id);
    check('approving a free ad starts it at once', approved.status === 200 && live!.status === CampaignStatus.ACTIVE,
        `${approved.status} ${live!.status}`);

    const offers = await CampaignParticipationModel.find({ campaignId: ad._id });
    check('volunteers are asked', offers.length >= 1, `${offers.length} offer(s)`);
    check('every offer is marked volunteer and pays 0 on every day',
        offers.every(o => o.volunteer === true && o.days.every(d => d.ratePerView === 0)));
    check(`a volunteer posts it ${config.freeAds.durationDays} day(s)`,
        offers.every(o => o.days.length === config.freeAds.durationDays));
    check('a diffuseur holding a paid campaign today is still asked',
        offers.some(o => String(o.diffuseurUserId) === String(paidHolder!.diffuseurUserId)));
    check('the free offer is sent as unpaid', sent.includes('notifyFreeAdOffer'));

    // A volunteer offer must not take the day's paid slot.
    const paid2 = await CampaignModel.create({
        advertiserUserId: new Types.ObjectId(), title: 'Deuxième campagne payée', mediaFileId: 'p2.jpg', mediaType: 'image',
        landingPageSlug: `paid2${Date.now()}`, amountPaid: 60000, pricePerUniqueView: 3, targetUniqueViews: 10000,
        status: CampaignStatus.ACTIVE, activatedAt: new Date(),
    });
    const freeOnly = offers.find(o => String(o.diffuseurUserId) !== String(paidHolder!.diffuseurUserId))!;
    const r2 = await allocateCampaign(paid2._id);
    check('a diffuseur with only a free ad today still gets paid work',
        await CampaignParticipationModel.exists({ campaignId: paid2._id, diffuseurUserId: freeOnly.diffuseurUserId }) !== null,
        `${r2.offersCreated} offer(s), relaxed=${r2.capRelaxed}`);

    // One free ad a day, and no relaxing for free ads.
    const member2 = new Types.ObjectId();
    const ad2 = await freeAds.createFreeAd(member2, { ...AD, mediaFileId: 'collecte.jpg', category: FreeAdCategory.MEDICAL_FUNDRAISER });
    await call(approve, { params: { id: String(ad2._id) } });
    check('nobody is handed a second free ad the same day',
        await CampaignParticipationModel.countDocuments({ campaignId: ad2._id }) === 0);

    // --- Newcomer priority ignores volunteer work ---
    const { alreadyHadPaidCampaign } = require('../services/allocation.service');
    const onlyVolunteered = new Types.ObjectId();
    await CampaignParticipationModel.create({
        campaignId: ad._id, diffuseurUserId: onlyVolunteered, diffuseurProfileId: new Types.ObjectId(),
        trackingCode: `vol${Date.now()}`, status: ParticipationStatus.COMPLETED, volunteer: true,
        days: [{ day: 1, status: DayStatus.VERIFIED, ratePerView: 0 }],
    });
    const seen: Set<string> = await alreadyHadPaidCampaign([onlyVolunteered, paidHolder!.diffuseurUserId]);
    check('a free ad is not "already had paid work"', !seen.has(String(onlyVolunteered)));
    check('a paid campaign still is', seen.has(String(paidHolder!.diffuseurUserId)));

    // --- Doing it pays nothing; abandoning it costs no trust ---
    const done = await CampaignParticipationModel.findById(freeOnly._id);
    done!.status = ParticipationStatus.COMPLETED;
    done!.days.forEach(d => { d.status = DayStatus.VERIFIED; d.viewCount = 250; });
    done!.totalViews = 250;
    await done!.save();
    const payout = await creditParticipation(done!._id);
    check('a completed volunteer post credits nothing', payout.credited === false && payout.amount === 0 && credits.length === 0,
        payout.reason);

    const quitter = offers.find(o => String(o._id) !== String(freeOnly._id));
    if (quitter) {
        const before = await DiffuseurProfileModel.findById(quitter.diffuseurProfileId);
        await CampaignParticipationModel.updateOne({ _id: quitter._id }, {
            $set: {
                status: ParticipationStatus.IN_PROGRESS,
                acceptedAt: new Date(Date.now() - 10 * 86400000),
                day1Deadline: new Date(Date.now() - 9 * 86400000),
                completionDeadline: new Date(Date.now() - 6 * 86400000),
            },
        });
        await forfeitExpired();
        const after = await DiffuseurProfileModel.findById(quitter.diffuseurProfileId);
        check('dropping a free ad costs no trust',
            after!.trustScore === before!.trustScore && after!.campaignsAbandoned === before!.campaignsAbandoned,
            `${before!.trustScore} → ${after!.trustScore}`);
    }

    // --- Ending it ---
    check('the bank/wait decision is for paid campaigns',
        (await call(decideUnfilled, { params: { id: String(ad._id) }, body: { decision: 'bank' }, user: { userId: String(member) } })).status === 400);
    await CampaignParticipationModel.create({
        campaignId: ad._id, diffuseurUserId: new Types.ObjectId(), diffuseurProfileId: new Types.ObjectId(),
        trackingCode: `pending${Date.now()}`, status: ParticipationStatus.OFFERED, volunteer: true,
        days: [{ day: 1, status: DayStatus.PENDING, ratePerView: 0 }],
    });
    const ended = await call(endFree, { params: { id: String(ad._id) }, user: { userId: String(member) } });
    check('the member ends it (person found)', ended.status === 200
        && (await CampaignModel.findById(ad._id))!.status === CampaignStatus.COMPLETED);
    check('and offers nobody answered die with it',
        await CampaignParticipationModel.countDocuments({ campaignId: ad._id, status: ParticipationStatus.OFFERED }) === 0);
    check('once ended, a new one may be created',
        Boolean(await freeAds.createFreeAd(member, { ...AD, mediaFileId: 'paul2.jpg' })));

    // --- It ends by itself after maxRunDays ---
    await CampaignModel.updateOne({ _id: ad2._id }, { $set: { activatedAt: new Date(Date.now() - (config.freeAds.maxRunDays + 1) * 86400000) } });
    const before = sent.length;
    check('a free ad live longer than its maximum ends', await freeAds.sweepExpiredFreeAds() === 1
        && (await CampaignModel.findById(ad2._id))!.status === CampaignStatus.COMPLETED);
    check('and its member is told', sent.slice(before).includes('notifyFreeAdEnded'));

    // --- A video's band is made in the background ---
    const member3 = new Types.ObjectId();
    const video = await freeAds.createFreeAd(member3, { ...AD, mediaFileId: 'appel.mp4' });
    check('a video waits for its band', video.watermark.status === WatermarkStatus.PENDING && video.mediaType === 'video');
    const early = await call(approve, { params: { id: String(video._id) } });
    check('it cannot be approved before the band is on', early.status === 409, early.body?.message);

    watermarkState.set(video.mediaFileId, { state: 'ready' });
    const ok = await call(approve, { params: { id: String(video._id) } });
    check('once banded it can be approved', ok.status === 200, ok.body?.message);

    // A lost job (settings-service restarted) is asked again, then given up.
    const member4 = new Types.ObjectId();
    const lost = await freeAds.createFreeAd(member4, { ...AD, mediaFileId: 'perdu.mp4' });
    const firstId = lost.mediaFileId;
    watermarkState.delete(firstId);
    await CampaignModel.updateOne({ _id: lost._id }, { $set: { 'watermark.requestedAt': new Date(Date.now() - 10 * 60000) } });
    await freeAds.sweepFreeAdWatermarks();
    const retried = await CampaignModel.findById(lost._id);
    check('a lost video job is asked again', retried!.mediaFileId !== firstId && retried!.watermark!.attempts === 2
        && watermarkRequests.filter(s => s === 'perdu.mp4').length === 2);
    for (let i = 0; i < 2; i++) {
        const c = await CampaignModel.findById(lost._id);
        watermarkState.set(c!.mediaFileId, { state: 'failed', error: 'ffmpeg exited 1' });
        await freeAds.sweepFreeAdWatermarks();
    }
    const gaveUp = await CampaignModel.findById(lost._id);
    check('after three failures it stops trying', gaveUp!.watermark!.status === WatermarkStatus.FAILED, gaveUp!.watermark!.error);
    check('and approval says why', (await call(approve, { params: { id: String(lost._id) } })).status === 409);

    // --- Refused, fixed, resubmitted ---
    await CampaignModel.updateOne({ _id: lost._id }, { $set: { status: CampaignStatus.REJECTED, rejectionReason: 'Fichier illisible' } });
    const fixed = await freeAds.updateFreeAd(await CampaignModel.findById(lost._id), { mediaFileId: 'nouvelle.jpg' });
    check('a new creative after a refusal is banded again',
        fixed.mediaFileId.startsWith('watermarked/') && fixed.watermark.sourceFileId === 'nouvelle.jpg'
        && fixed.watermark.status === WatermarkStatus.READY && !fixed.mediaPerceptualHash);
    const back = await freeAds.resubmitFreeAd(fixed);
    check('and goes back to the queue without paying', back.status === CampaignStatus.PENDING_REVIEW && !back.rejectionReason);

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}`);
    process.exit(failures === 0 ? 0 : 1);
};

main().catch(async err => {
    console.error('Failed:', err);
    await mongoose.disconnect().catch(() => undefined);
    process.exit(1);
});
