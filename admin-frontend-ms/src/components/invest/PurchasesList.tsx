import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Invoice01Icon } from '@hugeicons/core-free-icons';
import { Badge, EmptyState, Panel, PanelHeader, ResponsiveList, type ListColumn } from '../ui';
import { DateText, FilterBar, FilterSelect, Money, StatusBadge, formatNumber, plural } from '../moduleKit';
import { listInvestPurchases, type InvestPurchase, type InvestPurchaseStatus } from '../../services/adminInvestApi';
import { METHOD_LABELS, PURCHASE_STATUS, options, purchaseAlerts } from './labels';
import { LoadError, LoadMore, MemberName } from './shared';

/** Purchases of parts, newest first: of one account, or of all of them (with the account's name). */
export default function PurchasesList({ accountId, accountNames, startFlagged = false }: {
    accountId?: string;
    /** For the list of every account: id → name. */
    accountNames?: Map<string, string>;
    startFlagged?: boolean;
}) {
    const [status, setStatus] = useState<InvestPurchaseStatus | ''>('');
    const [flagged, setFlagged] = useState(startFlagged);
    const list = useInfiniteQuery({
        queryKey: ['invest', 'purchases', accountId ?? 'all', { status, flagged }],
        queryFn: ({ pageParam }) => listInvestPurchases({ accountId, status, flagged, before: pageParam }),
        initialPageParam: null as string | null,
        getNextPageParam: last => last.next,
    });
    const rows = list.data?.pages.flatMap(p => p.rows) ?? [];
    const active = (status ? 1 : 0) + (flagged ? 1 : 0);

    const columns: ListColumn<InvestPurchase>[] = [
        { key: 'member', header: 'Membre', cell: p => <MemberName userId={p.userId} name={p.userName} /> },
        ...(accountId ? [] : [{
            key: 'account', header: 'Compte',
            cell: (p: InvestPurchase) => <Link to={`/sbc-invest/${p.accountId}`} className="text-primary underline-offset-4 hover:underline">{accountNames?.get(p.accountId) ?? p.accountName ?? 'Voir le compte'}</Link>,
        }]),
        { key: 'parts', header: 'Parts', numeric: true, cell: p => formatNumber(p.parts) },
        { key: 'amount', header: 'Montant', numeric: true, cell: p => <Money value={p.amount} /> },
        { key: 'method', header: 'Payé avec', cell: p => METHOD_LABELS[p.method] ?? p.method },
        { key: 'status', header: 'État', cell: p => <StatusBadge status={p.status} map={PURCHASE_STATUS} /> },
        {
            key: 'alerts', header: 'À savoir', cell: p => {
                const alerts = purchaseAlerts(p);
                if (!alerts.length && !p.refund) return <span className="text-fg-subtle">—</span>;
                return (
                    <span className="inline-flex flex-col items-end gap-1 md:items-start">
                        {alerts.map(a => <Badge key={a} tone="danger" className="whitespace-normal text-left">{a}</Badge>)}
                        {p.refund && <span className="text-xs text-fg-muted">{p.refund.reason}</span>}
                    </span>
                );
            },
        },
        { key: 'at', header: 'Date', cell: p => <DateText value={p.createdAt} /> },
    ];

    return (
        <Panel>
            <PanelHeader title="Achats de parts" description={list.data ? `${formatNumber(rows.length)} ${plural(rows.length, 'achat affiché', 'achats affichés')}, du plus récent au plus ancien` : undefined} />
            <div className="px-4 pb-3 sm:px-5">
                <FilterBar
                    filterCount={2}
                    activeCount={active}
                    onClear={() => { setStatus(''); setFlagged(false); }}
                    filters={(
                        <>
                            <FilterSelect label="État" allLabel="Tous les états" value={status} onChange={v => setStatus(v as InvestPurchaseStatus | '')} options={options(PURCHASE_STATUS)} />
                            <FilterSelect label="Signalements" allLabel="Tous les achats" value={flagged ? 'flagged' : ''} onChange={v => setFlagged(v === 'flagged')} options={[{ value: 'flagged', label: 'Signalés seulement' }]} />
                        </>
                    )}
                />
            </div>
            <ResponsiveList
                rows={rows}
                columns={columns}
                rowKey={p => p._id}
                loading={list.isLoading}
                className="border-t border-line"
                empty={list.isError
                    ? <LoadError error={list.error} fallback="Impossible de charger les achats." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                    : <EmptyState icon={Invoice01Icon} title={active ? 'Aucun achat avec ces filtres' : 'Aucun achat pour l’instant'} />}
            />
            <LoadMore query={list} />
        </Panel>
    );
}
