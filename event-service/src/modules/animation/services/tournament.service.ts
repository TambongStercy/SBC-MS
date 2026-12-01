import { randomBytes } from 'crypto';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/errors';
import logger from '../../../utils/logger';
import { AnimCandidate, AnimChallenge, AnimJuryAssignment, IAnimChallenge } from '../models/challenge.model';
import { AnimMatch, IAnimMatch, MatchSide } from '../models/tournament.model';
import { AnimVotePackage } from '../models/vote.model';
import { AnimResult, IAnimResult, ResultEntry } from '../models/reward.model';
import {
    AnimCtx, CandidateStatus, ChallengeFormat, ChallengeStatus, DUEL_TIE_RULES, MatchStatus, TeamRole, TieRule, VotingMode,
    allowsPaidVotes, statusIndex,
} from '../types';
import { Actor, audit } from '../lib/audit';
import { drawWinners, sha256 } from '../lib/rules';
import { markBoardDirty } from './board.service';
import { enqueue } from './outbox.service';

const log = logger.getLogger('AnimTournament');

/**
 * KNOCKOUT tournaments (Rufus, 2026-12-01: « 8e de finale »). The candidates of
 * the tournament challenge are drawn at random into a bracket; each match is a
 * duel, a child challenge between two candidates that runs on the normal vote
 * engine (free votes, paid votes if the organiser allows them in duels, jury,
 * fraud checks, live board). The organiser opens each duel on the day; it
 * closes on its own after `duelMinutes`, its result is frozen, and the winner
 * moves to the next round. The tournament's ranking comes from the bracket.
 *
 * The draw is commit–reveal: the seed's sha256 is stored when the challenge is
 * programmed (before anyone can sign up) and the seed is published at the draw,
 * so anyone can recompute the bracket (`drawWinners` over the candidates sorted
 * by number). The organiser cannot redraw.
 */

export const MAX_TOURNAMENT_CANDIDATES = 64;

export const nextPow2 = (n: number) => { let p = 1; while (p < n) p *= 2; return p; };
const roundsOf = (size: number) => Math.round(Math.log2(size));

/** « 8es de finale », « Quarts de finale »… (the round's matches count names it). */
export const roundName = (size: number, round: number, third = false) => {
    if (third) return 'Petite finale';
    const m = size >> round;
    if (m <= 1) return 'Finale';
    if (m === 2) return 'Demi-finales';
    if (m === 4) return 'Quarts de finale';
    return `${m}es de finale`;
};
const duelName = (size: number, round: number, slot: number, third: boolean) => {
    if (third) return 'Petite finale';
    const m = size >> round;
    if (m <= 1) return 'Finale';
    if (m === 2) return `Demi-finale ${slot + 1}`;
    if (m === 4) return `Quart de finale ${slot + 1}`;
    return `${m}e de finale ${slot + 1}`;
};

/** Bye slots spread over the bracket: even slots first, so two exempted players never meet in round 2. */
const byeSlots = (slots: number, byes: number) => [
    ...Array.from({ length: Math.ceil(slots / 2) }, (_, i) => i * 2),
    ...Array.from({ length: Math.floor(slots / 2) }, (_, i) => i * 2 + 1),
].slice(0, byes);

const sideOf = (c: { _id: Types.ObjectId; userId: Types.ObjectId; number: number; displayName: string; photoFileId?: string }): MatchSide => ({
    candidateId: c._id, userId: c.userId, number: c.number, displayName: c.displayName, photoFileId: c.photoFileId,
});

const isKnockout = (c: Pick<IAnimChallenge, 'format'>) => c.format === ChallengeFormat.KNOCKOUT;

// ---------- seed commitment ----------

