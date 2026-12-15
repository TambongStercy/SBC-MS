import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PieChartIcon } from '@hugeicons/core-free-icons';
import { Button, EmptyState, Panel, PanelHeader, ResponsiveList, type ListColumn } from '../ui';
import { Money, Notice, StatusBadge, formatDate, formatNumber } from '../moduleKit';
import { investError, listShares, prepareShare, type InvestAccountPage, type Share } from '../../services/adminInvestApi';
import { SHARE_STATUS, formatFrancs, isBeingPaid, periodText, shareTitle } from './labels';
import { LoadError } from './shared';
import ShareDetail from './ShareDetail';

/**
 * « Partages »: the commissions shared among the holders. « Préparer » works the figures out and
 * pays nothing; the detail shows them and lets an admin approve. `openId` comes from the address.
 */
export default function SharesTab({ page, canWrite, openId, onOpen, onChanged }: {
    page: InvestAccountPage;
    canWrite: boolean;
    openId: string | null;
    onOpen: (id: string | null) => void;
    onChanged: () => void;
}) {
    const { account: a, openDistribution: current } = page;
    const queryClient = useQueryClient();
    const [preparing, setPreparing] = useState(false);
    const list = useQuery({
        queryKey: ['invest', 'shares', a._id],
        queryFn: () => listShares(a._id),
        refetchInterval: q => (q.state.data?.some(s => isBeingPaid(s.status)) ? 5000 : false),
        enabled: !openId,
    });

    if (openId) return <ShareDetail key={openId} id={openId} account={a} canWrite={canWrite} onOpen={onOpen} onChanged={onChanged} />;

    const prepare = async () => {
        if (preparing) return;
        setPreparing(true);
        try {
            const s = await prepareShare(a._id);
            toast.success('Partage préparé. Vérifiez les chiffres avant de le valider.');
            void queryClient.invalidateQueries({ queryKey: ['invest'] });
            onOpen(s._id);
        } catch (err) {
            toast.error(investError(err, 'Le partage n’a pas pu être préparé.'), { duration: 8000 });
            onChanged();
        } finally {
            setPreparing(false);
        }
    };

    // Why a new one cannot be prepared now (the server has the last word).
    const obstacle = !a.openedAt ? 'La vente n’a pas encore été ouverte : il n’y a rien à partager.'
        : a.payoutsBlocked ? 'Les comptes ne tombent pas juste : aucun partage tant que l’écart n’est pas corrigé.'
            : current ? 'Un partage est déjà en cours : terminez-le ou annulez-le avant d’en préparer un autre.' : null;
    const canPrepare = canWrite && a.status !== 'draft' && a.status !== 'closed';

    const columns: ListColumn<Share>[] = [
        {
            key: 'title', header: 'Partage', cell: s => (
                <div className="min-w-0">
                    <p className="font-medium text-fg">{shareTitle(s)}</p>
                    <p className="text-xs font-normal text-fg-muted">{periodText(s)}</p>
                </div>
            ),
        },
        { key: 'status', header: 'État', cell: s => <StatusBadge status={s.status} map={SHARE_STATUS} /> },
        { key: 'net', header: 'Commissions', numeric: true, cell: s => formatFrancs(s.totals?.net) },
        { key: 'holders', header: 'Pour les membres', numeric: true, cell: s => <Money value={s.totals?.holders} /> },
        { key: 'count', header: 'Membres', numeric: true, cell: s => formatNumber(s.totals?.holderCount) },
        { key: 'sbc', header: 'Pour SBC', numeric: true, cell: s => <Money value={s.totals?.sbc} /> },
        { key: 'paid', header: 'Payé le', cell: s => formatDate(s.paidAt) },
    ];

    return (
        <div className="space-y-4">
            {canPrepare && obstacle && <Notice tone={a.payoutsBlocked ? 'warning' : 'info'}>{obstacle}</Notice>}
            <Panel>
                <PanelHeader
                    className="flex-col sm:flex-row"
                    title="Partages des revenus"
                    description="Le service prépare un partage au début de chaque mois. Vous pouvez aussi en préparer un maintenant : il calcule seulement, rien n’est payé avant la validation."
                    actions={canPrepare ? <Button variant="primary" size="lg" onClick={() => void prepare()} loading={preparing} disabled={!!obstacle}>Préparer un partage</Button> : undefined}
                />
                <ResponsiveList
                    rows={list.data ?? []}
                    columns={columns}
                    rowKey={s => s._id}
                    onRowClick={s => onOpen(s._id)}
                    loading={list.isLoading}
                    className="border-t border-line"
                    empty={list.isError
                        ? <LoadError error={list.error} fallback="Impossible de charger les partages." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                        : <EmptyState icon={PieChartIcon} title="Aucun partage pour l’instant" description="Le premier partage apparaît ici dès que des commissions sont prêtes." />}
                />
            </Panel>
        </div>
    );
}
