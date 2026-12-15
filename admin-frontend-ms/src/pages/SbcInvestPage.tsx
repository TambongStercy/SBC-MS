import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { HugeiconsIcon } from '@hugeicons/react';
import { PieChartIcon, PlusSignIcon } from '@hugeicons/core-free-icons';
import { Can } from '../components/Can';
import { Button, EmptyState, Metric, PageHeader, Panel, PanelBody, PanelHeader, ResponsiveList, Skeleton, type ListColumn } from '../components/ui';
import {
    DetailList, Money, StatusBadge, TodoAction, TodoPanel, count, formatMoney, formatNumber, plural, type TodoItem,
} from '../components/moduleKit';
import { ACCOUNT_STATUS, MODE_LABELS, PAYOUT_MODE_LABELS, formatFrancs, shareTitle } from '../components/invest/labels';
import { LoadError, PartsProgress } from '../components/invest/shared';
import { getInvestOverview, listInvestAccounts, type InvestAccount, type InvestOverview, type InvestSettings } from '../services/adminInvestApi';

/** What waits for an admin, the urgent first. */
function todoItems(o: InvestOverview, accounts: InvestAccount[]): TodoItem[] {
    const items: TodoItem[] = [];
    const name = (n: string | null) => n ?? 'un compte';
    for (const b of o.blocked) {
        items.push({
            key: `books-${b.accountId}`, count: 1, tone: 'danger', label: `${name(b.accountName)} : les comptes ne tombent pas juste`,
            hint: `Plus rien n’est payé pour ce compte. ${b.reasons.join(' ; ')}`, action: <TodoAction href={`/sbc-invest/${b.accountId}`}>Voir</TodoAction>,
        });
    }
    for (const s of o.waiting) {
        const href = `/sbc-invest/${s.accountId}?tab=partages&partage=${s._id}`;
        if (s.status === 'blocked') {
            items.push({
                key: s._id, count: 1, tone: 'danger', label: `${name(s.accountName)} : paiement du partage n° ${s.seq} bloqué`,
                hint: s.blockedReason ?? 'Vérifiez le compte, puis relancez.', action: <TodoAction href={href}>Voir</TodoAction>,
            });
        } else if (s.status === 'computed') {
            items.push({
                key: s._id, count: 1, label: `${name(s.accountName)} : ${shareTitle(s).toLowerCase()} à valider`,
                hint: `${formatMoney(s.totals?.holders)} pour ${count(s.totals?.holderCount ?? 0, 'membre')}, ${formatMoney(s.totals?.sbc)} pour SBC`,
                action: <TodoAction href={href}>Vérifier</TodoAction>,
            });
        }
    }
    for (const r of o.refundsWaiting) {
        // Already approved and being paid: nothing to do.
        if (accounts.find(a => a._id === r.accountId)?.closing?.refundsApprovedAt) continue;
        items.push({
            key: `refunds-${r.accountId}`, count: 1, label: `${name(r.accountName)} : remboursements à valider`,
            hint: `${formatMoney(r.amount)} pour ${count(r.holders, 'membre')} (compte fermé avant la fin)`,
            action: <TodoAction href={`/sbc-invest/${r.accountId}?tab=remboursements`}>Vérifier</TodoAction>,
        });
    }
    if (o.purchasesToLookAt > 0) {
        items.push({
            key: 'purchases', count: o.purchasesToLookAt, label: `${plural(o.purchasesToLookAt, 'Achat')} à regarder`,
            hint: 'Montant reçu différent du prix, ou remboursement pas encore confirmé.', action: <TodoAction href="/sbc-invest/achats">Voir</TodoAction>,
        });
    }
    for (const a of accounts.filter(x => x.status === 'draft' && !x.userId)) {
        items.push({
            key: `provision-${a._id}`, count: 1, tone: 'info', label: `${a.name} : compte SBC pas encore créé`,
            hint: 'Relancez sa création, avec un autre code si besoin.', action: <TodoAction href={`/sbc-invest/${a._id}`}>Ouvrir</TodoAction>,
        });
    }
    return items;
}

