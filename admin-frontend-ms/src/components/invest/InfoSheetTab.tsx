import { useState } from 'react';
import { toast } from 'sonner';
import { File01Icon } from '@hugeicons/core-free-icons';
import { Button, EmptyState, Field, Panel, PanelBody, PanelHeader, Textarea } from '../ui';
import { Notice, formatDateTime, formatNumber } from '../moduleKit';
import { investError, saveInfoSheet, type InvestAccount } from '../../services/adminInvestApi';

const MIN = 200;
const MAX = 30_000;

/**
 * The sheet members read and accept before buying. The text being written (`draft`) is kept by
 * the page, so changing tab does not lose it. Each save is a new version.
 */
export default function InfoSheetTab({ account: a, canWrite, draft, onDraft, onSaved }: {
    account: InvestAccount;
    canWrite: boolean;
    /** null = reading. */
    draft: string | null;
    onDraft: (text: string | null) => void;
    onSaved: () => void;
}) {
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();
    const sheet = a.infoSheet;
    const editable = canWrite && a.status !== 'closing' && a.status !== 'closed';
    const length = (draft ?? '').trim().length;

    const save = async () => {
        if (draft === null || saving) return;
        if (length < MIN || length > MAX) { setError(`La fiche compte ${formatNumber(MIN)} à ${formatNumber(MAX)} caractères.`); return; }
        setError(undefined);
        setSaving(true);
        try {
            const next = await saveInfoSheet(a._id, draft.trim());
            toast.success(`Version ${next.infoSheet?.version ?? ''} enregistrée.`);
            onDraft(null);
            onSaved();
        } catch (err) {
            setError(investError(err, 'La fiche n’a pas pu être enregistrée.'));
        } finally {
            setSaving(false);
        }
    };

    if (draft !== null && editable) {
        return (
            <Panel>
                <PanelHeader title={sheet ? `Nouvelle version (version ${sheet.version + 1})` : 'Fiche d’information'} description="Ce que chaque membre lit et accepte avant d’acheter." />
                <PanelBody className="space-y-4">
                    {a.openedAt && <Notice tone="info">Dès l’enregistrement, les membres devront accepter la nouvelle version avant leur prochain achat.</Notice>}
                    <Field
                        label="Texte de la fiche"
                        help={`${formatNumber(length)} caractères (${formatNumber(MIN)} au moins, ${formatNumber(MAX)} au plus). Expliquez comment le compte gagne de l’argent, les risques, la durée et les frais.`}
                        error={error}
                        required
                    >
                        <Textarea rows={18} maxLength={MAX} disabled={saving} value={draft} onChange={e => { onDraft(e.target.value); setError(undefined); }} />
                    </Field>
                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button size="lg" disabled={saving} onClick={() => { onDraft(null); setError(undefined); }}>Annuler</Button>
                        <Button variant="primary" size="lg" loading={saving} onClick={() => void save()}>Enregistrer la fiche</Button>
                    </div>
                </PanelBody>
            </Panel>
        );
    }

    if (!sheet) {
        return (
            <Panel>
                <EmptyState
                    icon={File01Icon}
                    title="Pas encore de fiche d’information"
                    description="Les membres la lisent et l’acceptent avant d’acheter. La vente ne peut pas s’ouvrir sans elle."
                    action={editable ? <Button variant="primary" size="lg" onClick={() => onDraft('')}>Écrire la fiche</Button> : undefined}
                />
            </Panel>
        );
    }
    return (
        <Panel>
            <PanelHeader
                title={`Fiche d’information · version ${sheet.version}`}
                description={`Enregistrée le ${formatDateTime(sheet.updatedAt)}`}
                actions={editable ? <Button className="h-11 sm:h-9" onClick={() => onDraft(sheet.text)}>Modifier la fiche</Button> : undefined}
            />
            <PanelBody><div className="max-w-[75ch] whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{sheet.text}</div></PanelBody>
        </Panel>
    );
}
