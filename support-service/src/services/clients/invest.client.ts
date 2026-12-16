import config from '../../config';
import { requireOk, serviceRequest } from './http';

/** invest-service (SBC Invest), internal only: one member's parts, wallet, purchases, revenue, resales. Read only. */
export interface InvestMemberCard {
    totals: { wallet: number | null; parts: number; reservedParts: number; invested: number; received: number };
    holdings: { accountId: string; accountName: string | null; parts: number; reservedParts: number; listedParts: number; received: number; since: string | null }[];
    purchases: { _id: string; accountName: string | null; parts: number; amount: number; method: string; status: string; paymentSessionId: string | null; providerStatus: string | null; flags: string[]; refund: { reason: string; at: string | null } | null; createdAt: string }[];
    payouts: { accountName: string | null; parts: number; amount: number; status: string; at: string }[];
    trades: { _id: string; accountName: string | null; side: 'buy' | 'sell'; parts: number; amount: number; status: string; failure: string | null; createdAt: string }[];
    listings: { _id: string; accountName: string | null; available: number; pricePerPart: number }[];
}

export const investConnected = () => !!config.services.invest;

export async function getInvestMember(userId: string): Promise<InvestMemberCard> {
    return requireOk('invest', await serviceRequest<InvestMemberCard>('invest', 'GET', `/api/invest/internal/members/${userId}`, { timeoutMs: 5000 }));
}
