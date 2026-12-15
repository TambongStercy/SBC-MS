import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowLeft01Icon, Copy01Icon } from '@hugeicons/core-free-icons';
import { Button } from '../ui';
import { ErrorState, formatNumber } from '../moduleKit';
import { usePermission } from '../../hooks/usePermission';
import { investError, type InvestAccount } from '../../services/adminInvestApi';

export function BackLink({ to, children }: { to: string; children: ReactNode }) {
    return (
        <Link to={to} className="inline-flex h-11 items-center gap-1 text-sm text-fg-muted hover:text-fg sm:h-auto">
            <HugeiconsIcon icon={ArrowLeft01Icon} size={16} aria-hidden="true" /> {children}
        </Link>
    );
}

/** A member by name, linked to their page when this admin may open it. */
export function MemberName({ userId, name }: { userId: string; name?: string | null }) {
    const canOpen = usePermission('members') !== 'none';
    const text = name || `Membre …${userId.slice(-6)}`;
    if (!canOpen) return <span className="font-medium text-fg">{text}</span>;
    return <Link to={`/userpage/${userId}`} className="font-medium text-fg underline-offset-4 hover:text-primary hover:underline">{text}</Link>;
}

/** What will happen, point by point (confirmation windows). */
export function Bullets({ items }: { items: string[] }) {
    return <ul className="list-disc space-y-1 pl-5 text-sm text-fg-muted">{items.map(i => <li key={i}>{i}</li>)}</ul>;
}

/** A value copied in one tap (the referral code). */
export function CopyText({ value, done }: { value: string; done: string }) {
    const copy = () => {
        const failed = () => toast.error('La copie a échoué. Sélectionnez le texte pour le copier.');
        if (!navigator.clipboard) { failed(); return; }
        navigator.clipboard.writeText(value).then(() => toast.success(done), failed);
    };
    return (
        <span className="inline-flex items-center gap-2">
            <span className="font-mono text-sm font-medium text-fg">{value}</span>
            <Button variant="outline" size="sm" className="h-11 sm:h-8" onClick={copy}>
                <HugeiconsIcon icon={Copy01Icon} size={14} aria-hidden="true" />Copier
            </Button>
        </span>
    );
}

/** Parts sold out of the total, as a bar with its figures in words. */
export function PartsProgress({ account, compact = false }: { account: InvestAccount; compact?: boolean }) {
    const pct = account.totalParts ? Math.min(100, (account.soldParts / account.totalParts) * 100) : 0;
    const shown = pct > 0 && pct < 1 ? 'moins de 1' : formatNumber(Math.floor(pct));
    return (
        <div className={compact ? 'min-w-32' : undefined}>
            <p className={compact ? 'text-sm tabular-nums text-fg' : 'text-sm tabular-nums text-fg-muted'}>
                <span className={compact ? undefined : 'text-2xl font-semibold tracking-tight text-fg'}>{formatNumber(account.soldParts)}</span>
                {' '}/ {formatNumber(account.totalParts)}{compact ? '' : ` parts vendues (${shown} %)`}
            </p>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label="Parts vendues"
                aria-valuemin={0} aria-valuemax={account.totalParts} aria-valuenow={account.soldParts}>
                <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
        </div>
    );
}

/** A failed load, with the server's words and « Réessayer ». */
export function LoadError({ error, fallback, onRetry, retrying }: { error: unknown; fallback: string; onRetry: () => void; retrying?: boolean }) {
    return <ErrorState error={new Error(investError(error, fallback))} onRetry={onRetry} retrying={retrying} />;
}

/** « Charger plus » under a list read by cursor. */
export function LoadMore({ query }: {
    query: { hasNextPage: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; error: unknown; fetchNextPage: () => unknown };
}) {
    if (!query.hasNextPage) return null;
    return (
        <div className="flex flex-col items-center gap-2 border-t border-line p-4">
            {query.isFetchNextPageError && <p role="alert" className="text-center text-sm text-danger">{investError(query.error, 'La suite n’a pas pu être chargée.')}</p>}
            <Button size="lg" onClick={() => void query.fetchNextPage()} loading={query.isFetchingNextPage}>Charger plus</Button>
        </div>
    );
}
