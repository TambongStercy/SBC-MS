import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePermissions } from '../../auth/context';
import { useReauth } from '../../auth/reauth';
import { ReasonDialog } from '../../components/ReasonDialog';
import { toast } from '../../components/toast';
import { membersApi } from '../../api/members';
import type { RiskCard } from '../../api/types';
import { Badge, Button, Panel, PanelBody, PanelHeader, Skeleton } from '../../components/ui';
import { formatDate, formatDateTime, formatMoney } from '../../lib/format';

/**
 * Security plan Phase 4 on the member page (finance managers, `risk.read`): the
 * fraud engine's score and what it would decide, why (links and referral rules;
 * recent events, each until its end date), the accounts linked to this one by a
 * number or a device, the shared numbers by their last 3 digits, the recent
 * events, and the KYC level 1 result. In blocking mode (2026-11-22) a member
 * marked « Retrait à retenir » cannot take money out: a finance manager releases
 * them here (another approves) or freezes the money from « Sécurité ».
 */
const DECISION: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' }> = {
  allow: { label: 'Rien à signaler', tone: 'success' },
  require_code: { label: 'Vérification demandée', tone: 'warning' },
  hold: { label: 'Retraits bloqués', tone: 'danger' },
};
const DECISION_SHORT: Record<string, string> = { allow: 'OK', require_code: 'À vérifier', hold: 'À retenir' };

const EVENT: Record<string, string> = {
  signup: 'Inscription',
  contact_change: 'Changement de coordonnées',
  authenticator_change: 'Application d’authentification',
  dormant_reactivated: 'Retour d’un compte dormant',
  balance_mismatch: 'Écart entre les registres du solde',
  withdrawal_requested: 'Demande de retrait',
  payin_succeeded: 'Paiement reçu',
  automation_seen: 'Utilisation hors de l’application web',
  signin_failures: 'Mots de passe erronés répétés',
};
const KIND: Record<string, string> = { email: 'e-mail', phone: 'téléphone', momo: 'Mobile Money', crypto: 'portefeuille crypto', setup: 'activée', reset: 'réinitialisée' };
const USES: Record<string, string> = { payout_number: 'retrait', profile_momo: 'Mobile Money du profil', payin_number: 'paiement', device: 'appareil' };

const KYC_BAND: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' }> = {
  low: { label: 'Faible', tone: 'success' }, medium: { label: 'Moyen', tone: 'warning' }, high: { label: 'Élevé', tone: 'danger' },
};
const KYC_REASON: Record<string, string> = {
  email_disposable: 'Adresse e-mail jetable',
  email_syntax: 'Adresse e-mail invalide',
  email_no_mx: 'Le domaine de l’e-mail ne reçoit pas de courrier',
  email_random: 'Adresse e-mail qui semble générée',
  email_variant_shared: 'Même boîte mail qu’un autre compte',
  phone_invalid: 'Numéro de téléphone invalide',
  momo_invalid: 'Numéro Mobile Money invalide',
  momo_operator_mismatch: 'Opérateur Mobile Money différent du numéro',
  phone_country_vs_declared: 'Numéro d’un autre pays que le pays déclaré',
  momo_country_vs_declared: 'Mobile Money d’un autre pays que le pays déclaré',
  network_country_elsewhere: 'Connecté depuis un autre pays',
  email_no_footprint: 'E-mail inconnu partout (adresse neuve ou jetable ?)',
  email_established: 'E-mail utilisé depuis longtemps ailleurs',
};
const L2_TRIGGER: Record<string, string> = {
  score_hold: 'retraits bloqués', score_require_code: 'score à surveiller', auth_setup_review: 'application d’authentification activée dans des conditions à vérifier',
  dormant_reactivated: 'compte dormant revenu', contact_change_flagged: 'coordonnées changées alors que le compte était signalé', manual: 'demande manuelle',
};
const SERVICE: Record<string, string> = {
  instagram: 'Instagram', twitter: 'X (Twitter)', discord: 'Discord', pinterest: 'Pinterest', spotify: 'Spotify', google: 'Google', github: 'GitHub',
  imgur: 'Imgur', tumblr: 'Tumblr', firefox: 'Firefox', lastpass: 'LastPass', quora: 'Quora', wattpad: 'Wattpad', freelancer: 'Freelancer',
  soundcloud: 'SoundCloud', strava: 'Strava', archive: 'Internet Archive', codecademy: 'Codecademy', envato: 'Envato', nike: 'Nike',
};

