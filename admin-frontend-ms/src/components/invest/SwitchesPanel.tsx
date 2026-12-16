import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button, Panel, PanelBody, PanelHeader } from '../ui';
import { ConfirmDialog, formatDateTime, formatNumber, type ConfirmOptions } from '../moduleKit';
import { investError, setInvestSwitch, type InvestSettings, type SwitchChange, type SwitchMode } from '../../services/adminInvestApi';
import { Bullets } from './shared';

type What = 'sales' | 'resale';

const TEXT: Record<What, {
    name: string; state: Record<SwitchMode, string>; openTitle: string; closeTitle: string; opened: string; closed: string; opens: string[]; closes: string[];
}> = {
    sales: {
        name: 'Ventes',
        state: {
            on: 'Ouvertes : tous les membres voient SBC Invest et peuvent acheter des parts.',
            allowlist: 'Réservées aux comptes de test : les autres membres ne voient pas SBC Invest.',
            off: 'Fermées : les membres ne voient pas SBC Invest, même si la vente d’un compte est ouverte.',
        },
        openTitle: 'Ouvrir les ventes à tous les membres ?', closeTitle: 'Fermer les ventes pour tous les membres ?',
        opened: 'Les ventes sont ouvertes à tous les membres.', closed: 'Les ventes sont fermées.',
        opens: ['« SBC Invest » apparaît dans le menu de tous les membres en quelques minutes.', 'Ils peuvent acheter, avec de l’argent réel, des parts de chaque compte dont la vente est ouverte.', 'Vous pourrez refermer les ventes à tout moment.'],
        closes: ['Plus personne ne peut acheter de parts à SBC, sur aucun compte.', 'Les achats déjà commencés vont au bout.', 'Les membres qui ont des parts les gardent, avec leurs revenus et leur menu.'],
    },
    resale: {
        name: 'Revente entre membres',
        state: {
            on: 'Ouverte : les membres peuvent revendre leurs parts entre eux.',
            allowlist: 'Réservée aux comptes de test.',
            off: 'Fermée : les membres ne peuvent pas revendre leurs parts.',
        },
        openTitle: 'Ouvrir la revente à tous les membres ?', closeTitle: 'Fermer la revente ?',
        opened: 'La revente est ouverte.', closed: 'La revente est fermée.',
        opens: ['Les membres peuvent mettre leurs parts en vente et acheter celles des autres.', 'Les règles de la revente (durée, frais, prix) restent celles affichées plus bas.'],
        closes: ['Plus personne ne peut mettre de parts en vente ni en acheter à un autre membre.', 'Les achats déjà payés vont au bout.'],
    },
};

/** Opens or closes the sales, and the resale, for every member. */
export default function SwitchesPanel({ settings, canWrite }: { settings: InvestSettings; canWrite: boolean }) {
    const queryClient = useQueryClient();
    const [confirm, setConfirm] = useState<ConfirmOptions | null>(null);

    const ask = (what: What, open: boolean) => {
        const t = TEXT[what];
        setConfirm({
            title: open ? t.openTitle : t.closeTitle,
            tone: open ? 'primary' : undefined,
            confirmLabel: open ? 'Ouvrir à tous' : what === 'sales' ? 'Fermer les ventes' : 'Fermer la revente',
            body: <Bullets items={open ? t.opens : t.closes} />,
            reason: open ? undefined : { label: 'Raison', required: true, minLength: 10 },
            onConfirm: async reason => {
                try {
                    await setInvestSwitch(what, open, reason || undefined);
                    toast.success(open ? t.opened : t.closed);
                } catch (err) {
                    throw new Error(investError(err, 'Le réglage n’a pas changé.'));
                } finally {
                    void queryClient.invalidateQueries({ queryKey: ['invest'] });
                }
            },
        });
    };

    const row = (what: What, mode: SwitchMode, change?: SwitchChange | null) => {
        const t = TEXT[what];
        return (
            <li className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                    <p className="font-medium text-fg">{t.name}</p>
                    <p className="text-sm text-fg-muted">{t.state[mode]}{mode === 'allowlist' ? ` (${formatNumber(settings.allowlisted)})` : ''}</p>
                    {change && <p className="mt-0.5 text-xs text-fg-muted">Changé le {formatDateTime(change.at)}{change.byName ? ` par ${change.byName}` : ''}</p>}
                </div>
                {canWrite && (
                    <div className="flex shrink-0 flex-wrap gap-2">
                        {mode !== 'on' && <Button variant="primary" size="lg" aria-label={`${t.name} : ouvrir à tous`} onClick={() => ask(what, true)}>Ouvrir à tous</Button>}
                        {mode !== 'off' && <Button variant="danger-ghost" size="lg" aria-label={`${t.name} : fermer`} onClick={() => ask(what, false)}>Fermer</Button>}
                    </div>
                )}
            </li>
        );
    };

    return (
        <Panel id="ouverture">
            <PanelHeader title="Ouverture aux membres" description="Pour toute la plateforme. Votre code d’authentification est demandé à chaque changement." />
            <PanelBody>
                <ul className="divide-y divide-line">
                    {row('sales', settings.sales, settings.salesChange)}
                    {row('resale', settings.resale.mode, settings.resaleChange)}
                </ul>
            </PanelBody>
            <ConfirmDialog options={confirm} onClose={() => setConfirm(null)} />
        </Panel>
    );
}
