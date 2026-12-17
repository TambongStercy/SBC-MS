import mongoose from 'mongoose';
import PushAnnouncementModel, { AnnouncementFilter } from '../database/models/push-announcement.model';
import AnnouncementSeenModel from '../database/models/announcement-seen.model';
import { userServiceClient } from './clients/user.service.client';
import { defaultCta } from './push-categories';

/**
 * The announcement popup inside the member app.
 *
 * A push only reaches members who turned notifications on (about 8,000 phones
 * in December 2026). The popup reaches every member the announcement is for,
 * the next time they open the app, until `popupUntil` — once each.
 */
export const POPUP_DAYS_DEFAULT = 7;
export const POPUP_DAYS_MAX = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AnnouncementPopup = { id: string; title: string; body: string; url?: string; cta: string };

/** How long the popup shows, from the request: whole days, 1 to 14, 7 when not given. */
export function popupEnd(days: unknown, now: Date = new Date()): Date {
    const n = typeof days === 'number' && Number.isInteger(days) ? Math.min(Math.max(days, 1), POPUP_DAYS_MAX) : POPUP_DAYS_DEFAULT;
    return new Date(now.getTime() + n * DAY_MS);
}

type Active = { _id: mongoose.Types.ObjectId; title: string; body: string; url?: string; filter?: AnnouncementFilter; popupUntil: Date };

// Every member's app asks on opening; the list itself rarely changes.
const CACHE_MS = 30_000;
let cache: { at: number; list: Active[] } | null = null;
/** After an announcement is made, stopped or shown again. */
export const forgetActivePopups = () => { cache = null; };

async function activePopups(now: Date): Promise<Active[]> {
    if (!cache || now.getTime() - cache.at > CACHE_MS || now.getTime() < cache.at) {
        const list = await PushAnnouncementModel.find({ popupUntil: { $gt: now } })
            .sort({ createdAt: -1 }).limit(10).select('title body url filter popupUntil').lean();
        cache = { at: now.getTime(), list: list as unknown as Active[] };
    }
    return cache.list.filter(a => a.popupUntil > now);
}

/** The newest announcement this member has not closed yet and is meant for; null when there is none. */
export async function popupFor(userId: string, now: Date = new Date()): Promise<AnnouncementPopup | null> {
    const active = await activePopups(now);
    if (active.length === 0) return null;
    const seen = new Set((await AnnouncementSeenModel.find({
        userId: new mongoose.Types.ObjectId(userId), announcementId: { $in: active.map(a => a._id) },
    }).select('announcementId').lean()).map(s => String(s.announcementId)));
    for (const a of active) {
        if (seen.has(String(a._id))) continue;
        if (a.filter && Object.keys(a.filter).length) {
            // Null = user-service cannot say: not shown now, asked again next time.
            const matched = await userServiceClient.filterForAnnouncement([userId], a.filter);
            if (!matched?.includes(userId)) continue;
        }
        return { id: String(a._id), title: a.title, body: a.body, ...(a.url ? { url: a.url } : {}), cta: defaultCta('announcements') };
    }
    return null;
}

/** The member closed or opened the popup. Counted once per member; unknown ids are ignored. */
export async function markPopupSeen(userId: string, announcementId: string, opened: boolean): Promise<void> {
    const _id = new mongoose.Types.ObjectId(announcementId);
    if (!(await PushAnnouncementModel.exists({ _id, popupUntil: { $exists: true } }))) return;
    try {
        const r = await AnnouncementSeenModel.updateOne(
            { userId: new mongoose.Types.ObjectId(userId), announcementId: _id },
            { $setOnInsert: { opened } },
            { upsert: true },
        );
        if (r.upsertedCount === 1) {
            await PushAnnouncementModel.updateOne({ _id }, { $inc: { popupSeen: 1, ...(opened ? { popupOpened: 1 } : {}) } });
        }
    } catch (err: any) {
        if (err?.code !== 11000) throw err; // two taps at once: the first one counted
    }
}
