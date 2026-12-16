import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Badge, Button, Metric, Panel, PanelBody, PanelHeader } from '../ui';
import { DateText, DetailList, Money, TrendChart, count, formatDate, formatDateTime, formatNumber, plural } from '../moduleKit';
import { usePermission } from '../../hooks/usePermission';
import { checkInvestAccount, investError, type InvestAccountPage } from '../../services/adminInvestApi';
import { countriesText, formatFrancs, monthlyPoints } from './labels';
import { CopyText, PartsProgress } from './shared';

/** « Vue d’ensemble »: the sale, the commissions, what was shared, and the last checks. */
export default function OverviewTab({ page, canWrite, onChanged }: { page: InvestAccountPage; canWrite: boolean; onChanged: () => void }) {
    const { account: a, pending, distributed, filleuls } = page;
    const canOpenMember = usePermission('members') !== 'none';
    const [checking, setChecking] = useState(false);
    const points = useMemo(() => monthlyPoints(page.monthly), [page.monthly]);

    const check = async () => {
        setChecking(true);
        try {
            const r = await checkInvestAccount(a._id);
            if (r.ok) toast.success('Les comptes tombent juste.');
            else toast.error(`Les comptes ne tombent pas juste : ${r.reasons.join(' ; ')}`, { duration: 10_000 });
        } catch (err) {
            toast.error(investError(err, 'La vérification a échoué.'));
        } finally {
            setChecking(false);
            onChanged();
        }
    };

    return (
        <div className="space-y-4">
            <div className="grid gap-4 lg:grid-cols-2">
                <Panel>
                    <PanelHeader title="Vente des parts" />
                    <PanelBody className="space-y-4">
                        <PartsProgress account={a} />
                        <DetailList items={[
                            ['Argent reçu des ventes', <Money key="m" value={page.amountCollected} />],
                            ['Détenteurs', formatNumber(page.holders)],
                            ['Parts réservées (paiement en cours)', formatNumber(a.reservedParts)],
                            ['Parts encore disponibles', formatNumber(a.availableParts)],
                            ['Prix d’une part', <Money key="p" value={a.unitPrice} />],
                            ['Au plus par membre', count(a.maxPartsPerMember, 'part')],
                            ['Au plus par achat', count(a.maxPartsPerPurchase, 'part')],
                            ['Pays', countriesText(a.allowedCountries)],
                        ]} />
                    </PanelBody>
                </Panel>
                <Panel>
                    <PanelHeader title="Le compte" />
                    <PanelBody className="space-y-4">
                        <DetailList items={[
                            ['Code de parrainage', a.referralCode ? <CopyText key="c" value={a.referralCode} done="Code de parrainage copié." /> : 'Pas encore créé'],
                            !!a.userId && canOpenMember && ['Compte SBC', <Link key="u" to={`/userpage/${a.userId}`} className="text-primary underline-offset-4 hover:underline">Ouvrir sa fiche membre</Link>],
                            !!a.openedAt && ['Filleuls depuis l’ouverture', filleuls
                                ? `${count(filleuls.signups, 'inscrit')}, dont ${count(filleuls.activated, 'abonné')}`
                                : 'Chiffre indisponible pour l’instant'],
                            ['Part de SBC sur les commissions', `${formatNumber(a.sbcCutPct)} %`],
                            ['Durée', `${formatNumber(a.durationMonths)} mois`],
                            ['Créé le', formatDate(a.createdAt)],
                            ['Vente ouverte le', a.openedAt ? formatDate(a.openedAt) : 'Pas encore'],
                            !!a.saleClosedAt && ['Vente terminée le', formatDate(a.saleClosedAt)],
                            !!a.endsAt && ['Fin des revenus', formatDate(a.endsAt)],
                            !!a.syncedAt && ['Commissions lues', <DateText key="s" value={a.syncedAt} />],
                        ]} />
                    </PanelBody>
                </Panel>
            </div>

            <section className="space-y-3" aria-label="Commissions">
                <h2 className="text-sm font-semibold text-fg">Commissions à partager</h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    <Metric label="Prêtes" value={formatFrancs(pending.ready)} hint="Elles entrent dans le prochain partage." />
                    <Metric label="En attente" value={formatFrancs(pending.waiting)} hint="Trop récentes : le support peut encore les reprendre." />
                    <Metric label="Dans un partage" value={formatFrancs(pending.inDistribution)} hint="Partage préparé, pas encore payé." />
                    <Metric label="À déduire" value={formatFrancs(pending.toDeduct)} hint="Reprises par le support après un partage." />
                </div>
            </section>

            <Panel>
                <TrendChart title="Commissions par mois" kind="money" points={points} emptyText="Aucune commission pour l’instant." />
            </Panel>

            <div className="grid gap-4 lg:grid-cols-2">
                <Panel>
                    <PanelHeader title="Déjà partagé" description={distributed.count ? `${count(distributed.count, 'partage payé', 'partages payés')}` : 'Aucun partage payé pour l’instant.'} />
                    <PanelBody>
                        <DetailList items={[
                            ['Commissions partagées', formatFrancs(distributed.commissions)],
                            ['Versé aux membres', <Money key="h" value={distributed.holders} />],
                            ['Gardé par SBC', <Money key="s" value={distributed.sbc} />],
                        ]} />
                    </PanelBody>
                </Panel>
                <Panel>
                    <PanelHeader
                        title="Vérification des comptes"
                        description="Chaque nuit, le service vérifie que commissions, partages et parts tombent juste."
                        actions={canWrite && a.openedAt ? <Button size="md" className="h-11 sm:h-9" onClick={() => void check()} loading={checking}>Vérifier les comptes</Button> : undefined}
                    />
                    <PanelBody>
                        {page.checks.length === 0 ? <p className="text-sm text-fg-muted">Aucune vérification pour l’instant.</p> : (
                            <ul className="divide-y divide-line rounded-panel border border-line">
                                {page.checks.slice(0, 5).map(c => (
                                    <li key={c._id ?? c.at} className="space-y-1 px-4 py-2.5">
                                        <div className="flex items-center justify-between gap-3 text-sm">
                                            <span className="text-fg-muted">{formatDateTime(c.at)}</span>
                                            <Badge tone={c.ok ? 'success' : 'danger'}>{c.ok ? 'Tout est juste' : `${formatNumber(c.reasons.length)} ${plural(c.reasons.length, 'écart')}`}</Badge>
                                        </div>
                                        {!c.ok && <p className="break-words text-xs text-fg-muted">{c.reasons.join(' ; ')}</p>}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </PanelBody>
                </Panel>
            </div>
        </div>
    );
}
