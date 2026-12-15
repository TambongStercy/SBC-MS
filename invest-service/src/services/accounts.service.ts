import { Types } from 'mongoose';
import { AccountStatus, IInvestAccount, InvestAccount, InvestHolding, InvestPurchase, PurchaseStatus } from '../database/models';
import { AppError } from '../lib/errors';
import { childLogger } from '../lib/logger';
import { Actor, audit } from './audit';
import { createAccountUser, memberNames } from './clients';

const log = childLogger('Accounts');

export const oid = (v: unknown, what = 'Compte') => {
    if (!Types.ObjectId.isValid(String(v))) throw new AppError(`${what} introuvable.`, 404, 'NOT_FOUND');
    return new Types.ObjectId(String(v));
};

/** Field names as the admin form shows them. */
const LABEL: Record<string, string> = {
    totalParts: 'Nombre de parts', unitPrice: 'Prix d’une part', maxPartsPerPurchase: 'Maximum de parts par achat', sbcCutPct: 'Part de SBC (%)', durationMonths: 'Durée en mois',
};
const STATUS_LABEL: Record<string, string> = { draft: 'en préparation', selling: 'en vente', paused: 'en pause', active: 'vente terminée', closing: 'en cours de fermeture', closed: 'fermé' };
export const badStatus = (status: string) => new AppError(`Impossible : ce compte est « ${STATUS_LABEL[status] ?? status} ».`, 409, 'BAD_STATUS');

const int = (v: unknown, name: string, min: number, max: number, d?: number): number => {
    if ((v === undefined || v === null || v === '') && d !== undefined) return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new AppError(`${LABEL[name] ?? name} : un nombre entier entre ${min.toLocaleString('fr-FR')} et ${max.toLocaleString('fr-FR')}.`, 400, 'BAD_REQUEST', { field: name });
    return n;
};

const countries = (v: unknown): string[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new AppError('Pays : une liste de codes à deux lettres.', 400, 'BAD_REQUEST', { field: 'allowedCountries' });
    const out = [...new Set(v.map((c) => String(c).trim().toUpperCase()))];
    if (out.some((c) => !/^[A-Z]{2}$/.test(c))) throw new AppError('Pays : codes à deux lettres (CM, CI, BJ…).', 400, 'BAD_REQUEST', { field: 'allowedCountries' });
    return out;
};

const text = (v: unknown, name: string, min: number, max: number) => {
    const s = String(v ?? '').trim();
    if (s.length < min || s.length > max) throw new AppError(`${name} : entre ${min} et ${max} caractères.`, 400, 'BAD_REQUEST', { field: name });
    return s;
};

export const available = (a: Pick<IInvestAccount, 'totalParts' | 'soldParts' | 'reservedParts'>) =>
    Math.max(0, a.totalParts - a.soldParts - a.reservedParts);

/** End date: the months counted from the opening. */
export const endDate = (openedAt: Date, months: number) => {
    const d = new Date(openedAt);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
    return d;
};

/** What the admin sees of an account. */
export const presentAdmin = (a: IInvestAccount) => ({
    _id: String(a._id),
    name: a.name,
    description: a.description,
    status: a.status,
    userId: a.userId ? String(a.userId) : null,
    referralCode: a.referralCode ?? null,
    requestedReferralCode: a.requestedReferralCode ?? null,
    totalParts: a.totalParts,
    unitPrice: a.unitPrice,
    maxPartsPerMember: a.maxPartsPerMember,
    maxPartsPerPurchase: a.maxPartsPerPurchase,
    sbcCutPct: a.sbcCutPct,
    durationMonths: a.durationMonths,
    allowedCountries: a.allowedCountries,
    soldParts: a.soldParts,
    reservedParts: a.reservedParts,
    availableParts: available(a),
    infoSheet: a.infoSheet ? { version: a.infoSheet.version, text: a.infoSheet.text, updatedAt: a.infoSheet.updatedAt } : null,
    openedAt: a.openedAt ?? null,
    saleClosedAt: a.saleClosedAt ?? null,
    endsAt: a.endsAt ?? null,
    closing: a.closing ?? null,
    syncedAt: a.syncedAt ?? null,
    payoutsBlocked: a.payoutsBlocked?.at ? a.payoutsBlocked : null,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
});