/** At PROGRAMMED: the draw's seed is fixed before anyone can sign up. Idempotent. */
export const commitSeed = async (challengeId: Types.ObjectId | string) => {
    const seed = randomBytes(32).toString('hex');
    await AnimChallenge.updateOne(
        { _id: challengeId, format: ChallengeFormat.KNOCKOUT, 'tournament.seedCommitment': { $exists: false } },
        { $set: { 'tournament.seed': seed, 'tournament.seedCommitment': sha256(seed), 'tournament.committedAt': new Date() } },
    );
};

// ---------- the draw ----------

export const drawBracket = async (ctx: AnimCtx, challengeId: string) => {
    const c = await AnimChallenge.findOne({ _id: challengeId, eventId: ctx.eventId });
    if (!c) throw new AppError('Défi introuvable.', 404);
    if (!isKnockout(c)) throw new AppError('Ce défi n’est pas un tournoi.', 409, true, 'NOT_A_TOURNAMENT');
    if (c.tournament?.drawnAt) return bracketView(c._id, { manage: true });
    if (![ChallengeStatus.REGISTRATION_CLOSED, ChallengeStatus.ACTIVE].includes(c.status)) {
        throw new AppError('Le tableau se tire une fois les inscriptions closes.', 409, true, 'DRAW_TOO_EARLY');
    }
    if (!c.tournament?.seed || !c.tournament.seedCommitment) throw new AppError('Graine du tirage absente : reprogrammez le défi.', 409, true, 'NO_SEED');
    if (c.tournament.paidVotesInDuels && allowsPaidVotes(c.voting.mode) && !(await AnimVotePackage.exists({ challengeId: c._id, status: 'ACTIVE' }))) {
        throw new AppError('Ajoutez au moins un pack de votes avant de tirer le tableau (les duels les reprennent).', 409, true, 'NO_PACKAGE');
    }
    const cands = await AnimCandidate.find({ challengeId: c._id, status: CandidateStatus.APPROVED }).sort({ number: 1 }).lean();
    if (cands.length < 2) throw new AppError('Il faut au moins 2 candidats validés pour tirer le tableau.', 409, true, 'NOT_ENOUGH_CANDIDATES');
    if (cands.length > MAX_TOURNAMENT_CANDIDATES) throw new AppError(`Un tournoi accueille au plus ${MAX_TOURNAMENT_CANDIDATES} candidats.`, 409, true, 'TOO_MANY_CANDIDATES');

    const entrants = cands.map((x) => String(x._id));
    const order = drawWinners(entrants, entrants.length, c.tournament.seed);
    const size = nextPow2(cands.length);
    const claimed = await AnimChallenge.findOneAndUpdate(
        { _id: c._id, 'tournament.drawnAt': { $exists: false } },
        { $set: {
            'tournament.drawnAt': new Date(), 'tournament.size': size,
            'tournament.entrants': entrants.map((id) => new Types.ObjectId(id)),
            'tournament.order': order.map((id) => new Types.ObjectId(id)),
        } },
        { new: true },
    );
    if (!claimed) return bracketView(c._id, { manage: true }); // drawn by a concurrent click

    const byId = new Map(cands.map((x) => [String(x._id), x]));
    const rounds = roundsOf(size);
    const slots = size / 2;
    const byes = new Set(byeSlots(slots, size - cands.length));
    const base = { organizerId: c.organizerId, eventId: c.eventId, challengeId: c._id };
    const docs: Partial<IAnimMatch>[] = [];
    let p = 0;
    for (let slot = 0; slot < slots; slot++) {
        const a = sideOf(byId.get(order[p++])!);
        const b = byes.has(slot) ? undefined : sideOf(byId.get(order[p++])!);
        docs.push({ ...base, round: 1, slot, third: false, a, b, status: b ? MatchStatus.READY : MatchStatus.BYE });
    }
    for (let round = 2; round <= rounds; round++) {
        for (let slot = 0; slot < size >> round; slot++) docs.push({ ...base, round, slot, third: false, status: MatchStatus.WAITING });
    }
    if (c.tournament.thirdPlaceMatch && size >= 4) docs.push({ ...base, round: rounds, slot: 0, third: true, status: MatchStatus.WAITING });
    await AnimMatch.insertMany(docs);

    // Exempted players go straight to round 2.
    for (const m of await AnimMatch.find({ challengeId: c._id, status: MatchStatus.BYE })) {
        await decideMatch(claimed, m, m.a!, undefined, undefined);
    }
    if (claimed.status === ChallengeStatus.REGISTRATION_CLOSED) {
        const { transition } = await import('./challenge.service');
        await transition(ctx, c._id, ChallengeStatus.ACTIVE, { reason: 'tableau tiré' });
    }
    await audit({
        actor: ctx, action: 'tournament.draw', targetType: 'challenge', targetId: c._id, challengeId: c._id,
        after: { size, candidates: cands.length, byes: byes.size, seedCommitment: c.tournament.seedCommitment, order: order.map((id) => byId.get(id)!.number) },
    });

    // Tell each candidate their first duel.
    const first = await AnimMatch.find({ challengeId: c._id, round: 1 }).lean();
    await Promise.all(first.flatMap((m) => [m.a, m.b].filter(Boolean).map((s) => {
        const other = m.a && String(m.a.candidateId) === String(s!.candidateId) ? m.b : m.a;
        return enqueue({
            dedupeKey: `anim-tournament-drawn:${c._id}:${s!.userId}`, kind: 'anim-tournament-drawn', userId: s!.userId, eventId: c.eventId,
            subject: `🎲 Tableau tiré — ${c.name}`,
            body: other
                ? `${roundName(size, 1)} : vous affrontez ${other.displayName}. Préparez vos soutiens !`
                : `Vous êtes qualifié(e) d’office pour le tour suivant (exempt).`,
            data: { challengeId: String(c._id), challengeName: c.name },
        });
    })));
    await markBoardDirty(c._id);
    return bracketView(c._id, { manage: true });
};

