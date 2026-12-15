/**
 * Promo codes and credit (docs/architecture/25). Pure: what a code takes off, and how much of a price
 * discounts may cover. The card always pays at least the shopping estimate and one major unit, so items
 * are never discounted and there is always a real payment to refund against.
 */
export type PromoTerms = {
  kind: 'fixed' | 'percent'; amountMinor: bigint | null; percentBps: number | null; maxDiscountMinor: bigint | null;
  startsAt: Date | null; endsAt: Date | null; maxUses: number | null; firstErrandOnly: boolean; active: boolean;
};
export type PromoProblem = 'promo_unknown' | 'promo_inactive' | 'promo_not_started' | 'promo_ended' | 'promo_used_up' | 'promo_already_used' | 'promo_first_errand';

export const PROMO_CODE_RE = /^[A-Z0-9]{3,20}$/;
export const normaliseCode = (s: string) => s.trim().toUpperCase().replace(/[\s-]+/g, '');

/** Why a code can't be used now, or null. */
export function promoProblem(t: PromoTerms, ctx: { now: Date; uses: number; usedByCustomer: boolean; paidErrandsBefore: number }): PromoProblem | null {
  if (!t.active) return 'promo_inactive';
  if (t.startsAt && ctx.now < t.startsAt) return 'promo_not_started';
  if (t.endsAt && ctx.now >= t.endsAt) return 'promo_ended';
  if (ctx.usedByCustomer) return 'promo_already_used';
  if (t.maxUses !== null && ctx.uses >= t.maxUses) return 'promo_used_up';
  if (t.firstErrandOnly && ctx.paidErrandsBefore > 0) return 'promo_first_errand';
  return null;
}

/** The most discounts may take off a price. */
export function discountable(p: { totalMinor: bigint; itemEstimateMinor: bigint; minorUnit: number }) {
  const one = 10n ** BigInt(p.minorUnit);
  const floor = p.itemEstimateMinor > one ? p.itemEstimateMinor : one;
  return p.totalMinor > floor ? p.totalMinor - floor : 0n;
}

/** What a code takes off (before the overall cap). Percent applies to everything but the shopping estimate. */
export function promoValue(t: Pick<PromoTerms, 'kind' | 'amountMinor' | 'percentBps' | 'maxDiscountMinor'>, p: { totalMinor: bigint; itemEstimateMinor: bigint }) {
  if (t.kind === 'fixed') return t.amountMinor ?? 0n;
  const base = p.totalMinor - p.itemEstimateMinor;
  const v = (base * BigInt(t.percentBps ?? 0)) / 10000n;
  return t.maxDiscountMinor !== null && v > t.maxDiscountMinor ? t.maxDiscountMinor : v;
}

/** Promo first, then credit, both within the cap. */
export function applyDiscounts(p: { totalMinor: bigint; itemEstimateMinor: bigint; minorUnit: number; promoMinor: bigint; creditBalanceMinor: bigint }) {
  const room = discountable(p);
  const promo = p.promoMinor < room ? p.promoMinor : room;
  const left = room - promo;
  const credit = p.creditBalanceMinor < 0n ? 0n : p.creditBalanceMinor < left ? p.creditBalanceMinor : left;
  return { promoMinor: promo, creditMinor: credit, payMinor: p.totalMinor - promo - credit };
}
