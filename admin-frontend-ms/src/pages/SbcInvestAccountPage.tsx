import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { HugeiconsIcon } from '@hugeicons/react';
import { PencilEdit02Icon } from '@hugeicons/core-free-icons';
import { Button, PageHeader, Panel, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui';
import { ConfirmDialog, Notice, StatusBadge, formatDate, formatMoney, formatNumber, type ConfirmOptions } from '../components/moduleKit';
import { ACTION_LABELS, actionsFor, confirmFor, missingToOpen, type AccountAction } from '../components/invest/accountActions';
import HoldersTab from '../components/invest/HoldersTab';
import InfoSheetTab from '../components/invest/InfoSheetTab';
import JournalTab from '../components/invest/JournalTab';
import { ACCOUNT_STATUS, isBeingPaid } from '../components/invest/labels';
import OverviewTab from '../components/invest/OverviewTab';
import ProvisionCard from '../components/invest/ProvisionCard';
import PurchasesList from '../components/invest/PurchasesList';
import RefundsTab from '../components/invest/RefundsTab';
import ResalesTab from '../components/invest/ResalesTab';
import { BackLink, LoadError } from '../components/invest/shared';
import SharesTab from '../components/invest/SharesTab';
import { usePermission } from '../hooks/usePermission';
import { getInvestAccount, investError, type InvestAccount } from '../services/adminInvestApi';

const TABS = ['apercu', 'fiche', 'detenteurs', 'achats', 'partages', 'reventes', 'remboursements', 'journal'] as const;
type Tab = typeof TABS[number];

/** Where a closing account stands, in a sentence. */
function closingText(a: InvestAccount): string {
    const c = a.closing;
    if (!c) return '';
    if (c.kind === 'term') return 'Le compte est arrivé à sa fin. Les dernières commissions sont partagées, puis il se ferme tout seul.';
    if (c.refundsApprovedAt) return 'Les remboursements sont validés : le service paie les membres, puis ferme le compte.';
    if (c.refundsPreparedAt) return 'Les remboursements sont calculés. Ils attendent la validation d’un administrateur.';
    return 'Les dernières commissions sont partagées, puis le service calcule ce que chaque membre récupère.';
}

/** One SBC Invest account (/sbc-invest/:id?tab=…). */
export default function SbcInvestAccountPage() {
    const { id = '' } = useParams<{ id: string }>();
    return <AccountView key={id} id={id} />;
}

function AccountView({ id }: { id: string }) {
    const location = useLocation();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [params, setParams] = useSearchParams();
    const canWrite = usePermission('invest') === 'write';
    const [confirm, setConfirm] = useState<ConfirmOptions | null>(null);
    const [sheetDraft, setSheetDraft] = useState<string | null>(null);
    const [provisioningError, setProvisioningError] = useState<string>();

    const q = useQuery({
        queryKey: ['invest', 'account', id],
        queryFn: () => getInvestAccount(id),
        enabled: !!id,
        refetchInterval: s => (isBeingPaid(s.state.data?.openDistribution?.status) ? 5000 : false),
    });
    const refresh = useCallback(() => { void queryClient.invalidateQueries({ queryKey: ['invest'] }); }, [queryClient]);

    // What the form handed over: a message, or why the SBC account could not be created.
    useEffect(() => {
        const state = location.state as { flash?: string; provisioningError?: string } | null;
        if (!state?.flash && !state?.provisioningError) return;
        if (state.flash) toast.success(state.flash);
        if (state.provisioningError) setProvisioningError(state.provisioningError);
        navigate(location.pathname + location.search, { replace: true, state: null });
    }, [location.state, location.pathname, location.search, navigate]);

    const openTab = useCallback((tab: string, shareId?: string | null) => setParams(prev => {
        const next = new URLSearchParams(prev);
        if (tab === 'apercu') next.delete('tab'); else next.set('tab', tab);
        if (shareId) next.set('partage', shareId); else next.delete('partage');
        return next;
    }, { replace: true }), [setParams]);
    const openShare = useCallback((shareId: string | null) => openTab('partages', shareId), [openTab]);

    const back = <BackLink to="/sbc-invest">Tous les comptes</BackLink>;
    if (q.isLoading) {
        return (
            <div className="space-y-6" aria-busy="true">
                {back}
                <Skeleton className="h-8 w-72" />
                <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-72" /><Skeleton className="h-72" /></div>
            </div>
        );
    }
    if (!q.data) {
        return <div className="space-y-4">{back}<Panel><LoadError error={q.error} fallback="Compte introuvable." onRetry={() => void q.refetch()} retrying={q.isFetching} /></Panel></div>;
    }

    const page = q.data;
    const a = page.account;
    const early = a.closing?.kind === 'early';
    const asked = params.get('tab') as Tab | null;
    const tab: Tab = asked && TABS.includes(asked) && (early || asked !== 'remboursements') ? asked : 'apercu';
    const editable = canWrite && a.status !== 'closing' && a.status !== 'closed';
    const missing = a.status === 'draft' ? missingToOpen(a) : [];
    const share = page.openDistribution;

    const run = async (fn: () => Promise<unknown>, success: string, fallback: string) => {
        try {
            await fn();
            toast.success(success);
        } catch (err) {
            throw new Error(investError(err, fallback));
        } finally {
            refresh();
        }
    };
    const ask = (action: AccountAction) => setConfirm(confirmFor(action, a, run));

    const description = a.status === 'draft' ? 'Rien n’est encore en vente.'
        : `${formatNumber(a.totalParts)} parts à ${formatMoney(a.unitPrice)}${a.endsAt ? ` · revenus jusqu’au ${formatDate(a.endsAt)}` : ''}`;

    return (
        <div className="space-y-6">
            <div>
                {back}
                <PageHeader
                    className="mt-2"
                    title={<span className="flex flex-wrap items-center gap-3">{a.name}<StatusBadge status={a.status} map={ACCOUNT_STATUS} /></span>}
                    description={description}
                    actions={editable ? (
                        <div className="grid w-full grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:flex sm:w-auto sm:flex-wrap sm:justify-end">
                            {actionsFor(a.status).map(action => (
                                <Button
                                    key={action}
                                    size="lg"
                                    variant={action === 'open' || action === 'resume' ? 'primary' : action === 'close' ? 'danger-ghost' : 'outline'}
                                    className="px-3 sm:px-5"
                                    disabled={action === 'open' && missing.length > 0}
                                    onClick={() => ask(action)}
                                >
                                    {ACTION_LABELS[action]}
                                </Button>
                            ))}
                            <Button asChild size="lg" variant="outline" className="px-3 sm:px-5">
                                <Link to={`/sbc-invest/${a._id}/modifier`}><HugeiconsIcon icon={PencilEdit02Icon} size={16} aria-hidden="true" />Modifier</Link>
                            </Button>
                        </div>
                    ) : undefined}
                />
            </div>

            {a.payoutsBlocked && (
                <Notice tone="danger">
                    <p className="font-medium">Les comptes ne tombent pas juste depuis le {formatDate(a.payoutsBlocked.at)} : plus rien n’est payé pour ce compte.</p>
                    <ul className="mt-1 list-disc break-words pl-5 text-fg-muted">{a.payoutsBlocked.reasons.map(r => <li key={r}>{r}</li>)}</ul>
                    <p className="mt-1">Dès que les chiffres concordent, une nouvelle vérification débloque le compte.</p>
                </Notice>
            )}
            {a.status === 'selling' && page.salesMode && page.salesMode !== 'on' && (
                <Notice tone="warning">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <span>{page.salesMode === 'off' ? 'Les membres ne voient pas encore ce compte : les ventes SBC Invest sont fermées pour tout le monde.' : 'Seuls les comptes de test voient ce compte : les ventes SBC Invest ne sont pas ouvertes à tous.'}</span>
                        <Button asChild size="lg"><Link to="/sbc-invest">{canWrite ? 'Ouvrir les ventes' : 'Voir'}</Link></Button>
                    </div>
                </Notice>
            )}
            {missing.length > 0 && canWrite && <Notice tone="info">Avant d’ouvrir la vente, il reste à {missing.join(' et à ')}.</Notice>}
            {!a.userId && a.status === 'draft' && (
                <ProvisionCard key={provisioningError ?? 'none'} account={a} error={provisioningError} canWrite={canWrite} onDone={() => { setProvisioningError(undefined); refresh(); }} />
            )}
            {a.status === 'closing' && (
                <Notice tone="warning">
                    <p>{closingText(a)}</p>
                    {a.closing?.reason && <p className="mt-1 text-fg-muted">Fermé avant la fin le {formatDate(a.closing.startedAt)} : « {a.closing.reason} »</p>}
                    {early && a.closing?.refundsPreparedAt && !a.closing.refundsApprovedAt && tab !== 'remboursements' && (
                        <Button size="lg" className="mt-2" onClick={() => openTab('remboursements')}>Voir les remboursements</Button>
                    )}
                </Notice>
            )}
            {a.status === 'closed' && (
                <Notice tone="info">Compte fermé{a.closing?.closedAt ? ` le ${formatDate(a.closing.closedAt)}` : ''}. Il reste consultable.{a.closing?.reason ? ` Raison : « ${a.closing.reason} »` : ''}</Notice>
            )}
            {share && (share.status === 'computed' || share.status === 'blocked') && tab !== 'partages' && (
                <Notice tone={share.status === 'blocked' ? 'danger' : 'warning'}>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <span>{share.status === 'blocked' ? `Le paiement du partage n° ${share.seq} est bloqué.` : `Le partage n° ${share.seq} attend une validation.`}</span>
                        <Button size="lg" onClick={() => openShare(share._id)}>Voir le partage</Button>
                    </div>
                </Notice>
            )}

            <Tabs value={tab} onValueChange={t => openTab(t)}>
                <TabsList>
                    <TabsTrigger value="apercu" className="h-11">Vue d’ensemble</TabsTrigger>
                    <TabsTrigger value="fiche" className="h-11">Fiche d’information</TabsTrigger>
                    <TabsTrigger value="detenteurs" className="h-11">Détenteurs{page.holders ? ` (${formatNumber(page.holders)})` : ''}</TabsTrigger>
                    <TabsTrigger value="achats" className="h-11">Achats</TabsTrigger>
                    {/* From a share's detail, the tab itself leads back to the list. */}
                    <TabsTrigger value="partages" className="h-11" onClick={() => { if (tab === 'partages') openShare(null); }}>Partages</TabsTrigger>
                    <TabsTrigger value="reventes" className="h-11">Reventes</TabsTrigger>
                    {early && <TabsTrigger value="remboursements" className="h-11">Remboursements</TabsTrigger>}
                    <TabsTrigger value="journal" className="h-11">Journal</TabsTrigger>
                </TabsList>
                <TabsContent value="apercu" className="mt-4"><OverviewTab page={page} canWrite={canWrite} onChanged={refresh} /></TabsContent>
                <TabsContent value="fiche" className="mt-4"><InfoSheetTab account={a} canWrite={canWrite} draft={sheetDraft} onDraft={setSheetDraft} onSaved={refresh} /></TabsContent>
                <TabsContent value="detenteurs" className="mt-4"><HoldersTab accountId={a._id} totalParts={a.totalParts} /></TabsContent>
                <TabsContent value="achats" className="mt-4"><PurchasesList accountId={a._id} /></TabsContent>
                <TabsContent value="partages" className="mt-4">
                    <SharesTab page={page} canWrite={canWrite} openId={params.get('partage')} onOpen={openShare} onChanged={refresh} />
                </TabsContent>
                <TabsContent value="reventes" className="mt-4"><ResalesTab accountId={a._id} /></TabsContent>
                {early && <TabsContent value="remboursements" className="mt-4"><RefundsTab account={a} canWrite={canWrite} onChanged={refresh} /></TabsContent>}
                <TabsContent value="journal" className="mt-4"><JournalTab accountId={a._id} /></TabsContent>
            </Tabs>

            <ConfirmDialog options={confirm} onClose={() => setConfirm(null)} />
        </div>
    );
}
