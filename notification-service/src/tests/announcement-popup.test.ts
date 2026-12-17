/**
 * The popup an admin announcement opens in the member app: who sees it, for
 * how long, and once only.
 *
 * Needs MongoDB at TEST_MONGODB_URI (default mongodb://127.0.0.1:27017).
 */
jest.mock('web-push', () => ({ __esModule: true, default: { setVapidDetails: jest.fn(), sendNotification: jest.fn().mockResolvedValue({}) } }));
const filterForAnnouncement = jest.fn();
jest.mock('../services/clients/user.service.client', () => ({
    userServiceClient: { filterForAnnouncement: (...a: unknown[]) => filterForAnnouncement(...a) },
}));

import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../config';
import popupRoutes from '../api/routes/announcement-popup.routes';
import pushRoutes from '../api/routes/push.routes';
import PushAnnouncementModel from '../database/models/push-announcement.model';
import AnnouncementSeenModel from '../database/models/announcement-seen.model';
import { forgetActivePopups, popupFor } from '../services/announcement-popup.service';

const MONGO = (process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017') + '/sbc_notifications_popup_test';
const DAY = 24 * 60 * 60 * 1000;
const id = () => new mongoose.Types.ObjectId().toString();
const tokenFor = (userId: string, role = 'user') => jwt.sign({ userId, id: userId, email: 'u@x.com', role }, config.jwt.secret, { expiresIn: '1h' });

let server: http.Server;
let base: string;
const call = async (method: string, path: string, auth?: string, body?: unknown) => {
    const res = await fetch(`${base}/api/notifications${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
};
const admin = tokenFor(id(), 'admin');
const announce = (extra: Record<string, unknown> = {}) =>
    call('POST', '/push/admin/announce', admin, { title: 'SBC Invest', body: 'C’est ouvert.', url: '/invest', ...extra });
const popupOf = async (userId: string) => (await call('GET', '/announcements/popup', tokenFor(userId))).json.data.popup;

beforeAll(async () => {
    await mongoose.connect(MONGO, { serverSelectionTimeoutMS: 3000 });
    await mongoose.connection.dropDatabase();
    await AnnouncementSeenModel.syncIndexes();
    const app = express();
    app.use(express.json());
    app.use('/api/notifications/push', pushRoutes);
    app.use('/api/notifications/announcements', popupRoutes);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
    server?.close();
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
});
beforeEach(async () => {
    filterForAnnouncement.mockReset();
    forgetActivePopups();
    await Promise.all([PushAnnouncementModel.deleteMany({}), AnnouncementSeenModel.deleteMany({})]);
});

describe('who sees it', () => {
    it('opens for a member with no phone registered: that is the point of it', async () => {
        const r = await announce();
        expect(r.status).toBe(202);
        expect(r.json.data.recipients).toBe(0);
        expect(await popupOf(id())).toEqual({ id: expect.any(String), title: 'SBC Invest', body: 'C’est ouvert.', url: '/invest', cta: 'Découvrir' });
    });

    it('only for members the filter picks, whoever has a phone', async () => {
        const inCameroon = id(), elsewhere = id();
        filterForAnnouncement.mockImplementation(async (ids: string[]) => ids.filter(i => i === inCameroon));
        await announce({ filter: { countries: ['CM'] } });
        expect((await popupOf(inCameroon))?.title).toBe('SBC Invest');
        expect(await popupOf(elsewhere)).toBeNull();
    });

    it('shows nothing when the filter cannot be checked, and asks again next time', async () => {
        const member = id();
        await announce({ filter: { countries: ['CM'] } });
        filterForAnnouncement.mockResolvedValueOnce(null);
        expect(await popupOf(member)).toBeNull();
        filterForAnnouncement.mockResolvedValueOnce([member]);
        expect(await popupOf(member)).not.toBeNull();
    });

    it('needs a signed-in member', async () => {
        expect((await call('GET', '/announcements/popup')).status).toBe(401);
    });

    it('does not open for an announcement made before popups existed', async () => {
        await PushAnnouncementModel.create({ by: id(), title: 'Ancienne', body: 'b' });
        expect(await popupOf(id())).toBeNull();
    });
});

describe('once each', () => {
    it('does not come back once closed, and is counted once', async () => {
        const member = id(), other = id();
        await announce();
        const { id: aid } = await popupOf(member);
        await call('POST', `/announcements/${aid}/seen`, tokenFor(member), {});
        await call('POST', `/announcements/${aid}/seen`, tokenFor(member), { opened: true });
        expect(await popupOf(member)).toBeNull();
        expect(await popupOf(other)).not.toBeNull();
        await call('POST', `/announcements/${aid}/seen`, tokenFor(other), { opened: true });
        const { popupSeen, popupOpened } = (await PushAnnouncementModel.findById(aid).lean())!;
        expect({ popupSeen, popupOpened }).toEqual({ popupSeen: 2, popupOpened: 1 });
    });

    it('counts two taps at the same moment once', async () => {
        const member = id();
        await announce();
        const { id: aid } = await popupOf(member);
        const rs = await Promise.all([1, 2, 3, 4].map(() => call('POST', `/announcements/${aid}/seen`, tokenFor(member), {})));
        expect(rs.every(r => r.status === 200)).toBe(true);
        expect((await PushAnnouncementModel.findById(aid).lean())!.popupSeen).toBe(1);
    });

    it('goes from the newest to the one before', async () => {
        const member = id();
        filterForAnnouncement.mockImplementation(async (ids: string[]) => ids);
        await announce({ title: 'Première' });
        await announce({ title: 'Deuxième', filter: { sex: 'male' } });
        const newest = await popupOf(member);
        expect(newest.title).toBe('Deuxième');
        await call('POST', `/announcements/${newest.id}/seen`, tokenFor(member), {});
        expect((await popupOf(member)).title).toBe('Première');
    });

    it('ignores an unknown or malformed id', async () => {
        expect((await call('POST', `/announcements/${id()}/seen`, tokenFor(id()), {})).status).toBe(200);
        expect(await AnnouncementSeenModel.countDocuments()).toBe(0);
        expect((await call('POST', '/announcements/nope/seen', tokenFor(id()), {})).status).toBe(400);
    });
});

describe('how long', () => {
    it.each([[undefined, 7], [3, 3], [0, 1], [400, 14], ['3', 7]])('popupDays %p → %d days', async (popupDays, days) => {
        await announce({ popupDays });
        const a = (await PushAnnouncementModel.findOne().lean())!;
        expect(Math.round((a.popupUntil!.getTime() - a.createdAt.getTime()) / DAY)).toBe(days);
    });

    it('ends on its own', async () => {
        await announce({ popupDays: 1 });
        expect(await popupFor(id())).not.toBeNull();
        expect(await popupFor(id(), new Date(Date.now() + DAY + 1000))).toBeNull();
    });

    it('can be left out', async () => {
        await announce({ popup: false });
        expect(await popupOf(id())).toBeNull();
    });
});

describe('the admin stops it, or shows it again', () => {
    it('stops at once, and comes back for those who had not closed it', async () => {
        const closed = id(), waiting = id();
        await announce();
        const { id: aid } = await popupOf(closed);
        await call('POST', `/announcements/${aid}/seen`, tokenFor(closed), {});
        expect((await call('POST', `/push/admin/announcements/${aid}/popup`, admin, { active: false })).status).toBe(200);
        expect(await popupOf(waiting)).toBeNull();
        expect((await call('POST', `/push/admin/announcements/${aid}/popup`, admin, { active: true, days: 3 })).status).toBe(200);
        expect(await popupOf(waiting)).not.toBeNull();
        expect(await popupOf(closed)).toBeNull();
    });

    it('is for admins, and needs a real announcement', async () => {
        expect((await call('POST', `/push/admin/announcements/${id()}/popup`, tokenFor(id()), { active: false })).status).toBe(403);
        expect((await call('POST', `/push/admin/announcements/${id()}/popup`, admin, { active: false })).status).toBe(404);
        expect((await call('POST', `/push/admin/announcements/${id()}/popup`, admin, {})).status).toBe(400);
    });
});
