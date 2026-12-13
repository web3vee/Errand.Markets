import { describe, expect, it } from 'vitest';
import {
  countDelta, direction, fillDays, localDate, localMidnight, minutesDelta, needsRunners, parsePeriod, periodWindow, rate, rateDelta, splitMinutes,
} from '@/modules/insights/domain/health';

describe('health: periods', () => {
  it('accepts only the presets', () => {
    expect(parsePeriod('7')).toBe(7);
    expect(parsePeriod('90')).toBe(90);
    expect(parsePeriod('14')).toBe(30);
    expect(parsePeriod(undefined)).toBe(30);
  });

  it('local midnight in a zone ahead of UTC (Lagos, UTC+1) and behind it (St Vincent, UTC-4)', () => {
    expect(localMidnight('2026-03-10', 'Africa/Lagos').toISOString()).toBe('2026-03-09T23:00:00.000Z');
    expect(localMidnight('2026-03-10', 'America/St_Vincent').toISOString()).toBe('2026-03-10T04:00:00.000Z');
  });

  it('local midnight across a DST change', () => {
    // Paris moves to summer time on 29 March 2026.
    expect(localMidnight('2026-03-29', 'Europe/Paris').toISOString()).toBe('2026-03-28T23:00:00.000Z');
    expect(localMidnight('2026-03-30', 'Europe/Paris').toISOString()).toBe('2026-03-29T22:00:00.000Z');
  });

  it('the period ends now, starts at local midnight N-1 days back, and the previous one is cut at the same time of day', () => {
    const now = new Date('2026-03-10T01:30:00Z'); // 02:30 on 10 March in Lagos
    const w = periodWindow(now, 7, 'Africa/Lagos');
    expect(w.days).toEqual(['2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
    expect(w.from.toISOString()).toBe('2026-03-03T23:00:00.000Z');
    expect(w.to).toBe(now);
    expect(w.prevFrom.toISOString()).toBe('2026-02-24T23:00:00.000Z');
    expect(w.prevTo.getTime() - w.prevFrom.getTime()).toBe(w.to.getTime() - w.from.getTime());
    expect(w.prevTo.getTime()).toBeLessThanOrEqual(w.from.getTime());
  });

  it('local date follows the zone, not UTC', () => {
    const d = new Date('2026-03-10T23:30:00Z');
    expect(localDate(d, 'Africa/Lagos')).toBe('2026-03-11');
    expect(localDate(d, 'America/St_Vincent')).toBe('2026-03-10');
  });
});

describe('health: rates and deltas', () => {
  it('a rate with nothing to divide by is unknown, not zero', () => {
    expect(rate(0, 0)).toBeNull();
    expect(rate(3, 4)).toBe(0.75);
  });

  it('counts change relatively; rates in points; durations in minutes', () => {
    expect(countDelta(12, 10)).toEqual({ kind: 'pct', value: 0.2 });
    expect(countDelta(5, 0)).toEqual({ kind: 'none' });
    expect(rateDelta(0.75, 0.6)).toEqual({ kind: 'pts', value: 15 });
    expect(rateDelta(null, 0.6)).toEqual({ kind: 'none' });
    expect(minutesDelta(14.4, 20)).toEqual({ kind: 'min', value: -6 });
  });

  it('direction knows which way is better', () => {
    expect(direction({ kind: 'pct', value: 0.2 }, true)).toBe('better');
    expect(direction({ kind: 'pct', value: 0.2 }, false)).toBe('worse');
    expect(direction({ kind: 'none' }, true)).toBe('flat');
  });
});

describe('health: series and areas', () => {
  it('fills missing days with zeros, in order, and drops days outside the period', () => {
    const rows = fillDays(['2026-03-01', '2026-03-02', '2026-03-03'], [{ day: '2026-03-03', posted: 4, filled: 3 }, { day: '2026-02-28', posted: 9, filled: 9 }]);
    expect(rows).toEqual([
      { day: '2026-03-01', posted: 0, filled: 0 },
      { day: '2026-03-02', posted: 0, filled: 0 },
      { day: '2026-03-03', posted: 4, filled: 3 },
    ]);
  });

  it('an area needs Runners only with enough errands and a low fill rate', () => {
    expect(needsRunners(4, 0)).toBe(false);
    expect(needsRunners(5, 2)).toBe(true);
    expect(needsRunners(5, 3)).toBe(false);
  });

  it('splits minutes for display', () => {
    expect(splitMinutes(14.6)).toEqual({ h: 0, m: 15 });
    expect(splitMinutes(125)).toEqual({ h: 2, m: 5 });
    expect(splitMinutes(-3)).toEqual({ h: 0, m: 0 });
  });
});
