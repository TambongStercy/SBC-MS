import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '../components/ui';
import { Notice } from '../components/moduleKit';
import PurchasesList from '../components/invest/PurchasesList';
import { BackLink } from '../components/invest/shared';
import { listInvestAccounts } from '../services/adminInvestApi';

/** The purchases of every account (/sbc-invest/achats), those to look at first. */
export default function SbcInvestPurchasesPage() {
    const accounts = useQuery({ queryKey: ['invest', 'accounts'], queryFn: listInvestAccounts });
    const names = useMemo(() => new Map((accounts.data ?? []).map(a => [a._id, a.name])), [accounts.data]);
    return (
        <div className="space-y-4">
            <div>
                <BackLink to="/sbc-invest">SBC Invest</BackLink>
                <PageHeader className="mb-0 mt-2" title="Achats de parts" description="Les achats de tous les comptes. La liste s’ouvre sur ceux à regarder." />
            </div>
            <Notice tone="info">
                Un achat est à regarder quand le montant reçu n’est pas celui du prix, ou quand son remboursement n’est pas encore confirmé. Dans ce second cas, le service réessaie tout seul.
            </Notice>
            <PurchasesList accountNames={names} startFlagged />
        </div>
    );
}
