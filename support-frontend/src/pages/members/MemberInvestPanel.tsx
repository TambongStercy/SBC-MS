import { useQuery } from '@tanstack/react-query';
import { membersApi } from '../../api/members';
import type { InvestCard } from '../../api/types';
import { Badge, Panel, PanelBody, PanelHeader } from '../../components/ui';
import { formatDate, formatDateTime, formatMoney } from '../../lib/format';

/**
 * SBC Invest on the member page (finance readers, read only): parts held, Invest wallet, purchases
 * with what became of each payment, revenue received, resales. Hidden for a member who never used it.
 */
const PURCHASE: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  paid: { label: 'Payé', tone: 'success' }, pending: { label: 'En attente de paiement', tone: 'warning' }, failed: { label: 'Échoué', tone: 'danger' },
  cancelled: { label: 'Annulé', tone: 'neutral' }, expired: { label: 'Expiré', tone: 'neutral' }, refunded: { label: 'Remboursé', tone: 'neutral' },
};
const METHOD: Record<string, string> = { balance: 'solde SBC', mobile_money: 'Mobile Money', invest_wallet: 'portefeuille Invest' };
const TRADE: Record<string, string> = { completed: 'terminée', pending: 'en cours', failed: 'échouée' };
const parts = (n: number) => `${n} part${n > 1 ? 's' : ''}`;

export function MemberInvestPanel({ memberId }: { memberId: string }) {
  const q = useQuery({ queryKey: ['members', memberId, 'invest'], queryFn: () => membersApi.invest(memberId), retry: false });
  if (q.isPending) return null;
  if (q.data && (!q.data.available || isEmpty(q.data))) return null;
  return (
    <div className="mt-4">
      <Panel>
        <PanelHeader title="SBC Invest" description="Parts de comptes SBC, portefeuille Invest et revenus." />
        <PanelBody className="space-y-4 text-sm">
          {q.data?.available ? <Body card={q.data} /> : <p role="alert" className="text-danger">SBC Invest ne répond pas. Réessayez dans un instant.</p>}
        </PanelBody>
      </Panel>
    </div>
  );
}

const isEmpty = (c: Extract<InvestCard, { available: true }>) => !c.purchases.length && !c.holdings.length && !c.trades.length && !c.payouts.length && !c.totals.wallet;

function Body({ card: c }: { card: Extract<InvestCard, { available: true }> }) {
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Portefeuille Invest', c.totals.wallet == null ? '—' : formatMoney(c.totals.wallet)], ['Parts détenues', String(c.totals.parts)],
          ['Investi', formatMoney(c.totals.invested)], ['Revenus reçus', formatMoney(c.totals.received)],
        ].map(([k, v]) => <div key={k}><dt className="text-xs text-fg-muted">{k}</dt><dd className="font-semibold tabular-nums text-fg">{v}</dd></div>)}
      </dl>
      {c.holdings.length > 0 && (
        <Section title="Parts">
          {c.holdings.map(h => (
            <li key={h.accountId} className="text-fg">
              {h.accountName ?? h.accountId} : {parts(h.parts)}{h.reservedParts ? `, ${h.reservedParts} réservée(s)` : ''}{h.listedParts ? `, ${h.listedParts} en vente` : ''} · {formatMoney(h.received)} reçus
            </li>
          ))}
        </Section>
      )}
      {c.purchases.length > 0 && (
        <Section title="Derniers achats">
          {c.purchases.map(p => {
            const s = PURCHASE[p.status] ?? { label: p.status, tone: 'neutral' as const };
            return (
              <li key={p._id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="w-36 shrink-0 text-xs text-fg-muted">{formatDateTime(p.createdAt)}</span>
                <span className="text-fg">{parts(p.parts)} de {p.accountName ?? '—'} · {formatMoney(p.amount)} par {METHOD[p.method] ?? p.method}</span>
                <Badge tone={s.tone}>{s.label}</Badge>
                {p.flags.length > 0 && <Badge tone="danger">À vérifier</Badge>}
                {p.paymentSessionId && <span className="break-all text-xs text-fg-muted">Réf. {p.paymentSessionId}</span>}
                {p.refund && <span className="text-xs text-fg-muted">{p.refund.reason}</span>}
              </li>
            );
          })}
        </Section>
      )}
      {c.payouts.length > 0 && (
        <Section title="Revenus">
          {c.payouts.map((p, i) => (
            <li key={i} className="text-fg"><span className="text-xs text-fg-muted">{formatDate(p.at)}</span> · {p.accountName ?? '—'} : {formatMoney(p.amount)} pour {parts(p.parts)}{p.status === 'pending' ? ' (en cours)' : p.status === 'undeliverable' ? ' (non versé)' : ''}</li>
          ))}
        </Section>
      )}
      {(c.trades.length > 0 || c.listings.length > 0) && (
        <Section title="Reventes">
          {c.listings.map(l => <li key={l._id} className="text-fg">En vente : {parts(l.available)} de {l.accountName ?? '—'} à {formatMoney(l.pricePerPart)} la part</li>)}
          {c.trades.map(t => <li key={t._id} className="text-fg"><span className="text-xs text-fg-muted">{formatDate(t.createdAt)}</span> · {t.side === 'buy' ? 'Achat' : 'Vente'} de {parts(t.parts)} de {t.accountName ?? '—'} · {formatMoney(t.amount)} · {TRADE[t.status] ?? t.status}</li>)}
        </Section>
      )}
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <div><p className="mb-1 text-xs text-fg-muted">{title}</p><ul className="space-y-1">{children}</ul></div>;
}
