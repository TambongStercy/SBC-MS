/**
 * « Présents uniquement » (Rufus, 2026-12-01): a challenge can keep its vote and its
 * sign-ups to the people whose ticket was scanned at the entrance; a reward draw can
 * be among the people present. Also: a rank prize rule can't be made outside the
 * challenge (it would never award anything).
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_anim_present_check REDIS_URL=redis://127.0.0.1:6379 \
 *     npx ts-node --transpile-only src/scripts/check-animation-present.ts
 *
 * Own database (dropped at the end) and Redis key prefix.
 */
process.env.REDIS_KEY_PREFIX = `anim-present-check-${Date.now()}:`;
process.env.QR_TOKEN_SECRET = process.env.QR_TOKEN_SECRET || 'check-secret-'.padEnd(40, 'x');
import mongoose, { Types } from 'mongoose';
import Event, { EventStatus } from '../database/models/event.model';
import TicketType, { TicketTypeStatus } from '../database/models/ticket-type.model';
import Ticket, { TicketStatus } from '../database/models/ticket.model';
import Organizer, { OrganizerStatus } from '../database/models/organizer.model';
import * as notificationClient from '../services/clients/notification.service.client';
import * as userClient from '../services/clients/user.service.client';
import { generateQrToken } from '../services/qr.service';
import { scanQr } from '../services/scan.service';
import { AnimCandidate, AnimChallenge } from '../modules/animation/models/challenge.model';
import { AnimRewardWinner } from '../modules/animation/models/reward.model';
import { AnimCtx, ChallengeStatus, EligibilityScope, ROLE_PERMS, RuleKind, TeamRole, VotingMode } from '../modules/animation/types';
import * as challenges from '../modules/animation/services/challenge.service';
import * as candidates from '../modules/animation/services/candidate.service';
import * as votes from '../modules/animation/services/vote.service';
import * as rewards from '../modules/animation/services/reward.service';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_anim_present_check';
const HOUR = 3_600_000;
let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};
const refusal = async (fn: () => Promise<unknown>): Promise<any> => { try { await fn(); return null; } catch (e) { return e; } };
const oid = () => new Types.ObjectId();
(notificationClient as any).notifyUser = async () => 1;
(userClient as any).getEventUserDetails = async () => [];