// ---------- moving the bracket forward ----------

const placeIn = async (challengeId: Types.ObjectId, target: { round: number; slot: number; third: boolean }, pos: 'a' | 'b', side: MatchSide) => {
    const m = await AnimMatch.findOneAndUpdate({ challengeId, ...target }, { $set: { [pos]: side } }, { new: true });
    if (m?.a && m.b && m.status === MatchStatus.WAITING) {
        await AnimMatch.updateOne({ _id: m._id, status: MatchStatus.WAITING }, { $set: { status: MatchStatus.READY } });
    }
};

/** Records a match's winner (once) and moves the bracket on; ends the tournament after the last match. */
const decideMatch = async (
    parent: IAnimChallenge, match: IAnimMatch, winner: MatchSide, loser: MatchSide | undefined,
    score: IAnimMatch['score'] | undefined,
) => {
    const done = await AnimMatch.findOneAndUpdate(
        { _id: match._id, winnerCandidateId: { $exists: false } },
        { $set: {
            winnerCandidateId: winner.candidateId, loserCandidateId: loser?.candidateId, score, decidedAt: new Date(),
            ...(match.status === MatchStatus.BYE ? {} : { status: MatchStatus.DONE }),
        } },
        { new: true },
    );
    if (!done) return; // already decided
    const size = parent.tournament!.size!;
    const rounds = roundsOf(size);
    if (!done.third && done.round < rounds) {
        await placeIn(parent._id, { round: done.round + 1, slot: Math.floor(done.slot / 2), third: false }, done.slot % 2 === 0 ? 'a' : 'b', winner);
    }
    if (!done.third && done.round === rounds - 1 && loser && parent.tournament!.thirdPlaceMatch && size >= 4) {
        await placeIn(parent._id, { round: rounds, slot: 0, third: true }, done.slot % 2 === 0 ? 'a' : 'b', loser);
    }
    await markBoardDirty(parent._id);
    await finishIfDone(parent._id);
};

