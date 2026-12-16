import { formatDate, formatMoney, formatNumber, type StatusMap } from '../moduleKit';
import { countryName } from '../../lib/countries';
import type { InvestAccountPage, InvestAuditEntry, InvestPayMethod, InvestPurchase, Share, ShareStatus } from '../../services/adminInvestApi';

/** SBC Invest: every code of the contract in plain French words. */

export const ACCOUNT_STATUS: StatusMap = {
    draft: ['En préparation', 'neutral'],
    selling: ['En vente', 'success'],
    paused: ['Vente en pause', 'warning'],
    active: ['En activité', 'primary'],
    closing: ['En cours de fermeture', 'warning'],
    closed: ['Fermé', 'neutral'],
};

export const PURCHASE_STATUS: StatusMap = {
    pending: ['En attente du paiement', 'warning'],
    paid: ['Payé', 'success'],
    failed: ['Paiement échoué', 'danger'],
    cancelled: ['Annulé', 'neutral'],
    expired: ['Pas payé à temps', 'neutral'],
    refunded: ['Remboursé', 'info'],
};

export const SHARE_STATUS: StatusMap = {
    computing: ['Calcul en cours', 'info'],
    computed: ['À valider', 'warning'],
    approved: ['Validé, paiement en cours', 'info'],
    paying: ['Paiement en cours', 'info'],
    blocked: ['Bloqué', 'danger'],
    paid: ['Payé', 'success'],
};

export const PAYOUT_STATUS: StatusMap = {
    pending: ['Pas encore payé', 'warning'],
    paid: ['Payé', 'success'],
    none: ['Moins de 1 F, reporté', 'neutral'],
    undeliverable: ['Compte introuvable', 'danger'],
};

export const REFUND_STATUS: StatusMap = {
    prepared: ['À valider', 'warning'],
    approved: ['Paiement en cours', 'info'],
    paid: ['Remboursé', 'success'],
    none: ['Rien à rendre', 'neutral'],
};

export const LISTING_STATUS: StatusMap = {
    open: ['En vente', 'success'],
    sold: ['Vendue', 'info'],
    cancelled: ['Retirée', 'neutral'],
};

export const TRADE_STATUS: StatusMap = {
    pending: ['Paiement en cours', 'warning'],
    paid: ['Payée, parts en cours de transfert', 'info'],
    completed: ['Terminée', 'success'],
    failed: ['Échouée', 'danger'],
};

export const options = (map: StatusMap) => Object.entries(map).map(([value, [label]]) => ({ value, label }));

export const METHOD_LABELS: Record<InvestPayMethod, string> = {
    balance: 'Solde SBC', mobile_money: 'Mobile Money', invest_wallet: 'Portefeuille Invest',
};

const TRADE_FAILURES: Record<string, string> = {
    SELLER_GONE: 'Le compte du vendeur n’existe plus : il n’a pas reçu son argent.',
    MEMBER_CAP_REACHED: 'L’acheteur a déjà le maximum de parts.',
    LISTING_OVER: 'L’offre n’était plus disponible.',
    INSUFFICIENT_INVEST_BALANCE: 'Portefeuille Invest de l’acheteur insuffisant.',
    TIMEOUT: 'Le paiement n’a pas abouti à temps.',
};
export const tradeFailure = (code: string) => TRADE_FAILURES[code] ?? `Refusée (${code})`;

const MEMBER_ERRORS: Record<string, string> = { USER_NOT_FOUND: 'Ce compte membre n’existe plus.' };
/** Why a member did not receive their money yet. */
export const memberError = (code: string) => MEMBER_ERRORS[code] ?? `Dernier essai refusé : ${code}`;

/** What makes a purchase worth a look, in words. */
export function purchaseAlerts(p: InvestPurchase): string[] {
    const out = p.flags.map(f => {
        if (f !== 'AMOUNT_MISMATCH') return f;
        const paid = Number(p.providerStatus?.split(':')[1]);
        return Number.isFinite(paid) ? `Montant reçu différent du prix : ${formatMoney(paid)}` : 'Montant reçu différent du prix';
    });
    if (p.refund && !p.refund.at) out.push('Remboursement pas encore confirmé');
    return out;
}

export const PAYOUT_MODE_LABELS = { off: 'Suspendu', manual: 'Préparé chaque mois, payé après validation', auto: 'Préparé et payé automatiquement' } as const;

/** Francs, with centimes when there are any ("0,90 F", "12 500 F"). */
export function formatFrancs(n: number | null | undefined): string {
    if (n == null || Number.isNaN(Number(n))) return '—';
    const v = Math.round(Number(n) * 100) / 100;
    return Number.isInteger(v) ? formatMoney(v) : `${v.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\u00a0F`;
}

/** Very small amounts keep 4 decimals (the share of one part). */
export const formatPerPart = (n: number | null | undefined) =>
    (n != null && n !== 0 && Math.abs(n) < 1 ? `${n.toLocaleString('fr-FR', { maximumFractionDigits: 4 })}\u00a0F` : formatFrancs(n));

/** "novembre 2026" from "2026-11". */
export function monthName(key: string): string {
    const [y, m] = key.split('-').map(Number);
    return y && m ? new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) : key;
}

/** "Partage n° 3 · novembre 2026" */
export const shareTitle = (s: Pick<Share, 'seq' | 'kind' | 'monthKey'>) =>
    `Partage n° ${s.seq} · ${s.monthKey ? monthName(s.monthKey) : s.kind === 'final' ? 'dernier partage' : 'demandé par un admin'}`;

