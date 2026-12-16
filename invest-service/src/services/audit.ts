import { Types } from 'mongoose';
import { InvestAudit } from '../database/models';
import { childLogger } from '../lib/logger';

const log = childLogger('Audit');

export interface Actor { role: 'admin' | 'member' | 'system'; userId?: string }
export const SYSTEM: Actor = { role: 'system' };

/** Never fails the action it records; a failed write is logged. */
export const audit = async (e: {
    actor: Actor; action: string; accountId?: Types.ObjectId | string; purchaseId?: Types.ObjectId | string;
    before?: unknown; after?: unknown; reason?: string;
}) => {
    try {
        await InvestAudit.create({
            actor: e.actor,
            action: e.action,
            accountId: e.accountId ? new Types.ObjectId(String(e.accountId)) : undefined,
            purchaseId: e.purchaseId ? new Types.ObjectId(String(e.purchaseId)) : undefined,
            before: e.before,
            after: e.after,
            reason: e.reason,
        });
    } catch (err: any) {
        log.error({ message: err?.message, action: e.action }, 'audit write failed');
    }
};
