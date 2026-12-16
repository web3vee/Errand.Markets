import { describe, expect, it } from 'vitest';
import { TIP_WINDOW_DAYS, tipCap, tipPresets, tipWindowOpen } from '@/modules/payments/domain/tips';

const DAY = 86_400_000;
const now = new Date('2027-03-15T12:00:00Z');

describe('tips', () => {
  it('limit: the market limit if set, otherwise the price', () => {
    expect(tipCap(10000n, null)).toBe(10000n);
    expect(tipCap(10000n, 2500n)).toBe(2500n);
    expect(tipCap(10000n, 0n)).toBe(10000n);
  });

  it('window: confirmed or paid out, with a Runner, for 14 days', () => {
    const e = { status: 'confirmed', runnerId: 'r', confirmedAt: new Date(now.getTime() - DAY) };
    expect(tipWindowOpen(e, now)).toBe(true);
    expect(tipWindowOpen({ ...e, status: 'paid_out' }, now)).toBe(true);
    expect(tipWindowOpen({ ...e, confirmedAt: new Date(now.getTime() - TIP_WINDOW_DAYS * DAY) }, now)).toBe(true);
    expect(tipWindowOpen({ ...e, confirmedAt: new Date(now.getTime() - TIP_WINDOW_DAYS * DAY - 1) }, now)).toBe(false);
    for (const status of ['completed', 'in_progress', 'disputed', 'refunded', 'cancelled']) expect(tipWindowOpen({ ...e, status }, now)).toBe(false);
    expect(tipWindowOpen({ ...e, runnerId: null }, now)).toBe(false);
    expect(tipWindowOpen({ ...e, confirmedAt: null }, now)).toBe(false);
  });

  it('suggestions: 10/15/20% rounded up to a whole unit, within the limit, no repeats', () => {
    expect(tipPresets(250000n, 2, 250000n)).toEqual([25000n, 37500n, 50000n]); // ₦2,500 → ₦250 / ₦375 / ₦500
    expect(tipPresets(1234n, 2, 1234n)).toEqual([200n, 300n]); // EC$12.34 → $2, $3 (15% also rounds to $2)
    expect(tipPresets(1500n, 0, 1500n)).toEqual([150n, 225n, 300n]); // XOF has no minor unit
    expect(tipPresets(250000n, 2, 40000n)).toEqual([25000n, 37500n]);
    expect(tipPresets(5n, 0, 5n)).toEqual([1n]);
  });
});

describe('tip note', () => {
  it('is trimmed, single-spaced and capped at 200; empty is no note', async () => {
    const { cleanTipNote, TIP_NOTE_MAX } = await import('@/modules/payments/domain/tips');
    expect(cleanTipNote('  Thanks \n so   much ')).toBe('Thanks so much');
    expect(cleanTipNote('   ')).toBeNull();
    expect(cleanTipNote(undefined)).toBeNull();
    expect(cleanTipNote('x'.repeat(500))!.length).toBe(TIP_NOTE_MAX);
  });
});
