import axios from 'axios';
import apiClient from '../api/apiClient';

/**
 * SBC Invest admin API (invest-service, gateway `/api/invest/admin/*`, gateway module
 * `invest`: GET = read, the rest = write). Contract: docs/invest/CONTRACT.md.
 *
 * Calls marked 🔑 need the admin's own code: apiClient asks for it (AdminCodePrompt) and sends
 * the request again by itself. Server messages are French and are shown as they are.
 * Amounts are francs (XAF); dates are ISO strings.
 */

// ---------- Types ----------

export type InvestAccountStatus = 'draft' | 'selling' | 'paused' | 'active' | 'closing' | 'closed';
export type InvestPurchaseStatus = 'pending' | 'paid' | 'failed' | 'cancelled' | 'expired' | 'refunded';
export type InvestPayMethod = 'balance' | 'mobile_money' | 'invest_wallet';
/** A « partage ». `computed` waits for an admin. */
export type ShareStatus = 'computing' | 'computed' | 'approved' | 'paying' | 'blocked' | 'paid';
export type ShareKind = 'monthly' | 'manual' | 'final';
export type SharePayoutStatus = 'pending' | 'paid' | 'none' | 'undeliverable';
export type CloseRefundStatus = 'prepared' | 'approved' | 'paid' | 'none';
export type InvestListingStatus = 'open' | 'sold' | 'cancelled';
export type InvestTradeStatus = 'pending' | 'paid' | 'completed' | 'failed';
export type SwitchMode = 'off' | 'allowlist' | 'on';

export interface InfoSheet { version: number; text: string; updatedAt: string }

export interface InvestClosing {
    kind: 'term' | 'early';
    startedAt: string;
    by?: string | null;
    reason?: string | null;
    refundsPreparedAt?: string | null;
    refundsApprovedAt?: string | null;
    closedAt?: string | null;
}

export interface BooksBlocked { at: string; reasons: string[] }

export interface InvestAccount {
    _id: string;
    name: string;
    description: string;
    status: InvestAccountStatus;
    /** The SBC account whose commissions are shared; null until it could be created. */
    userId: string | null;
    referralCode: string | null;
    requestedReferralCode: string | null;
    totalParts: number;
    unitPrice: number;
    maxPartsPerMember: number;
    maxPartsPerPurchase: number;
    sbcCutPct: number;
    durationMonths: number;
    /** ISO-2 codes; empty = every country. */
    allowedCountries: string[];
    soldParts: number;
    reservedParts: number;
    availableParts: number;
    infoSheet: InfoSheet | null;
    openedAt: string | null;
    saleClosedAt: string | null;
    endsAt: string | null;
    closing: InvestClosing | null;
    syncedAt: string | null;
    payoutsBlocked: BooksBlocked | null;
    createdAt: string;
    updatedAt: string;
}

export interface ShareTotals {
    commissions: number;
    commissionCount: number;
    reversals: number;
    net: number;
    sweepXaf: number;
    sweepUsd: number;
    sbc: number;
    sbcCut: number;
    sbcUnsold: number;
    sbcAfterEnd: number;
    holders: number;
    holderCount: number;
    perPart: number;
}

export interface Share {
    _id: string;
    accountId: string;
    accountName: string | null;
    seq: number;
    kind: ShareKind;
    monthKey: string | null;
    status: ShareStatus;
    from: string;
    to: string;
    /** A commission was taken back since it was worked out: recompute before approving. */
    stale: boolean;
    /** Not filled in yet while `computing`. */
    totals: Partial<ShareTotals> | null;
    sbcCutPct: number;
    totalParts: number;
    filleuls: { signups: number; activated: number } | null;
    approvedBy: string | null;
    approvedAt: string | null;
    paidAt: string | null;
    undeliverable: number;
    blockedReason: string | null;
    createdAt: string;
}

/** Who last opened or closed it from the admin; null while the server's own setting decides. */
export interface SwitchChange { at: string; byName: string | null }
export interface InvestSettings {
    sales: SwitchMode;
    salesChange?: SwitchChange | null;
    resaleChange?: SwitchChange | null;
    allowlisted: number;
    payouts: 'off' | 'manual' | 'auto';
    maturityDays: number;
    transfers: boolean;
    minTransfer: number;
    resale: { mode: SwitchMode; holdDays: number; feePct: number; minPct: number; maxPct: number };
}