/** What a member sees: no SBC account id, no referral code (SBC alone promotes it). */
export const presentPublic = (a: IInvestAccount, withSheet = false) => ({
    _id: String(a._id),
    name: a.name,
    description: a.description,
    status: a.status,
    totalParts: a.totalParts,
    unitPrice: a.unitPrice,
    soldParts: a.soldParts,
    availableParts: a.status === AccountStatus.SELLING ? available(a) : 0,
    maxPartsPerMember: a.maxPartsPerMember,
    maxPartsPerPurchase: a.maxPartsPerPurchase,
    sbcCutPct: a.sbcCutPct,
    durationMonths: a.durationMonths,
    allowedCountries: a.allowedCountries,
    infoSheetVersion: a.infoSheet?.version ?? null,
    ...(withSheet ? { infoSheet: a.infoSheet ? { version: a.infoSheet.version, text: a.infoSheet.text, updatedAt: a.infoSheet.updatedAt } : null } : {}),
    openedAt: a.openedAt ?? null,
    endsAt: a.endsAt ?? null,
    /** Closed by SBC before its term. */
    endedEarly: a.closing?.kind === 'early',
});

// ---------------- admin: create, edit, sale states ----------------

/** Asks user-service for the SBC account (idempotent there); the account stays a draft without it. */
const provisionUser = async (a: IInvestAccount): Promise<IInvestAccount> => {
    if (a.userId) return a;
    const u = await createAccountUser({ accountId: String(a._id), name: `SBC Invest — ${a.name}`, referralCode: a.requestedReferralCode });
    const updated = await InvestAccount.findOneAndUpdate(
        { _id: a._id, userId: null },
        { $set: { userId: new Types.ObjectId(u.userId), referralCode: u.referralCode } },
        { new: true },
    );
    return updated ?? (await InvestAccount.findById(a._id))!;
};

export const createAccount = async (actor: Actor, body: Record<string, any>) => {
    const totalParts = int(body.totalParts, 'totalParts', 1, 1_000_000);
    const sharePct = Number(body.maxSharePct ?? 5);
    if (!(sharePct > 0 && sharePct <= 100)) throw new AppError('maxSharePct : entre 0 et 100.', 400, 'BAD_REQUEST', { field: 'maxSharePct' });
    const maxPartsPerMember = Math.max(1, Math.floor((totalParts * sharePct) / 100));
    const requestedReferralCode = body.referralCode ? String(body.referralCode).trim().toLowerCase() : null;
    if (requestedReferralCode && !/^[a-z0-9]{4,20}$/.test(requestedReferralCode)) {
        throw new AppError('Le code de parrainage doit faire 4 à 20 lettres ou chiffres, sans espace.', 400, 'BAD_REFERRAL_CODE');
    }
    const a = await InvestAccount.create({
        name: text(body.name, 'name', 3, 80),
        description: String(body.description ?? '').trim().slice(0, 4000),
        totalParts,
        unitPrice: int(body.unitPrice, 'unitPrice', 100, 10_000_000),
        maxPartsPerMember,
        maxPartsPerPurchase: int(body.maxPartsPerPurchase, 'maxPartsPerPurchase', 1, maxPartsPerMember, Math.min(maxPartsPerMember, 100)),
        sbcCutPct: int(body.sbcCutPct, 'sbcCutPct', 0, 50, 10),
        durationMonths: int(body.durationMonths, 'durationMonths', 1, 120, 24),
        allowedCountries: countries(body.allowedCountries),
        requestedReferralCode,
        createdBy: actor.userId ?? 'unknown',
    });
    await audit({ actor, action: 'account.created', accountId: a._id, after: presentAdmin(a) });
    let account: IInvestAccount = a;
    let provisioning: 'done' | 'failed' = 'done';
    let provisioningError: string | undefined;
    try {
        account = await provisionUser(a);
    } catch (err: any) {
        provisioning = 'failed';
        provisioningError = err?.message;
        log.warn({ accountId: String(a._id), message: err?.message }, 'SBC account not created yet');
    }
    return { account: presentAdmin(account), provisioning, provisioningError };
};

/** Retries the SBC account creation of a draft (user-service was down, or the code was taken). */
export const provisionAccount = async (actor: Actor, id: string, body: Record<string, any>) => {
    const a = await InvestAccount.findById(oid(id));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (a.userId) return presentAdmin(a);
    if (body?.referralCode !== undefined) {
        const code = body.referralCode ? String(body.referralCode).trim().toLowerCase() : null;
        if (code && !/^[a-z0-9]{4,20}$/.test(code)) throw new AppError('Le code de parrainage doit faire 4 à 20 lettres ou chiffres, sans espace.', 400, 'BAD_REFERRAL_CODE');
        a.requestedReferralCode = code;
        await InvestAccount.updateOne({ _id: a._id }, { $set: { requestedReferralCode: code } });
    }
    const done = await provisionUser(a);
    await audit({ actor, action: 'account.provisioned', accountId: a._id, after: { userId: String(done.userId), referralCode: done.referralCode } });
    return presentAdmin(done);
};

