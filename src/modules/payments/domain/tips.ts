/**
 * Tips (docs/architecture/20). Pure rules: who can tip when, how much, and the suggested amounts.
 * The database enforces the same window and limit (app.enforce_tip_rules).
 */
export const TIP_WINDOW_DAYS = 14;
const TIPPABLE = ['confirmed', 'paid_out'] as const;

/** The largest tip on one errand: the market's limit if set, otherwise the errand's price. */
export function tipCap(priceMinor: bigint, tipMaxMinor: bigint | null | undefined): bigint {
  return tipMaxMinor && tipMaxMinor > 0n ? tipMaxMinor : priceMinor;
}

/** A finished errand with a Runner, confirmed within the last 14 days. */
export function tipWindowOpen(e: { status: string; runnerId: string | null; confirmedAt: Date | null }, now: Date): boolean {
  if (!e.runnerId || !e.confirmedAt || !(TIPPABLE as readonly string[]).includes(e.status)) return false;
  return now.getTime() - e.confirmedAt.getTime() <= TIP_WINDOW_DAYS * 86_400_000;
}

/**
 * Suggested tips: 10%, 15% and 20% of the price, rounded up to a whole unit of the currency, without
 * duplicates and never above the limit.
 */
export function tipPresets(priceMinor: bigint, minorUnit: number, cap: bigint): bigint[] {
  const unit = 10n ** BigInt(minorUnit);
  const out: bigint[] = [];
  for (const pct of [10n, 15n, 20n]) {
    const raw = (priceMinor * pct + 99n) / 100n;
    const rounded = ((raw + unit - 1n) / unit) * unit;
    if (rounded > 0n && rounded <= cap && !out.includes(rounded)) out.push(rounded);
  }
  return out;
}

/** A tip's note: up to 200 characters, trimmed and single-spaced; empty is no note. */
export const TIP_NOTE_MAX = 200;
export const cleanTipNote = (note: string | null | undefined) => note?.trim().replace(/\s+/g, ' ').slice(0, TIP_NOTE_MAX) || null;
