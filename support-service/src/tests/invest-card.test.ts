import config from '../config';
import { AuditLog } from '../database/models/audit-log.model';
import { desk, FetchCall, login, makeAgent, mockFetch, setupDb, teardown } from './helpers';

/** SBC Invest on the member page (finance.read, read only). */

const M1 = '6e2e00000000000000000e01';
const CARD = {
    totals: { wallet: 1500, parts: 3, reservedParts: 0, invested: 3000, received: 749 }, holdings: [{ accountId: 'a', accountName: 'Compte A', parts: 3, reservedParts: 0, listedParts: 0, received: 749, since: null }],
    purchases: [], payouts: [], trades: [], listings: [],
};
let f: { calls: FetchCall[]; restore: () => void };
let up = true;
beforeEach(async () => {
    await setupDb();
    up = true;
    (config.services as any).invest = 'http://invest.test';
    f = mockFetch({ '/api/invest/internal/members/': () => (up ? { json: { success: true, data: CARD } } : { status: 500, json: { success: false } }) });
});
afterEach(() => { f.restore(); (config.services as any).invest = ''; });
afterAll(teardown);

describe('member SBC Invest card', () => {
    it('a finance agent reads it with the service secret; audited', async () => {
        const r = await desk('get', `/members/${M1}/invest`, await login(await makeAgent(['finance_agent'])));
        expect(r.status).toBe(200);
        expect(r.body.data).toMatchObject({ available: true, totals: { wallet: 1500, parts: 3 } });
        expect(f.calls.find((c) => c.url.includes('/api/invest/internal/members/'))!.headers.authorization).toBe('Bearer test-service-secret');
        expect(await AuditLog.countDocuments({ action: 'member.invest.viewed', 'target.id': M1 })).toBe(1);
    });
    it('a support agent is refused', async () => {
        expect((await desk('get', `/members/${M1}/invest`, await login(await makeAgent(['support_agent'])))).status).toBe(403);
    });
    it('not connected: available false; not answering: an error, never an empty card', async () => {
        const s = await login(await makeAgent(['finance_agent']));
        up = false;
        expect((await desk('get', `/members/${M1}/invest`, s)).status).toBeGreaterThanOrEqual(500);
        (config.services as any).invest = '';
        expect((await desk('get', `/members/${M1}/invest`, s)).body.data).toEqual({ available: false });
    });
});
