import { config } from '../config';
import { InvestSetting } from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { Actor, audit } from './audit';

const log = childLogger('Switches');

/**
 * Sales and resale, opened and closed by an admin (2026-12-16). Until an admin has chosen, the
 * .env decides (`INVEST_SALES_MODE`, `INVEST_RESALE_MODE`: off | allowlist | on); afterwards the
 * admin's choice wins. Read from memory on every request, refreshed every few seconds so that
 * several processes agree; a failed refresh keeps the last known choice.
 */
export type Switch = 'sales' | 'resale';
type Mode = 'off' | 'allowlist' | 'on';
interface Choice { mode: 'off' | 'on'; at: Date; by: string | null }

const REFRESH_MS = 5_000;
let chosen: Partial<Record<Switch, Choice>> = {};
let timer: NodeJS.Timeout | null = null;

export const refreshSwitches = async () => {
    const rows = await InvestSetting.find({ _id: { $in: ['sales', 'resale'] } }).lean();
    chosen = Object.fromEntries(rows.map((r) => [r._id, { mode: r.mode, at: r.at, by: r.by ?? null }]));
};
/** Read once before serving, then kept up to date. */
export const startSwitches = async () => {
    await refreshSwitches();
    timer ??= setInterval(() => { refreshSwitches().catch((e) => log.error({ message: e?.message }, 'switches not refreshed: last known kept')); }, REFRESH_MS);
    timer.unref();
};

export const modeOf = (what: Switch): Mode => chosen[what]?.mode ?? config[what].mode;
export const changeOf = (what: Switch) => chosen[what] ?? null;
export const isOpenFor = (what: Switch, userId: string) => {
    const mode = modeOf(what);
    return mode === 'on' || (mode === 'allowlist' && config.sales.allowlist.has(userId));
};

/** Opens to every member, or closes to everyone. Closing needs a reason. */
export const setSwitch = async (actor: Actor, what: string, body: Record<string, any>) => {
    if (what !== 'sales' && what !== 'resale') throw new AppError('Réglage inconnu.', 404, 'NOT_FOUND');
    if (typeof body?.open !== 'boolean') throw new AppError('Indiquez s’il faut ouvrir ou fermer.', 400, 'BAD_REQUEST');
    const reason = String(body.reason ?? '').trim().slice(0, 500);
    if (!body.open && reason.length < 10) throw new AppError('Donnez une raison (10 caractères au moins).', 400, 'REASON_REQUIRED');
    const before = modeOf(what);
    const mode = body.open ? 'on' as const : 'off' as const;
    await InvestSetting.updateOne({ _id: what }, { $set: { mode, at: new Date(), by: actor.userId ?? null } }, { upsert: true });
    await refreshSwitches();
    if (before !== mode) await audit({ actor, action: `${what}.${body.open ? 'opened_to_all' : 'closed_to_all'}`, before: { mode: before }, after: { mode }, reason: reason || undefined });
    log.warn({ what, before, mode, by: actor.userId }, 'switch changed by an admin');
};
