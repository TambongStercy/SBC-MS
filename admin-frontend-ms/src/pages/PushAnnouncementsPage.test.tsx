import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../api/apiClient';
import { TooltipProvider } from '../components/ui';
import { AuthContext, type AuthContextType } from '../context/AuthContext';
import { APP_PAGES } from '../components/notifications/pushShared';
import PushAnnouncementsPage from './PushAnnouncementsPage';

vi.mock('../api/apiClient', () => ({ default: { get: vi.fn(), post: vi.fn(), defaults: {} }, getAvatarUrl: () => '' }));

const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
const shown = { _id: 'a1', title: 'SBC Invest est ouvert', body: 'b', url: '/invest', recipients: 8172, createdAt: inDays(-1), popupUntil: inDays(6), popupSeen: 1200, popupOpened: 300 };
const old = { _id: 'a2', title: 'Ancienne annonce', body: 'b', url: '/', recipients: 8000, createdAt: inDays(-30) };

function open(recent: unknown[] = [], over: Record<string, unknown> = {}, access: 'read' | 'write' = 'write') {
    vi.mocked(apiClient.get).mockResolvedValue({ data: { data: { recent, toAllToday: 0, toAllPerDay: 1, audience: 8172, ...over } } });
    vi.mocked(apiClient.post).mockResolvedValue({ data: { data: { recipients: 8172, heldUntil: null } } });
    const wrap = (node: ReactNode) => (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
                <AuthContext.Provider value={{ permissions: { notifications: access } } as unknown as AuthContextType}>{node}</AuthContext.Provider>
            </TooltipProvider>
        </QueryClientProvider>
    );
    render(wrap(<MemoryRouter><PushAnnouncementsPage /></MemoryRouter>));
}
const write = async () => {
    fireEvent.change(await screen.findByLabelText(/^Titre/), { target: { value: 'SBC Invest' } });
    fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: 'C’est ouvert.' } });
};
const sent = () => vi.mocked(apiClient.post).mock.calls.find(([url]) => String(url).endsWith('/announce'))?.[1];

beforeEach(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('PushAnnouncementsPage', () => {
    it('opens a popup in the app by default, for 7 days', async () => {
        open();
        await write();
        fireEvent.click(await screen.findByRole('button', { name: 'Envoyer à tout le monde' }));
        const dialog = within(await screen.findByRole('dialog'));
        expect(dialog.getByText('Pendant 7 jours')).toBeTruthy();
        fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
        await waitFor(() => expect(sent()).toMatchObject({ title: 'SBC Invest', body: 'C’est ouvert.', url: '/', popupDays: 7 }));
    });

    it('can leave the popup out', async () => {
        open();
        await write();
        fireEvent.click(screen.getByRole('switch', { name: 'Ouvrir une fenêtre dans l’application' }));
        fireEvent.click(screen.getByRole('button', { name: 'Envoyer à tout le monde' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Envoyer' }));
        await waitFor(() => expect(sent()).toMatchObject({ popup: false }));
    });

    it('can open SBC Invest', () => {
        expect(APP_PAGES.flatMap(g => g.pages).map(p => p.url)).toContain('/invest');
    });

    it('says who saw each popup, stops one, and shows an older announcement as a popup', async () => {
        open([shown, old]);
        expect((await screen.findAllByText(/Vue par 1.200 · ouverte par 300/)).length).toBeGreaterThan(0);
        fireEvent.click(screen.getAllByRole('button', { name: 'Arrêter la fenêtre' })[0]);
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Arrêter la fenêtre' }));
        await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/notifications/push/admin/announcements/a1/popup', { active: false }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        fireEvent.click(screen.getAllByRole('button', { name: 'Afficher en fenêtre' })[0]);
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Afficher pendant 7 jours' }));
        await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/notifications/push/admin/announcements/a2/popup', { active: true, days: 7 }));
    });

    it('a read-only admin can neither send nor stop', async () => {
        open([shown], {}, 'read');
        await screen.findAllByText('SBC Invest est ouvert');
        expect(screen.getByText('Lecture seule')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Arrêter la fenêtre' })).toBeNull();
    });
});
