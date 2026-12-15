import { describe, expect, it } from 'vitest';
import { applyDiscounts, discountable, normaliseCode, promoProblem, promoValue, type PromoTerms } from '@/modules/pricing/domain/discount';
import { discountApplied, discountReturned, splitRefund } from '@/modules/payments/domain/postings';

const base: PromoTerms = { kind: 'fixed', amountMinor: 500n, percentBps: null, maxDiscountMinor: null, startsAt: null, endsAt: null, maxUses: null, firstErrandOnly: false, active: true };
const ctx = { now: new Date('2026-06-01T12:00:00Z'), uses: 0, usedByCustomer: false, paidErrandsBefore: 0 };

describe('promo codes', () => {
  it('normalises what people type', () => {
    expect(normaliseCode(' save-10 ')).toBe('SAVE10');
    expect(normaliseCode('wel come')).toBe('WELCOME');
  });
  it('says why a code can’t be used, in a stable order', () => {
    expect(promoProblem(base, ctx)).toBeNull();
    expect(promoProblem({ ...base, active: false }, ctx)).toBe('promo_inactive');
    expect(promoProblem({ ...base, startsAt: new Date('2026-06-02') }, ctx)).toBe('promo_not_started');
    expect(promoProblem({ ...base, endsAt: new Date('2026-06-01T12:00:00Z') }, ctx)).toBe('promo_ended');
    expect(promoProblem(base, { ...ctx, usedByCustomer: true })).toBe('promo_already_used');
    expect(promoProblem({ ...base, maxUses: 3 }, { ...ctx, uses: 3 })).toBe('promo_used_up');
    expect(promoProblem({ ...base, maxUses: 3 }, { ...ctx, uses: 2 })).toBeNull();
    expect(promoProblem({ ...base, firstErrandOnly: true }, { ...ctx, paidErrandsBefore: 1 })).toBe('promo_first_errand');
  });
  it('percent codes apply to fees only, rounded down and capped', () => {
    const pct = { ...base, kind: 'percent' as const, amountMinor: null, percentBps: 1000 };
    expect(promoValue(pct, { totalMinor: 12_345n, itemEstimateMinor: 2_000n })).toBe(1_034n);
    expect(promoValue({ ...pct, maxDiscountMinor: 500n }, { totalMinor: 12_345n, itemEstimateMinor: 2_000n })).toBe(500n);
    expect(promoValue(base, { totalMinor: 100n, itemEstimateMinor: 0n })).toBe(500n);
  });
});

describe('discount limits', () => {
  it('the card pays at least one major unit and the item estimate', () => {
    expect(discountable({ totalMinor: 10_000n, itemEstimateMinor: 0n, minorUnit: 2 })).toBe(9_900n);
    expect(discountable({ totalMinor: 10_000n, itemEstimateMinor: 4_000n, minorUnit: 2 })).toBe(6_000n);
    expect(discountable({ totalMinor: 50n, itemEstimateMinor: 0n, minorUnit: 2 })).toBe(0n);
    expect(discountable({ totalMinor: 10n, itemEstimateMinor: 0n, minorUnit: 0 })).toBe(9n);
  });
  it('promo first, then credit, never past the limit', () => {
    expect(applyDiscounts({ totalMinor: 10_000n, itemEstimateMinor: 0n, minorUnit: 2, promoMinor: 2_000n, creditBalanceMinor: 3_000n }))
      .toEqual({ promoMinor: 2_000n, creditMinor: 3_000n, payMinor: 5_000n });
    expect(applyDiscounts({ totalMinor: 10_000n, itemEstimateMinor: 0n, minorUnit: 2, promoMinor: 9_000n, creditBalanceMinor: 3_000n }))
      .toEqual({ promoMinor: 9_000n, creditMinor: 900n, payMinor: 100n });
    expect(applyDiscounts({ totalMinor: 10_000n, itemEstimateMinor: 0n, minorUnit: 2, promoMinor: 0n, creditBalanceMinor: -5n }))
      .toEqual({ promoMinor: 0n, creditMinor: 0n, payMinor: 10_000n });
  });
});

describe('refunds on a discounted payment', () => {
  const paid = { cardPaidMinor: 5_000n, cardRefundedMinor: 0n, creditUsedMinor: 3_000n, creditReturnedMinor: 0n };
  it('goes to the card first, then credit, then the promo', () => {
    expect(splitRefund({ ...paid, amountMinor: 4_000n })).toEqual({ cardMinor: 4_000n, creditMinor: 0n, promoMinor: 0n });
    expect(splitRefund({ ...paid, amountMinor: 10_000n })).toEqual({ cardMinor: 5_000n, creditMinor: 3_000n, promoMinor: 2_000n });
    expect(splitRefund({ ...paid, cardRefundedMinor: 4_000n, amountMinor: 3_000n })).toEqual({ cardMinor: 1_000n, creditMinor: 2_000n, promoMinor: 0n });
  });
  it('postings balance', () => {
    expect(discountApplied({ errandId: 'e', customerId: 'c', promoMinor: 0n, creditMinor: 300n })).toHaveLength(2);
    expect(discountReturned({ customerId: 'c', creditMinor: 300n, promoMinor: 200n })).toHaveLength(3);
  });
});
