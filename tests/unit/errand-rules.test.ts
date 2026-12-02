import { describe, expect, it } from 'vitest';
import { paidAndUnspent } from '@/modules/errands/domain/fulfilment';
import { checkPrice, itemEstimateTotal, MAX_WINDOW_AHEAD_MS, MIN_WINDOW_LEAD_MS, windowEndValid } from '@/modules/errands/domain/posting-rules';
import { assertTransition, ERRAND_STATUSES, IllegalTransitionError, TERMINAL_STATUSES, TRANSITIONS } from '@/modules/errands/domain/state-machine';

describe('assertTransition', () => {
  it('passes every listed transition and rejects every other pair', () => {
    for (const from of ERRAND_STATUSES) {
      for (const to of ERRAND_STATUSES) {
        const listed = TRANSITIONS.some(([f, t]) => f === from && t === to);
        if (listed) expect(() => assertTransition(from, to)).not.toThrow();
        else expect(() => assertTransition(from, to)).toThrow(IllegalTransitionError);
      }
    }
  });
  it('terminal statuses only ever move on to refunded', () => {
    for (const s of TERMINAL_STATUSES) for (const [f, t] of TRANSITIONS) if (f === s) expect(t).toBe('refunded');
  });
});

describe('paidAndUnspent (cancel / back-out settles money)', () => {
  it.each([
    ['funded', false, true], ['funded', true, true],
    ['in_progress', false, true], ['in_progress', true, false],
    ['offer_accepted', false, false], ['open', false, false], ['completed_pending_confirmation', false, false],
  ] as const)('%s, purchase=%s → %s', (status, requiresPurchase, out) => expect(paidAndUnspent({ status, requiresPurchase })).toBe(out));
});

describe('posting rules', () => {
  it('price: positive and at least the market minimum', () => {
    expect(checkPrice(0n, null)).toEqual({ ok: false, reason: 'price_required' });
    expect(checkPrice(-1n, 100n)).toEqual({ ok: false, reason: 'price_required' });
    expect(checkPrice(99n, 100n)).toEqual({ ok: false, reason: 'price_below_minimum', min: 100n });
    expect(checkPrice(100n, 100n)).toEqual({ ok: true });
    expect(checkPrice(1n, null)).toEqual({ ok: true });
  });
  it('deadline: between 15 minutes and 30 days ahead, inclusive', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(windowEndValid(null, now)).toBe(false);
    expect(windowEndValid(at(MIN_WINDOW_LEAD_MS - 1), now)).toBe(false);
    expect(windowEndValid(at(MIN_WINDOW_LEAD_MS), now)).toBe(true);
    expect(windowEndValid(at(MAX_WINDOW_AHEAD_MS), now)).toBe(true);
    expect(windowEndValid(at(MAX_WINDOW_AHEAD_MS + 1), now)).toBe(false);
  });
  it('item estimate is Σ unit price × qty', () => {
    expect(itemEstimateTotal([])).toBe(0n);
    expect(itemEstimateTotal([{ estUnitPriceMinor: 150000n, qty: 2 }, { estUnitPriceMinor: 99n, qty: 3 }])).toBe(300297n);
  });
});
