import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../api/apiClient';
import { investAccount, investPage, investShare, investSharePage, ok, refusal, renderInvest } from '../components/invest/investTestUtils';
import type { InvestAccountPage, Share } from '../services/adminInvestApi';

vi.mock('../api/apiClient', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), defaults: {} }, getAvatarUrl: () => '' }));

const get = vi.mocked(apiClient.get);
const post = vi.mocked(apiClient.post);
/** The service's answers; `state` can change between two calls. */
const serve = (state: { page: InvestAccountPage; shares?: Share[] }) => get.mockImplementation(async (url: string) => {
    if (url === '/invest/admin/accounts/a1') return ok(state.page);
    if (url === '/invest/admin/accounts/a1/distributions') return ok(state.shares ?? []);
    const share = state.shares?.find(s => url === `/invest/admin/distributions/${s._id}`);
    if (share) return ok(investSharePage(share));
    throw refusal(404, 'NOT_FOUND', `Introuvable : ${url}`);
});

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('SbcInvestAccountPage · partages', () => {
    it('prepares a share, then pays it only after the confirmation with its figures', async () => {
        const state = { page: investPage(), shares: [] as Share[] };
        serve(state);
        post.mockImplementation(async (url: string) => {
            if (url.endsWith('/approve')) {
                state.shares = [investShare({ status: 'approved', approvedAt: '2026-12-15T09:00:00.000Z' })];
                return ok(state.shares[0]);
            }
            state.shares = [investShare()];
            state.page = investPage({ openDistribution: investShare() });
            return ok(investShare());
        });
        renderInvest('/sbc-invest/a1?tab=partages');
        fireEvent.click(await screen.findByRole('button', { name: 'Préparer un partage' }));
        await waitFor(() => expect(post).toHaveBeenCalledWith('/invest/admin/accounts/a1/distributions', {}));

        // The detail, figure by figure, and the members
        expect(await screen.findByText('Total pour les membres')).toBeTruthy();
        expect(screen.getByText('Parts non vendues')).toBeTruthy();
        expect(screen.getAllByText('Awa Ndiaye').length).toBeGreaterThan(0);

        fireEvent.click(screen.getByRole('button', { name: 'Valider et payer' }));
        const dialog = within(await screen.findByRole('dialog', { name: 'Valider et payer ce partage ?' }));
        expect(post).toHaveBeenCalledTimes(1); // nothing paid yet
        expect(dialog.getByText(/28\s790\sF/)).toBeTruthy();
        expect(dialog.getByText('34')).toBeTruthy();
        expect(dialog.getByText(/71\s200\sF/)).toBeTruthy();
        const button = dialog.getByRole('button', { name: 'Valider et payer' });
        fireEvent.click(button);
        fireEvent.click(button); // a double tap pays once
        await waitFor(() => expect(post).toHaveBeenCalledWith('/invest/admin/distributions/d1/approve', {}));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(post).toHaveBeenCalledTimes(2);
        expect(await screen.findByText(/Paiement en cours : cette page/)).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Valider et payer' })).toBeNull();
    });

    it('asks to recompute a share when a commission was taken back', async () => {
        serve({ page: investPage({ openDistribution: investShare({ stale: true }) }), shares: [investShare({ stale: true })] });
        post.mockResolvedValue(ok({ nothingLeft: true }));
        renderInvest('/sbc-invest/a1?tab=partages&partage=d1');
        expect(await screen.findByText(/Recalculez le partage avant de le valider/)).toBeTruthy();
        expect((screen.getByRole('button', { name: 'Valider et payer' }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Recalculer' }));
        await waitFor(() => expect(post).toHaveBeenCalledWith('/invest/admin/distributions/d1/recompute', {}));
        expect(await screen.findByText('Partages des revenus')).toBeTruthy(); // back to the list
    });

    it('relaunches a blocked share after a confirmation', async () => {
        const blocked = investShare({ status: 'blocked', blockedReason: 'Solde insuffisant' });
        serve({ page: investPage({ openDistribution: blocked }), shares: [blocked] });
        post.mockResolvedValue(ok(investShare({ status: 'paid' })));
        renderInvest('/sbc-invest/a1?tab=partages&partage=d1');
        expect(await screen.findByText(/Le paiement s’est arrêté : Solde insuffisant/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Relancer' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Relancer' }));
        await waitFor(() => expect(post).toHaveBeenCalledWith('/invest/admin/distributions/d1/retry', {}));
    });
});

describe('SbcInvestAccountPage · state', () => {
    it('closes early only with a reason of 20 characters, saying it cannot be undone', async () => {
        serve({ page: investPage() });
        post.mockResolvedValue(ok(investAccount({ status: 'closing' })));
        renderInvest('/sbc-invest/a1');
        fireEvent.click(await screen.findByRole('button', { name: 'Fermer le compte' }));
        const dialog = within(await screen.findByRole('dialog', { name: 'Fermer « SBC Invest 1 » avant la fin ?' }));
        expect(dialog.getByText('Cette action ne peut pas être annulée.')).toBeTruthy();
        expect(dialog.getByText(/Les membres sont remboursés/)).toBeTruthy();
        const button = dialog.getByRole('button', { name: 'Fermer le compte' }) as HTMLButtonElement;
        const reason = dialog.getByLabelText(/Raison de la fermeture/);
        expect(button.disabled).toBe(true);
        fireEvent.change(reason, { target: { value: 'Pas assez long !!!!' } }); // 19
        expect(button.disabled).toBe(true);
        fireEvent.change(reason, { target: { value: 'Décision de la direction du 15 décembre' } });
        expect(button.disabled).toBe(false);
        fireEvent.click(button);
        await waitFor(() => expect(post).toHaveBeenCalledWith('/invest/admin/accounts/a1/close', { reason: 'Décision de la direction du 15 décembre' }));
    });

    it('a read-only admin reads everything and changes nothing', async () => {
        serve({ page: investPage({ openDistribution: investShare() }), shares: [investShare()] });
        renderInvest('/sbc-invest/a1', 'read');
        expect(await screen.findByText('Vérification des comptes')).toBeTruthy();
        for (const name of ['Mettre en pause', 'Terminer la vente', 'Fermer le compte', 'Vérifier les comptes']) {
            expect(screen.queryByRole('button', { name }), name).toBeNull();
        }
        expect(screen.queryByRole('link', { name: 'Modifier' })).toBeNull();
        cleanup();

        renderInvest('/sbc-invest/a1?tab=partages&partage=d1', 'read');
        expect(await screen.findByText('Total pour les membres')).toBeTruthy();
        for (const name of ['Valider et payer', 'Recalculer', 'Annuler']) expect(screen.queryByRole('button', { name }), name).toBeNull();
        cleanup();

        renderInvest('/sbc-invest/a1?tab=partages', 'read');
        expect(await screen.findByText('Partages des revenus')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Préparer un partage' })).toBeNull();
    });

    it('a draft opens only once its SBC account and its sheet exist; a taken code is tried again with another', async () => {
        const state = { page: investPage({ account: investAccount({ status: 'draft', userId: null, referralCode: null, infoSheet: null, openedAt: null, endsAt: null }) }) };
        serve(state);
        post.mockRejectedValueOnce(refusal(409, 'REFERRAL_CODE_TAKEN', 'Ce code de parrainage est déjà pris.'));
        renderInvest('/sbc-invest/a1');
        expect(((await screen.findByRole('button', { name: 'Ouvrir la vente' })) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
        expect(await screen.findByText('Ce code de parrainage est déjà pris.')).toBeTruthy();
        post.mockResolvedValueOnce(ok(investAccount({ status: 'draft' })));
        fireEvent.change(screen.getByLabelText('Code de parrainage'), { target: { value: 'SbcInvest2' } });
        state.page = investPage({ account: investAccount({ status: 'draft', referralCode: 'sbcinvest2', openedAt: null, endsAt: null }) });
        fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
        await waitFor(() => expect(post).toHaveBeenLastCalledWith('/invest/admin/accounts/a1/provision', { referralCode: 'sbcinvest2' }));
        await waitFor(() => expect((screen.getByRole('button', { name: 'Ouvrir la vente' }) as HTMLButtonElement).disabled).toBe(false));
    });

    it('an account on sale says when members cannot see it, because the sales are closed for everyone', async () => {
        serve({ page: investPage({ salesMode: 'off' } as never) });
        renderInvest('/sbc-invest/a1');
        expect(await screen.findByText(/Les membres ne voient pas encore ce compte/)).toBeTruthy();
        expect(screen.getByRole('link', { name: 'Ouvrir les ventes' }).getAttribute('href')).toBe('/sbc-invest');
        cleanup();
        serve({ page: investPage({ salesMode: 'on' } as never) });
        renderInvest('/sbc-invest/a1');
        await screen.findByRole('button', { name: 'Mettre en pause' });
        expect(screen.queryByText(/Les membres ne voient pas encore ce compte/)).toBeNull();
    });
});
