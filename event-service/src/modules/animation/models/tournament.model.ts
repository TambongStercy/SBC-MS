import mongoose, { Document, Schema, Types } from 'mongoose';
import { MatchStatus } from '../types';

/** A duelist in a bracket slot: the tournament's candidate, copied for display. */
export interface MatchSide {
    candidateId: Types.ObjectId;
    userId: Types.ObjectId;
    number: number;
    displayName: string;
    photoFileId?: string;
}

/**
 * One match of a KNOCKOUT tournament (Rufus: « 8e de finale »). Round 1 is the
 * first round; the final is round `rounds`. The third-place match is the final
 * round's `third` match. A duel is a child challenge (`duelChallengeId`), so it
 * uses the whole vote engine: free and paid votes, jury, fraud checks, live board.
 */
export interface IAnimMatch extends Document {
    _id: Types.ObjectId;
    organizerId: Types.ObjectId;
    eventId: Types.ObjectId;
    challengeId: Types.ObjectId;
    round: number;
    slot: number;
    third: boolean;
    a?: MatchSide;
    b?: MatchSide;
    status: MatchStatus;
    duelChallengeId?: Types.ObjectId;
    openedAt?: Date;
    winnerCandidateId?: Types.ObjectId;
    loserCandidateId?: Types.ObjectId;
    score?: { a: number; b: number; aVotes: number; bVotes: number };
    decidedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const SideSchema = new Schema<MatchSide>({
    candidateId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    number: Number,
    displayName: String,
    photoFileId: String,
}, { _id: false });

const MatchSchema = new Schema<IAnimMatch>({
    organizerId: { type: Schema.Types.ObjectId, required: true },
    eventId: { type: Schema.Types.ObjectId, required: true },
    challengeId: { type: Schema.Types.ObjectId, required: true },
    round: { type: Number, required: true, min: 1 },
    slot: { type: Number, required: true, min: 0 },
    third: { type: Boolean, default: false },
    a: SideSchema,
    b: SideSchema,
    status: { type: String, enum: Object.values(MatchStatus), default: MatchStatus.WAITING },
    duelChallengeId: { type: Schema.Types.ObjectId },
    openedAt: Date,
    winnerCandidateId: Schema.Types.ObjectId,
    loserCandidateId: Schema.Types.ObjectId,
    score: { a: Number, b: Number, aVotes: Number, bVotes: Number },
    decidedAt: Date,
}, { timestamps: true, collection: 'anim_matches' });
MatchSchema.index({ challengeId: 1, round: 1, slot: 1, third: 1 }, { unique: true });
MatchSchema.index({ duelChallengeId: 1 }, { sparse: true });
export const AnimMatch = mongoose.model<IAnimMatch>('AnimMatch', MatchSchema);