/**
 * Edits. A draft: everything. Once on sale, the terms members bought on (parts, price, cut,
 * duration, per-member cap) are frozen; the description, countries and per-purchase cap stay editable.
 */
export const updateAccount = async (actor: Actor, id: string, body: Record<string, any>) => {
    const a = await InvestAccount.findById(oid(id));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (a.status === AccountStatus.CLOSED || a.status === AccountStatus.CLOSING) throw new AppError('Compte fermé.', 409, 'ACCOUNT_CLOSED');
    const before = presentAdmin(a);
    const set: Record<string, unknown> = {};
    const frozen = ['totalParts', 'unitPrice', 'maxSharePct', 'sbcCutPct', 'durationMonths', 'name'];
    if (a.status !== AccountStatus.DRAFT) {
        const tried = frozen.filter((f) => body[f] !== undefined);
        if (tried.length) throw new AppError('Les conditions de vente ne changent plus une fois la vente ouverte.', 409, 'TERMS_LOCKED', { fields: tried });
    } else {
        if (body.name !== undefined) set.name = text(body.name, 'name', 3, 80);
        if (body.totalParts !== undefined) set.totalParts = int(body.totalParts, 'totalParts', 1, 1_000_000);
        if (body.unitPrice !== undefined) set.unitPrice = int(body.unitPrice, 'unitPrice', 100, 10_000_000);
        if (body.sbcCutPct !== undefined) set.sbcCutPct = int(body.sbcCutPct, 'sbcCutPct', 0, 50);
        if (body.durationMonths !== undefined) set.durationMonths = int(body.durationMonths, 'durationMonths', 1, 120);
        const total = (set.totalParts as number) ?? a.totalParts;
        if (body.maxSharePct !== undefined || set.totalParts !== undefined) {
            const pct = Number(body.maxSharePct ?? (a.maxPartsPerMember / a.totalParts) * 100);
            if (!(pct > 0 && pct <= 100)) throw new AppError('maxSharePct : entre 0 et 100.', 400, 'BAD_REQUEST', { field: 'maxSharePct' });
            set.maxPartsPerMember = Math.max(1, Math.floor((total * pct) / 100));
        }
    }
    if (body.description !== undefined) set.description = String(body.description ?? '').trim().slice(0, 4000);
    if (body.allowedCountries !== undefined) set.allowedCountries = countries(body.allowedCountries);
    const perMember = (set.maxPartsPerMember as number) ?? a.maxPartsPerMember;
    if (body.maxPartsPerPurchase !== undefined) set.maxPartsPerPurchase = int(body.maxPartsPerPurchase, 'maxPartsPerPurchase', 1, perMember);
    else if (a.maxPartsPerPurchase > perMember) set.maxPartsPerPurchase = perMember;
    if (Object.keys(set).length === 0) return before;
    // Conditional on the status read above: a sale opened meanwhile keeps its terms.
    const updated = await InvestAccount.findOneAndUpdate({ _id: a._id, status: a.status }, { $set: set }, { new: true });
    if (!updated) throw new AppError('Le compte a changé entre-temps. Rechargez la page.', 409, 'CONFLICT');
    await audit({ actor, action: 'account.updated', accountId: a._id, before, after: presentAdmin(updated) });
    return presentAdmin(updated);
};

/** A new version of the information sheet members accept before buying. */
export const setInfoSheet = async (actor: Actor, id: string, body: Record<string, any>) => {
    const sheet = text(body?.text, 'text', 200, 30_000);
    const a = await InvestAccount.findById(oid(id));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (a.status === AccountStatus.CLOSED || a.status === AccountStatus.CLOSING) throw new AppError('Compte fermé.', 409, 'ACCOUNT_CLOSED');
    const version = (a.infoSheet?.version ?? 0) + 1;
    const updated = await InvestAccount.findOneAndUpdate(
        { _id: a._id, 'infoSheet.version': a.infoSheet?.version ?? { $exists: false } },
        { $set: { infoSheet: { version, text: sheet, updatedAt: new Date(), updatedBy: actor.userId ?? 'unknown' } } },
        { new: true },
    );
    if (!updated) throw new AppError('La fiche a changé entre-temps. Rechargez la page.', 409, 'CONFLICT');
    await audit({ actor, action: 'account.info_sheet', accountId: a._id, after: { version } });
    return presentAdmin(updated);
};