export function MemberRiskPanel({ memberId }: { memberId: string }) {
  const q = useQuery({ queryKey: ['members', memberId, 'risk'], queryFn: () => membersApi.risk(memberId), retry: false });
  const perms = usePermissions();
  const reauth = useReauth();
  const qc = useQueryClient();
  const [releasing, setReleasing] = useState(false);
  const held = q.data?.available && q.data.decision === 'hold';
  const canRelease = held && perms.has('risk.decide');

  return (
    <Panel>
      <PanelHeader
        title="Risque"
        description="Moteur de fraude : un compte « Retraits bloqués » doit être libéré pour retirer 50 000 F ou plus, ou pour tout retrait s’il en a déjà fait un d’au moins 50 000 F."
        actions={canRelease ? <Button size="sm" variant="outline" onClick={() => setReleasing(true)}>Libérer le compte</Button> : undefined}
      />
      <PanelBody className="space-y-4 text-sm">
        {q.isPending ? (
          <div className="space-y-2"><Skeleton className="h-5 w-48" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-2/3" /></div>
        ) : q.isError ? (
          <p role="alert" className="text-danger">Le moteur de fraude ne répond pas. Réessayez dans un instant.</p>
        ) : !q.data.available ? (
          <p className="text-fg-muted">Le moteur de fraude n’est pas encore relié au support.</p>
        ) : (
          <RiskBody card={q.data} />
        )}
      </PanelBody>
      <ReasonDialog
        open={releasing}
        onOpenChange={o => { if (!o) setReleasing(false); }}
        title="Libérer ce compte"
        description="Le membre pourra de nouveau retirer, tant que son score ne dépasse pas le score actuel. Un autre responsable financier doit valider. Si le compte est frauduleux, gelez plutôt l’argent (panneau « Sécurité »)."
        label="Ce que vous avez vérifié"
        minLength={20}
        confirmLabel="Envoyer pour validation"
        onConfirm={async reason => {
          const token = await reauth({ title: 'Confirmer la demande', description: 'Entrez le code de votre application d’authentification.' });
          await membersApi.requestRiskRelease(memberId, reason, token);
          toast.success('Demande envoyée pour validation.');
          void qc.invalidateQueries({ queryKey: ['approvals'] });
          setReleasing(false);
        }}
      />
    </Panel>
  );
}

/** KYC level 2: a hint, never a verdict (sites change, many do not answer). */
function EmailFootprint({ l2 }: { l2: NonNullable<NonNullable<Extract<RiskCard, { available: true }>['kyc']>['level2']> }) {
  return (
    <div className="mt-2 space-y-1 rounded-md border border-border p-2" data-testid="kyc-level2">
      <p className="text-xs text-fg-muted">
        Présence de l’e-mail ailleurs (KYC niveau 2) · vérifié le {formatDate(l2.checkedAt)}{l2.trigger ? ` · ${L2_TRIGGER[l2.trigger] ?? l2.trigger}` : ''}
      </p>
      <p className="text-fg">
        {l2.found.length > 0
          ? <>Inscrit sur {l2.found.length} service{l2.found.length > 1 ? 's' : ''} : {l2.found.map(f => SERVICE[f] ?? f).join(', ')}</>
          : <>Inscrit sur aucun des services qui ont répondu</>}
        <span className="text-xs text-fg-muted"> ({l2.answered} réponse{l2.answered > 1 ? 's' : ''} sur {l2.asked} services interrogés)</span>
      </p>
      <p className="text-xs text-fg-muted">
        Photo Gravatar : {l2.gravatar === true ? 'oui' : l2.gravatar === false ? 'non' : 'pas de réponse'}. Un indice seulement : beaucoup de sites ne répondent pas ou changent.
      </p>
    </div>
  );
}

