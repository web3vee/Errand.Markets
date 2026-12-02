import { describe, expect, it } from 'vitest';
import { customerTotalMinor, pricingContextOf, quoteErrand, runnerTakeHomeMinor, toFeeSchedule } from '@/modules/pricing/domain/errand-quote';
import { quote, type FeeSchedule } from '@/modules/pricing/domain/quote';

const fees: FeeSchedule = { id: 'f', commissionBps: 0, serviceFeeBps: 500, serviceFeeFixedMinor: null, serviceFeeMinMinor: null, serviceFeeMaxMinor: null };
const ng = pricingContextOf({ currency: { code: 'NGN', minorUnit: 2 }, roundingMode: 'half_up' });
const vc = pricingContextOf({ currency: { code: 'XCD', minorUnit: 2 }, roundingMode: 'half_even' });

describe('errand quote (same numbers the pages and payments computed inline)', () => {
  it.each([[ng, 250000n, 1300000n], [vc, 2550n, 0n], [ng, 1n, 0n], [vc, 999999n, 123n]])('%o price %s items %s', (ctx, priceMinor, itemEstimateMinor) => {
    const direct = quote({ currency: ctx.currency, minorUnit: ctx.minorUnit, rounding: ctx.rounding, errandFeeMinor: priceMinor, itemEstimateMinor, fees, taxRules: [] });
    expect(quoteErrand(ctx, { priceMinor, itemEstimateMinor }, fees)).toEqual(direct);
    expect(customerTotalMinor(ctx, { priceMinor, itemEstimateMinor }, fees)).toBe(direct.customerTotalMinor);
    expect(runnerTakeHomeMinor(ctx, priceMinor, fees)).toBe(quote({ ...direct, rounding: ctx.rounding, errandFeeMinor: priceMinor, itemEstimateMinor: 0n, fees, taxRules: [] }).runnerEarningsMinor);
  });
  it('launch numbers: NG ₦2,500 + ₦13,000 items → ₦15,625 total; Runner keeps ₦2,500', () => {
    expect(customerTotalMinor(ng, { priceMinor: 250000n, itemEstimateMinor: 1300000n }, fees)).toBe(1562500n);
    expect(runnerTakeHomeMinor(ng, 250000n, fees)).toBe(250000n);
  });
  it('toFeeSchedule keeps only pricing fields', () => {
    expect(toFeeSchedule({ ...fees, autoReleaseHours: 24, cancellationFeeMinor: 5n } as never)).toEqual(fees);
  });
});