function SettingsPanel({ s }: { s: InvestSettings }) {
    const resale = s.resale;
    return (
        <Panel>
            <PanelHeader title="Réglages du service" description="Pour information : ces réglages se changent sur le serveur, pas ici." />
            <PanelBody>
                <DetailList items={[
                    ['Ventes', s.sales === 'allowlist' ? `${MODE_LABELS.allowlist} (${formatNumber(s.allowlisted)})` : s.sales === 'on' ? 'Ouvertes à tous' : 'Fermées'],
                    ['Partage des revenus', PAYOUT_MODE_LABELS[s.payouts]],
                    ['Attente avant de partager une commission', count(s.maturityDays, 'jour')],
                    ['Transferts vers le solde SBC', s.transfers ? `Ouverts, à partir de ${formatMoney(s.minTransfer)}` : 'Fermés'],
                    ['Revente entre membres', MODE_LABELS[resale.mode]],
                    resale.mode !== 'off' && ['Règles de la revente', `Après ${count(resale.holdDays, 'jour')}, frais de ${formatNumber(resale.feePct, 2)} %, prix entre ${formatNumber(resale.minPct)} % et ${formatNumber(resale.maxPct)} % du prix d’origine`],
                ]} />
            </PanelBody>
        </Panel>
    );
}

/** SBC Invest (/sbc-invest): the figures, what waits for an admin, the accounts. */
export default function SbcInvestPage() {
    const navigate = useNavigate();
    const overview = useQuery({ queryKey: ['invest', 'overview'], queryFn: getInvestOverview });
    const list = useQuery({ queryKey: ['invest', 'accounts'], queryFn: listInvestAccounts });
    const o = overview.data;
    const t = o?.totals;
    const accounts = list.data ?? [];

    const columns: ListColumn<InvestAccount>[] = [
        {
            key: 'name', header: 'Compte', cell: a => (
                <div className="min-w-0">
                    {/* A real link: opens in a new tab too. */}
                    <Link to={`/sbc-invest/${a._id}`} onClick={e => e.stopPropagation()} className="font-medium text-fg hover:text-primary">{a.name}</Link>
                    {a.referralCode && <p className="font-mono text-xs font-normal text-fg-muted">{a.referralCode}</p>}
                </div>
            ),
        },
        { key: 'status', header: 'État', cell: a => <StatusBadge status={a.status} map={ACCOUNT_STATUS} /> },
        { key: 'parts', header: 'Parts vendues', cell: a => <PartsProgress account={a} compact /> },
        { key: 'price', header: 'Prix d’une part', numeric: true, cell: a => <Money value={a.unitPrice} /> },
    ];

    return (
        <div className="space-y-6">
            <PageHeader
                className="mb-0"
                title="SBC Invest"
                description="Des comptes SBC divisés en parts : les membres achètent des parts et se partagent les commissions."
                actions={<Can module="invest" write><Button asChild variant="primary" size="lg" className="w-full sm:w-auto"><Link to="/sbc-invest/nouveau"><HugeiconsIcon icon={PlusSignIcon} size={16} aria-hidden="true" />Créer un compte</Link></Button></Can>}
            />

            {overview.isError && !o ? (
                <Panel><LoadError error={overview.error} fallback="Impossible de charger les chiffres." onRetry={() => void overview.refetch()} retrying={overview.isFetching} /></Panel>
            ) : (
                <>
                    <TodoPanel title="À traiter" items={o ? todoItems(o, accounts) : []} loading={overview.isLoading} />
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-busy={overview.isLoading || undefined}>
                        {t ? (
                            <>
                                <Metric label="Argent reçu des ventes" value={<Money value={t.collected} />} hint={`${count(t.partsSold, 'part vendue', 'parts vendues')} en ${count(t.purchases, 'achat')}`} />
                                <Metric label="Investisseurs" value={formatNumber(t.investors)} hint={`dans ${count(t.accounts, 'compte ouvert', 'comptes ouverts')}`} />
                                <Metric label="Versé aux membres" value={<Money value={t.paidToMembers} />} hint={`${formatFrancs(t.commissions)} de commissions en ${count(t.distributions, 'partage')}`} />
                                <Metric label="Gardé par SBC" value={<Money value={t.sbcShare} />} hint={t.resales ? `+ ${formatMoney(t.resaleFees)} de frais sur ${count(t.resales, 'revente')} (${formatMoney(t.resaleAmount)})` : `${count(t.openListings, 'offre')} de revente en ce moment`} />
                            </>
                        ) : Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-28" />)}
                    </div>
                </>
            )}

            <Panel>
                <PanelHeader title="Comptes" description={list.data ? count(accounts.length, 'compte') : undefined} />
                <ResponsiveList
                    rows={accounts}
                    columns={columns}
                    rowKey={a => a._id}
                    onRowClick={a => navigate(`/sbc-invest/${a._id}`)}
                    loading={list.isLoading}
                    className="border-t border-line"
                    empty={list.isError
                        ? <LoadError error={list.error} fallback="Impossible de charger les comptes." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                        : <EmptyState icon={PieChartIcon} title="Aucun compte pour l’instant" description="Créez un premier compte : il reste en préparation tant que vous n’ouvrez pas la vente." />}
                />
            </Panel>

            {o && <SettingsPanel s={o.settings} />}
        </div>
    );
}