function RiskBody({ card }: { card: Extract<RiskCard, { available: true }> }) {
  const d = DECISION[card.decision] ?? DECISION.allow;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-2xl font-semibold tabular-nums text-fg" data-testid="risk-score">{card.score}</span>
        <span className="text-xs text-fg-muted">points</span>
        <Badge tone={d.tone}>{d.label}</Badge>
        {card.scoredAt && <span className="text-xs text-fg-muted">calculé le {formatDateTime(card.scoredAt)}</span>}
      </div>

      {card.release?.active && (
        <p role="status" className="rounded-control border border-success/30 bg-success-soft px-3 py-2 text-success">
          Libéré par le support le {formatDate(card.release.at)}{card.release.by?.name ? ` (${card.release.by.name})` : ''} : retraits permis tant que le score reste à {card.release.scoreAtRelease} ou moins.
        </p>
      )}
      {card.reasons.length > 0 ? (
        <ul className="space-y-1.5" aria-label="Raisons du score">
          {card.reasons.map(r => (
            <li key={`${r.rule}-${r.live}`} className="flex gap-2">
              <span className="w-10 shrink-0 text-right font-medium tabular-nums text-fg">+{r.points}</span>
              <span className="text-fg">
                {r.detail}
                {r.live && r.expiresAt && <span className="ml-1 text-xs text-fg-muted">(compte jusqu’au {formatDate(r.expiresAt)})</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-fg-muted">Aucune règle ne se déclenche pour ce membre.</p>
      )}

      {card.linked.length > 0 && (
        <div>
          <p className="mb-1 text-xs text-fg-muted">Comptes liés par un numéro ou un appareil ({card.groupSize} en tout)</p>
          <ul className="space-y-1">
            {card.linked.map(l => (
              <li key={l.userId} className="flex flex-wrap items-center gap-2">
                <Link className="text-primary underline-offset-2 hover:underline" to={`/membres/${encodeURIComponent(l.userId)}`}>{l.name ?? l.userId}</Link>
                {l.country && <span className="text-xs text-fg-muted">{l.country}</span>}
                <Badge tone={l.decision === 'hold' ? 'danger' : l.decision === 'require_code' ? 'warning' : 'neutral'}>{l.score} · {DECISION_SHORT[l.decision] ?? l.decision}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}

      {card.identifiers.length > 0 && (
        <div>
          <p className="mb-1 text-xs text-fg-muted">Partagés avec d’autres comptes</p>
          <ul className="space-y-1">
            {card.identifiers.map(i => (
              <li key={`${i.kind}-${i.tail}`} className="flex flex-wrap items-center gap-2">
                <span className="text-fg">{i.kind === 'device' ? 'Appareil' : 'Numéro'} •••{i.tail}</span>
                <span className="text-xs text-fg-muted">{i.uses.map(u => USES[u] ?? u).join(', ')} · {i.hub ? `plus de ${i.count - 1} comptes` : `${i.count} comptes`}</span>
                {i.hub && <Badge tone="outline">Trop partagé : ne lie pas les comptes</Badge>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {card.events.length > 0 && (
        <div>
          <p className="mb-1 text-xs text-fg-muted">Derniers événements</p>
          <ul className="space-y-1">
            {card.events.slice(0, 8).map((e, n) => (
              <li key={`${e.type}-${e.at}-${n}`} className="flex flex-wrap gap-x-2">
                <span className="w-36 shrink-0 text-xs text-fg-muted">{formatDateTime(e.at)}</span>
                <span className="text-fg">
                  {EVENT[e.type] ?? e.type}
                  {e.kind && ` (${KIND[e.kind] ?? e.kind})`}
                  {e.amountXaf != null && e.amountXaf > 0 && ` · ${formatMoney(e.amountXaf)}`}
                  {e.numberTail && ` vers •••${e.numberTail}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <p className="mb-1 text-xs text-fg-muted">Contrôle des coordonnées (KYC)</p>
        {card.kyc ? (
          <div className="space-y-1">
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone={(KYC_BAND[card.kyc.band] ?? KYC_BAND.low).tone}>Risque {(KYC_BAND[card.kyc.band] ?? KYC_BAND.low).label.toLowerCase()}</Badge>
              <span className="text-xs text-fg-muted">{card.kyc.score} points · vérifié le {formatDate(card.kyc.checkedAt)}{card.kyc.emailDomain ? ` · e-mail chez ${card.kyc.emailDomain}` : ''}</span>
            </p>
            {card.kyc.reasons.length > 0 && <ul className="list-inside list-disc text-fg">{card.kyc.reasons.map(r => <li key={r}>{KYC_REASON[r] ?? r}</li>)}</ul>}
            {card.kyc.level2 && <EmailFootprint l2={card.kyc.level2} />}
          </div>
        ) : (
          <p className="text-fg-muted">Pas encore vérifié (le contrôle passe la nuit).</p>
        )}
      </div>
    </>
  );
}
