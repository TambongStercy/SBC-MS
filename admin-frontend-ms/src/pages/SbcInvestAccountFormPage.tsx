import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LockKeyIcon } from '@hugeicons/core-free-icons';
import { Button, EmptyState, PageHeader, Panel, Skeleton } from '../components/ui';
import { Notice } from '../components/moduleKit';
import { AccountFields, AccountSummary } from '../components/invest/AccountForm';
import {
    DRAFT_FIELDS, ON_SALE_FIELDS, createInput, draftOf, emptyDraft, updateInput, validateDraft, type AccountDraft, type DraftErrors, type DraftField,
} from '../components/invest/accountDraft';
import { BackLink, LoadError } from '../components/invest/shared';
import { usePermission } from '../hooks/usePermission';
import {
    createInvestAccount, getInvestAccount, investError, investErrorField, updateInvestAccount, type InvestAccount,
} from '../services/adminInvestApi';

/** « Créer un compte » (/sbc-invest/nouveau) and « Modifier » (/sbc-invest/:id/modifier). */
export default function SbcInvestAccountFormPage() {
    const { id } = useParams<{ id: string }>();
    const canWrite = usePermission('invest') === 'write';
    const q = useQuery({ queryKey: ['invest', 'account', id], queryFn: () => getInvestAccount(id!), enabled: !!id && canWrite });
    const back = id ? <BackLink to={`/sbc-invest/${id}`}>Retour au compte</BackLink> : <BackLink to="/sbc-invest">SBC Invest</BackLink>;

    if (!canWrite) {
        return (
            <div className="space-y-4">
                {back}
                <Panel><EmptyState icon={LockKeyIcon} title="Lecture seule" description="Votre compte peut consulter SBC Invest, pas le modifier." /></Panel>
            </div>
        );
    }
    if (!id) return <AccountEditor back={back} />;
    if (q.isLoading) return <div className="space-y-4" aria-busy="true">{back}<Skeleton className="h-8 w-64" /><Skeleton className="h-96 w-full" /></div>;
    if (!q.data) return <div className="space-y-4">{back}<Panel><LoadError error={q.error} fallback="Compte introuvable." onRetry={() => void q.refetch()} retrying={q.isFetching} /></Panel></div>;
    const account = q.data.account;
    if (account.status === 'closing' || account.status === 'closed') {
        return <div className="space-y-4">{back}<Panel><EmptyState icon={LockKeyIcon} title="Ce compte est fermé" description="Un compte fermé ou en cours de fermeture ne se modifie plus." /></Panel></div>;
    }
    // Keyed by state: a sale opened meanwhile shows the locked form, not the old one.
    return <AccountEditor key={`${account._id}:${account.status === 'draft'}`} back={back} account={account} />;
}

function AccountEditor({ account: opened, back }: { account?: InvestAccount; back: ReactNode }) {
    // As it was when the form opened: only what this admin changed is sent, even if the page reloads its data meanwhile.
    const [account] = useState(opened);
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const onSale = !!account && account.status !== 'draft';
    const fields: DraftField[] = onSale ? ON_SALE_FIELDS : account ? DRAFT_FIELDS.filter(f => f !== 'referralCode') : DRAFT_FIELDS;
    const [draft, setDraft] = useState<AccountDraft>(() => (account ? draftOf(account) : emptyDraft()));
    const [errors, setErrors] = useState<DraftErrors>({});
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    const change = (patch: Partial<AccountDraft>) => {
        setDraft(d => ({ ...d, ...patch }));
        setErrors(e => Object.fromEntries(Object.entries(e).filter(([k]) => !(k in patch))));
    };

    const submit = async (ev: FormEvent) => {
        ev.preventDefault();
        if (saving) return;
        const found = validateDraft(draft, { fields, maxPerMember: onSale ? account.maxPartsPerMember : undefined, creating: !account });
        setErrors(found);
        setError(null);
        if (Object.keys(found).length) {
            setError('Corrigez les champs signalés, puis réessayez.');
            return;
        }
        setSaving(true);
        try {
            if (account) {
                const input = updateInput(account, draft);
                if (Object.keys(input).length) await updateInvestAccount(account._id, input);
                await queryClient.invalidateQueries({ queryKey: ['invest'] });
                navigate(`/sbc-invest/${account._id}`, { replace: true, state: { flash: Object.keys(input).length ? 'Compte modifié.' : 'Rien n’a changé.' } });
                return;
            }
            const made = await createInvestAccount(createInput(draft));
            void queryClient.invalidateQueries({ queryKey: ['invest'] });
            // The account exists either way: its page shows what is left to do (and the retry).
            navigate(`/sbc-invest/${made.account._id}`, {
                replace: true,
                state: made.provisioning === 'done'
                    ? { flash: 'Compte créé. Écrivez sa fiche d’information, puis ouvrez la vente.' }
                    : { provisioningError: made.provisioningError || 'Le compte SBC n’a pas pu être créé.' },
            });
        } catch (err) {
            const message = investError(err, account ? 'Le compte n’a pas pu être enregistré.' : 'Le compte n’a pas pu être créé.');
            const field = investErrorField(err) as DraftField | undefined;
            if (field && fields.includes(field)) setErrors({ [field]: message });
            setError(message);
            setSaving(false);
        }
    };

    return (
        <form noValidate onSubmit={ev => void submit(ev)}>
            {back}
            <PageHeader
                className="mt-2"
                title={account ? `Modifier « ${account.name} »` : 'Créer un compte SBC Invest'}
                description={account
                    ? onSale ? 'La vente a été ouverte : trois réglages seulement peuvent encore changer.' : 'Tout peut changer tant que la vente n’est pas ouverte.'
                    : 'SBC crée un compte divisé en parts. Les membres achètent des parts et se partagent les commissions du compte. Rien n’est en vente avant que vous ouvriez la vente.'}
            />
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
                <AccountFields draft={draft} errors={errors} fields={fields} locked={onSale ? account : undefined} onChange={change} disabled={saving} />
                <div className="space-y-4 lg:sticky lg:top-4">
                    {!onSale && <AccountSummary draft={draft} />}
                    {error && <Notice tone="danger">{error}</Notice>}
                    <div className="flex flex-col gap-2">
                        <Button type="submit" variant="primary" size="lg" loading={saving}>{account ? 'Enregistrer' : 'Créer le compte'}</Button>
                        <Button asChild variant="outline" size="lg"><Link to={account ? `/sbc-invest/${account._id}` : '/sbc-invest'}>Annuler</Link></Button>
                    </div>
                </div>
            </div>
        </form>
    );
}
