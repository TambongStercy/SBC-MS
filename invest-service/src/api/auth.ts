import { createHash, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { adminStepUp } from '../services/clients';
import { childLogger } from '../lib/logger';

const log = childLogger('Auth');

export interface Caller {
    userId: string;
    role: string;
    /** Admin session id (admin tokens only): the step-up code is bound to it. */
    asid?: string;
}
export type AuthedRequest = Request & { caller?: Caller };

const ADMIN_ROLES = new Set(['admin', 'staff']);

const sameSecret = (presented: string, expected: string) => {
    const a = createHash('sha256').update(presented).digest();
    const b = createHash('sha256').update(expected).digest();
    return timingSafeEqual(a, b);
};

/**
 * A member or admin token (user-service's JWT; the gateway has already turned the member's
 * session cookie into this header). Expired or forged → 401.
 */
export function requireUser(req: Request, res: Response, next: NextFunction): void {
    const h = req.header('authorization') || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!token) { res.status(401).json({ success: false, message: 'Connexion requise.' }); return; }
    try {
        const p = jwt.verify(token, config.jwtSecret) as any;
        const userId = String(p.userId || p.id || '');
        if (!userId) throw new Error('no user id');
        (req as AuthedRequest).caller = { userId, role: String(p.role || 'user'), asid: p.asid ? String(p.asid) : undefined };
        next();
    } catch {
        res.status(401).json({ success: false, message: 'Session expirée. Reconnectez-vous.' });
    }
}

/**
 * Admin routes: an admin-capable role. The gateway has already checked the admin session and the
 * « invest » module (read for GET, write otherwise; admin-routes.ts).
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
    const c = (req as AuthedRequest).caller;
    if (!c || !ADMIN_ROLES.has(c.role)) {
        log.warn({ userId: c?.userId, role: c?.role }, 'admin route refused');
        res.status(403).json({ success: false, message: 'Accès refusé.' });
        return;
    }
    next();
}

/** Service-to-service calls only: `Authorization: Bearer <SERVICE_SECRET>`, compared in constant time. */
export function requireService(req: Request, res: Response, next: NextFunction): void {
    const h = req.header('authorization') || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : (req.header('x-service-secret') || '');
    if (!token || !sameSecret(token, config.serviceSecret)) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
    }
    next();
}

/**
 * The admin's own authenticator code before an action that changes what is sold (open, pause,
 * close a sale): same contract as payment-service's requireAdminStepUp. The code travels in the
 * body (`adminCode` / `adminBackupCode`) and is removed before the handler. Fails closed.
 */
export const requireAdminStepUp = (action: string) => async (req: Request, res: Response, next: NextFunction) => {
    const body: any = req.body && typeof req.body === 'object' ? req.body : {};
    const code = typeof body.adminCode === 'string' ? body.adminCode : undefined;
    const backupCode = typeof body.adminBackupCode === 'string' ? body.adminBackupCode : undefined;
    delete body.adminCode;
    delete body.adminBackupCode;
    if (!config.adminStepUpRequired) return next();
    const c = (req as AuthedRequest).caller;
    if (!c?.userId || !c.asid) {
        return res.status(403).json({ success: false, code: 'ADMIN_CODE_REQUIRED', message: 'Connectez-vous à l’administration et confirmez avec votre code d’authentification.' });
    }
    try {
        await adminStepUp({
            userId: c.userId, sid: c.asid, code, backupCode, action,
            ip: String(req.headers['x-real-ip'] || req.headers['cf-connecting-ip'] || req.ip || '').slice(0, 64),
            userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
        });
        return next();
    } catch (e: any) {
        const status = Number(e?.statusCode) || 503;
        return res.status(status).json({ success: false, code: e?.code, message: e?.message || 'Code requis.' });
    }
};
