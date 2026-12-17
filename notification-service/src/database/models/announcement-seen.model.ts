import mongoose, { Document, Schema, Types } from 'mongoose';

/** A member closed (or opened) an announcement's popup: it does not come back, on any device. */
export interface IAnnouncementSeen extends Document {
    userId: Types.ObjectId;
    announcementId: Types.ObjectId;
    /** They tapped the button rather than closing. */
    opened: boolean;
    createdAt: Date;
}

const AnnouncementSeenSchema = new Schema<IAnnouncementSeen>(
    {
        userId: { type: Schema.Types.ObjectId, required: true },
        announcementId: { type: Schema.Types.ObjectId, required: true },
        opened: { type: Boolean, default: false },
    },
    { timestamps: { createdAt: true, updatedAt: false } },
);
AnnouncementSeenSchema.index({ userId: 1, announcementId: 1 }, { unique: true });
// Kept for a year, so a popup shown again long after does not return to those who closed it.
AnnouncementSeenSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 });

export default mongoose.model<IAnnouncementSeen>('AnnouncementSeen', AnnouncementSeenSchema);
