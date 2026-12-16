import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Clock01Icon } from '@hugeicons/core-free-icons';
import { Button, EmptyState, Metric, Pagination, Panel, PanelHeader, ResponsiveList, type ListColumn } from '../ui';
import { ConfirmDialog, DetailList, Money, Notice, StatusBadge, count, formatDate, formatMoney, formatNumber, type ConfirmOptions } from '../moduleKit';
import { approveCloseRefunds, investError, listCloseRefunds, type CloseRefund, type InvestAccount } from '../../services/adminInvestApi';
import { REFUND_STATUS, memberError } from './labels';
import { LoadError, MemberName } from './shared';

/** « Remboursements »: after an early closure, what each member gets back; nothing leaves before an admin approves. */
export default function RefundsTab({ account: a, canWrite, onChanged }: { account: InvestAccount; canWrite: boolean; onChanged: () => void }) {
    const [page, setPage] = useState(1);
    const [confirm, setConfirm] = useState<ConfirmOptions | null>(null);
    const prepared = !!a.closing?.refundsPreparedAt;
    const approved = !!a.closing?.refundsApprovedAt;
    const list = useQuery({
        queryKey: ['invest', 'refunds', a._id, page],
        queryFn: () => listCloseRefunds(a._id, page),
        enabled: prepared,
        placeholderData: prev => prev,
        // Being paid: follow it.
        refetchInterval: q => (q.state.data?.byStatus.approved?.count ? 5000 : false),
    });
    const { refunds = [], total = 0, limit = 50, byStatus = {} } = list.data ?? {};
    const paying = (byStatus.approved?.count ?? 0) > 0;
    const wasPaying = useRef(false);
    useEffect(() => {
        if (wasPaying.current && !paying) onChanged(); // all paid: the account moves on
        wasPaying.current = paying;
    }, [paying, onChanged]);

    if (!prepared) {
        return (
            <Panel>
                <EmptyState
                    icon={Clock01Icon}
                    title="Remboursements pas encore calculés"
                    description="Les dernières commissions sont d’abord partagées, dès qu’elles ne peuvent plus être reprises. Le service calcule ensuite ce que chaque membre récupère."
                />
            </Panel>
        );
    }

    const toPay = byStatus.prepared;
    const askApprove = () => setConfirm({
        title: 'Valider les remboursements ?', tone: 'primary', confirmLabel: 'Valider et rembourser',
        description: 'L’argent part sur le solde SBC de chaque membre. Un remboursement envoyé ne peut pas être repris.',
        body: (
            <DetailList items={[
                ['Total à rembourser', <Money key="t" className="font-semibold" value={toPay?.amount ?? 0} />],
                ['Membres remboursés', formatNumber(toPay?.count ?? 0)],
                !!byStatus.none?.count && ['Rien à rendre (déjà couverts par leurs revenus)', formatNumber(byStatus.none.count)],
            ]} />
        ),
        onConfirm: async () => {
            try {
                await approveCloseRefunds(a._id);
                toast.success('Remboursements validés : le paiement a commencé.');
            } catch (err) {
                throw new Error(investError(err, 'Les remboursements n’ont pas pu être validés.'));
            } finally {
                onChanged();
            }
        },
    });

    const columns: ListColumn<CloseRefund>[] = [
        { key: 'name', header: 'Membre', cell: r => <MemberName userId={r.userId} name={r.name} /> },
        { key: 'parts', header: 'Parts', numeric: true, cell: r => formatNumber(r.parts) },
        { key: 'cost', header: 'Prix des parts', numeric: true, cell: r => <Money value={r.cost} /> },
        { key: 'received', header: 'Revenus déjà reçus', numeric: true, cell: r => <>− <Money value={r.received} /></> },
        { key: 'amount', header: 'À rembourser', numeric: true, cell: r => <Money className="font-semibold" value={r.amount} /> },
        {
            key: 'status', header: 'État', cell: r => (
                <span className="inline-flex flex-col items-end gap-0.5 md:items-start">
                    <StatusBadge status={r.status} map={REFUND_STATUS} />
                    {r.paidAt ? <span className="text-xs text-fg-muted">{formatDate(r.paidAt)}</span> : r.lastError && <span className="text-xs text-danger">{memberError(r.lastError)}</span>}
                </span>
            ),
        },
    ];

    return (
        <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Metric label={approved ? 'Reste à payer' : 'À valider'} value={formatMoney((byStatus.prepared?.amount ?? 0) + (byStatus.approved?.amount ?? 0))}
                    hint={count((byStatus.prepared?.count ?? 0) + (byStatus.approved?.count ?? 0), 'membre')} />
                <Metric label="Déjà remboursé" value={formatMoney(byStatus.paid?.amount ?? 0)} hint={count(byStatus.paid?.count ?? 0, 'membre')} />
                <Metric label="Rien à rendre" value={formatNumber(byStatus.none?.count ?? 0)} hint="Leurs revenus ont déjà couvert le prix de leurs parts." />
            </div>
            {paying && approved && <Notice tone="info">Paiement en cours : la liste se met à jour toute seule.</Notice>}
            <Panel>
                <PanelHeader
                    className="flex-col sm:flex-row"
                    title="Remboursements des membres"
                    description="Prix des parts encore détenues, moins les revenus déjà reçus de ce compte."
                    actions={canWrite && !approved && a.status === 'closing' && list.data
                        ? <Button variant="primary" size="lg" onClick={askApprove}>Valider et rembourser</Button> : undefined}
                />
                <div className={list.isPlaceholderData ? 'opacity-60 transition-opacity' : undefined}>
                    <ResponsiveList
                        rows={refunds}
                        columns={columns}
                        rowKey={r => r.userId}
                        loading={list.isLoading}
                        className="border-t border-line"
                        empty={list.isError
                            ? <LoadError error={list.error} fallback="Impossible de charger les remboursements." onRetry={() => void list.refetch()} retrying={list.isFetching} />
                            : <EmptyState title="Aucun membre à rembourser" description={approved ? undefined : 'Validez pour terminer la fermeture du compte.'} />}
                    />
                </div>
                <Pagination page={page} totalPages={Math.max(1, Math.ceil(total / limit))} total={total} pageSize={limit} onPageChange={setPage} />
            </Panel>
            <ConfirmDialog options={confirm} onClose={() => setConfirm(null)} />
        </div>
    );
}
