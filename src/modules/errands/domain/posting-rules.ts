/**
 * Rules for what a customer may post or change. Pure: no I/O.
 * Market-specific limits (minimum price, item cap, expiry) come from the market's fee schedule.
 */

/** A "by a time" deadline must be at least this far ahead… */
export const MIN_WINDOW_LEAD_MS = 15 * 60_000;
/** …and no further ahead than this. */
export const MAX_WINDOW_AHEAD_MS = 30 * 86_400_000;

export type PriceCheck = { ok: true } | { ok: false; reason: 'price_required' } | { ok: false; reason: 'price_below_minimum'; min: bigint };

/** The customer's price: positive, and at least the market minimum when one is set. */
export function checkPrice(priceMinor: bigint, minErrandPriceMinor: bigint | null): PriceCheck {
  if (priceMinor <= 0n) return { ok: false, reason: 'price_required' };
  if (minErrandPriceMinor !== null && priceMinor < minErrandPriceMinor) return { ok: false, reason: 'price_below_minimum', min: minErrandPriceMinor };
  return { ok: true };
}

/** A deadline ("by 5pm") is valid between MIN_WINDOW_LEAD_MS and MAX_WINDOW_AHEAD_MS from now. */
export function windowEndValid(windowEnd: Date | null, now: Date): boolean {
  const w = windowEnd?.getTime() ?? 0;
  return w >= now.getTime() + MIN_WINDOW_LEAD_MS && w <= now.getTime() + MAX_WINDOW_AHEAD_MS;
}

/** Sum of item estimates (unit price × quantity). */
export const itemEstimateTotal = (items: { estUnitPriceMinor: bigint; qty: number }[]) =>
  items.reduce((s, i) => s + i.estUnitPriceMinor * BigInt(i.qty), 0n);