export interface InvestOverview {
    totals: {
        accounts: number; investors: number; partsSold: number; purchases: number; collected: number;
        commissions: number; paidToMembers: number; sbcShare: number; distributions: number;
        resales: number; resaleAmount: number; resaleFees: number; openListings: number;
    };
    /** Not paid yet: to approve, being paid, or blocked. */
    waiting: Share[];
    /** To approve, or approved and being paid. */
    refundsWaiting: { accountId: string; accountName: string | null; amount: number; holders: number }[];
    /** Accounts whose books do not add up. */
    blocked: { accountId: string; accountName: string | null; at: string; reasons: string[] }[];
    purchasesToLookAt: number;
    settings: InvestSettings;
}

export interface MoneyCheck { _id?: string; at: string; ok: boolean; reasons: string[] }

export interface InvestAccountPage {
    account: InvestAccount;
    /** The sales of the whole service: closed, no member sees the account, whatever its own state. */
    salesMode?: SwitchMode;
    holders: number;
    purchases: Partial<Record<InvestPurchaseStatus, { count: number; parts: number; amount: number }>>;
    amountCollected: number;
    pending: { ready: number; waiting: number; inDistribution: number; toDeduct: number };
    monthly: { month: string; commissions: number; count: number }[];
    filleuls: { signups: number; activated: number } | null;
    openDistribution: Share | null;
    checks: MoneyCheck[];
    distributed: { commissions: number; holders: number; sbc: number; count: number };
}

export interface CreateInvestAccountInput {
    name: string;
    description: string;
    totalParts: number;
    unitPrice: number;
    maxSharePct: number;
    /** Left out: the server takes 100 at most. */
    maxPartsPerPurchase?: number;
    sbcCutPct: number;
    durationMonths: number;
    allowedCountries: string[];
    /** Left out: the server makes one up. */
    referralCode?: string;
}
/** Once on sale: `description`, `allowedCountries` and `maxPartsPerPurchase` only. */
export type UpdateInvestAccountInput = Partial<Omit<CreateInvestAccountInput, 'referralCode'>>;

export interface CreateInvestAccountResult {
    account: InvestAccount;
    provisioning: 'done' | 'failed';
    provisioningError?: string;
}

export interface Paged { total: number; page: number; limit: number }

export interface InvestHolder { userId: string; name: string | null; parts: number; reservedParts: number; firstPaidAt: string | null }
export interface InvestHoldersPage extends Paged { holders: InvestHolder[] }

export interface SharePayout {
    userId: string; name: string | null; parts: number; amount: number; status: SharePayoutStatus; lastError: string | null; paidAt: string | null;
}
export interface SharePage extends Paged { distribution: Share; payouts: SharePayout[] }

export interface CloseRefund {
    userId: string; name: string | null; parts: number; cost: number; received: number; amount: number;
    status: CloseRefundStatus; lastError: string | null; paidAt: string | null;
}
export interface CloseRefundsPage extends Paged {
    byStatus: Partial<Record<CloseRefundStatus, { count: number; amount: number }>>;
    refunds: CloseRefund[];
}

export interface InvestPurchase {
    _id: string;
    accountId: string;
    accountName: string | null;
    userId: string;
    userName?: string | null;
    parts: number;
    unitPrice: number;
    amount: number;
    method: InvestPayMethod;
    status: InvestPurchaseStatus;
    reservedUntil: string | null;
    paymentSessionId: string | null;
    /** `at` empty: the money is not back yet, the service tries again by itself. */
    refund: { reason: string; at?: string | null; uncertain?: boolean } | null;
    providerStatus: string | null;
    flags: string[];
    createdAt: string;
    settledAt: string | null;
}

export interface InvestTrade {
    _id: string; accountId: string; accountName: string | null; sellerId: string; sellerName?: string | null; buyerId: string; buyerName?: string | null;
    parts: number; pricePerPart: number; amount: number; fee: number; status: InvestTradeStatus; failure: string | null;
    createdAt: string; completedAt: string | null;
}

export interface InvestListing {
    _id: string; accountId: string; accountName: string | null; unitPrice: number | null; sellerId: string; sellerName?: string | null;
    parts: number; available: number; pricePerPart: number; status: InvestListingStatus; closedReason: string | null; createdAt: string;
}

