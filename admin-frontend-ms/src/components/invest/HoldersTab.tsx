import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { UserGroupIcon } from '@hugeicons/core-free-icons';
import { EmptyState, Pagination, Panel, PanelHeader, ResponsiveList, type ListColumn } from '../ui';
import { count, formatDate, formatNumber, formatPercent } from '../moduleKit';
import { listInvestHolders, type InvestHolder } from '../../services/adminInvestApi';
import { LoadError, MemberName } from './shared';

/** « Détenteurs »: who holds parts, the biggest first. */
export default function HoldersTab({ accountId, totalParts }: { accountId: string; totalParts: number }) {
    const [page, setPage] = useState(1);
    const list = useQuery({
        queryKey: ['invest', 'holders', accountId, page],
        queryFn: () => listInvestHolders(accountId, page),
        placeholderData: prev => prev,
    });
    const { holders = [], total = 0, limit = 50 } = list.data ?? {};

    const columns: ListColumn<InvestHolder>[] = [
        { key: 'name', header: 'Membre', cell: h => <MemberName userId={h.userId} name={h.name} /> },
        { key: 'parts', header: 'Parts', numeric: true, cell: h => formatNumber(h.parts) },
        { key: 'share', header: 'Partie du compte', numeric: true, cell: h => formatPercent(totalParts ? h.parts / totalParts : 0, 2) },
        { key: 'reserved', header: 'Parts réservées', numeric: true, cell: h => formatNumber(h.reservedParts) },
        { key: 'since', header: 'Premier achat', cell: h => formatDate(h.firstPaidAt) },
    ];

    return (
        <Panel>
            <PanelHeader title="Détenteurs" description={list.data ? `${count(total, 'membre')} avec des parts` : undefined} />
            <div className={list.isPlaceholderData ? 'opacity-60 transition-opacity' : undefined}>
                <ResponsiveList
                    rows={holders}
                    columns={columns}
                    rowKey={h => h.userId}
                    loading={list.isLoading}
                    className="border-t border-line"
                    empty={list.isError
                        ? <LoadError error={list.error} fallback="Impossible de charger les détenteurs." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                        : <EmptyState icon={UserGroupIcon} title="Aucun détenteur pour l’instant" description="Les membres qui achètent des parts apparaissent ici." />}
                />
            </div>
            <Pagination page={page} totalPages={Math.max(1, Math.ceil(total / limit))} total={total} pageSize={limit} onPageChange={setPage} />
        </Panel>
    );
}
