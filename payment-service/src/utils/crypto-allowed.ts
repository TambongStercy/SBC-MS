/**
 * Payments that cannot be paid in cryptocurrency (SBC, 2026-12-18).
 *
 * SBC Invest parts are bought with the SBC balance or Mobile Money only. invest-service prices a
 * part in XAF and checks the paid intent against that price, so a NOWPayments intent (in USD)
 * could never become parts: the one crypto purchase on prod (2026-12-17) was also underpaid
 * (6.95 of 8.33 USDT) and stayed with no part and no refund until it was settled by hand.
 *
 * Decided by the creating service, read from `metadata.originatingService`: the repository does
 * not store `paymentType` (it is dropped at create), so it cannot be relied on.
 */
const NO_CRYPTO_SERVICES = new Set<string>(['invest-service']);
const NO_CRYPTO_PAYMENT_TYPES = new Set<string>(['INVEST_PARTS']);

type IntentLike = { paymentType?: string | null; metadata?: Record<string, any> | null } | null | undefined;

export const cryptoAllowedFor = (intent: IntentLike): boolean =>
    !NO_CRYPTO_SERVICES.has(String(intent?.metadata?.originatingService ?? ''))
    && !NO_CRYPTO_PAYMENT_TYPES.has(String(intent?.paymentType ?? ''));

export const NO_CRYPTO_MESSAGE = 'Ce paiement ne se fait pas en cryptomonnaie : choisissez Mobile Money.';
