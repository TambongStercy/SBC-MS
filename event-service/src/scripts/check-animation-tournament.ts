/**
 * KNOCKOUT tournaments (Rufus, 2026-12-01: « 8e de finale », random draw; paid votes in
 * duels, third-place match and who decides a duel are the organiser's choice).
 *
 *   CHECK_MONGO_URI=mongodb://127.0.0.1:27017/sbc_anim_tournament_check REDIS_URL=redis://127.0.0.1:6379 \
 *     npx ts-node --transpile-only src/scripts/check-animation-tournament.ts
 *
 * Own database (dropped at the end) and Redis key prefix; no other service runs.
 */
process.env.REDIS_KEY_PREFIX = `anim-tournament-check-${Date.now()}:`;
import mongoose, { Types } from 'mongoose';
import Event, { EventStatus } from '../database/models/event.model';
import TicketType, { TicketTypeStatus } from '../database/models/ticket-type.model';
import Organizer, { OrganizerStatus } from '../database/models/organizer.model';
import * as userClient from '../services/clients/user.service.client';
import * as notificationClient from '../services/clients/notification.service.client';
import * as paymentClient from '../services/clients/payment.service.client';
import * as settingsClient from '../services/clients/settings.service.client';
import { AnimCandidate, AnimChallenge } from '../modules/animation/models/challenge.model';
import { AnimMatch } from '../modules/animation/models/tournament.model';
import { AnimOutbox } from '../modules/animation/models/governance.model';
import { AnimResult, AnimRewardWinner } from '../modules/animation/models/reward.model';
import { AnimVotePackage } from '../modules/animation/models/vote.model';
import { AnimCtx, ChallengeStatus, MatchStatus, ROLE_PERMS, TeamRole, VotingMode } from '../modules/animation/types';
import { drawWinners, sha256 } from '../modules/animation/lib/rules';
import { publicChallenge } from '../modules/animation/presenters';
import * as challenges from '../modules/animation/services/challenge.service';
import * as candidates from '../modules/animation/services/candidate.service';
import * as votes from '../modules/animation/services/vote.service';
import * as paid from '../modules/animation/services/paid-vote.service';
import * as packages from '../modules/animation/services/package.service';
import * as rewards from '../modules/animation/services/reward.service';
import * as results from '../modules/animation/services/result.service';
import * as tournament from '../modules/animation/services/tournament.service';

const URI = process.env.CHECK_MONGO_URI || 'mongodb://127.0.0.1:27017/sbc_anim_tournament_check';
const HOUR = 3_600_000;
let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};
const refusal = async (fn: () => Promise<unknown>): Promise<any> => { try { await fn(); return null; } catch (e) { return e; } };
const oid = () => new Types.ObjectId();

(userClient as any).creditEventOrganizerBalance = async () => ({});
(userClient as any).debitEventOrganizerBalance = async () => ({});
(userClient as any).getEventUserDetails = async () => [];
(notificationClient as any).notifyUser = async () => 1;
(settingsClient as any).getCommissionConfig = async () => ({ primaryPct: 0.05, resalePct: 0.1, defaultMaxResalePricePct: 120, votePct: 0.1 });
let intentSeq = 0;
(paymentClient as any).createVotePaymentIntent = async () => ({ sessionId: `vs-${++intentSeq}` });
(paymentClient as any).creditBuyerBalance = async () => ({ transactionId: 'tx', status: 'completed' });