export interface InvestAuditEntry {
    _id: string;
    actor: { role: 'admin' | 'member' | 'system'; userId?: string; name?: string | null };
    action: string;
    accountId?: string;
    before?: unknown;
    after?: unknown;
    reason?: string;
    at: string;
}

/** A list read with « Charger plus »: `next` is the cursor of the following page. */
export interface CursorPage<T> { rows: T[]; next: string | null }

export interface CheckResult { ok: boolean; reasons: string[] }

// ---------- Errors ----------

/** The server's own message when there is one; a plain French sentence otherwise. */
export function investError(err: unknown, fallback = 'L’action a échoué.'): string {
    if (axios.isAxiosError(err)) {
        const message = (err.response?.data as { message?: unknown } | undefined)?.message;
        if (typeof message === 'string' && message) return message;
        return err.response ? fallback : 'Le serveur n’a pas répondu. Vérifiez la connexion, puis réessayez.';
    }
    return err instanceof Error && err.message ? err.message : fallback;
}

/** The form field the server refused, if it names one. */
export function investErrorField(err: unknown): string | undefined {
    if (!axios.isAxiosError(err)) return undefined;
    return (err.response?.data as { details?: { field?: string } } | undefined)?.details?.field;
}

const unwrap = <T>(res: { data: { success?: boolean; data?: T; message?: string } }, fallback: string): T => {
    if (!res.data?.success) throw new Error(res.data?.message || fallback);
    return res.data.data as T;
};
const clean = (params: Record<string, unknown>) => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));

const BASE = '/invest/admin';

// ---------- Home and accounts ----------

export const getInvestOverview = async (): Promise<InvestOverview> =>
    unwrap(await apiClient.get(`${BASE}/overview`), 'Impossible de charger les chiffres.');

export const listInvestAccounts = async (): Promise<InvestAccount[]> =>
    unwrap(await apiClient.get(`${BASE}/accounts`), 'Impossible de charger les comptes.') ?? [];

export const getInvestAccount = async (id: string): Promise<InvestAccountPage> =>
    unwrap(await apiClient.get(`${BASE}/accounts/${id}`), 'Impossible de charger le compte.');

export const createInvestAccount = async (input: CreateInvestAccountInput): Promise<CreateInvestAccountResult> =>
    unwrap(await apiClient.post(`${BASE}/accounts`, input), 'Le compte n’a pas pu être créé.');

export const updateInvestAccount = async (id: string, input: UpdateInvestAccountInput): Promise<InvestAccount> =>
    unwrap(await apiClient.patch(`${BASE}/accounts/${id}`, input), 'Le compte n’a pas pu être enregistré.');

/** Tries again to create the SBC account; an empty code lets the server choose one. */
export const provisionInvestAccount = async (id: string, referralCode: string): Promise<InvestAccount> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${id}/provision`, { referralCode }), 'Le compte SBC n’a pas pu être créé.');

export const saveInfoSheet = async (id: string, text: string): Promise<InvestAccount> =>
    unwrap(await apiClient.put(`${BASE}/accounts/${id}/info-sheet`, { text }), 'La fiche n’a pas pu être enregistrée.');

export type SaleMove = 'open' | 'pause' | 'resume' | 'close-sale';
/** 🔑 A reason (10 characters) for `pause` and `close-sale`. */
export const moveInvestSale = async (id: string, move: SaleMove, reason?: string): Promise<InvestAccount> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${id}/${move}`, reason ? { reason } : {}), 'L’état de la vente n’a pas changé.');

/** 🔑 Sales or resale, for every member. Closing asks a reason of 10 characters. */
export const setInvestSwitch = async (what: 'sales' | 'resale', open: boolean, reason?: string): Promise<InvestSettings> =>
    unwrap(await apiClient.post(`${BASE}/settings/${what}`, { open, ...(reason ? { reason } : {}) }), 'Le réglage n’a pas changé.');

/** 🔑 Early closure, with a reason of 20 characters. Cannot be undone. */
export const closeInvestAccount = async (id: string, reason: string): Promise<InvestAccount> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${id}/close`, { reason }), 'Le compte n’a pas pu être fermé.');

export const checkInvestAccount = async (id: string): Promise<CheckResult> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${id}/check`, {}), 'La vérification a échoué.');

export const listInvestHolders = async (id: string, page: number): Promise<InvestHoldersPage> =>
    unwrap(await apiClient.get(`${BASE}/accounts/${id}/holders`, { params: { page } }), 'Impossible de charger les détenteurs.');