const TRANSITIONS: Record<string, { from: AccountStatus[]; to: AccountStatus; action: string }> = {
    open: { from: [AccountStatus.DRAFT], to: AccountStatus.SELLING, action: 'sale.opened' },
    pause: { from: [AccountStatus.SELLING], to: AccountStatus.PAUSED, action: 'sale.paused' },
    resume: { from: [AccountStatus.PAUSED], to: AccountStatus.SELLING, action: 'sale.resumed' },
    'close-sale': { from: [AccountStatus.SELLING, AccountStatus.PAUSED], to: AccountStatus.ACTIVE, action: 'sale.closed' },
};

export const changeStatus = async (actor: Actor, id: string, move: string, body: Record<string, any>) => {
    const t = TRANSITIONS[move];
    if (!t) throw new AppError('Action inconnue.', 404, 'NOT_FOUND');
    const a = await InvestAccount.findById(oid(id));
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    if (!t.from.includes(a.status)) throw badStatus(a.status);
    if (move === 'open') {
        if (!a.userId) throw new AppError('Le compte SBC n’existe pas encore : relancez sa création.', 409, 'NOT_PROVISIONED');
        if (!a.infoSheet) throw new AppError('Écrivez la fiche d’information avant d’ouvrir la vente.', 409, 'INFO_SHEET_MISSING');
    }
    const reason = String(body?.reason ?? '').trim();
    if (move !== 'open' && move !== 'resume' && reason.length < 10) {
        throw new AppError('Indiquez la raison (10 caractères au moins).', 400, 'REASON_REQUIRED');
    }
    const now = new Date();
    const set: Record<string, unknown> = { status: t.to };
    if (move === 'open') { set.openedAt = now; set.endsAt = endDate(now, a.durationMonths); }
    if (move === 'close-sale') set.saleClosedAt = now;
    const updated = await InvestAccount.findOneAndUpdate({ _id: a._id, status: a.status }, { $set: set }, { new: true });
    if (!updated) throw new AppError('Le compte a changé entre-temps. Rechargez la page.', 409, 'CONFLICT');
    await audit({ actor, action: t.action, accountId: a._id, before: { status: a.status }, after: { status: t.to }, reason: reason || undefined });
    return presentAdmin(updated);
};

// ---------------- reads ----------------

export const adminList = async () => {
    const rows = await InvestAccount.find({}).sort({ createdAt: -1 }).limit(200).lean();
    return rows.map((a) => presentAdmin(a as IInvestAccount));
};

export const adminDetail = async (id: string) => {
    const a = await InvestAccount.findById(oid(id)).lean();
    if (!a) throw new AppError('Compte introuvable.', 404, 'NOT_FOUND');
    const [holders, byStatus] = await Promise.all([
        InvestHolding.countDocuments({ accountId: a._id, parts: { $gt: 0 } }),
        InvestPurchase.aggregate([
            { $match: { accountId: a._id } },
            { $group: { _id: '$status', count: { $sum: 1 }, parts: { $sum: '$parts' }, amount: { $sum: '$amount' } } },
        ]),
    ]);
    const purchases = Object.fromEntries(byStatus.map((r: any) => [r._id, { count: r.count, parts: r.parts, amount: r.amount }]));
    return { account: presentAdmin(a as IInvestAccount), holders, purchases, amountCollected: purchases[PurchaseStatus.PAID]?.amount ?? 0 };
};

/** Holders, most parts first, with their names (one user-service call per page). */
export const adminHolders = async (id: string, q: Record<string, any>) => {
    const accountId = oid(id);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50));
    const page = Math.max(1, Number(q.page) || 1);
    const [rows, total] = await Promise.all([
        InvestHolding.find({ accountId, parts: { $gt: 0 } }).sort({ parts: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        InvestHolding.countDocuments({ accountId, parts: { $gt: 0 } }),
    ]);
    const names = await memberNames(rows.map((r) => r.userId));
    return {
        total, page, limit,
        holders: rows.map((r) => ({ userId: String(r.userId), name: names.get(String(r.userId)) ?? null, parts: r.parts, reservedParts: r.reservedParts, firstPaidAt: r.firstPaidAt ?? null })),
    };
};
