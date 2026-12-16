import { Notice, formatDate, formatNumber, plural, type ConfirmOptions } from '../moduleKit';
import { Bullets } from './shared';
import { closeInvestAccount, moveInvestSale, type InvestAccount, type SaleMove } from '../../services/adminInvestApi';

/** What each state change does, in plain words, for the confirmation window. */

export type AccountAction = SaleMove | 'close';

/** The actions an account's state allows, the main one first. */
export function actionsFor(status: InvestAccount['status']): AccountAction[] {
    switch (status) {
        case 'draft': return ['open'];
        case 'selling': return ['pause', 'close-sale', 'close'];
        case 'paused': return ['resume', 'close-sale', 'close'];
        case 'active': return ['close'];
        default: return [];
    }
}

export const ACTION_LABELS: Record<AccountAction, string> = {
    open: 'Ouvrir la vente', pause: 'Mettre en pause', resume: 'Reprendre la vente', 'close-sale': 'Terminer la vente', close: 'Fermer le compte',
};

const successText: Record<AccountAction, string> = {
    open: 'La vente est ouverte.', pause: 'La vente est en pause.', resume: 'La vente a repris.', 'close-sale': 'La vente est terminée.',
    close: 'La fermeture du compte a commencé.',
};

/** What is still missing before the sale can open. */
export function missingToOpen(a: InvestAccount): string[] {
    const out: string[] = [];
    if (!a.userId) out.push('créer le compte SBC (voir ci-dessous)');
    if (!a.infoSheet) out.push('écrire la fiche d’information');
    return out;
}

export function confirmFor(action: AccountAction, a: InvestAccount, run: (fn: () => Promise<unknown>, success: string, fallback: string) => Promise<void>): ConfirmOptions {
    const move = (m: SaleMove) => (reason: string) => run(() => moveInvestSale(a._id, m, reason || undefined), successText[m], 'L’état de la vente n’a pas changé.');
    const held = `${formatNumber(a.soldParts)} ${plural(a.soldParts, 'part')}`;
    switch (action) {
        case 'open':
            return {
                title: `Ouvrir la vente de « ${a.name} » ?`, tone: 'primary', confirmLabel: 'Ouvrir la vente',
                body: <Bullets items={[
                    'Les membres des pays choisis voient le compte et peuvent acheter des parts, dès que les ventes SBC Invest sont ouvertes aux membres.',
                    `Le nombre de parts, le prix, la part de SBC et la durée ne changeront plus.`,
                    `Les revenus sont partagés pendant ${formatNumber(a.durationMonths)} mois à partir de maintenant.`,
                ]} />,
                onConfirm: move('open'),
            };
        case 'pause':
            return {
                title: 'Mettre la vente en pause ?', tone: 'primary', confirmLabel: 'Mettre en pause',
                body: <Bullets items={[
                    'Personne ne peut acheter de nouvelles parts à SBC pendant la pause.',
                    'Les achats déjà commencés vont au bout.',
                    'Les membres gardent leurs parts et leurs revenus. Vous pourrez reprendre la vente.',
                ]} />,
                reason: { label: 'Raison', required: true, minLength: 10 },
                onConfirm: move('pause'),
            };
        case 'resume':
            return {
                title: 'Reprendre la vente ?', tone: 'primary', confirmLabel: 'Reprendre la vente',
                body: <Bullets items={[`Les membres peuvent de nouveau acheter. Il reste ${formatNumber(a.availableParts)} ${plural(a.availableParts, 'part')} à vendre.`]} />,
                onConfirm: move('resume'),
            };
        case 'close-sale':
            return {
                title: 'Terminer la vente ?', confirmLabel: 'Terminer la vente',
                body: <Bullets items={[
                    'SBC ne vend plus de parts de ce compte, et la vente ne pourra pas être rouverte.',
                    `Le compte continue de gagner des commissions pour les membres${a.endsAt ? `, jusqu’au ${formatDate(a.endsAt)}` : ''}.`,
                    a.totalParts > a.soldParts
                        ? `Les ${formatNumber(a.totalParts - a.soldParts)} parts non vendues restent à SBC, qui touche leurs revenus.`
                        : 'Toutes les parts sont vendues.',
                ]} />,
                reason: { label: 'Raison', required: true, minLength: 10 },
                onConfirm: move('close-sale'),
            };
        case 'close':
            return {
                title: `Fermer « ${a.name} » avant la fin ?`, confirmLabel: 'Fermer le compte',
                body: (
                    <div className="space-y-3">
                        <Notice tone="danger">
                            <strong>Cette action ne peut pas être annulée.</strong> Les membres sont remboursés ({held} {plural(a.soldParts, 'vendue')}).
                        </Notice>
                        <Bullets items={[
                            'La vente et la revente s’arrêtent tout de suite.',
                            'Les commissions déjà gagnées sont partagées une dernière fois. Les suivantes sont pour SBC.',
                            'Chaque membre récupère le prix de ses parts, moins les revenus déjà reçus de ce compte, sur son solde SBC.',
                            'Vous validerez le total des remboursements avant qu’ils partent.',
                        ]} />
                    </div>
                ),
                reason: { label: 'Raison de la fermeture', required: true, minLength: 20 },
                onConfirm: reason => run(() => closeInvestAccount(a._id, reason), successText.close, 'Le compte n’a pas pu être fermé.'),
            };
    }
}
