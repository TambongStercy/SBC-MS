import type { CreateInvestAccountInput, InvestAccount, UpdateInvestAccountInput } from '../../services/adminInvestApi';

/** The account form: what is typed, the same limits as the server, and the figures of the summary. */

export interface AccountDraft {
    name: string;
    description: string;
    totalParts: string;
    unitPrice: string;
    maxSharePct: string;
    maxPartsPerPurchase: string;
    sbcCutPct: string;
    durationMonths: string;
    allowedCountries: string[];
    referralCode: string;
}
export type DraftField = keyof AccountDraft;
export type DraftErrors = Partial<Record<DraftField, string>>;

export const DRAFT_FIELDS: DraftField[] = [
    'name', 'description', 'totalParts', 'unitPrice', 'maxSharePct', 'maxPartsPerPurchase', 'sbcCutPct', 'durationMonths', 'allowedCountries', 'referralCode',
];
/** What can still change once members have bought on these terms. */
export const ON_SALE_FIELDS: DraftField[] = ['description', 'allowedCountries', 'maxPartsPerPurchase'];

export const emptyDraft = (): AccountDraft => ({
    name: '', description: '', totalParts: '', unitPrice: '', maxSharePct: '5', maxPartsPerPurchase: '', sbcCutPct: '10', durationMonths: '24', allowedCountries: [], referralCode: '',
});

/** "1 000" → 1000, "4,5" → 4.5, anything else → NaN. */
export const parseNumber = (text: string): number => {
    const t = text.replace(/\s/g, '').replace(',', '.');
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
};

/** Same rounding as the server. */
export const partsPerMember = (totalParts: number, sharePct: number) => Math.max(1, Math.floor((totalParts * sharePct) / 100));

/** The shortest percentage that gives this account's limit per member (the server keeps the number of parts only). */
export function sharePctOf(a: Pick<InvestAccount, 'totalParts' | 'maxPartsPerMember'>): string {
    const exact = (a.maxPartsPerMember / a.totalParts) * 100;
    for (let digits = 0; digits <= 6; digits++) {
        const pct = Math.min(100, Math.ceil(exact * 10 ** digits - 1e-9) / 10 ** digits);
        if (partsPerMember(a.totalParts, pct) === a.maxPartsPerMember) return String(pct).replace('.', ',');
    }
    return String(exact).replace('.', ',');
}

export const draftOf = (a: InvestAccount): AccountDraft => ({
    name: a.name, description: a.description, totalParts: String(a.totalParts), unitPrice: String(a.unitPrice), maxSharePct: sharePctOf(a),
    maxPartsPerPurchase: String(a.maxPartsPerPurchase), sbcCutPct: String(a.sbcCutPct), durationMonths: String(a.durationMonths),
    allowedCountries: [...a.allowedCountries], referralCode: '',
});

const whole = (text: string, min: number, max: number, label: string): string | undefined => {
    const n = parseNumber(text);
    return Number.isInteger(n) && n >= min && n <= max ? undefined : `${label} : un nombre entier entre ${min.toLocaleString('fr-FR')} et ${max.toLocaleString('fr-FR')}.`;
};

export function validateDraft(d: AccountDraft, { fields, maxPerMember, creating }: { fields: DraftField[]; maxPerMember?: number; creating?: boolean }): DraftErrors {
    const e: DraftErrors = {};
    const name = d.name.trim();
    if (name.length < 3 || name.length > 80) e.name = 'Le nom compte 3 à 80 caractères.';
    if (d.description.trim().length > 4000) e.description = 'La description compte 4 000 caractères au plus.';
    e.totalParts = whole(d.totalParts, 1, 1_000_000, 'Nombre de parts');
    e.unitPrice = whole(d.unitPrice, 100, 10_000_000, 'Prix d’une part');
    const pct = parseNumber(d.maxSharePct);
    if (!(pct > 0 && pct <= 100)) e.maxSharePct = 'Indiquez un pourcentage entre 0 et 100.';
    const cap = maxPerMember ?? (!e.totalParts && !e.maxSharePct ? partsPerMember(parseNumber(d.totalParts), pct) : undefined);
    if (d.maxPartsPerPurchase.trim() || !creating) e.maxPartsPerPurchase = whole(d.maxPartsPerPurchase, 1, cap ?? 1_000_000, 'Parts par achat');
    e.sbcCutPct = whole(d.sbcCutPct, 0, 50, 'Part de SBC');
    e.durationMonths = whole(d.durationMonths, 1, 120, 'Durée');
    const code = d.referralCode.trim();
    if (code && !/^[a-z0-9]{4,20}$/i.test(code)) e.referralCode = 'Le code compte 4 à 20 lettres ou chiffres, sans espace.';
    return Object.fromEntries(Object.entries(e).filter(([k, v]) => v && fields.includes(k as DraftField)));
}

export const createInput = (d: AccountDraft): CreateInvestAccountInput => ({
    name: d.name.trim(),
    description: d.description.trim(),
    totalParts: parseNumber(d.totalParts),
    unitPrice: parseNumber(d.unitPrice),
    maxSharePct: parseNumber(d.maxSharePct),
    ...(d.maxPartsPerPurchase.trim() ? { maxPartsPerPurchase: parseNumber(d.maxPartsPerPurchase) } : {}),
    sbcCutPct: parseNumber(d.sbcCutPct),
    durationMonths: parseNumber(d.durationMonths),
    allowedCountries: d.allowedCountries,
    ...(d.referralCode.trim() ? { referralCode: d.referralCode.trim().toLowerCase() } : {}),
});

/** Only what changed (the server refuses the locked fields once on sale, even unchanged). */
export function updateInput(a: InvestAccount, d: AccountDraft): UpdateInvestAccountInput {
    const before = createInput(draftOf(a));
    const after = createInput(d);
    const out: UpdateInvestAccountInput = {};
    const keys = ['name', 'description', 'totalParts', 'unitPrice', 'maxSharePct', 'maxPartsPerPurchase', 'sbcCutPct', 'durationMonths', 'allowedCountries'] as const;
    for (const k of keys) {
        const same = k === 'allowedCountries' ? [...before[k]].sort().join() === [...after[k]].sort().join() : before[k] === after[k];
        if (!same) Object.assign(out, { [k]: after[k] });
    }
    // The limit per member is worked out from the percentage: sent again when the number of parts changes.
    if (out.totalParts !== undefined) out.maxSharePct = after.maxSharePct;
    return out;
}

/** How 1 000 F of commissions would be shared, and what the sale can raise. Null fields = not typed yet. */
export function summaryOf(d: AccountDraft) {
    const ok = (n: number) => (Number.isFinite(n) && n > 0 ? n : null);
    const total = ok(parseNumber(d.totalParts));
    const price = ok(parseNumber(d.unitPrice));
    const pct = ok(parseNumber(d.maxSharePct));
    const cut = parseNumber(d.sbcCutPct);
    const cutOk = Number.isFinite(cut) && cut <= 100;
    const perMember = total && pct && pct <= 100 ? partsPerMember(total, pct) : null;
    const toParts = cutOk ? (1000 * (100 - cut)) / 100 : null;
    return {
        raised: total && price ? total * price : null,
        perMember,
        perMemberCost: perMember && price ? perMember * price : null,
        sbcOf1000: toParts === null ? null : 1000 - toParts,
        partsOf1000: toParts,
        perPartOf1000: toParts !== null && total ? toParts / total : null,
        perMemberOf1000: toParts !== null && total && perMember ? (toParts / total) * perMember : null,
    };
}