export const isBeingPaid = (status?: ShareStatus | null) => status === 'approved' || status === 'paying';

export const countriesText = (codes: string[]) => (codes.length ? codes.map(c => countryName(c)).join(', ') : 'Tous les pays');

// ---------- Journal ----------

const ACTIONS: Record<string, string> = {
    'account.created': 'Compte créé',
    'account.provisioned': 'Compte SBC créé',
    'account.updated': 'Compte modifié',
    'account.info_sheet': 'Nouvelle version de la fiche d’information',
    'account.closed_early': 'Fermeture demandée avant la fin',
    'account.term_reached': 'Fin prévue du compte atteinte',
    'account.closed': 'Compte fermé',
    'sale.opened': 'Vente ouverte',
    'sale.paused': 'Vente mise en pause',
    'sale.resumed': 'Vente reprise',
    'sale.closed': 'Vente terminée',
    'purchase.started': 'Achat commencé',
    'purchase.paid': 'Achat payé',
    'purchase.cancelled': 'Achat annulé',
    'purchase.late_refund': 'Paiement arrivé trop tard, remboursé',
    'distribution.prepared': 'Partage préparé',
    'distribution.approved': 'Partage validé',
    'distribution.cancelled': 'Partage annulé',
    'distribution.retried': 'Paiement du partage relancé',
    'distribution.paid': 'Partage payé',
    'closure.refunds_prepared': 'Remboursements calculés',
    'closure.refunds_approved': 'Remboursements validés',
    'listing.created': 'Parts mises en revente',
    'listing.cancelled': 'Offre de revente retirée',
    'trade.started': 'Achat de parts à un membre commencé',
    'trade.completed': 'Parts revendues',
    'sales.opened_to_all': 'Ventes ouvertes à tous les membres',
    'sales.closed_to_all': 'Ventes fermées pour tous les membres',
    'resale.opened_to_all': 'Revente ouverte à tous les membres',
    'resale.closed_to_all': 'Revente fermée pour tous les membres',
    'wallet.transfer': 'Argent envoyé vers le solde SBC',
};
export const actionLabel = (action: string) => ACTIONS[action] ?? action;

const ROLES = { admin: 'Administrateur', member: 'Membre', system: 'Automatique' } as const;
export const roleLabel = (role: string) => ROLES[role as keyof typeof ROLES] ?? role;

type Bag = Record<string, unknown>;
const bag = (v: unknown): Bag => (v && typeof v === 'object' ? (v as Bag) : {});
const FIELDS: Record<string, (v: unknown) => string> = {
    name: v => `nom « ${String(v)} »`,
    description: () => 'description',
    totalParts: v => `${formatNumber(Number(v))} parts au total`,
    unitPrice: v => `prix ${formatMoney(Number(v))}`,
    maxPartsPerMember: v => `${formatNumber(Number(v))} parts au plus par membre`,
    maxPartsPerPurchase: v => `${formatNumber(Number(v))} parts au plus par achat`,
    sbcCutPct: v => `part de SBC ${String(v)} %`,
    durationMonths: v => `durée ${String(v)} mois`,
    allowedCountries: v => `pays : ${countriesText(Array.isArray(v) ? v.map(String) : [])}`,
};

/** The useful figures of an entry ("12 parts · 24 000 F"), or ''. */
export function auditDetails(e: InvestAuditEntry): string {
    const after = bag(e.after);
    if (e.action === 'account.updated') {
        const before = bag(e.before);
        return Object.keys(FIELDS).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map(k => FIELDS[k](after[k])).join(', ');
    }
    if (e.action === 'account.created') return `${formatNumber(Number(after.totalParts))} parts à ${formatMoney(Number(after.unitPrice))}`;
    const out: string[] = [];
    if (after.version != null) out.push(`version ${after.version}`);
    if (after.referralCode) out.push(`code ${after.referralCode}`);
    if (after.seq != null) out.push(`n° ${after.seq}`);
    if (after.parts != null) out.push(`${formatNumber(Number(after.parts))} part${Number(after.parts) > 1 ? 's' : ''}`);
    if (after.amount != null) out.push(formatMoney(Number(after.amount)));
    if (e.action.startsWith('distribution.')) {
        if (after.holders != null) out.push(`${formatMoney(Number(after.holders))} aux membres`);
        if (after.sbc != null) out.push(`${formatMoney(Number(after.sbc))} à SBC`);
    } else if (after.holders != null) out.push(`${formatNumber(Number(after.holders))} membre${Number(after.holders) > 1 ? 's' : ''}`);
    return out.join(' · ');
}

export const periodText = (s: Pick<Share, 'from' | 'to'>) => `du ${formatDate(s.from)} au ${formatDate(s.to)}`;

/** Monthly points for the chart: at least the last six months (zeros included), so a young account still shows a line. */
export function monthlyPoints(monthly: InvestAccountPage['monthly'], now = new Date()) {
    const known = new Map(monthly.map(m => [m.month, m.commissions]));
    const recent = Array.from({ length: 6 }, (_, i) => {
        const d = new Date(now.getFullYear(), now.getMonth() - (5 - i), 1);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    });
    return [...new Set([...known.keys(), ...recent])].sort().map(date => ({ date, value: known.get(date) ?? 0 }));
}