(async () => {
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    for (const m of mongoose.modelNames()) await mongoose.model(m).syncIndexes();

    const ownerUserId = oid();
    const organizer = await Organizer.create({ userId: ownerUserId, displayName: 'Rencontre SBC', status: OrganizerStatus.APPROVED });
    const event = await Event.create({
        organizerId: organizer._id, slug: 'rencontre', title: 'Rencontre', description: 'Rencontre des membres.', category: 'rencontre', city: 'Douala',
        venue: 'Salle', address: 'Akwa', startsAt: new Date(Date.now() - HOUR), endsAt: new Date(Date.now() + 5 * HOUR), status: EventStatus.PUBLISHED,
    });
    const std = await TicketType.create({ eventId: event._id, name: 'Standard', price: 2000, quantityTotal: 500, maxPerOrder: 5, status: TicketTypeStatus.ACTIVE });
    const ctx: AnimCtx = { organizerId: String(organizer._id), eventId: String(event._id), actorUserId: String(ownerUserId), role: TeamRole.OWNER, perms: ROLE_PERMS.OWNER };
    let serial = 0;
    const giveTicket = (u: Types.ObjectId) => Ticket.create({
        orderId: oid(), eventId: event._id, ticketTypeId: std._id, ownerUserId: u, serial: `S-${++serial}`, qrToken: generateQrToken(),
        status: TicketStatus.ISSUED, holderName: 'X', holderPhone: '+237600000000', issuedAt: new Date(),
    });
    const scan = async (t: { qrToken?: string | null }) => scanQr({ scannedByUserId: String(ownerUserId), qrToken: String(t.qrToken), expectedEventId: String(event._id) });

    // ---------- a challenge for the people present ----------
    const past = new Date(Date.now() - HOUR / 2);
    let c = await challenges.createChallenge(ctx, {
        name: 'Meilleur outfit', description: 'Sur place.',
        schedule: { registrationOpensAt: past, registrationClosesAt: new Date(Date.now() + HOUR / 4), votingOpensAt: new Date(Date.now() + HOUR / 3), votingClosesAt: new Date(Date.now() + HOUR) },
        participation: { mode: 'PRESENT', maxCandidates: 16, requiresApproval: false, photoRequired: false },
        voting: { mode: VotingMode.FREE, voterScope: 'PRESENT', free: { perPeriod: 5, period: 'CHALLENGE', perCandidatePerPeriod: 3 } },
        scoring: { method: 'VOTES' }, tieRule: 'EARLIEST_TO_REACH',
    });
    check('a challenge accepts « présents » for sign-ups and for the vote', c.participation.mode === 'PRESENT' && c.voting.voterScope === 'PRESENT');

    await challenges.transition(ctx, c._id, ChallengeStatus.PROGRAMMED, { manual: true });
    await challenges.transition(ctx, c._id, ChallengeStatus.REGISTRATION_OPEN, { manual: true });
    c = (await challenges.loadChallenge(ctx, String(c._id)))!;

    const [awa, bello, chris, dan] = [oid(), oid(), oid(), oid()];
    const tAwa = await giveTicket(awa);
    const tBello = await giveTicket(bello);
    const tChris = await giveTicket(chris);
    await giveTicket(dan); // holds a ticket, never comes

    const notYet = await refusal(() => candidates.register(String(awa), String(c._id), { displayName: 'Awa' }));
    check('a ticket holder not yet scanned cannot sign up', notYet?.code === 'PRESENCE_REQUIRED', notYet?.message);
    check('the refusal tells them what to do', /scanner votre billet/.test(notYet?.message ?? ''));
    check('first scan: entry validated', (await scan(tAwa)).outcome === 'VALID');
    await scan(tBello);
    await candidates.register(String(awa), String(c._id), { displayName: 'Awa' });
    await candidates.register(String(bello), String(c._id), { displayName: 'Bello' });
    check('once scanned, they sign up', (await AnimCandidate.countDocuments({ challengeId: c._id })) === 2);

    // ---------- the vote ----------
    // Schedules lock once registration opens: move the dates directly for the test.
    await AnimChallenge.updateOne({ _id: c._id }, {
        $set: { 'schedule.registrationClosesAt': new Date(Date.now() - 60_000), 'schedule.votingOpensAt': new Date(Date.now() - 30_000) },
    });
    await challenges.transition(ctx, c._id, ChallengeStatus.REGISTRATION_CLOSED, { manual: true });
    await challenges.transition(ctx, c._id, ChallengeStatus.ACTIVE, { manual: true });
    await challenges.transition(ctx, c._id, ChallengeStatus.VOTING_OPEN, { manual: true });
    const [candA, candB] = await AnimCandidate.find({ challengeId: c._id }).sort({ number: 1 });

    const absent = await refusal(() => votes.castFreeVote({ userId: String(dan), challengeId: String(c._id), candidateId: String(candA._id) }));
    check('a ticket holder who did not come cannot vote', absent?.code === 'PRESENCE_REQUIRED', absent?.message);
    const noTicket = await refusal(() => votes.castFreeVote({ userId: String(oid()), challengeId: String(c._id), candidateId: String(candA._id) }));
    check('a member without a ticket cannot vote either', noTicket?.code === 'PRESENCE_REQUIRED');
    const before = await refusal(() => votes.castFreeVote({ userId: String(chris), challengeId: String(c._id), candidateId: String(candA._id) }));
    check('Chris is refused before the scan (and the refusal is remembered)', before?.code === 'PRESENCE_REQUIRED');
    await scan(tChris);
    const after = await refusal(() => votes.castFreeVote({ userId: String(chris), challengeId: String(c._id), candidateId: String(candA._id) }));
    check('right after his scan, Chris votes (the remembered refusal is cleared)', after === null, after?.message);
    await votes.castFreeVote({ userId: String(bello), challengeId: String(c._id), candidateId: String(candA._id) });
    check('the people present vote normally', true);

    // ---------- rewards ----------
    const gift = await rewards.createReward(ctx, { name: 'Bon cadeau', type: 'VOUCHER', quantity: 2 });
    const draw = await rewards.createRuleVersion(ctx, String(gift._id), { kind: RuleKind.RANDOM_DRAW, params: { winners: 2 }, eligibility: { scope: EligibilityScope.PRESENT } });
    check('a draw can be among the people present', draw.eligibility.scope === 'PRESENT');
    await rewards.activateRule(ctx, String(draw._id));
    await rewards.drawNow(ctx, String(draw._id));
    const won = (await AnimRewardWinner.find({ rewardId: gift._id })).map((w) => String(w.userId));
    const present = new Set([String(awa), String(bello), String(chris)]);
    check('the draw picks only people present (never the holder who did not come)', won.length === 2 && won.every((u) => present.has(u)) && !won.includes(String(dan)), won.join(','));

    // ---------- rank prize: only in the challenge ----------
    const trophy = await rewards.createReward(ctx, { name: 'Trophée', type: 'GIFT', quantity: 1 });
    const rank = await refusal(() => rewards.createRuleVersion(ctx, String(trophy._id), { kind: RuleKind.CHALLENGE_RANK, params: { challengeId: String(c._id), rankFrom: 1, rankTo: 1 } }));
    check('a rank prize rule made outside the challenge is refused, with where to set it', rank?.code === 'RANK_REWARD_IN_CHALLENGE' && /Récompenses de classement/.test(rank?.message ?? ''));
    const sys: AnimCtx = { ...ctx, role: TeamRole.SYSTEM, perms: [] };
    const made = await refusal(() => rewards.createRuleVersion(sys, String(trophy._id), { kind: RuleKind.CHALLENGE_RANK, params: { challengeId: String(c._id), rankFrom: 1, rankTo: 1 } }));
    check('the system still creates it at the freeze', made === null, made?.message);

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
    process.exit(failures ? 1 : 0);
})().catch(async (e) => { console.error(e); await mongoose.disconnect().catch(() => undefined); process.exit(1); });