/** Final decided (and the third-place match, when there is one) → the tournament's result is computed. */
const finishIfDone = async (parentId: Types.ObjectId) => {
    const open = await AnimMatch.exists({ challengeId: parentId, status: { $in: [MatchStatus.WAITING, MatchStatus.READY, MatchStatus.LIVE] } });
    if (open) return;
    const parent = await AnimChallenge.findOneAndUpdate(
        { _id: parentId, 'tournament.finishedAt': { $exists: false }, status: ChallengeStatus.ACTIVE },
        { $set: { 'tournament.finishedAt': new Date() } },
        { new: true },
    );
    if (!parent) return;
    const { transition } = await import('./challenge.service');
    await transition({ actorUserId: '', role: TeamRole.SYSTEM, organizerId: String(parent.organizerId), eventId: String(parent.eventId) }, parent._id, ChallengeStatus.RESULTS_PENDING, { reason: 'tournoi terminé' });
};

// ---------- duels ----------

const duelActor = (c: IAnimChallenge): Actor => ({ actorUserId: '', role: TeamRole.SYSTEM, organizerId: String(c.organizerId), eventId: String(c.eventId) });

/** « Ouvrir le duel »: creates the duel challenge and opens its vote for `minutes`. */
export const openDuel = async (ctx: AnimCtx, challengeId: string, matchId: string, body: { minutes?: number } = {}) => {
    const parent = await AnimChallenge.findOne({ _id: challengeId, eventId: ctx.eventId });
    if (!parent || !isKnockout(parent)) throw new AppError('Tournoi introuvable.', 404);
    if (parent.status !== ChallengeStatus.ACTIVE) throw new AppError('Le tournoi n’est pas en cours.', 409, true, 'NOT_ACTIVE');
    if (!Types.ObjectId.isValid(matchId)) throw new AppError('Duel introuvable.', 404);
    const match = await AnimMatch.findOne({ _id: matchId, challengeId: parent._id });
    if (!match) throw new AppError('Duel introuvable.', 404);
    if (match.status === MatchStatus.LIVE && match.duelChallengeId) return { match, duel: await AnimChallenge.findById(match.duelChallengeId) };
    if (match.status !== MatchStatus.READY) throw new AppError('Ce duel attend encore ses deux candidats.', 409, true, 'MATCH_NOT_READY');
    const minutes = Math.max(1, Math.min(240, Math.round(Number(body.minutes ?? parent.tournament?.duelMinutes ?? 5)) || 5));
    const claimed = await AnimMatch.findOneAndUpdate({ _id: match._id, status: MatchStatus.READY }, { $set: { status: MatchStatus.LIVE, openedAt: new Date() } }, { new: true });
    if (!claimed) throw new AppError('Ce duel vient d’être ouvert. Rechargez.', 409, true, 'CONCURRENT_CHANGE');

    const size = parent.tournament!.size!;
    const paid = Boolean(parent.tournament?.paidVotesInDuels) && allowsPaidVotes(parent.voting.mode);
    let mode = parent.voting.mode;
    if (!paid && mode === VotingMode.FREE_AND_PAID) mode = VotingMode.FREE;
    const { createChallenge, transition } = await import('./challenge.service');
    const { addCandidateByOrganizer } = await import('./candidate.service');
    let duelId: Types.ObjectId | undefined;
    try {
        const now = Date.now();
        const pv = (parent.voting as any).toObject ? (parent.voting as any).toObject() : parent.voting;
        const duel = await createChallenge(ctx, {
            name: `${parent.name} — ${duelName(size, match.round, match.slot, match.third)}`,
            description: `${claimed.a!.displayName} contre ${claimed.b!.displayName}.`,
            rulesText: parent.rulesText,
            imageFileId: parent.imageFileId,
            schedule: { votingOpensAt: new Date(now - 1000), votingClosesAt: new Date(now + minutes * 60_000), settlementGraceMin: paid ? 2 : 0 },
            participation: { mode: parent.participation.mode, ticketTypeIds: parent.participation.ticketTypeIds, requiresApproval: false, maxCandidates: 2, photoRequired: false },
            voting: { ...pv, mode },
            scoring: (parent.scoring as any).toObject ? (parent.scoring as any).toObject() : parent.scoring,
            tieRule: DUEL_TIE_RULES.includes(parent.tieRule) ? parent.tieRule : TieRule.EARLIEST_TO_REACH,
        });
        duelId = duel._id;
        await AnimChallenge.updateOne({ _id: duel._id }, { $set: { parentChallengeId: parent._id, duelMatchId: match._id, 'voting.mode': mode, 'voting.noPaid': !paid } });
        if (paid) {
            const packs = await AnimVotePackage.find({ challengeId: parent._id, status: 'ACTIVE' }).lean();
            await AnimVotePackage.insertMany(packs.map(({ _id, createdAt, updatedAt, ...p }: any) => ({ ...p, challengeId: duel._id })));
        }
        const jurors = await AnimJuryAssignment.find({ challengeId: parent._id, status: 'ACTIVE' }).lean();
        if (jurors.length) {
            await AnimJuryAssignment.insertMany(jurors.map((j) => ({ organizerId: j.organizerId, eventId: j.eventId, challengeId: duel._id, userId: j.userId, status: 'ACTIVE', invitedBy: j.invitedBy })));
        }
        const profiles = await AnimCandidate.find({ _id: { $in: [claimed.a!.candidateId, claimed.b!.candidateId] } }).lean();
        for (const side of [claimed.a!, claimed.b!]) {
            const pc = profiles.find((x) => String(x._id) === String(side.candidateId));
            await addCandidateByOrganizer(ctx, String(duel._id), {
                userId: String(side.userId), displayName: side.displayName, photoFileId: pc?.photoFileId ?? side.photoFileId,
                description: pc?.description, category: pc?.category,
            });
        }
        await transition(ctx, duel._id, ChallengeStatus.PROGRAMMED, { reason: 'duel ouvert' });
        await transition(ctx, duel._id, ChallengeStatus.ACTIVE, { reason: 'duel ouvert', manual: true });
        await transition(ctx, duel._id, ChallengeStatus.VOTING_OPEN, { reason: 'duel ouvert', manual: true });
        await AnimMatch.updateOne({ _id: match._id }, { $set: { duelChallengeId: duel._id } });
    } catch (err) {
        // Back to READY; a duel left half-made is cancelled (nothing was voted).
        await AnimMatch.updateOne({ _id: match._id }, { $set: { status: MatchStatus.READY }, $unset: { openedAt: '', duelChallengeId: '' } });
        if (duelId) {
            await AnimChallenge.updateOne({ _id: duelId, status: { $in: [ChallengeStatus.DRAFT, ChallengeStatus.PROGRAMMED, ChallengeStatus.ACTIVE] } },
                { $set: { status: ChallengeStatus.CANCELLED, cancellation: { reason: 'ouverture du duel interrompue', at: new Date(), refundedTransactions: 0 } } });
        }
        throw err;
    }
    await audit({ actor: ctx, action: 'tournament.duel_open', targetType: 'challenge', targetId: duelId!, challengeId: parent._id, after: { round: match.round, slot: match.slot, third: match.third, minutes } });
    await markBoardDirty(parent._id);
    return { match: await AnimMatch.findById(match._id), duel: await AnimChallenge.findById(duelId) };
};

