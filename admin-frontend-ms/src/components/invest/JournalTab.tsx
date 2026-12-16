import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { CheckListIcon } from '@hugeicons/core-free-icons';
import { EmptyState, Panel, PanelHeader, ResponsiveList, Segmented, type ListColumn } from '../ui';
import { DateText } from '../moduleKit';
import { listInvestAudit, type InvestAuditEntry } from '../../services/adminInvestApi';
import { actionLabel, auditDetails, roleLabel } from './labels';
import { LoadError, LoadMore, MemberName } from './shared';

/** « Journal »: who did what on the account, newest first. */
export default function JournalTab({ accountId }: { accountId: string }) {
    const [scope, setScope] = useState<'all' | 'admin'>('all');
    const list = useInfiniteQuery({
        queryKey: ['invest', 'audit', accountId, scope],
        queryFn: ({ pageParam }) => listInvestAudit({ accountId, adminOnly: scope === 'admin', before: pageParam }),
        initialPageParam: null as string | null,
        getNextPageParam: last => last.next,
    });
    const rows = list.data?.pages.flatMap(p => p.rows) ?? [];

    const columns: ListColumn<InvestAuditEntry>[] = [
        {
            key: 'action', header: 'Action', cell: e => {
                const details = auditDetails(e);
                return (
                    <div className="min-w-0">
                        <p className="font-medium text-fg">{actionLabel(e.action)}</p>
                        {details && <p className="break-words text-xs font-normal text-fg-muted">{details}</p>}
                    </div>
                );
            },
        },
        {
            key: 'actor', header: 'Par', cell: e => (e.actor.role === 'system' || !e.actor.userId ? roleLabel(e.actor.role)
                : <MemberName userId={e.actor.userId} name={e.actor.name ? `${e.actor.name} (${roleLabel(e.actor.role).toLowerCase()})` : `${roleLabel(e.actor.role)} …${e.actor.userId.slice(-6)}`} />),
        },
        { key: 'reason', header: 'Raison', cell: e => (e.reason ? <span className="break-words">{e.reason}</span> : <span className="text-fg-subtle">—</span>) },
        { key: 'at', header: 'Date', cell: e => <DateText value={e.at} /> },
    ];

    return (
        <Panel>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between">
                <PanelHeader title="Journal" description="Toutes les actions sur ce compte, de la plus récente à la plus ancienne." />
                <div className="px-5 pb-3 sm:py-3">
                    <Segmented label="Actions affichées" value={scope} onValueChange={setScope} options={[{ value: 'all', label: 'Toutes' }, { value: 'admin', label: 'Administrateurs' }]} />
                </div>
            </div>
            <ResponsiveList
                rows={rows}
                columns={columns}
                rowKey={e => e._id}
                loading={list.isLoading}
                className="border-t border-line"
                empty={list.isError
                    ? <LoadError error={list.error} fallback="Impossible de charger le journal." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                    : <EmptyState icon={CheckListIcon} title="Aucune action pour l’instant" />}
            />
            <LoadMore query={list} />
        </Panel>
    );
}
