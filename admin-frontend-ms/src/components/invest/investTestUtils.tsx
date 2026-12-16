import type { ReactNode } from 'react';
import { AxiosError, type AxiosResponse } from 'axios';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TooltipProvider } from '../ui';
import { AuthContext, type AuthContextType } from '../../context/AuthContext';
import SbcInvestAccountFormPage from '../../pages/SbcInvestAccountFormPage';
import SbcInvestAccountPage from '../../pages/SbcInvestAccountPage';
import SbcInvestPage from '../../pages/SbcInvestPage';
import type { InvestAccount, InvestAccountPage, InvestOverview, Share, SharePage } from '../../services/adminInvestApi';

/** Test helpers for SBC Invest (not shipped: imported by *.test.tsx only). */

export const investAccount = (patch: Partial<InvestAccount> = {}): InvestAccount => ({
    _id: 'a1', name: 'SBC Invest 1', description: 'Premier compte', status: 'selling', userId: 'u-sbc', referralCode: 'sbcinvest1', requestedReferralCode: 'sbcinvest1',
    totalParts: 1000, unitPrice: 2000, maxPartsPerMember: 50, maxPartsPerPurchase: 50, sbcCutPct: 10, durationMonths: 24, allowedCountries: ['CM'],
    soldParts: 320, reservedParts: 4, availableParts: 676, infoSheet: { version: 1, text: 'Fiche', updatedAt: '2026-11-01T08:00:00.000Z' },
    openedAt: '2026-11-02T08:00:00.000Z', saleClosedAt: null, endsAt: '2028-11-02T08:00:00.000Z', closing: null, syncedAt: '2026-12-15T08:00:00.000Z',
    payoutsBlocked: null, createdAt: '2026-11-01T08:00:00.000Z', updatedAt: '2026-11-02T08:00:00.000Z',
    ...patch,
});

export const investShare = (patch: Partial<Share> = {}): Share => ({
    _id: 'd1', accountId: 'a1', accountName: 'SBC Invest 1', seq: 3, kind: 'monthly', monthKey: '2026-11', status: 'computed',
    from: '2026-11-01T05:00:00.000Z', to: '2026-12-01T05:00:00.000Z', stale: false,
    totals: {
        commissions: 100000, commissionCount: 40, reversals: 0, net: 100000, sweepXaf: 100000, sweepUsd: 0,
        sbc: 71200, sbcCut: 10000, sbcUnsold: 61200, sbcAfterEnd: 0, holders: 28790, holderCount: 34, perPart: 90,
    },
    sbcCutPct: 10, totalParts: 1000, filleuls: { signups: 12, activated: 7 }, approvedBy: null, approvedAt: null, paidAt: null,
    undeliverable: 0, blockedReason: null, createdAt: '2026-12-01T05:00:00.000Z',
    ...patch,
});

export const investPage = (patch: Partial<InvestAccountPage> = {}): InvestAccountPage => ({
    account: investAccount(), holders: 34, purchases: { paid: { count: 40, parts: 320, amount: 640000 } }, amountCollected: 640000,
    pending: { ready: 12500, waiting: 4000, inDistribution: 0, toDeduct: 0 }, monthly: [{ month: '2026-11', commissions: 100000, count: 40 }],
    filleuls: { signups: 12, activated: 7 }, openDistribution: null, checks: [{ _id: 'c1', at: '2026-12-15T01:30:00.000Z', ok: true, reasons: [] }],
    distributed: { commissions: 0, holders: 0, sbc: 0, count: 0 },
    ...patch,
});

export const investSharePage = (distribution: Share): SharePage => ({
    distribution, total: 1, page: 1, limit: 50,
    payouts: [{ userId: 'u1', name: 'Awa Ndiaye', parts: 20, amount: 1800, status: 'pending', lastError: null, paidAt: null }],
});

export const investOverview = (patch: Partial<InvestOverview> = {}): InvestOverview => ({
    totals: {
        accounts: 1, investors: 34, partsSold: 320, purchases: 40, collected: 640000, commissions: 0, paidToMembers: 0, sbcShare: 0, distributions: 0,
        resales: 0, resaleAmount: 0, resaleFees: 0, openListings: 0,
    },
    waiting: [], refundsWaiting: [], blocked: [], purchasesToLookAt: 0,
    settings: {
        sales: 'allowlist', allowlisted: 2, payouts: 'manual', maturityDays: 7, transfers: true, minTransfer: 100,
        resale: { mode: 'off', holdDays: 90, feePct: 2, minPct: 10, maxPct: 300 },
    },
    ...patch,
});

/** An answer of the service, and a refusal. */
export const ok = (data: unknown) => ({ data: { success: true, data } });
export const refusal = (status: number, code: string, message: string, details?: unknown) =>
    new AxiosError(String(status), 'ERR_BAD_REQUEST', undefined, undefined, { status, data: { success: false, code, message, details } } as AxiosResponse);

/** Opens one of the SBC Invest screens, signed in with this access to the module. */
export function renderInvest(path: string, access: 'read' | 'write' = 'write') {
    // recharts measures its container; jsdom has no ResizeObserver.
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
    const wrap = (node: ReactNode) => (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
                <AuthContext.Provider value={{ permissions: { invest: access } } as unknown as AuthContextType}>{node}</AuthContext.Provider>
            </TooltipProvider>
        </QueryClientProvider>
    );
    return render(wrap(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/sbc-invest" element={<SbcInvestPage />} />
                <Route path="/sbc-invest/nouveau" element={<SbcInvestAccountFormPage />} />
                <Route path="/sbc-invest/:id" element={<SbcInvestAccountPage />} />
                <Route path="/sbc-invest/:id/modifier" element={<SbcInvestAccountFormPage />} />
            </Routes>
        </MemoryRouter>,
    ));
}
