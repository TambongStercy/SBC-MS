import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Button, Field, Input, Panel, PanelBody, PanelHeader } from '../ui';
import { Notice } from '../moduleKit';
import { investError, provisionInvestAccount, type InvestAccount } from '../../services/adminInvestApi';

/**
 * The SBC account behind an investment account could not be created (code already taken, server
 * away): the reason, and another try, with another code if needed.
 */
export default function ProvisionCard({ account, error: first, canWrite, onDone }: {
    account: InvestAccount;
    /** Why the creation failed, when the admin just came from the form. */
    error?: string;
    canWrite: boolean;
    onDone: () => void;
}) {
    const [code, setCode] = useState(account.requestedReferralCode ?? '');
    const [error, setError] = useState<string | undefined>(first);
    const [fieldError, setFieldError] = useState<string>();
    const [busy, setBusy] = useState(false);

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        if (busy) return;
        const value = code.trim().toLowerCase();
        if (value && !/^[a-z0-9]{4,20}$/.test(value)) { setFieldError('Le code compte 4 à 20 lettres ou chiffres, sans espace.'); return; }
        setFieldError(undefined);
        setError(undefined);
        setBusy(true);
        try {
            await provisionInvestAccount(account._id, value);
            toast.success('Le compte SBC est créé.');
            onDone();
        } catch (err) {
            setError(investError(err, 'Le compte SBC n’a pas pu être créé.'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Panel className="border-warning/40">
            <PanelHeader
                title="Le compte SBC n’est pas encore créé"
                description="C’est le compte qui reçoit les commissions à partager. Sans lui, la vente ne peut pas s’ouvrir."
            />
            <PanelBody className="space-y-4">
                {error && <Notice tone="danger">{error}</Notice>}
                {canWrite ? (
                    <form noValidate onSubmit={e => void submit(e)} className="flex flex-col gap-3 sm:flex-row sm:items-start">
                        <Field className="sm:w-72" label="Code de parrainage" error={fieldError} help="Si le code est déjà pris, essayez-en un autre. Vide : choisi automatiquement.">
                            <Input className="h-11" maxLength={20} autoComplete="off" autoCapitalize="none" spellCheck={false} value={code} disabled={busy} onChange={e => setCode(e.target.value)} />
                        </Field>
                        <Button type="submit" variant="primary" size="lg" loading={busy} className="sm:mt-[1.625rem]">Réessayer</Button>
                    </form>
                ) : <p className="text-sm text-fg-muted">Un administrateur qui peut modifier SBC Invest doit relancer sa création.</p>}
            </PanelBody>
        </Panel>
    );
}
