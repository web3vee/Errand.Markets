import { describe, expect, it } from 'vitest';
import { tipReleased } from '@/modules/payments/domain/postings';
import { cleanTipNote, TIP_NOTE_MAX, TIP_WINDOW_DAYS, tipAmountError, tipWindowEnds, tipWindowOpen } from '@/modules/payments/domain/tips';
import { MarketConfig } from '@/modules/markets/domain/schema';
import { MARKET_SEED } from '../../db/seed/markets';
import { ALL_TEST_MARKETS, TEST_MARKETS } from '../fixtures/markets';

const settings = { presetsMinor: [500, 1000, 2000], maxMinor: 50_000 };

describe('tip amount', () => {
  it('accepts any positive amount up to the maximum', () => {
    expect(tipAmountError(1n, settings)).toBeNull();
    expect(tipAmountError(777n, settings)).toBeNull(); // not a preset: fine
    expect(tipAmountError(50_000n, settings)).toBeNull();
  });
  it('rejects zero, negatives, nothing, too much, and markets with tips off', () => {
    expect(tipAmountError(0n, settings)).toBe('invalid_amount');
    expect(tipAmountError(-5n, settings)).toBe('invalid_amount');
    expect(tipAmountError(null, settings)).toBe('invalid_amount');
    expect(tipAmountError(50_001n, settings)).toBe('tip_too_large');
    expect(tipAmountError(500n, null)).toBe('tips_off');
    expect(tipAmountError(500n, undefined)).toBe('tips_off');
  });
});

describe('tip window', () => {
  const confirmedAt = new Date('2026-12-01T10:00:00Z');
  it('is open for as long as rating is (7 days after confirmation)', () => {
    expect(TIP_WINDOW_DAYS).toBe(7);
    expect(tipWindowEnds(confirmedAt).toISOString()).toBe('2026-12-08T10:00:00.000Z');
    expect(tipWindowOpen(confirmedAt, new Date('2026-12-08T09:59:59Z'))).toBe(true);
    expect(tipWindowOpen(confirmedAt, new Date('2026-12-08T10:00:00Z'))).toBe(false);
    expect(tipWindowOpen(null, confirmedAt)).toBe(false);
  });
});

describe('tip note', () => {
  it('is trimmed, single-spaced and capped; empty is no note', () => {
    expect(cleanTipNote('  Thanks \n so   much ')).toBe('Thanks so much');
    expect(cleanTipNote('   ')).toBeNull();
    expect(cleanTipNote(null)).toBeNull();
    expect(cleanTipNote('x'.repeat(500))!.length).toBe(TIP_NOTE_MAX);
  });
});

describe('tip posting', () => {
  it('moves the whole tip from the errand’s escrow to the Runner', () => {
    expect(tipReleased({ errandId: 'e', runnerId: 'r', amountMinor: 1500n })).toEqual([
      { purpose: 'customer_escrow', owner: { type: 'errand', id: 'e' }, side: 'debit', amountMinor: 1500n },
      { purpose: 'runner_payable', owner: { type: 'user', id: 'r' }, side: 'credit', amountMinor: 1500n },
    ]);
    expect(() => tipReleased({ errandId: 'e', runnerId: 'r', amountMinor: 0n })).toThrow();
  });
});

describe('tip settings (market config)', () => {
  const base = TEST_MARKETS[0]!;
  const parse = (tips: unknown) => MarketConfig.safeParse({ ...base, tips }).success;
  it('are optional (omitted = tips off)', () => expect(parse(undefined)).toBe(true));
  it('need 1–4 ascending positive presets, none above the maximum', () => {
    expect(parse({ presetsMinor: [500, 1000], maxMinor: 1000 })).toBe(true);
    expect(parse({ presetsMinor: [], maxMinor: 1000 })).toBe(false);
    expect(parse({ presetsMinor: [1, 2, 3, 4, 5], maxMinor: 1000 })).toBe(false);
    expect(parse({ presetsMinor: [1000, 500], maxMinor: 5000 })).toBe(false);
    expect(parse({ presetsMinor: [500, 500], maxMinor: 5000 })).toBe(false);
    expect(parse({ presetsMinor: [0, 500], maxMinor: 5000 })).toBe(false);
    expect(parse({ presetsMinor: [500, 2000], maxMinor: 1000 })).toBe(false);
    expect(parse({ presetsMinor: [500.5], maxMinor: 1000 })).toBe(false);
  });
  it('every launch market has tips on, and every test market’s settings are valid', () => {
    for (const m of MARKET_SEED) expect(MarketConfig.parse(m).tips, m.code).toBeDefined();
    for (const m of ALL_TEST_MARKETS) expect(MarketConfig.safeParse(m).success, m.code).toBe(true);
  });
});