/** « Clôturer maintenant »: ends a duel's vote before its time is up. */
export const closeDuelNow = async (ctx: AnimCtx, challengeId: string, matchId: string) => {
    if (!Types.ObjectId.isValid(matchId)) throw new AppError('Duel introuvable.', 404);
    const match = await AnimMatch.findOne({ _id: matchId, challengeId, eventId: ctx.eventId });
    if (!match?.duelChallengeId) throw new AppError('Ce duel n’est pas ouvert.', 409, true, 'MATCH_NOT_LIVE');
    const moved = await AnimChallenge.findOneAndUpdate(
        { _id: match.duelChallengeId, status: ChallengeStatus.VOTING_OPEN },
        { $set: { 'schedule.votingClosesAt': new Date() } },
        { new: true },
    );
    if (!moved) throw new AppError('Les votes de ce duel sont déjà clos.', 409, true, 'VOTING_CLOSED');
    const { transition } = await import('./challenge.service');
    await transition(ctx, moved._id, ChallengeStatus.VOTING_CLOSED, { reason: 'clôturé par l’organisateur', manual: true });
    // Free votes only: nothing can still be paying, decide at once.
    if (!moved.schedule.settlementGraceMin) await transition(ctx, moved._id, ChallengeStatus.RESULTS_PENDING, { reason: 'duel clôturé' });
    await audit({ actor: ctx, action: 'tournament.duel_close', targetType: 'challenge', targetId: moved._id, challengeId: match.challengeId });
    return AnimMatch.findById(match._id);
};

