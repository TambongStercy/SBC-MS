import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import * as accounts from '../services/accounts.service';
import * as overview from '../services/admin.service';
import { Actor } from '../services/audit';
import { checkAccount } from '../services/checks.service';
import { getIntentState } from '../services/clients';
import * as dist from '../services/distribution.service';
import * as life from '../services/lifecycle.service';
import * as purchases from '../services/purchase.service';
import * as resale from '../services/resale.service';
import * as revenue from '../services/revenue.service';
import { modeOf, setSwitch } from '../services/switches.service';
import * as wallet from '../services/wallet.service';
import { AuthedRequest, requireAdmin, requireAdminStepUp, requireService, requireUser } from './auth';

const log = childLogger('Routes');

/** Wraps a handler: AppError → its status and code; anything else → 500 without details. */
const h = (fn: (req: AuthedRequest, res: Response) => Promise<unknown>): RequestHandler => async (req: Request, res: Response, _next: NextFunction) => {
    try {
        const data = await fn(req as AuthedRequest, res);
        if (!res.headersSent) res.json({ success: true, data });
    } catch (err: any) {
        if (err instanceof AppError) {
            res.status(err.statusCode).json({ success: false, message: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
            return;
        }
        log.error({ message: err?.message, path: req.path }, 'request failed');
        res.status(500).json({ success: false, message: 'Erreur interne. Réessayez dans un instant.' });
    }
};

const admin = (req: AuthedRequest): Actor => ({ role: 'admin', userId: req.caller!.userId });
const member = (req: AuthedRequest) => req.caller!.userId;
const signals = (req: Request) => ({
    ip: String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.ip || ''),
    ua: String(req.headers['user-agent'] || ''),
});

export function routes(): Router {
    const r = Router();

    r.get('/health', (_req, res) => {
        const db = mongoose.connection.readyState === 1;
        res.status(db ? 200 : 503).json({ success: db, service: 'invest-service', db, salesMode: modeOf('sales') });
    });

    // ---------- internal (service secret) ----------
    /**
     * payment-service posts the result of a Mobile Money purchase here. A success is believed
     * only from payment-service's own intent state, never from the body. Non-success results
     * answer 200 (a retry would change nothing); only our own errors answer 500 (retried).
     */
    r.post('/api/invest/internal/payment-confirmation', requireService, async (req, res) => {
        try {
            const sessionId = String(req.body?.sessionId ?? '');
            let status = String(req.body?.status ?? '');
            if (!sessionId) { res.status(400).json({ success: false, message: 'sessionId required' }); return; }
            let verifiedAmount: number | undefined;
            if (status === 'SUCCEEDED' || status === 'CONFIRMED') {
                const intent = await getIntentState(sessionId);
                if (!intent || (intent.status !== 'SUCCEEDED' && intent.status !== 'CONFIRMED')) {
                    log.error({ sessionId, claimed: status, real: intent?.status ?? 'unknown' }, 'unverified success callback ignored');
                    res.json({ success: true, data: { handled: false, note: 'unverified success' } });
                    return;
                }
                status = 'SUCCEEDED';
                verifiedAmount = intent.amount;
            }
            const out = await purchases.settlePurchase({ sessionId, status, verifiedAmount });
            res.json({ success: true, data: out });
        } catch (err: any) {
            log.error({ message: err?.message }, 'payment confirmation failed');
            res.status(500).json({ success: false, message: 'Erreur interne' });
        }
    });

    /** Support desk's member card; also user-service, before an account is deleted. */
    r.get('/api/invest/internal/members/:id', requireService, h(async (req) => wallet.memberCard(req.params.id)));

    // ---------- admin (gateway: module « invest ») ----------
    const A = Router();
    A.use(requireUser, requireAdmin);
    A.get('/accounts', h(async () => accounts.adminList()));
    A.post('/accounts', h(async (req, res) => { res.status(201); return accounts.createAccount(admin(req), req.body ?? {}); }));
    A.get('/accounts/:id', h(async (req) => overview.accountPage(req.params.id)));
    A.patch('/accounts/:id', h(async (req) => accounts.updateAccount(admin(req), req.params.id, req.body ?? {})));
    A.post('/accounts/:id/provision', h(async (req) => accounts.provisionAccount(admin(req), req.params.id, req.body ?? {})));
    A.put('/accounts/:id/info-sheet', h(async (req) => accounts.setInfoSheet(admin(req), req.params.id, req.body ?? {})));
    for (const move of ['open', 'pause', 'resume', 'close-sale']) {
        A.post(`/accounts/:id/${move}`, requireAdminStepUp(`invest_${move.replace('-', '_')}`),
            h(async (req) => accounts.changeStatus(admin(req), req.params.id, move, req.body ?? {})));
    }
    A.get('/accounts/:id/holders', h(async (req) => accounts.adminHolders(req.params.id, req.query)));
    A.get('/purchases', h(async (req) => purchases.adminPurchases(req.query)));
    A.get('/overview', h(async () => overview.overview()));
    // Sales and resale for every member: opened and closed here, with the admin's code.
    A.post('/settings/:what', requireAdminStepUp('invest_switch'), h(async (req) => { await setSwitch(admin(req), req.params.what, req.body ?? {}); return overview.settings(); }));
    A.get('/audit', h(async (req) => overview.auditTrail(req.query)));
    // Sharing the revenue: prepared, checked, then approved with the admin's code.
    A.get('/accounts/:id/distributions', h(async (req) => dist.listDistributions(req.params.id)));
    A.post('/accounts/:id/distributions', h(async (req, res) => {
        const d = await dist.prepareDistribution(accounts.oid(req.params.id), { kind: 'manual', actor: admin(req) });
        if (!d) throw new AppError('Aucune commission à partager pour le moment.', 409, 'NOTHING_TO_SHARE');
        res.status(201);
        return dist.presentDistribution(d);
    }));
    A.get('/distributions/:id', h(async (req) => dist.distributionDetail(req.params.id, req.query)));
    A.post('/distributions/:id/approve', requireAdminStepUp('invest_distribution_approve'), h(async (req) => dist.presentDistribution(await dist.approveDistribution(admin(req), req.params.id))));
    A.post('/distributions/:id/retry', requireAdminStepUp('invest_distribution_retry'), h(async (req) => dist.presentDistribution(await dist.retryDistribution(admin(req), req.params.id))));
    A.post('/distributions/:id/cancel', h(async (req) => dist.cancelDistribution(admin(req), req.params.id)));
    A.post('/distributions/:id/recompute', h(async (req) => {
        const d = await dist.recomputeDistribution(admin(req), req.params.id);
        return d ? dist.presentDistribution(d) : { nothingLeft: true };
    }));
    // Early closure and its refunds.
    A.post('/accounts/:id/close', requireAdminStepUp('invest_close'), h(async (req) => life.closeEarly(admin(req), req.params.id, req.body ?? {})));
    A.get('/accounts/:id/close-refunds', h(async (req) => life.closeRefunds(req.params.id, req.query)));
    A.post('/accounts/:id/close-refunds/approve', requireAdminStepUp('invest_close_refunds'), h(async (req) => life.approveRefunds(admin(req), req.params.id)));
    A.post('/accounts/:id/check', h(async (req) => checkAccount(accounts.oid(req.params.id), { full: true })));
    A.get('/trades', h(async (req) => resale.adminTrades(req.query)));
    A.get('/listings', h(async (req) => resale.adminListings(req.query)));
    r.use('/api/invest/admin', A);

    // ---------- members ----------
    const M = Router();
    M.use(requireUser);
    M.get('/accounts', h(async (req) => purchases.listForMembers(member(req))));
    M.get('/accounts/:id', h(async (req) => purchases.accountForMember(member(req), req.params.id)));
    M.post('/accounts/:id/purchases', h(async (req, res) => {
        const out = await purchases.startPurchase(member(req), req.params.id, req.body ?? {}, signals(req));
        res.status(201);
        return out;
    }));
    M.get('/accounts/:id/revenue', h(async (req) => revenue.partRevenue(member(req), req.params.id, req.query)));
    M.get('/me/revenue', h(async (req) => revenue.myRevenue(member(req), req.query)));
    M.get('/me/holdings', h(async (req) => purchases.myHoldings(member(req))));
    M.get('/me/purchases', h(async (req) => purchases.myPurchases(member(req), req.query)));
    M.get('/me/purchases/:id', h(async (req) => purchases.myPurchase(member(req), req.params.id)));
    M.post('/me/purchases/:id/cancel', h(async (req) => purchases.cancelPurchase(member(req), req.params.id)));
    M.get('/me/summary', h(async (req) => wallet.summary(member(req))));
    M.get('/me/wallet/movements', h(async (req) => wallet.movements(member(req), req.query)));
    M.post('/me/wallet/transfer', h(async (req) => wallet.transfer(member(req), req.body ?? {})));
    M.get('/me/statements', h(async (req) => wallet.statements(member(req), req.query)));
    M.get('/me/statements/:id', h(async (req) => wallet.statement(member(req), req.params.id)));
    M.get('/market', h(async (req) => resale.market(member(req), req.query)));
    M.post('/market/:id/buy', h(async (req, res) => { const t = await resale.buyListing(member(req), req.params.id, req.body ?? {}); res.status(201); return t; }));
    M.get('/me/listings', h(async (req) => resale.myListings(member(req))));
    M.post('/me/listings', h(async (req, res) => { const l = await resale.createListing(member(req), req.body ?? {}); res.status(201); return l; }));
    M.post('/me/listings/:id/cancel', h(async (req) => resale.cancelListing(member(req), req.params.id)));
    M.get('/me/trades', h(async (req) => resale.myTrades(member(req))));
    r.use('/api/invest', M);

    return r;
}