(async () => {
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    for (const m of mongoose.modelNames()) await mongoose.model(m).syncIndexes();

    const ownerUserId = oid();
    const organizer = await Organizer.create({ userId: ownerUserId, displayName: 'Rencontre SBC', status: OrganizerStatus.APPROVED });
    const event = await Event.create({
        organizerId: organizer._id, slug: 'rencontre', title: 'Rencontre', description: 'Rencontre des membres.', category: 'rencontre', city: 'Douala',
        venue: 'Salle', address: 'Akwa', startsAt: new Date(Date.now() + HOUR), endsAt: new Date(Date.now() + 6 * HOUR), status: EventStatus.PUBLISHED,
    });
    await TicketType.create({ eventId: event._id, name: 'Standard', price: 2000, quantityTotal: 500, maxPerOrder: 5, status: TicketTypeStatus.ACTIVE });
    const ctx: AnimCtx = { organizerId: String(organizer._id), eventId: String(event._id), actorUserId: String(ownerUserId), role: TeamRole.OWNER, perms: ROLE_PERMS.OWNER };
    const past = new Date(Date.now() - HOUR / 2);
    const reg = { registrationOpensAt: past, registrationClosesAt: new Date(Date.now() + HOUR / 4) };

    // ---------- configuration ----------
    const base = {
        name: 'Meilleur chanteur', description: 'Tournoi à élimination.', format: 'KNOCKOUT',
        schedule: reg,
        participation: { mode: 'OPEN', maxCandidates: 16, requiresApproval: false, photoRequired: false },
        voting: { mode: VotingMode.FREE_AND_PAID, voterScope: 'ANY_SBC_USER', free: { perPeriod: 5, period: 'CHALLENGE', perCandidatePerPeriod: 5 } },
        scoring: { method: 'VOTES' },
        tournament: { paidVotesInDuels: false, thirdPlaceMatch: true, duelMinutes: 5 },
    };
    const split = await challenges.createChallenge(ctx, { ...base, name: 'Tournoi partage', tieRule: 'SPLIT_PRIZE' });
    const badTie = await refusal(() => challenges.transition(ctx, split._id, ChallengeStatus.PROGRAMMED, { manual: true }));
    check('a tournament refuses a tie rule that cannot decide a duel', badTie?.code === 'INVALID_CONFIG' && /départage un duel/.test(badTie?.message));
    const paidOnly = await challenges.createChallenge(ctx, { ...base, name: 'Tournoi payant', tieRule: 'EARLIEST_TO_REACH', voting: { ...base.voting, mode: VotingMode.PAID } });
    check('paid-only votes need paid votes in the duels', /votes payants seuls/.test((await refusal(() => challenges.transition(ctx, paidOnly._id, ChallengeStatus.PROGRAMMED, { manual: true })))?.message ?? ''));

    let t = await challenges.createChallenge(ctx, { ...base, tieRule: 'EARLIEST_TO_REACH' });
    check('a KNOCKOUT tournament is created with its options', t.format === 'KNOCKOUT' && t.tournament?.thirdPlaceMatch === true && t.tournament?.duelMinutes === 5);
    await challenges.transition(ctx, t._id, ChallengeStatus.PROGRAMMED, { manual: true });
    t = (await AnimChallenge.findById(t._id))!;
    check('the draw seed is committed when programmed, before anyone signs up', Boolean(t.tournament?.seedCommitment) && sha256(t.tournament!.seed!) === t.tournament!.seedCommitment);
    check('the seed is not public before the draw', !JSON.stringify(publicChallenge(t.toObject())).includes(t.tournament!.seed!));
    await challenges.transition(ctx, t._id, ChallengeStatus.REGISTRATION_OPEN, { manual: true });

    const users = Array.from({ length: 6 }, () => oid());
    for (let i = 0; i < 6; i++) await candidates.register(String(users[i]), String(t._id), { displayName: `Chanteur ${i + 1}` });
    check('six candidates registered', (await AnimCandidate.countDocuments({ challengeId: t._id })) === 6);
    check('no draw before registration closes', (await refusal(() => tournament.drawBracket(ctx, String(t._id))))?.code === 'DRAW_TOO_EARLY');

    await AnimChallenge.updateOne({ _id: t._id }, { $set: { 'schedule.registrationClosesAt': new Date(Date.now() - 60_000) } });
    await challenges.transition(ctx, t._id, ChallengeStatus.REGISTRATION_CLOSED, { manual: true });
    check('no vote on the tournament itself', (await refusal(() => challenges.transition(ctx, t._id, ChallengeStatus.ACTIVE, { manual: true }).then(() => challenges.transition(ctx, t._id, ChallengeStatus.VOTING_OPEN, { manual: true }))))?.code === 'KNOCKOUT_VOTES_IN_DUELS');

    // ---------- the draw ----------
    const bracket = await tournament.drawBracket(ctx, String(t._id));
    t = (await AnimChallenge.findById(t._id))!;
    const r1 = bracket.matches.filter((m) => m.round === 1);
    check('6 candidates → a bracket of 8, 3 rounds', bracket.size === 8 && bracket.rounds === 3 && r1.length === 4);
    check('two exempted players, never facing each other in round 2', r1.filter((m) => m.status === MatchStatus.BYE).map((m) => m.slot).join() === '0,2');
    const sorted = (await AnimCandidate.find({ challengeId: t._id }).sort({ number: 1 })).map((c) => String(c._id));
    const recomputed = drawWinners(sorted, sorted.length, bracket.draw.seed!);
    check('anyone can recompute the draw from the published seed', sha256(bracket.draw.seed!) === bracket.draw.seedCommitment && recomputed.join() === bracket.draw.order.map((o) => String(o.candidateId)).join());
    check('the round names', bracket.matches.find((m) => m.round === 1)!.roundName === 'Quarts de finale' && bracket.matches.find((m) => m.round === 3 && !m.third)!.roundName === 'Finale' && bracket.matches.some((m) => m.third && m.roundName === 'Petite finale'));
    check('the tournament starts (ACTIVE) at the draw', t.status === ChallengeStatus.ACTIVE);
    check('drawing again changes nothing', (await tournament.drawBracket(ctx, String(t._id))).draw.order.map((o) => String(o.candidateId)).join() === bracket.draw.order.map((o) => String(o.candidateId)).join());
    check('nobody joins after the draw', (await refusal(() => candidates.addCandidateByOrganizer(ctx, String(t._id), { userId: String(oid()), displayName: 'Tard' })))?.code === 'BRACKET_DRAWN');
    const exempt = await AnimMatch.findOne({ challengeId: t._id, round: 2, slot: 0 });
    check('an exempted player is already in round 2', Boolean(exempt?.a) && !exempt?.b && exempt?.status === MatchStatus.WAITING);
    check('every candidate is told their first duel', (await AnimOutbox.countDocuments({ kind: 'anim-tournament-drawn' })) === 6);
    check('a duel whose opponent is unknown cannot open', (await refusal(() => tournament.openDuel(ctx, String(t._id), String(exempt!._id))))?.code === 'MATCH_NOT_READY');

    // ---------- a duel ----------
    const voters = Array.from({ length: 6 }, () => String(oid()));
    const playDuel = async (round: number, slot: number, third: boolean, votesA: number, votesB: number, how: 'close' | 'clock' = 'close') => {
        const m = (await AnimMatch.findOne({ challengeId: t._id, round, slot, third }))!;
        const { duel } = await tournament.openDuel(ctx, String(t._id), String(m._id));
        const dc = await AnimCandidate.find({ challengeId: duel!._id }).sort({ number: 1 });
        const ca = dc.find((c) => String(c.userId) === String(m.a!.userId))!;
        const cb = dc.find((c) => String(c.userId) === String(m.b!.userId))!;
        for (let i = 0; i < votesA; i++) await votes.castFreeVote({ userId: voters[i], challengeId: String(duel!._id), candidateId: String(ca._id) });
        for (let i = 0; i < votesB; i++) await votes.castFreeVote({ userId: voters[i], challengeId: String(duel!._id), candidateId: String(cb._id) });
        if (how === 'close') await tournament.closeDuelNow(ctx, String(t._id), String(m._id));
        else {
            await AnimChallenge.updateOne({ _id: duel!._id }, { $set: { 'schedule.votingClosesAt': new Date(Date.now() - 1000) } });
            await challenges.autoAdvance();
            await challenges.autoAdvance();
        }
        return { m: (await AnimMatch.findById(m._id))!, duel: (await AnimChallenge.findById(duel!._id))!, ca, cb };
    };

    const first = await AnimMatch.findOne({ challengeId: t._id, round: 1, slot: 1 });
    const opened = await tournament.openDuel(ctx, String(t._id), String(first!._id));
    const d1 = opened.duel!;
    check('opening a duel opens its vote, between the two', d1.status === ChallengeStatus.VOTING_OPEN && (await AnimCandidate.countDocuments({ challengeId: d1._id })) === 2 && String(d1.parentChallengeId) === String(t._id));
    check('no paid votes in duels: the duel is free-only', d1.voting.mode === VotingMode.FREE && d1.voting.noPaid === true && !(await AnimVotePackage.exists({ challengeId: d1._id })));
    const d1c = await AnimCandidate.find({ challengeId: d1._id });
    check('buying votes in that duel is refused', (await refusal(() => paid.startPurchase({ userId: voters[0], challengeId: String(d1._id), candidateId: String(d1c[0]._id), packageId: String(oid()), idempotencyKey: 'abcdefgh1' })))?.code === 'NO_PAID_VOTES');
    check('the duel lasts the chosen minutes', Math.abs(new Date(d1.schedule.votingClosesAt!).getTime() - Date.now() - 5 * 60_000) < 10_000);
    check('opening twice gives the same duel', String((await tournament.openDuel(ctx, String(t._id), String(first!._id))).duel!._id) === String(d1._id));
    const listed = await challenges.listChallenges(ctx);
    check('duels are not listed among the event’s challenges', listed.length === 3 && listed.every((c) => !c.duelMatchId));
    // play it
    const da = d1c.find((c) => String(c.userId) === String(first!.a!.userId))!;
    const db = d1c.find((c) => String(c.userId) === String(first!.b!.userId))!;
    for (let i = 0; i < 3; i++) await votes.castFreeVote({ userId: voters[i], challengeId: String(d1._id), candidateId: String(db._id) });
    await votes.castFreeVote({ userId: voters[3], challengeId: String(d1._id), candidateId: String(da._id) });
    const live = (await tournament.bracketView(t._id)).matches.find((m) => String(m._id) === String(first!._id))!;
    check('the bracket shows the live score', live.score?.aVotes === 1 && live.score?.bVotes === 3, JSON.stringify(live.score));
    await tournament.closeDuelNow(ctx, String(t._id), String(first!._id));
    const m1 = (await AnimMatch.findById(first!._id))!;
    check('closing the duel decides it at once (free votes: no wait)', m1.status === MatchStatus.DONE && String(m1.winnerCandidateId) === String(first!.b!.candidateId) && m1.score?.bVotes === 3);
    check('the duel’s result is frozen and published', Boolean((await AnimResult.findOne({ challengeId: d1._id }))?.publishedAt) && (await AnimChallenge.findById(d1._id))!.status === ChallengeStatus.COMPLETED);
    const semi = (await AnimMatch.findOne({ challengeId: t._id, round: 2, slot: 0 }))!;
    check('the winner joins the exempted player: the semi-final is ready', String(semi.b?.candidateId) === String(first!.b!.candidateId) && semi.status === MatchStatus.READY);
    check('both duelists are told', (await AnimOutbox.countDocuments({ kind: 'anim-duel-won' })) === 1 && (await AnimOutbox.countDocuments({ kind: 'anim-duel-lost' })) === 1);

    // the rest of the bracket; one duel closes on its own (clock)
    await playDuel(1, 3, false, 1, 2, 'clock');
    check('a duel closes on its own when its time is up', (await AnimMatch.findOne({ challengeId: t._id, round: 1, slot: 3 }))!.status === MatchStatus.DONE);
    await playDuel(2, 0, false, 4, 1);
    await playDuel(2, 1, false, 1, 3);
    const thirdM = (await AnimMatch.findOne({ challengeId: t._id, third: true }))!;
    const finalM = (await AnimMatch.findOne({ challengeId: t._id, round: 3, third: false }))!;
    check('after the semis: the final and the third-place match are ready', thirdM.status === MatchStatus.READY && finalM.status === MatchStatus.READY);
    check('the tournament waits for its last duels', (await AnimChallenge.findById(t._id))!.status === ChallengeStatus.ACTIVE);
    const { m: fin } = await playDuel(3, 0, false, 2, 5);
    await playDuel(3, 0, true, 3, 1);

    // ---------- the ranking ----------
    t = (await AnimChallenge.findById(t._id))!;
    check('after the last duel the tournament goes to results', t.status === ChallengeStatus.RESULTS_PENDING && Boolean(t.tournament?.finishedAt));
    const res = (await AnimResult.findOne({ challengeId: t._id }))!;
    const ranks = res.entries.map((e) => e.rank).join();
    check('ranks from the bracket: 1, 2, 3, 4, then 5 shared by the quarter-final losers', ranks === '1,2,3,4,5,5' && res.entries.filter((e) => e.rank === 5).every((e) => e.sharedRank), ranks);
    check('the winner is the final’s winner', String(res.entries[0].candidateId) === String(fin.winnerCandidateId));
    const totalVotes = res.entries.reduce((a, e) => a + e.totalVotes, 0);
    check('each candidate’s votes add up over their duels', totalVotes === 4 + 3 + 5 + 4 + 7 + 4, String(totalVotes));

    // rank prizes, shared rank split
    const trophy = await rewards.createReward(ctx, { name: 'Trophée', type: 'GIFT', quantity: 1 });
    const merci = await rewards.createReward(ctx, { name: 'Bon merci', type: 'VOUCHER', quantity: 2 });
    await AnimChallenge.updateOne({ _id: t._id }, { $set: { rankRewards: [{ rank: 1, rewardId: trophy._id }, { rank: 5, rewardId: merci._id }] } });
    await results.freezeResult(ctx, String(t._id));
    const won1 = await AnimRewardWinner.find({ rewardId: trophy._id });
    const won5 = await AnimRewardWinner.find({ rewardId: merci._id });
    check('freezing hands the rank prizes: the winner, and rank 5 shared', won1.length === 1 && String(won1[0].userId) === String(res.entries[0].userId) && won5.length === 2 && won5.every((w) => w.sharePct === 50));
    await results.publishResult(ctx, String(t._id));
    check('published: every candidate is told their rank', (await AnimOutbox.countDocuments({ kind: 'anim-result', 'data.challengeId': String(t._id) })) === 6);

    // ---------- a tournament with paid votes in the duels, cancelled ----------
    let p = await challenges.createChallenge(ctx, { ...base, name: 'Tournoi payant 2', tieRule: 'ORGANIZER_DECIDES', tournament: { paidVotesInDuels: true, thirdPlaceMatch: false, duelMinutes: 3 } });
    check('paid duels need a pack before programming', (await refusal(() => challenges.transition(ctx, p._id, ChallengeStatus.PROGRAMMED, { manual: true })))?.code === 'NO_PACKAGE');
    await packages.createPackage(ctx, String(p._id), { label: 'Pack 5', votes: 5, price: 500 });
    await challenges.transition(ctx, p._id, ChallengeStatus.PROGRAMMED, { manual: true });
    await challenges.transition(ctx, p._id, ChallengeStatus.REGISTRATION_OPEN, { manual: true });
    for (let i = 0; i < 3; i++) await candidates.register(String(oid()), String(p._id), { displayName: `P${i}` });
    await AnimChallenge.updateOne({ _id: p._id }, { $set: { 'schedule.registrationClosesAt': new Date(Date.now() - 60_000) } });
    await challenges.transition(ctx, p._id, ChallengeStatus.REGISTRATION_CLOSED, { manual: true });
    const pb = await tournament.drawBracket(ctx, String(p._id));
    check('3 candidates → a bracket of 4 with one exemption, no third-place match', pb.size === 4 && pb.matches.filter((m) => m.status === MatchStatus.BYE).length === 1 && !pb.matches.some((m) => m.third));
    const ready = pb.matches.find((m) => m.status === MatchStatus.READY)!;
    const { duel: pd } = await tournament.openDuel(ctx, String(p._id), String(ready._id), { minutes: 2 });
    p = (await AnimChallenge.findById(p._id))!;
    check('paid duels: same mode, the packs copied, the minutes asked', pd!.voting.mode === VotingMode.FREE_AND_PAID && !pd!.voting.noPaid
        && (await AnimVotePackage.countDocuments({ challengeId: pd!._id, status: 'ACTIVE' })) === 1 && pd!.tieRule === 'ORGANIZER_DECIDES'
        && Math.abs(new Date(pd!.schedule.votingClosesAt!).getTime() - Date.now() - 2 * 60_000) < 10_000);
    const pdc = await AnimCandidate.find({ challengeId: pd!._id });

    const pack = (await AnimVotePackage.findOne({ challengeId: pd!._id }))!;
    const buy = await paid.startPurchase({ userId: String(oid()), challengeId: String(pd!._id), candidateId: String(pdc[0]._id), packageId: String(pack._id), idempotencyKey: 'abcdefgh2' });
    check('votes can be bought in a paid duel', Boolean(buy.sessionId));
    await challenges.cancelChallenge(ctx, p._id, 'Salle indisponible');
    check('cancelling the tournament cancels its open duel', (await AnimChallenge.findById(pd!._id))!.status === ChallengeStatus.CANCELLED);

    // ---------- a duel nobody votes in, the organiser decides ----------
    let z = await challenges.createChallenge(ctx, { ...base, name: 'Tournoi à deux', tieRule: 'ORGANIZER_DECIDES', tournament: { paidVotesInDuels: false, thirdPlaceMatch: false, duelMinutes: 2 } });
    await challenges.transition(ctx, z._id, ChallengeStatus.PROGRAMMED, { manual: true });
    await challenges.transition(ctx, z._id, ChallengeStatus.REGISTRATION_OPEN, { manual: true });
    const [zu1, zu2] = [oid(), oid()];
    await candidates.register(String(zu1), String(z._id), { displayName: 'Zoé' });
    await candidates.register(String(zu2), String(z._id), { displayName: 'Yan' });
    await AnimChallenge.updateOne({ _id: z._id }, { $set: { 'schedule.registrationClosesAt': new Date(Date.now() - 60_000) } });
    await challenges.transition(ctx, z._id, ChallengeStatus.REGISTRATION_CLOSED, { manual: true });
    const zb = await tournament.drawBracket(ctx, String(z._id));
    check('2 candidates → the draw gives the final directly', zb.size === 2 && zb.matches.length === 1 && zb.matches[0].roundName === 'Finale');
    const { duel: zd } = await tournament.openDuel(ctx, String(z._id), String(zb.matches[0]._id));
    await tournament.closeDuelNow(ctx, String(z._id), String(zb.matches[0]._id));
    const zr = (await AnimResult.findOne({ challengeId: zd!._id }))!;
    check('0–0 with « l’organisateur départage »: the duel waits, nobody goes through by default', zr.status === 'AWAITING_TIE_DECISION' && (await AnimMatch.findById(zb.matches[0]._id))!.status === MatchStatus.LIVE);
    const zc = await AnimCandidate.find({ challengeId: zd!._id });
    const yan = zc.find((c) => String(c.userId) === String(zu2))!;
    const zoe = zc.find((c) => String(c.userId) === String(zu1))!;
    await results.resolveTie(ctx, String(zd!._id), { rank: 1, order: [String(yan._id), String(zoe._id)], note: 'Meilleure prestation sur scène.' });
    await results.freezeResult(ctx, String(zd!._id));
    z = (await AnimChallenge.findById(z._id))!;
    const zm = (await AnimMatch.findById(zb.matches[0]._id))!;
    const yanSide = [zm.a!, zm.b!].find((x) => String(x.userId) === String(zu2))!;
    check('the organiser’s decision decides the duel and ends the tournament', zm.status === MatchStatus.DONE && String(zm.winnerCandidateId) === String(yanSide.candidateId) && z.status === ChallengeStatus.RESULTS_PENDING);

    // ---------- the classic format is unchanged ----------
    const classic = await challenges.createChallenge(ctx, { ...base, name: 'Classique', format: 'LEADERBOARD', tieRule: 'EARLIEST_TO_REACH', schedule: { votingOpensAt: new Date(Date.now() + HOUR), votingClosesAt: new Date(Date.now() + 2 * HOUR) } });
    await challenges.transition(ctx, classic._id, ChallengeStatus.PROGRAMMED, { manual: true });
    await AnimChallenge.updateOne({ _id: classic._id }, { $set: { status: ChallengeStatus.ACTIVE } });
    check('a classic challenge cannot skip from ACTIVE to results', (await refusal(() => challenges.transition(ctx, classic._id, ChallengeStatus.RESULTS_PENDING)))?.code === 'BAD_TRANSITION');
    check('a classic challenge has no draw seed', !(await AnimChallenge.findById(classic._id))!.tournament?.seedCommitment);

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
    process.exit(failures ? 1 : 0);
})().catch(async (e) => { console.error(e); await mongoose.disconnect().catch(() => undefined); process.exit(1); });
