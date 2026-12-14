import { describe, expect, it } from 'vitest';
import {
  cleanWeekdays, firstRunAllowed, isLocalDate, isLocalTime, isoWeekday, isWindowChoice, nextRun, reminderDue, runDecision, type Rule,
} from '@/modules/schedules/domain/schedule';

const weekly = (weekdays: number[], localTime: string, timeZone: string, untilDate: string | null = null): Rule => ({ kind: 'weekly', weekdays, localTime, untilDate, timeZone });
const at = (s: string) => new Date(s);

describe('inputs', () => {
  it('accepts HH:MM times and real dates only', () => {
    expect(['09:00', '00:00', '23:59'].every(isLocalTime)).toBe(true);
    expect(['9:00', '24:00', '12:60', 900, null].some(isLocalTime)).toBe(false);
    expect(isLocalDate('2026-02-28')).toBe(true);
    expect(isLocalDate('2026-02-30')).toBe(false);
    expect(isLocalDate('2026-2-3')).toBe(false);
  });
  it('cleans weekdays, refusing anything outside 1–7', () => {
    expect(cleanWeekdays([5, 1, 3])).toEqual([1, 3, 5]);
    expect(cleanWeekdays([1, 1])).toEqual([1]);
    expect(cleanWeekdays([0, 1])).toBeNull();
    expect(cleanWeekdays([8])).toBeNull();
    expect(cleanWeekdays([])).toBeNull();
    expect(cleanWeekdays('1')).toBeNull();
  });
  it('knows ISO weekdays and the window choices', () => {
    expect(isoWeekday('2026-12-14')).toBe(1); // a Monday
    expect(isoWeekday('2026-12-20')).toBe(7);
    expect([null, 60, 480].every(isWindowChoice)).toBe(true);
    expect([30, 0, '60'].some(isWindowChoice)).toBe(false);
  });
});

describe('next run', () => {
  it('a one-off runs once', () => {
    const r: Rule = { kind: 'once', at: at('2026-12-20T08:00:00Z') };
    expect(nextRun(r, at('2026-12-14T00:00:00Z'))).toEqual(at('2026-12-20T08:00:00Z'));
    expect(nextRun(r, at('2026-12-20T08:00:00Z'))).toBeNull();
  });
  it('weekly: the next chosen day at the local time, in market time', () => {
    // Lagos is UTC+1: 09:00 local = 08:00 UTC. Monday 14 Dec 2026.
    const r = weekly([1, 3], '09:00', 'Africa/Lagos');
    expect(nextRun(r, at('2026-12-14T07:00:00Z'))).toEqual(at('2026-12-14T08:00:00Z')); // later today
    expect(nextRun(r, at('2026-12-14T08:00:00Z'))).toEqual(at('2026-12-16T08:00:00Z')); // not the same run again
    expect(nextRun(r, at('2026-12-17T12:00:00Z'))).toEqual(at('2026-12-21T08:00:00Z')); // into next week
  });
  it('uses the local date, not the UTC one', () => {
    // 04:30 UTC on Tuesday is still Monday 00:30 in St Vincent (UTC−4).
    const r = weekly([1], '23:00', 'America/St_Vincent');
    expect(nextRun(r, at('2026-12-15T02:00:00Z'))).toEqual(at('2026-12-15T03:00:00Z')); // Mon 23:00 local
  });
  it('stops after the until date (inclusive)', () => {
    const r = weekly([1], '09:00', 'Africa/Lagos', '2026-12-21');
    expect(nextRun(r, at('2026-12-15T00:00:00Z'))).toEqual(at('2026-12-21T08:00:00Z'));
    expect(nextRun(r, at('2026-12-21T08:00:00Z'))).toBeNull();
  });
  it('keeps the local time across a DST change', () => {
    // London: GMT until 29 Mar 2026, then BST (UTC+1). Sunday 09:00 both sides.
    const r = weekly([7], '09:00', 'Europe/London');
    expect(nextRun(r, at('2026-03-23T00:00:00Z'))).toEqual(at('2026-03-29T08:00:00Z'));
    expect(nextRun(r, at('2026-03-29T08:00:00Z'))).toEqual(at('2026-04-05T08:00:00Z'));
    expect(nextRun(weekly([7], '09:00', 'Europe/London'), at('2026-03-16T00:00:00Z'))).toEqual(at('2026-03-22T09:00:00Z'));
  });
  it('a time the clocks skip still runs that day, once', () => {
    // 01:30 doesn't exist in London on 29 Mar 2026.
    const r = weekly([7], '01:30', 'Europe/London');
    const first = nextRun(r, at('2026-03-28T12:00:00Z'))!;
    expect(first.toISOString().slice(0, 10)).toBe('2026-03-29');
    expect(nextRun(r, first)!.toISOString().slice(0, 10)).toBe('2026-04-05');
  });
});

describe('timing rules', () => {
  const now = at('2026-12-14T10:00:00Z');
  it('posts a run up to an hour late, then skips it', () => {
    expect(runDecision(at('2026-12-14T09:01:00Z'), now)).toBe('post');
    expect(runDecision(at('2026-12-14T08:59:00Z'), now)).toBe('missed');
  });
  it('reminds once, an hour ahead, and not for a schedule made within the hour', () => {
    const s = { nextRunAt: at('2026-12-14T10:50:00Z'), remindedFor: null, createdAt: at('2026-12-10T00:00:00Z') };
    expect(reminderDue(s, now)).toBe(true);
    expect(reminderDue({ ...s, remindedFor: s.nextRunAt }, now)).toBe(false);
    expect(reminderDue({ ...s, createdAt: at('2026-12-14T09:55:00Z') }, now)).toBe(false);
    expect(reminderDue({ ...s, nextRunAt: at('2026-12-14T11:30:00Z') }, now)).toBe(false); // too early
    expect(reminderDue({ ...s, nextRunAt: at('2026-12-14T10:03:00Z') }, now)).toBe(false); // too late to be useful
  });
  it('a first run is at least 5 minutes away; a one-off at most 30 days', () => {
    expect(firstRunAllowed(at('2026-12-14T10:04:00Z'), now, 'once')).toBe(false);
    expect(firstRunAllowed(at('2026-12-14T10:05:00Z'), now, 'once')).toBe(true);
    expect(firstRunAllowed(at('2027-01-14T10:00:01Z'), now, 'once')).toBe(false);
    expect(firstRunAllowed(at('2027-01-14T10:00:01Z'), now, 'weekly')).toBe(true);
  });
});
