import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../api/apiClient';
import { investAccount, investOverview, investShare, ok, refusal, renderInvest } from '../components/invest/investTestUtils';

vi.mock('../api/apiClient', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), defaults: {} }, getAvatarUrl: () => '' }));

const answer = (overview: unknown, accounts: unknown[] = [investAccount()]) => vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
    if (url === '/invest/admin/overview') return ok(overview);
    if (url === '/invest/admin/accounts') return ok(accounts);
    throw new Error(`unexpected ${url}`);
});
/** The « À traiter » line holding this text. */
const line = (text: string | RegExp) => within(screen.getByText(text).closest('li')!);

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('SbcInvestPage', () => {
    it('lists what waits for an admin, each with its way in', async () => {
        answer(investOverview({
            waiting: [investShare(), investShare({ _id: 'd2', accountName: 'SBC Invest 4', seq: 9, status: 'blocked', blockedReason: 'Solde insuffisant' }), investShare({ _id: 'd3', seq: 5, status: 'paying' })],
            refundsWaiting: [
                { accountId: 'a2', accountName: 'SBC Invest 2', amount: 150000, holders: 12 },
                { accountId: 'a5', accountName: 'SBC Invest 5', amount: 9000, holders: 1 },
            ],
            blocked: [{ accountId: 'a3', accountName: 'SBC Invest 3', at: '2026-12-15T01:30:00.000Z', reasons: ['cagnotte 12 F, reports 3 F'] }],
            purchasesToLookAt: 2,
        }), [
            investAccount(),
            investAccount({ _id: 'a5', name: 'SBC Invest 5', status: 'closing', closing: { kind: 'early', startedAt: '2026-12-01', refundsPreparedAt: '2026-12-10', refundsApprovedAt: '2026-12-11' } }),
        ]);
        renderInvest('/sbc-invest');
        await screen.findByText('SBC Invest 1 : partage n° 3 · novembre 2026 à valider');
        expect(line(/partage n° 3/).getByText(/pour 34 membres/)).toBeTruthy();
        expect(line(/partage n° 3/).getByRole('link').getAttribute('href')).toBe('/sbc-invest/a1?tab=partages&partage=d1');
        expect(line(/paiement du partage n° 9 bloqué/).getByText('Solde insuffisant')).toBeTruthy();
        expect(line('SBC Invest 2 : remboursements à valider').getByRole('link').getAttribute('href')).toBe('/sbc-invest/a2?tab=remboursements');
        expect(line('SBC Invest 3 : les comptes ne tombent pas juste').getByText(/cagnotte 12 F, reports 3 F/)).toBeTruthy();
        expect(line('Achats à regarder').getByRole('link').getAttribute('href')).toBe('/sbc-invest/achats');
        // Being paid, or refunds already approved: nothing to do.
        expect(screen.queryByText(/partage n° 5/)).toBeNull();
        expect(screen.queryByText(/SBC Invest 5 : remboursements/)).toBeNull();
        expect(screen.getByRole('link', { name: 'Créer un compte' }).getAttribute('href')).toBe('/sbc-invest/nouveau');
        expect(screen.getByText('Comptes de test seulement (2)')).toBeTruthy();
    });

    it('a read-only admin sees the figures, not « Créer un compte »', async () => {
        answer(investOverview());
        renderInvest('/sbc-invest', 'read');
        expect(await screen.findByText('Rien à traiter')).toBeTruthy();
        expect((await screen.findAllByRole('link', { name: 'SBC Invest 1' })).length).toBeGreaterThan(0);
        expect(screen.queryByRole('link', { name: 'Créer un compte' })).toBeNull();
    });

    it('shows the server’s message when the figures cannot be loaded, and keeps the accounts', async () => {
        vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
            if (url.endsWith('/overview')) throw refusal(503, 'DOWN', 'Service momentanément indisponible.');
            return ok([investAccount()]);
        });
        renderInvest('/sbc-invest');
        expect(await screen.findByText('Service momentanément indisponible.')).toBeTruthy();
        expect((await screen.findAllByText('SBC Invest 1')).length).toBeGreaterThan(0);
    });
});
