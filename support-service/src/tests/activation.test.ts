import request from 'supertest';
import { Case } from '../database/models/case.model';
import { Ticket } from '../database/models/ticket.model';
import { getApp, memberToken, mockFetch, setupDb, teardown } from './helpers';

beforeEach(setupDb);
afterAll(teardown);

const USER = '64b000000000000000000a01';
const check = (body: object) =>
    request(getApp()).post('/api/support/me/activation/check').set('Authorization', `Bearer ${memberToken(USER)}`).send(body);

/** payment-service mocked: one payin, and a recheck that answers `recheck`. */
function payment(payin: object, recheck: object = { result: 'not_found', provider: 'MoneyFusion', checkedAt: new Date().toISOString() }, members: object[] = []) {
    return mockFetch({
        '/payins/lookup': () => ({ json: { success: true, data: { sessionId: 'S1', amount: 2150, currency: 'XAF', createdAt: new Date().toISOString(), ...payin } } }),
        '/payins/S1/recheck': () => ({ json: { success: true, data: recheck } }),
        '127.0.0.1:9/api/notifications': () => ({ json: { success: true } }),
        '127.0.0.1:9/api/users': () => ({ json: { success: true, data: members } }),
    });
}
const confirmed = (extra: object) => ({ result: 'confirmed', provider: 'moneyfusion', providerStatus: 'paid', checkedAt: new Date().toISOString(), ...extra });
const paidPayin = { gateway: 'moneyfusion', status: 'SUCCEEDED', gatewayRef: 'MF-9' };