// ---------- Sharing the revenue ----------

export const listShares = async (accountId: string): Promise<Share[]> =>
    unwrap(await apiClient.get(`${BASE}/accounts/${accountId}/distributions`), 'Impossible de charger les partages.') ?? [];

/** Works it out; pays nothing. */
export const prepareShare = async (accountId: string): Promise<Share> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${accountId}/distributions`, {}), 'Le partage n’a pas pu être préparé.');

export const getShare = async (id: string, page: number): Promise<SharePage> =>
    unwrap(await apiClient.get(`${BASE}/distributions/${id}`, { params: { page } }), 'Impossible de charger le partage.');

/** 🔑 Approves, then the service pays. */
export const approveShare = async (id: string): Promise<Share> =>
    unwrap(await apiClient.post(`${BASE}/distributions/${id}/approve`, {}), 'Le partage n’a pas pu être validé.');

/** 🔑 A blocked share, or a paid one some members did not receive. */
export const retryShare = async (id: string): Promise<Share> =>
    unwrap(await apiClient.post(`${BASE}/distributions/${id}/retry`, {}), 'Le paiement n’a pas pu être relancé.');

export const cancelShare = async (id: string): Promise<{ cancelled: boolean }> =>
    unwrap(await apiClient.post(`${BASE}/distributions/${id}/cancel`, {}), 'Le partage n’a pas pu être annulé.');

/** A new share takes the old one's place, or none when nothing is left to share. */
export const recomputeShare = async (id: string): Promise<Share | null> => {
    const data = unwrap<Share | { nothingLeft: true }>(await apiClient.post(`${BASE}/distributions/${id}/recompute`, {}), 'Le partage n’a pas pu être recalculé.');
    return 'nothingLeft' in data ? null : data;
};

// ---------- Refunds of an early closure ----------

export const listCloseRefunds = async (accountId: string, page: number): Promise<CloseRefundsPage> =>
    unwrap(await apiClient.get(`${BASE}/accounts/${accountId}/close-refunds`, { params: { page } }), 'Impossible de charger les remboursements.');

/** 🔑 */
export const approveCloseRefunds = async (accountId: string): Promise<InvestAccount> =>
    unwrap(await apiClient.post(`${BASE}/accounts/${accountId}/close-refunds/approve`, {}), 'Les remboursements n’ont pas pu être validés.');

// ---------- Purchases, resales, journal ----------

export interface PurchaseQuery { accountId?: string; status?: InvestPurchaseStatus | ''; flagged?: boolean; userId?: string; before?: string | null }
export const listInvestPurchases = async ({ flagged, ...q }: PurchaseQuery): Promise<CursorPage<InvestPurchase>> => {
    const d = unwrap<{ purchases: InvestPurchase[]; next: string | null }>(
        await apiClient.get(`${BASE}/purchases`, { params: clean({ ...q, flagged: flagged ? 'true' : undefined }) }), 'Impossible de charger les achats.',
    );
    return { rows: d.purchases, next: d.next };
};

export const listInvestTrades = async (q: { accountId?: string; status?: InvestTradeStatus | ''; before?: string | null }): Promise<CursorPage<InvestTrade>> => {
    const d = unwrap<{ trades: InvestTrade[]; next: string | null }>(await apiClient.get(`${BASE}/trades`, { params: clean(q) }), 'Impossible de charger les ventes.');
    return { rows: d.trades, next: d.next };
};

/** The 100 latest; no status = the open ones. */
export const listInvestListings = async (q: { accountId?: string; status?: InvestListingStatus | '' }): Promise<InvestListing[]> =>
    unwrap<{ listings: InvestListing[] }>(await apiClient.get(`${BASE}/listings`, { params: clean(q) }), 'Impossible de charger les offres.').listings;

export const listInvestAudit = async (q: { accountId?: string; adminOnly?: boolean; before?: string | null }): Promise<CursorPage<InvestAuditEntry>> => {
    const d = unwrap<{ entries: InvestAuditEntry[]; next: string | null }>(
        await apiClient.get(`${BASE}/audit`, { params: clean({ accountId: q.accountId, before: q.before, scope: q.adminOnly ? 'admin' : undefined }) }),
        'Impossible de charger le journal.',
    );
    return { rows: d.entries, next: d.next };
};
