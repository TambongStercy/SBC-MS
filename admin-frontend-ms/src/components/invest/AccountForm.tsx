import type { ReactNode } from 'react';
import { Field, Input, Panel, PanelBody, PanelHeader, Textarea } from '../ui';
import { DetailList, Money, formatNumber, plural } from '../moduleKit';
import { CountryPicker } from '../notifications/CountryPicker';
import type { InvestAccount } from '../../services/adminInvestApi';
import { parseNumber, summaryOf, type AccountDraft, type DraftErrors, type DraftField } from './accountDraft';
import { formatPerPart } from './labels';

type Change = (patch: Partial<AccountDraft>) => void;

function Block({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
    return (
        <Panel>
            <PanelHeader title={title} description={description} />
            <PanelBody className="space-y-4">{children}</PanelBody>
        </Panel>
    );
}

/**
 * Every field of an account with one line of explanation. `fields` = the ones that can be typed
 * here; the terms locked by the sale are shown, not typed.
 */
export function AccountFields({ draft, errors, fields, locked, onChange, disabled }: {
    draft: AccountDraft;
    errors: DraftErrors;
    fields: DraftField[];
    /** The account on sale, whose locked terms are listed. */
    locked?: InvestAccount;
    onChange: Change;
    disabled?: boolean;
}) {
    const number = (key: 'totalParts' | 'unitPrice' | 'maxSharePct' | 'maxPartsPerPurchase' | 'sbcCutPct' | 'durationMonths', label: string, help: string, opts: { optional?: boolean; decimal?: boolean; placeholder?: string } = {}) =>
        fields.includes(key) && (
            <Field label={label} help={help} error={errors[key]} required={!opts.optional}>
                <Input className="h-11" inputMode={opts.decimal ? 'decimal' : 'numeric'} autoComplete="off" placeholder={opts.placeholder} disabled={disabled}
                    value={draft[key]} onChange={e => onChange({ [key]: e.target.value })} />
            </Field>
        );

    return (
        <div className="space-y-4">
            {locked && (
                <Panel>
                    <PanelHeader title="Conditions de vente" description="Les membres ont acheté à ces conditions : elles ne changent plus une fois la vente ouverte." />
                    <PanelBody>
                        <DetailList items={[
                            ['Nom', locked.name],
                            ['Nombre de parts', formatNumber(locked.totalParts)],
                            ['Prix d’une part', <Money key="p" value={locked.unitPrice} />],
                            ['Parts au plus par membre', formatNumber(locked.maxPartsPerMember)],
                            ['Part de SBC sur les commissions', `${formatNumber(locked.sbcCutPct)} %`],
                            ['Durée', `${formatNumber(locked.durationMonths)} mois`],
                        ]} />
                    </PanelBody>
                </Panel>
            )}

            <Block title="Présentation">
                {fields.includes('name') && (
                    <Field label="Nom" help="Le nom que les membres voient, par exemple « SBC Invest 1 »." error={errors.name} required>
                        <Input className="h-11" maxLength={80} autoComplete="off" disabled={disabled} value={draft.name} onChange={e => onChange({ name: e.target.value })} />
                    </Field>
                )}
                <Field label="Description" help="Quelques phrases pour les membres : à quoi sert ce compte, comment SBC le fait connaître." error={errors.description}>
                    <Textarea rows={4} maxLength={4000} disabled={disabled} value={draft.description} onChange={e => onChange({ description: e.target.value })} />
                </Field>
            </Block>

            <Block title="Les parts">
                <div className="grid gap-4 sm:grid-cols-2">
                    {number('totalParts', 'Nombre de parts', 'En combien de parts le compte est divisé.', { placeholder: '1000' })}
                    {number('unitPrice', 'Prix d’une part (F)', 'Ce qu’un membre paie pour une part.', { placeholder: '2000' })}
                    {number('maxSharePct', 'Maximum par membre (%)', 'La plus grande partie du compte qu’un seul membre peut avoir.', { decimal: true })}
                    {number('maxPartsPerPurchase', 'Parts au plus par achat', locked
                        ? `Combien de parts un membre peut prendre en une fois (${formatNumber(locked.maxPartsPerMember)} au plus).`
                        : 'Combien de parts un membre peut prendre en une fois. Vide : 100 au plus.', { optional: !locked })}
                </div>
            </Block>

            {(fields.includes('sbcCutPct') || fields.includes('durationMonths')) && (
                <Block title="Revenus et durée">
                    <div className="grid gap-4 sm:grid-cols-2">
                        {number('sbcCutPct', 'Part de SBC (%)', 'Ce que SBC garde sur chaque commission avant le partage (50 au plus).')}
                        {number('durationMonths', 'Durée (mois)', 'Combien de temps les membres touchent des revenus, à partir de l’ouverture de la vente.')}
                    </div>
                </Block>
            )}

            <Block title="Qui peut acheter" description="Seuls les membres de ces pays peuvent acheter des parts.">
                <CountryPicker value={draft.allowedCountries} onChange={codes => { if (!disabled) onChange({ allowedCountries: codes }); }} />
                {errors.allowedCountries && <p role="alert" className="text-xs text-danger">{errors.allowedCountries}</p>}
            </Block>

            {fields.includes('referralCode') && (
                <Block title="Code de parrainage">
                    <Field label="Code souhaité" help="Le code que SBC va diffuser pour ce compte : 4 à 20 lettres ou chiffres. Vide : un code est choisi automatiquement." error={errors.referralCode}>
                        <Input className="h-11" maxLength={20} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="sbcinvest1" disabled={disabled}
                            value={draft.referralCode} onChange={e => onChange({ referralCode: e.target.value })} />
                    </Field>
                </Block>
            )}
        </div>
    );
}

/** What these terms give, updated while typing. */
export function AccountSummary({ draft }: { draft: AccountDraft }) {
    const s = summaryOf(draft);
    const months = parseNumber(draft.durationMonths);
    const none = <span className="whitespace-nowrap text-fg-subtle">À compléter</span>;
    return (
        <Panel aria-live="polite">
            <PanelHeader title="Résumé" description="Calculé avec ce que vous tapez." />
            <PanelBody className="space-y-4">
                <div>
                    <p className="text-xs text-fg-muted">Si toutes les parts sont vendues</p>
                    <p className="mt-0.5 text-2xl font-semibold tracking-tight text-fg">{s.raised === null ? none : <Money value={s.raised} />}</p>
                </div>
                <DetailList items={[
                    ['Un membre peut avoir au plus', s.perMember === null ? none
                        : `${formatNumber(s.perMember)} ${plural(s.perMember, 'part')}`],
                    s.perMemberCost !== null && ['soit un achat total de', <Money key="c" value={s.perMemberCost} />],
                    Number.isInteger(months) && months > 0 && ['Fin des revenus', `${formatNumber(months)} mois après l’ouverture`],
                ]} />
                <div className="space-y-2">
                    <p className="text-sm font-medium text-fg">Pour 1 000 F de commissions</p>
                    <DetailList items={[
                        ['SBC garde', s.sbcOf1000 === null ? none : <Money key="s" value={s.sbcOf1000} />],
                        ['À partager entre les parts', s.partsOf1000 === null ? none : <Money key="p" value={s.partsOf1000} />],
                        ['Pour une part', s.perPartOf1000 === null ? none : formatPerPart(s.perPartOf1000)],
                        s.perMemberOf1000 !== null && ['Pour un membre au maximum', formatPerPart(s.perMemberOf1000)],
                    ]} />
                    <p className="text-xs text-fg-muted">La somme est toujours divisée par toutes les parts. Ce qui revient aux parts pas encore vendues va à SBC.</p>
                </div>
            </PanelBody>
        </Panel>
    );
}