describe('member activation check', () => {
    it('a payment never sent to an operator: plain answer, no operator call, no case', async () => {
        const f = payment({ gateway: 'none', status: 'PENDING_USER_INPUT', gatewayRef: null });
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.status).toBe(200);
            expect(r.body.data).toMatchObject({ result: 'not_finished', ticketId: null, canReportDebit: true });
            expect(r.body.data.message).toMatch(/aucun argent n’a pu être prélevé/);
            expect(r.body.data.message).not.toMatch(/introuvable chez l’opérateur/);
            expect(f.calls.some((c) => c.url.includes('/recheck'))).toBe(false);
            expect(await Case.countDocuments()).toBe(0);
            expect(await Ticket.countDocuments()).toBe(0);
        } finally {
            f.restore();
        }
    });

    it('…but when the member says money was debited, an agent gets one case and one ticket', async () => {
        const f = payment({ gateway: 'none', status: 'PENDING_USER_INPUT', gatewayRef: null });
        try {
            const r = await check({ sessionId: 'S1', moneyDebited: true });
            expect(r.body.data.result).toBe('not_finished');
            expect(r.body.data.ticketId).toBeTruthy();
            const again = await check({ sessionId: 'S1', moneyDebited: true });
            expect(again.body.data.ticketId).toBe(r.body.data.ticketId);
            expect(await Case.countDocuments({ type: 'activation' })).toBe(1);
            expect((await Case.findOne().lean())!.summary).toMatch(/débité/);
            expect(await Ticket.countDocuments()).toBe(1);
        } finally {
            f.restore();
        }
    });

    it('a payment the operator received but cannot find still opens a case at once', async () => {
        const f = payment({ gateway: 'MoneyFusion', status: 'PENDING_PROVIDER', gatewayRef: 'MF-123' });
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data.result).toBe('not_found');
            expect(r.body.data.ticketId).toBeTruthy();
            expect(f.calls.some((c) => c.url.includes('/recheck'))).toBe(true);
            expect(await Case.countDocuments({ type: 'activation' })).toBe(1);
        } finally {
            f.restore();
        }
    });
    it('a typed reference that matches no SBC payment: honest answer, no case, unless money was taken', async () => {
        const f = mockFetch({
            '/payins/lookup': () => ({ status: 404, json: { success: false, message: 'not found' } }),
            '127.0.0.1:9/api/notifications': () => ({ json: { success: true } }),
            '127.0.0.1:9/api/users': () => ({ json: { success: true, data: [] } }),
        });
        try {
            const r = await check({ reference: '0612345678' });
            expect(r.status).toBe(200);
            expect(r.body.data).toMatchObject({ result: 'unknown_reference', ticketId: null, canReportDebit: true });
            expect(r.body.data.message).toMatch(/Aucun de vos paiements SBC/);
            expect(r.body.data.message).not.toMatch(/introuvable chez l’opérateur/);
            expect(await Case.countDocuments()).toBe(0);
            expect(await Ticket.countDocuments()).toBe(0);
            const debited = await check({ reference: '0612345678', moneyDebited: true });
            expect(debited.body.data.result).toBe('unknown_reference');
            expect(debited.body.data.ticketId).toBeTruthy();
            expect((await Case.findOne().lean())!.summary).toMatch(/aucun paiement SBC/);
            expect(await Ticket.countDocuments()).toBe(1);
        } finally {
            f.restore();
        }
    });

    it('a confirmed payment the pack service accepted: plain « confirmé », no case', async () => {
        const f = payment(paidPayin, confirmed({ internalStatus: 'SUCCEEDED', credited: true, callbackResent: true }));
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data).toMatchObject({ result: 'confirmed', ticketId: null });
            expect(r.body.data.needsAgent).toBeUndefined();
            expect(await Case.countDocuments()).toBe(0);
        } finally {
            f.restore();
        }
    });

    it('a confirmed payment the pack service still refuses: one case and one ticket, the member is told an agent finishes it', async () => {
        const f = payment(paidPayin, confirmed({ internalStatus: 'SUCCEEDED', credited: false, callbackResent: true }));
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data).toMatchObject({ result: 'confirmed', needsAgent: true });
            expect(r.body.data.ticketId).toBeTruthy();
            expect(r.body.data.message).toMatch(/Un agent va terminer l’activation/);
            const again = await check({ sessionId: 'S1' });
            expect(again.body.data.ticketId).toBe(r.body.data.ticketId);
            expect(await Case.countDocuments({ type: 'activation' })).toBe(1);
            expect((await Case.findOne().lean())!.summary).toMatch(/confirmé par l’opérateur mais le pack n’a pas été activé/);
            expect(await Ticket.countDocuments()).toBe(1);
        } finally {
            f.restore();
        }
    });

    it('a confirmed payment payment-service refused to apply (still FAILED): case and ticket', async () => {
        const f = payment({ ...paidPayin, status: 'FAILED' }, confirmed({ internalStatus: 'FAILED', recovered: false }));
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data).toMatchObject({ result: 'confirmed', needsAgent: true });
            expect((await Case.findOne().lean())!.summary).toMatch(/refusé par le service paiement/);
        } finally {
            f.restore();
        }
    });

    it('an older confirmed payment (credited unknown): case only when the member has no active pack', async () => {
        const old = confirmed({ internalStatus: 'SUCCEEDED' });
        let f = payment(paidPayin, old, [{ _id: USER, subscriptions: [{ type: 'CLASSIQUE', status: 'active' }] }]);
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data.ticketId).toBeNull();
            expect(await Case.countDocuments()).toBe(0);
        } finally {
            f.restore();
        }
        f = payment(paidPayin, old, [{ _id: USER, subscriptions: [] }]);
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data).toMatchObject({ result: 'confirmed', needsAgent: true });
            expect((await Case.findOne().lean())!.summary).toMatch(/aucun pack actif/);
        } finally {
            f.restore();
        }
    });

    it('a payment just recovered from FAILED and credited: plain « confirmé »', async () => {
        const f = payment({ ...paidPayin, status: 'FAILED' }, confirmed({ internalStatus: 'SUCCEEDED', recovered: true, credited: true, applied: true }));
        try {
            const r = await check({ sessionId: 'S1' });
            expect(r.body.data).toMatchObject({ result: 'confirmed', ticketId: null });
            expect(await Case.countDocuments()).toBe(0);
        } finally {
            f.restore();
        }
    });
});