/** A duel's result was computed: freeze it at once (the winner moves on). Ties to decide or fraud flags wait for the organiser. */
export const onDuelComputed = async (duel: IAnimChallenge) => {
    try {
        const { freezeResult } = await import('./result.service');
        await freezeResult(duelActor(duel), String(duel._id));
    } catch (err) {
        log.info(`duel ${duel._id} not frozen automatically: ${(err as Error).message}`);
    }
};

/** A duel's result is frozen: record the winner, publish the duel's result, tell both duelists. */
export const onDuelFrozen = async (duel: IAnimChallenge, frozen: Pick<IAnimResult, 'entries'>) => {
    const match = await AnimMatch.findById(duel.duelMatchId);
    const parent = await AnimChallenge.findById(duel.parentChallengeId);
    if (!match || !parent || !match.a || !match.b) return;
    const entries = [...frozen.entries].sort((x, y) => x.rank - y.rank);
    const entryOf = (s: MatchSide) => entries.find((e) => String(e.userId) === String(s.userId));
    const ea = entryOf(match.a);
    const eb = entryOf(match.b);
    const top = entries[0];
    if (!top) { log.warn(`duel ${duel._id} frozen without candidates`); return; }
    const aWins = String(top.userId) === String(match.a.userId);
    const winner = aWins ? match.a : match.b;
    const loser = aWins ? match.b : match.a;
    await decideMatch(parent, match, winner, loser, { a: ea?.score ?? 0, b: eb?.score ?? 0, aVotes: ea?.totalVotes ?? 0, bVotes: eb?.totalVotes ?? 0 });
    await AnimResult.updateOne({ challengeId: duel._id, publishedAt: { $exists: false } }, { $set: { publishedAt: new Date() } });

    const size = parent.tournament!.size!;
    const rounds = roundsOf(size);
    const isFinal = !match.third && match.round === rounds;
    const next = !match.third && match.round < rounds ? roundName(size, match.round + 1) : null;
    const here = roundName(size, match.round, match.third);
    const msg = (s: MatchSide, won: boolean) => {
        if (isFinal) return won ? `Vous remportez la finale de « ${parent.name} » !` : `Vous êtes finaliste de « ${parent.name} ». Bravo !`;
        if (match.third) return won ? `Vous gagnez la petite finale : 3e place de « ${parent.name} » !` : `Vous terminez 4e de « ${parent.name} ».`;
        return won ? `Qualifié(e) ! Prochain tour : ${next}.` : `Vous êtes éliminé(e) en ${here.toLowerCase()}. Merci d’avoir participé !`;
    };
    await Promise.all([[winner, true], [loser, false]].map(([s, won]) => enqueue({
        dedupeKey: `anim-duel:${duel._id}:${(s as MatchSide).userId}`, kind: won ? 'anim-duel-won' : 'anim-duel-lost',
        userId: (s as MatchSide).userId, eventId: parent.eventId,
        subject: `${won ? '🏆' : '🎤'} ${duel.name}`, body: msg(s as MatchSide, won as boolean),
        data: { challengeId: String(parent._id), challengeName: parent.name },
    })));
};

