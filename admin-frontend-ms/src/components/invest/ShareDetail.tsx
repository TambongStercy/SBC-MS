import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowLeft01Icon } from '@hugeicons/core-free-icons';
import { Button, EmptyState, Pagination, Panel, PanelBody, PanelHeader, ResponsiveList, Skeleton, type ListColumn } from '../ui';
import {
    ConfirmDialog, DetailList, Money, Notice, StatusBadge, count, formatDateTime, formatNumber, type ConfirmOptions,
} from '../moduleKit';
import {
    approveShare, cancelShare, getShare, investError, recomputeShare, retryShare, type InvestAccount, type Share, type SharePayout,
} from '../../services/adminInvestApi';
import { PAYOUT_STATUS, SHARE_STATUS, isBeingPaid, memberError, periodText, shareTitle } from './labels';
import { LoadError, MemberName } from './shared';
import ShareFigures from './ShareFigures';

/** One « partage »: its figures, what each member gets, and the actions its state allows. */
export default function ShareDetail({ id, account, canWrite, onOpen, onChanged }: {
    id: string;
    account: InvestAccount;
    canWrite: boolean;
    onOpen: (id: string | null) => void;
    onChanged: () => void;
}) {
    const [page, setPage] = useState(1);
    const [confirm, setConfirm] = useState<ConfirmOptions | null>(null);
    const [recomputing, setRecomputing] = useState(false);
    const q = useQuery({
        queryKey: ['invest', 'share', id, page],
        queryFn: () => getShare(id, page),
        placeholderData: prev => prev,
        // Being paid: follow it until it is done.
        refetchInterval: s => {
            const status = s.state.data?.distribution.status;
            return isBeingPaid(status) || status === 'computing' ? 4000 : false;
        },
    });
    const status = q.data?.distribution.status;
    const last = useRef<typeof status>(undefined);
    useEffect(() => {
        if (isBeingPaid(last.current) && status && !isBeingPaid(status)) onChanged(); // paid or blocked: the account's figures moved
        last.current = status;
    }, [status, onChanged]);

    const back = (
        <Button variant="ghost" size="lg" className="-ml-3 px-3" onClick={() => onOpen(null)}>
            <HugeiconsIcon icon={ArrowLeft01Icon} size={16} aria-hidden="true" />Tous les partages
        </Button>
    );
    if (q.isLoading) return <div className="space-y-4" aria-busy="true">{back}<Skeleton className="h-10 w-full max-w-md" /><Skeleton className="h-96 w-full" /></div>;
    if (!q.data) return <div className="space-y-4">{back}<Panel><LoadError error={q.error} fallback="Partage introuvable." onRetry={() => void q.refetch()} retrying={q.isFetching} /></Panel></div>;

    const { distribution: s, payouts, total, limit } = q.data;
    const t = s.totals ?? {};
    const retryable = s.status === 'blocked' || (s.status === 'paid' && s.undeliverable > 0);

    const run = async (fn: () => Promise<unknown>, success: string, fallback: string) => {
        try {
            const after = await fn() as Partial<Share> | undefined;
            // A relaunch answers with the share, which may have stopped again.
            if (after?.status === 'blocked') toast.error(`Le paiement s’est encore arrêté${after.blockedReason ? ` : ${after.blockedReason}` : ''}.`, { duration: 8000 });
            else toast.success(success);
        } catch (err) {
            throw new Error(investError(err, fallback));
        } finally {
            onChanged();
        }
    };
    const askApprove = () => setConfirm({
        title: 'Valider et payer ce partage ?', tone: 'primary', confirmLabel: 'Valider et payer',
        description: 'L’argent part sur le portefeuille Invest de chaque membre. Un partage payé ne peut pas être annulé.',
        body: (
            <DetailList items={[
                ['Total pour les membres', <Money key="t" className="font-semibold" value={t.holders} />],
                ['Membres payés', formatNumber(t.holderCount)],
                ['Part gardée par SBC', <Money key="s" value={t.sbc} />],
            ]} />
        ),
        onConfirm: () => run(() => approveShare(s._id), 'Partage validé : le paiement a commencé.', 'Le partage n’a pas pu être validé.'),
    });
    const askRetry = () => setConfirm({
        title: 'Relancer le paiement ?', tone: 'primary', confirmLabel: 'Relancer',
        description: s.status === 'blocked'
            ? 'Le paiement reprend là où il s’est arrêté. Personne n’est payé deux fois.'
            : `Un nouvel essai pour ${count(s.undeliverable, 'membre')} qui n’${s.undeliverable > 1 ? 'ont' : 'a'} pas reçu son argent. Les autres ne sont pas payés deux fois.`,
        onConfirm: () => run(() => retryShare(s._id), 'Paiement relancé.', 'Le paiement n’a pas pu être relancé.'),
    });
    const askCancel = () => setConfirm({
        title: 'Annuler ce partage ?', confirmLabel: 'Annuler le partage',
        description: 'Rien n’a été payé. Les commissions retournent en attente et entreront dans le prochain partage.',
        onConfirm: async () => {
            await run(() => cancelShare(s._id), 'Partage annulé.', 'Le partage n’a pas pu être annulé.');
            onOpen(null);
        },
    });
    const recompute = async () => {
        if (recomputing) return;
        setRecomputing(true);
        try {
            const next = await recomputeShare(s._id);
            if (next) toast.success('Partage recalculé.');
            else toast.info('Il n’y a plus rien à partager : le partage est retiré.');
            onOpen(next?._id ?? null);
        } catch (err) {
            // The old one may be gone already: its page then says so, the list has the truth.
            toast.error(investError(err, 'Le partage n’a pas pu être recalculé.'), { duration: 8000 });
        } finally {
            setRecomputing(false);
            onChanged();
        }
    };

    const columns: ListColumn<SharePayout>[] = [
        { key: 'name', header: 'Membre', cell: p => <MemberName userId={p.userId} name={p.name} /> },
        { key: 'parts', header: 'Parts à la fin', numeric: true, cell: p => formatNumber(p.parts) },
        { key: 'amount', header: 'Revenu', numeric: true, cell: p => <Money className="font-semibold" value={p.amount} /> },
        {
            key: 'status', header: 'État', cell: p => (
                <span className="inline-flex flex-col items-end gap-0.5 md:items-start">
                    <StatusBadge status={p.status} map={PAYOUT_STATUS} />
                    {p.status !== 'paid' && p.lastError && <span className="text-right text-xs text-danger md:text-left">{memberError(p.lastError)}</span>}
                </span>
            ),
        },
    ];

    return (
        <div className="space-y-4">
            {back}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                    <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold text-fg">{shareTitle(s)}<StatusBadge status={s.status} map={SHARE_STATUS} /></h2>
                    <p className="mt-0.5 text-sm text-fg-muted">
                        {account.name}, {periodText(s)}
                        {s.paidAt ? ` · payé le ${formatDateTime(s.paidAt)}` : s.approvedAt ? ` · validé le ${formatDateTime(s.approvedAt)}` : ''}
                    </p>
                </div>
                {canWrite && s.status === 'computed' && (
                    <div className="flex flex-col gap-2 sm:flex-row-reverse">
                        <Button variant="primary" size="lg" onClick={askApprove} disabled={s.stale || recomputing || !!account.payoutsBlocked}>Valider et payer</Button>
                        <Button size="lg" onClick={() => void recompute()} loading={recomputing}>Recalculer</Button>
                        <Button variant="danger-ghost" size="lg" onClick={askCancel} disabled={recomputing}>Annuler</Button>
                    </div>
                )}
                {canWrite && retryable && <Button variant="primary" size="lg" onClick={askRetry}>Relancer</Button>}
            </div>

            {s.status === 'computed' && s.stale && <Notice tone="warning">Une commission a été reprise par le support depuis le calcul. Recalculez le partage avant de le valider.</Notice>}
            {s.status === 'computed' && account.payoutsBlocked && <Notice tone="danger">Les comptes ne tombent pas juste : ce partage ne peut pas être validé pour l’instant.</Notice>}
            {s.status === 'blocked' && <Notice tone="danger">Le paiement s’est arrêté{s.blockedReason ? ` : ${s.blockedReason}` : ''}. Vérifiez le compte, puis relancez.</Notice>}
            {isBeingPaid(s.status) && <Notice tone="info">Paiement en cours : cette page se met à jour toute seule.</Notice>}
            {s.status === 'paid' && s.undeliverable > 0 && (
                <Notice tone="warning">{count(s.undeliverable, 'membre')} n’{s.undeliverable > 1 ? 'ont' : 'a'} pas reçu {s.undeliverable > 1 ? 'leur' : 'son'} argent : le compte est introuvable.</Notice>
            )}

            <div className="grid items-start gap-4 xl:grid-cols-2">
                <Panel>
                    <PanelHeader title="Les chiffres" description="De ce que le compte a gagné à ce que chacun reçoit." />
                    <PanelBody>{s.status === 'computing' ? <p className="text-sm text-fg-muted">Calcul en cours…</p> : <ShareFigures share={s} />}</PanelBody>
                </Panel>
                <Panel>
                    <PanelHeader title="Les membres" description={`${count(total, 'détenteur')}, du plus gros revenu au plus petit`} />
                    <div className={q.isPlaceholderData ? 'opacity-60 transition-opacity' : undefined}>
                        <ResponsiveList
                            rows={payouts}
                            columns={columns}
                            rowKey={p => p.userId}
                            className="border-t border-line"
                            empty={<EmptyState title="Aucun membre dans ce partage" description="Personne n’avait de part quand ces commissions sont arrivées : tout revient à SBC." />}
                        />
                    </div>
                    <Pagination page={page} totalPages={Math.max(1, Math.ceil(total / limit))} total={total} pageSize={limit} onPageChange={setPage} />
                </Panel>
            </div>
            <ConfirmDialog options={confirm} onClose={() => setConfirm(null)} />
        </div>
    );
}
