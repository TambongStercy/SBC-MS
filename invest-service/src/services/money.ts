/**
 * Exact money below one franc: micro-francs (1 F = 1,000,000) in BigInt, stored as decimal
 * strings. Nothing is ever lost to rounding: a holder's fraction is carried to the next
 * distribution, and SBC's side takes what integer divisions leave.
 */
export const MICRO = 1_000_000n;

/** Francs with at most 2 decimals → micro-francs. */
export const toMicro = (xaf: number): bigint => BigInt(Math.round(xaf * 100)) * 10_000n;
export const big = (s: string | null | undefined): bigint => BigInt(s || '0');
export const wholeFrancs = (micro: bigint): number => Number(micro / MICRO);
/** For display only. */
export const toXaf = (micro: bigint): number => Math.round(Number(micro / 100n) / 100) / 100;
export const round2 = (n: number) => Math.round(n * 100) / 100;