// ---------- the tournament's ranking ----------

/** Ranks from the bracket: 1 winner, 2 finalist, 3–4 (or 3 shared), then the round each lost in. */
export const bracketEntries = async (parent: IAnimChallenge): Promise<ResultEntry[]> => {
    const size = parent.tournament?.size ?? 0;
    const rounds = roundsOf(size || 1);
    const matches = await AnimMatch.find({ challengeId: parent._id }).lean();
    const cands = await AnimCandidate.find({ _id: { $in: parent.tournament?.entrants ?? [] } }).lean();
    const duelIds = matches.map((m) => m.duelChallengeId).filter(Boolean);
    const duelResults = await AnimResult.find({ challengeId: { $in: duelIds } }).select('entries').lean();
    const totals = new Map<string, { f: number; p: number; t: number }>();
    for (const r of duelResults) for (const e of r.entries) {
        const k = String(e.userId);
        const cur = totals.get(k) ?? { f: 0, p: 0, t: 0 };
        totals.set(k, { f: cur.f + e.freeVotes, p: cur.p + e.paidVotes, t: cur.t + e.totalVotes });
    }
    const rank = new Map<string, number>();
    const third = matches.find((m) => m.third);
    for (const m of matches) {
        if (!m.loserCandidateId || m.third) continue;
        rank.set(String(m.loserCandidateId), (size >> m.round) + 1);
    }
    const final = matches.find((m) => !m.third && m.round === rounds);
    if (final?.winnerCandidateId) rank.set(String(final.winnerCandidateId), 1);
    if (third?.winnerCandidateId) rank.set(String(third.winnerCandidateId), 3);
    if (third?.loserCandidateId) rank.set(String(third.loserCandidateId), 4);
    const entries = cands.filter((c) => rank.has(String(c._id))).map((c) => {
        const t = totals.get(String(c.userId)) ?? { f: 0, p: 0, t: 0 };
        return {
            candidateId: c._id, number: c.number, displayName: c.displayName, userId: c.userId,
            freeVotes: t.f, paidVotes: t.p, totalVotes: t.t, juryScore: 0, score: t.t,
            rank: rank.get(String(c._id))!, sharedRank: false,
        };
    }).sort((x, y) => x.rank - y.rank || x.number - y.number);
    return entries.map((e) => ({ ...e, sharedRank: entries.filter((x) => x.rank === e.rank).length > 1 }));
};

// ---------- reading the bracket ----------

const publicSide = (s?: MatchSide) => (s ? { candidateId: s.candidateId, number: s.number, displayName: s.displayName, photoFileId: s.photoFileId } : null);

