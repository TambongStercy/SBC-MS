import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { RepeatIcon } from '@hugeicons/core-free-icons';
import { EmptyState, Panel, PanelHeader, ResponsiveList, type ListColumn } from '../ui';
import { DateText, FilterSelect, Money, StatusBadge, formatNumber } from '../moduleKit';
import {
    listInvestListings, listInvestTrades, type InvestListing, type InvestListingStatus, type InvestTrade, type InvestTradeStatus,
} from '../../services/adminInvestApi';
import { LISTING_STATUS, TRADE_STATUS, options, tradeFailure } from './labels';
import { LoadError, LoadMore, MemberName } from './shared';

/** « Reventes »: parts members sell to each other, offers then sales. */
export default function ResalesTab({ accountId }: { accountId: string }) {
    return (
        <div className="space-y-4">
            <Listings accountId={accountId} />
            <Trades accountId={accountId} />
        </div>
    );
}

function Listings({ accountId }: { accountId: string }) {
    const [status, setStatus] = useState<InvestListingStatus>('open');
    const list = useQuery({ queryKey: ['invest', 'listings', accountId, status], queryFn: () => listInvestListings({ accountId, status }) });

    const columns: ListColumn<InvestListing>[] = [
        { key: 'seller', header: 'Vendeur', cell: l => <MemberName userId={l.sellerId} name={l.sellerName} /> },
        { key: 'parts', header: 'Parts encore en vente', numeric: true, cell: l => `${formatNumber(l.available)} / ${formatNumber(l.parts)}` },
        { key: 'price', header: 'Prix demandé par part', numeric: true, cell: l => <Money value={l.pricePerPart} /> },
        { key: 'original', header: 'Prix d’origine', numeric: true, cell: l => <Money value={l.unitPrice} /> },
        {
            key: 'status', header: 'État', cell: l => (
                <span className="inline-flex flex-col items-end gap-0.5 md:items-start">
                    <StatusBadge status={l.status} map={LISTING_STATUS} />
                    {l.closedReason && <span className="text-xs text-fg-muted">{l.closedReason}</span>}
                </span>
            ),
        },
        { key: 'at', header: 'Date', cell: l => <DateText value={l.createdAt} /> },
    ];

    return (
        <Panel>
            <PanelHeader title="Offres" description="Les parts que des membres mettent en revente (les 100 plus récentes)." />
            <div className="px-4 pb-3 sm:w-64 sm:px-5">
                <FilterSelect label="État de l’offre" allLabel="En vente" value={status === 'open' ? '' : status} onChange={v => setStatus((v || 'open') as InvestListingStatus)}
                    options={options(LISTING_STATUS).filter(o => o.value !== 'open')} />
            </div>
            <ResponsiveList
                rows={list.data ?? []}
                columns={columns}
                rowKey={l => l._id}
                loading={list.isLoading}
                loadingRows={2}
                className="border-t border-line"
                empty={list.isError
                    ? <LoadError error={list.error} fallback="Impossible de charger les offres." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                    : <EmptyState icon={RepeatIcon} title={status === 'open' ? 'Aucune part en revente' : 'Aucune offre dans cet état'} />}
            />
        </Panel>
    );
}

function Trades({ accountId }: { accountId: string }) {
    const [status, setStatus] = useState<InvestTradeStatus | ''>('');
    const list = useInfiniteQuery({
        queryKey: ['invest', 'trades', accountId, status],
        queryFn: ({ pageParam }) => listInvestTrades({ accountId, status, before: pageParam }),
        initialPageParam: null as string | null,
        getNextPageParam: last => last.next,
    });
    const rows = list.data?.pages.flatMap(p => p.rows) ?? [];

    const columns: ListColumn<InvestTrade>[] = [
        { key: 'seller', header: 'Vendeur', cell: t => <MemberName userId={t.sellerId} name={t.sellerName} /> },
        { key: 'buyer', header: 'Acheteur', cell: t => <MemberName userId={t.buyerId} name={t.buyerName} /> },
        { key: 'parts', header: 'Parts', numeric: true, cell: t => formatNumber(t.parts) },
        { key: 'price', header: 'Prix par part', numeric: true, cell: t => <Money value={t.pricePerPart} /> },
        { key: 'amount', header: 'Payé par l’acheteur', numeric: true, cell: t => <Money value={t.amount} /> },
        { key: 'fee', header: 'Frais gardés par SBC', numeric: true, cell: t => <Money value={t.fee} /> },
        {
            key: 'status', header: 'État', cell: t => (
                <span className="inline-flex flex-col items-end gap-0.5 md:items-start">
                    <StatusBadge status={t.status} map={TRADE_STATUS} />
                    {t.failure && <span className="text-right text-xs text-danger md:text-left">{tradeFailure(t.failure)}</span>}
                </span>
            ),
        },
        { key: 'at', header: 'Date', cell: t => <DateText value={t.completedAt ?? t.createdAt} /> },
    ];

    return (
        <Panel>
            <PanelHeader title="Ventes entre membres" description="Du plus récent au plus ancien." />
            <div className="px-4 pb-3 sm:w-64 sm:px-5">
                <FilterSelect label="État de la vente" allLabel="Tous les états" value={status} onChange={v => setStatus(v as InvestTradeStatus | '')} options={options(TRADE_STATUS)} />
            </div>
            <ResponsiveList
                rows={rows}
                columns={columns}
                rowKey={t => t._id}
                loading={list.isLoading}
                loadingRows={2}
                className="border-t border-line"
                empty={list.isError
                    ? <LoadError error={list.error} fallback="Impossible de charger les ventes." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                    : <EmptyState icon={RepeatIcon} title={status ? 'Aucune vente dans cet état' : 'Aucune vente entre membres pour l’instant'} />}
            />
            <LoadMore query={list} />
        </Panel>
    );
}
