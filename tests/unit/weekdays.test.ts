import { describe, expect, it } from 'vitest';
import { weekdayList } from '@/lib/weekdays';
import { MarketConfig } from '@/modules/markets/domain/schema';
import { TEST_MARKETS } from '../fixtures/markets';

describe('weekdayList', () => {
  it('lists weekdays in the reader’s language, in week order', () => {
    expect(weekdayList([1, 4], 'en')).toBe('Monday and Thursday');
    expect(weekdayList([4, 1], 'fr')).toBe('lundi et jeudi');
    expect(weekdayList([5], 'en')).toBe('Friday');
    expect(weekdayList([0, 2, 6], 'en')).toBe('Sunday, Tuesday, and Saturday');
  });
});

describe('payout batch schedule (market config)', () => {
  const base = TEST_MARKETS[0]!;
  it('is optional (defaults to Monday and Thursday from 09:00)', () => {
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: undefined }).success).toBe(true);
  });
  it('accepts valid weekdays and hour; rejects bad ones', () => {
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: { weekdays: [0, 3], hour: 14 } }).success).toBe(true);
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: { weekdays: [], hour: 9 } }).success).toBe(false);
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: { weekdays: [7], hour: 9 } }).success).toBe(false);
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: { weekdays: [1, 1], hour: 9 } }).success).toBe(false);
    expect(MarketConfig.safeParse({ ...base, payoutBatchSchedule: { weekdays: [1], hour: 24 } }).success).toBe(false);
  });
});