export const bracketView = async (challengeId: Types.ObjectId | string, opts: { manage?: boolean } = {}) => {
    const c = await AnimChallenge.findById(challengeId).lean();
    if (!c || c.format !== ChallengeFormat.KNOCKOUT) throw new AppError('Tournoi introuvable.', 404);
    const t = c.tournament ?? ({} as NonNullable<IAnimChallenge['tournament']>);
    const matches = await AnimMatch.find({ challengeId: c._id }).sort({ round: 1, third: 1, slot: 1 }).lean();
    const duels = await AnimChallenge.find({ _id: { $in: matches.map((m) => m.duelChallengeId).filter(Boolean) } })
        .select('slug status schedule.votingClosesAt voting.showVoteCounts').lean();
    const live = duels.filter((d) => d.status === ChallengeStatus.VOTING_OPEN || d.status === ChallengeStatus.VOTING_CLOSED || d.status === ChallengeStatus.RESULTS_PENDING);
    const liveCands = await AnimCandidate.find({ challengeId: { $in: live.map((d) => d._id) } }).select('challengeId userId totalVotes').lean();
    const size = t.size ?? 0;
    const showCounts = c.voting.showVoteCounts || opts.manage;
    const view = matches.map((m) => {
        const d = duels.find((x) => String(x._id) === String(m.duelChallengeId));
        const liveVotes = (s?: MatchSide) => liveCands.find((x) => String(x.challengeId) === String(d?._id) && String(x.userId) === String(s?.userId))?.totalVotes ?? 0;
        return {
            _id: m._id, round: m.round, slot: m.slot, third: m.third, roundName: size ? roundName(size, m.round, m.third) : '',
            a: opts.manage ? m.a ?? null : publicSide(m.a), b: opts.manage ? m.b ?? null : publicSide(m.b),
            status: m.status, winnerCandidateId: m.winnerCandidateId ?? null,
            duel: d ? { _id: d._id, slug: d.slug, status: d.status, votingClosesAt: d.schedule?.votingClosesAt ?? null } : null,
            score: m.status === MatchStatus.DONE ? (showCounts ? m.score : null)
                : d && showCounts && statusIndex(d.status) >= statusIndex(ChallengeStatus.VOTING_OPEN) ? { aVotes: liveVotes(m.a), bVotes: liveVotes(m.b) } : null,
        };
    });
    const cands = t.entrants?.length ? await AnimCandidate.find({ _id: { $in: t.entrants } }).select('number').lean() : [];
    const numberOf = (id: Types.ObjectId) => cands.find((x) => String(x._id) === String(id))?.number;
    return {
        challengeId: c._id, status: c.status, size: size || null, rounds: size ? roundsOf(size) : 0,
        options: { paidVotesInDuels: Boolean(t.paidVotesInDuels), thirdPlaceMatch: Boolean(t.thirdPlaceMatch), duelMinutes: t.duelMinutes ?? 5 },
        draw: {
            seedCommitment: t.seedCommitment ?? null, committedAt: t.committedAt ?? null,
            drawnAt: t.drawnAt ?? null, seed: t.drawnAt ? t.seed ?? null : null,
            entrants: (t.entrants ?? []).map((id) => ({ candidateId: id, number: numberOf(id) })),
            order: (t.order ?? []).map((id) => ({ candidateId: id, number: numberOf(id) })),
            method: 'Candidats triés par numéro ; ordre = mélange de Fisher–Yates dont chaque tirage est HMAC-SHA256(graine, compteur) (rejet des valeurs hors plage). Positions prises dans cet ordre, une case sur deux pour les exemptés.',
        },
        finishedAt: t.finishedAt ?? null,
        matches: view,
    };
};

/** A tournament cancelled → its open duels are cancelled too (their paid votes refunded). */
export const cancelDuels = async (actor: Actor, parentId: Types.ObjectId, reason: string) => {
    const duels = await AnimChallenge.find({ parentChallengeId: parentId, duelMatchId: { $exists: true }, status: { $nin: [ChallengeStatus.COMPLETED, ChallengeStatus.CANCELLED] } }).select('_id').lean();
    const { cancelChallenge } = await import('./challenge.service');
    for (const d of duels) {
        try { await cancelChallenge(actor, d._id, reason); } catch (err) { log.warn(`cancel duel ${d._id}: ${(err as Error).message}`); }
    }
};

/** After the draw no candidate can join a tournament (the bracket is set). */
export const assertBracketOpen = (c: Pick<IAnimChallenge, 'format' | 'tournament'>) => {
    if (c.format === ChallengeFormat.KNOCKOUT && c.tournament?.drawnAt) {
        throw new AppError('Le tableau du tournoi est déjà tiré : plus aucune inscription.', 409, true, 'BRACKET_DRAWN');
    }
};
