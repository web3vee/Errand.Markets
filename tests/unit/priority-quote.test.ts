import { describe, expect, it } from 'vitest';
import { quote, priorityFee, type FeeSchedule } from '@/modules/pricing/domain/quote';
import { escrowReleased } from '@/modules/payments/domain/postings';

// Priority errands (docs/architecture/27): 20% of the price on top, all of it to the Runner.
const FEES: FeeSchedule = { id: 'fs1', commissionBps: 0, serviceFeeBps: 500, serviceFeeFixedMinor: null, serviceFeeMinMinor: null, serviceFeeMaxMinor: null, priorityFeeBps: 2000 };
const base = { currency: 'NGN', minorUnit: 2, rounding: 'half_up' as const, fees: FEES, taxRules: [] };

describe('priority fee', () => {
  it('adds a priority line paid on to the Runner; the service fee stays on the price alone', () => {
    const q = quote({ ...base, errandFeeMinor: 250000n, itemEstimateMinor: 0n, priority: true });
    expect(q.lines.map((l) => [l.code, l.amountMinor, l.payee])).toEqual([
      ['errand_fee', 250000n, 'runner'], ['priority_fee', 50000n, 'runner'], ['service_fee', 12500n, 'platform'],
    ]);
    expect(q.customerTotalMinor).toBe(312500n);
    expect(q.runnerEarningsMinor).toBe(300000n);
    expect(q.platformRevenueMinor).toBe(12500n);
  });
  it('standard errands, and schedules without a priority fee, are unchanged', () => {
    const standard = quote({ ...base, errandFeeMinor: 250000n, itemEstimateMinor: 0n });
    expect(standard.lines.map((l) => l.code)).toEqual(['errand_fee', 'service_fee']);
    const off = quote({ ...base, fees: { ...FEES, priorityFeeBps: null }, errandFeeMinor: 250000n, itemEstimateMinor: 0n, priority: true });
    expect(off.customerTotalMinor).toBe(standard.customerTotalMinor);
    expect(priorityFee(250000n, { priorityFeeBps: null }, 'half_up')).toBe(0n);
  });
  it('rounds like every other fee', () => {
    expect(priorityFee(2555n, FEES, 'half_up')).toBe(511n);  // 511.0
    expect(priorityFee(2553n, FEES, 'half_even')).toBe(511n); // 510.6 → 511
  });
  it('release still balances: the Runner gets price + priority fee, the platform only the service fee', () => {
    const q = quote({ ...base, errandFeeMinor: 10000n, itemEstimateMinor: 0n, priority: true });
    const r = escrowReleased({ errandId: 'e1', runnerId: 'r1', quote: q, itemActualMinor: null });
    expect(r.runnerMinor).toBe(12000n);
    expect(r.legs.find((l) => l.purpose === 'service_fee_revenue')?.amountMinor).toBe(500n);
  });
});
