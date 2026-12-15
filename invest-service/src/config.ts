import dotenv from 'dotenv';
dotenv.config();

/**
 * invest-service settings (SBC Invest). See .env.example.
 * Refuses to start without its database, the service secret and the JWT secret.
 */
const req = (name: string): string => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is required`);
    return v;
};
const num = (name: string, d: number) => (Number.isFinite(Number(process.env[name])) && process.env[name] !== '' && process.env[name] !== undefined ? Number(process.env[name]) : d);
const flag = (name: string, d: boolean) => {
    const v = String(process.env[name] ?? '').trim().toLowerCase();
    if (v === 'true') return true;
    if (v === 'false') return false;
    return d;
};
/** Base URL of another service, always ending in /api (their routes live under it). */
const api = (name: string, d: string) => {
    const v = (process.env[name] || d).replace(/\/+$/, '');
    return v.endsWith('/api') ? v : `${v}/api`;
};

export type SalesMode = 'off' | 'allowlist' | 'on';
const modeOf = (name: string): SalesMode => {
    const v = String(process.env[name] || 'off').trim().toLowerCase();
    return v === 'on' || v === 'allowlist' ? v : 'off';
};
export type PayoutMode = 'off' | 'manual' | 'auto';
const payoutMode = (): PayoutMode => {
    const v = String(process.env.INVEST_PAYOUT_MODE || 'manual').trim().toLowerCase();
    return v === 'off' || v === 'auto' ? v : 'manual';
};

const port = num('PORT', 3014);

export const config = {
    port,
    mongoUri: req('MONGODB_URI'),
    serviceSecret: req('SERVICE_SECRET'),
    /** Same as user-service: member and admin tokens are verified here. */
    jwtSecret: req('JWT_SECRET'),
    /** Where payment-service sends payment results: this very process, never through the gateway. */
    selfBaseUrl: (process.env.SELF_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    services: {
        user: api('USER_SERVICE_URL', 'http://localhost:3001'),
        payment: api('PAYMENT_SERVICE_URL', 'http://localhost:3003'),
        notification: api('NOTIFICATION_SERVICE_URL', 'http://localhost:3002'),
        /** Cases for finance when the sums do not add up. Empty: logged only. */
        support: process.env.SUPPORT_SERVICE_URL ? api('SUPPORT_SERVICE_URL', '') : '',
    },
    /**
     * Kill switch for every sale (nothing else stops): `off` (default) = nobody buys;
     * `allowlist` = only INVEST_SALES_ALLOWLIST (member ids, comma-separated; preprod tests);
     * `on` = every member. Stays `off` on prod until the legal opinion and Rufus's go.
     */
    sales: {
        mode: modeOf('INVEST_SALES_MODE'),
        allowlist: new Set((process.env.INVEST_SALES_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean)),
    },
    /**
     * Sharing the commissions: `off` = nothing prepared nor paid; `manual` (default) = prepared on
     * the 1st of the month (or on demand), paid only after an admin approves; `auto` = paid at once.
     */
    payoutMode: payoutMode(),
    /** A commission is shared this many days after it arrived (support may still take it back meanwhile). */
    maturityDays: Math.max(0, num('INVEST_MATURITY_DAYS', 7)),
    /** Invest wallet → SBC balance. */
    transfersOpen: flag('INVEST_TRANSFERS_OPEN', true),
    minTransfer: Math.max(1, Math.floor(num('INVEST_MIN_TRANSFER', 100))),
    /** Resale between members: off (default) | allowlist (the sales one) | on. */
    resale: {
        mode: modeOf('INVEST_RESALE_MODE'),
        /** Parts are kept this long before they can be resold. */
        holdDays: Math.max(0, num('INVEST_RESALE_HOLD_DAYS', 90)),
        feePct: Math.min(50, Math.max(0, num('INVEST_RESALE_FEE_PCT', 2))),
        /** Price bounds, percent of the part's original price. */
        minPct: Math.max(1, num('INVEST_RESALE_MIN_PCT', 10)),
        maxPct: Math.max(1, num('INVEST_RESALE_MAX_PCT', 300)),
    },
    /** Parts stay reserved this long while the member pays. */
    reservationMinutes: Math.max(5, num('INVEST_RESERVATION_MINUTES', 30)),
    /** A purchase paid with the SBC balance needs the member's authenticator code. */
    balanceNeedsCode: flag('INVEST_BALANCE_NEEDS_CODE', true),
    /** Purchases a member may start per hour (all accounts). */
    purchasesPerHour: Math.max(1, num('INVEST_PURCHASES_PER_HOUR', 10)),
    /** The admin's own authenticator code on sale openings / closings (same switch as the other services). */
    adminStepUpRequired: flag('ADMIN_STEPUP_REQUIRED', true),
    /** Stops every background job (reservations, reconciliation, refunds, counters). */
    jobsDisabled: flag('INVEST_JOBS_DISABLED', false),
};
export type Config = typeof config;
