import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Money, count, formatNumber } from '../moduleKit';
import type { Share } from '../../services/adminInvestApi';
import { formatFrancs, formatPerPart } from './labels';

function Line({ label, help, value, strong }: { label: ReactNode; help?: ReactNode; value: ReactNode; strong?: boolean }) {
    return (
        <div className={cn('flex items-start justify-between gap-4 px-4 py-3', strong && 'bg-surface-2')}>
            <dt className="min-w-0">
                <span className={cn('text-sm text-fg', strong && 'font-semibold')}>{label}</span>
                {help && <span className="mt-0.5 block text-xs text-fg-muted">{help}</span>}
            </dt>
            <dd className={cn('shrink-0 whitespace-nowrap text-sm tabular-nums text-fg', strong && 'font-semibold')}>{value}</dd>
        </div>
    );
}

/** The figures of a « partage », one line at a time, from the commissions received to what each one gets. */
export default function ShareFigures({ share: s }: { share: Share }) {
    const t = s.totals ?? {};
    const minus = (n?: number) => (n ? `− ${formatFrancs(n)}` : formatFrancs(0));
    // Whole francs are paid: what is below one franc waits for the next share (or comes from the previous one).
    const rest = Math.round(((t.net ?? 0) - (t.holders ?? 0) - (t.sbc ?? 0)) * 100) / 100;
    return (
        <dl className="divide-y divide-line overflow-hidden rounded-panel border border-line">
            <Line label="Commissions reçues" value={formatFrancs(t.commissions)}
                help={<>{count(t.commissionCount ?? 0, 'commission')} sur la période.{t.sweepUsd ? <> Dont <Money value={t.sweepUsd} currency="USD" /> en dollars, comptés à 500 F.</> : null}</>} />
            <Line label="Commissions reprises" value={minus(t.reversals)} help="Reprises par le support après un partage déjà payé : on les déduit de celui-ci." />
            <Line strong label="À partager" value={formatFrancs(t.net)} />
            <Line label={`Part de SBC (${formatNumber(s.sbcCutPct)} %)`} value={formatFrancs(t.sbcCut)} help="Ce que SBC garde sur chaque commission avant le partage." />
            <Line label="Parts non vendues" value={formatFrancs(t.sbcUnsold)} help={`Chaque commission est divisée par ${formatNumber(s.totalParts)} parts. Ce qui revient aux parts non vendues va à SBC.`} />
            {!!t.sbcAfterEnd && <Line label="Commissions arrivées après la fin du compte" value={formatFrancs(t.sbcAfterEnd)} help="Elles sont entièrement pour SBC." />}
            <Line strong label="Total pour SBC" value={formatFrancs(t.sbc)} />
            <Line strong label="Total pour les membres" value={formatFrancs(t.holders)} help={`${count(t.holderCount ?? 0, 'membre')}, sur leur portefeuille Invest.`} />
            <Line label="Revenu d’une part" value={formatPerPart(t.perPart)} help="Pour une part gardée pendant toute la période. Un membre qui a acheté en cours de route touche moins." />
            {rest !== 0 && (
                <Line label={rest > 0 ? 'Restes de moins d’un franc' : 'Restes du partage précédent'} value={formatFrancs(Math.abs(rest))}
                    help={rest > 0 ? 'Seuls les francs entiers sont payés. Le reste est gardé pour le prochain partage.' : 'Gardés la dernière fois, ils sont payés dans celui-ci.'} />
            )}
            {s.filleuls && <Line label="Filleuls sur la période" value={count(s.filleuls.signups, 'inscrit')} help={`Dont ${count(s.filleuls.activated, 'abonné')}.`} />}
        </dl>
    );
}
