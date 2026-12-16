import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../api/apiClient';
import { draftOf, sharePctOf, updateInput } from '../components/invest/accountDraft';
import { investAccount, investPage, ok, refusal, renderInvest } from '../components/invest/investTestUtils';

vi.mock('../api/apiClient', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), defaults: {} }, getAvatarUrl: () => '' }));

const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('SbcInvestAccountFormPage · create', () => {
    it('refuses wrong values like the server, without calling it', () => {
        renderInvest('/sbc-invest/nouveau');
        type(/^Nom /, 'ab');
        type(/^Prix d’une part/, '50');
        type(/^Part de SBC/, '60');
        type(/^Code souhaité/, 'a b');
        submit('Créer le compte');
        expect(screen.getByText('Le nom compte 3 à 80 caractères.')).toBeTruthy();
        expect(screen.getByText(/^Nombre de parts : un nombre entier entre 1/)).toBeTruthy();
        expect(screen.getByText(/^Prix d’une part : un nombre entier entre 100/)).toBeTruthy();
        expect(screen.getByText(/^Part de SBC : un nombre entier entre 0 et 50/)).toBeTruthy();
        expect(screen.getByText('Le code compte 4 à 20 lettres ou chiffres, sans espace.')).toBeTruthy();
        expect(apiClient.post).not.toHaveBeenCalled();
    });

    it('shows the live summary and sends the account; a failed SBC account is explained on its page', async () => {
        vi.mocked(apiClient.post).mockResolvedValue(ok({ account: investAccount(), provisioning: 'failed', provisioningError: 'Ce code est déjà pris.' }));
        vi.mocked(apiClient.get).mockResolvedValue(ok(investPage({ account: investAccount({ status: 'draft', userId: null, referralCode: null, openedAt: null, endsAt: null }) })));
        renderInvest('/sbc-invest/nouveau');
        type(/^Nom /, 'SBC Invest 1');
        type(/^Nombre de parts/, '1 000');
        type(/^Prix d’une part/, '2000');
        type(/^Maximum par membre/, '4,5');
        type(/^Code souhaité/, 'SbcInvest1');
        expect(screen.getByText(/^2\s000\s000\sF$/)).toBeTruthy(); // 1 000 × 2 000
        expect(screen.getByText('45 parts')).toBeTruthy();
        expect(screen.getByText(/^0,9\sF$/)).toBeTruthy(); // 900 F ÷ 1 000 parts
        submit('Créer le compte');
        await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/invest/admin/accounts', {
            name: 'SBC Invest 1', description: '', totalParts: 1000, unitPrice: 2000, maxSharePct: 4.5, sbcCutPct: 10, durationMonths: 24, allowedCountries: [], referralCode: 'sbcinvest1',
        }));
        expect(await screen.findByText('Ce code est déjà pris.')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy();
    });

    it('is closed to a read-only admin', () => {
        renderInvest('/sbc-invest/nouveau', 'read');
        expect(screen.getByText('Lecture seule')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Créer le compte' })).toBeNull();
    });
});

describe('SbcInvestAccountFormPage · edit', () => {
    it('once on sale, only the three open fields can change', async () => {
        vi.mocked(apiClient.get).mockResolvedValue(ok(investPage()));
        vi.mocked(apiClient.patch).mockRejectedValue(refusal(409, 'CONFLICT', 'Le compte a changé entre-temps. Rechargez la page.'));
        renderInvest('/sbc-invest/a1/modifier');
        const perPurchase = await screen.findByLabelText(/^Parts au plus par achat/);
        expect(screen.queryByLabelText(/^Prix d’une part/)).toBeNull();
        expect(screen.queryByLabelText(/^Nom /)).toBeNull();
        fireEvent.change(perPurchase, { target: { value: '51' } });
        submit('Enregistrer');
        expect(screen.getByText('Parts par achat : un nombre entier entre 1 et 50.')).toBeTruthy();
        fireEvent.change(perPurchase, { target: { value: '20' } });
        submit('Enregistrer');
        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledWith('/invest/admin/accounts/a1', { maxPartsPerPurchase: 20 }));
        expect(await screen.findByText('Le compte a changé entre-temps. Rechargez la page.')).toBeTruthy();
    });

    it('keeps the limit per member when nothing about it changed', () => {
        const a = investAccount({ totalParts: 333, maxPartsPerMember: 16 });
        expect(sharePctOf(a)).toBe('5');
        expect(updateInput(a, draftOf(a))).toEqual({});
        expect(updateInput(a, { ...draftOf(a), totalParts: '1000' })).toEqual({ totalParts: 1000, maxSharePct: 5 });
    });
});
