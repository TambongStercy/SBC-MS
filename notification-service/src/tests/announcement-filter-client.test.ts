/** Filtered announcements: the phones are sent to user-service in groups it accepts (100 KB per request). */
const post = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => post(...a), get: jest.fn(), create: jest.fn() } }));

import mongoose from 'mongoose';
import { userServiceClient } from '../services/clients/user.service.client';

const ids = Array.from({ length: 8172 }, () => new mongoose.Types.ObjectId().toString());
beforeEach(() => post.mockReset());

it('asks about every member, each request under 100 KB', async () => {
    post.mockImplementation(async (_url, body) => ({ data: { data: { userIds: body.userIds } } }));
    expect(await userServiceClient.filterForAnnouncement(ids, { countries: ['CM'] })).toEqual(ids);
    for (const [, body] of post.mock.calls) expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(100 * 1024);
});

it('gives no partial answer when one group fails', async () => {
    post.mockImplementationOnce(async (_url, body) => ({ data: { data: { userIds: body.userIds } } })).mockRejectedValue(new Error('down'));
    expect(await userServiceClient.filterForAnnouncement(ids, { countries: ['CM'] })).toBeNull();
});
