/**
 * Scheduled and recurring errands (docs/architecture/19), the pure half: when a schedule is next due
 * (market time, DST-safe), and the limits. No database here.
 */
import { zonedLocalToUtc } from '@/lib/time';
import { localDate } from '../../insights/domain/health';

/** Earliest a new schedule's first run can be, and the latest a one-off can be set for. */
export const MIN_LEAD_MINUTES = 5;
export const MAX_AHEAD_DAYS = 30;
/** Schedules per person that haven't ended (also enforced in the database). */
export const MAX_SCHEDULES = 20;
/** The poster is reminded this long before each run (if the schedule is older than that). */
export const REMIND_BEFORE_MINUTES = 60;
/** If the sweep only gets to a run this late (an outage), it's skipped rather than posted late. */
export const MISSED_AFTER_MINUTES = 60;
/** "Needs doing within" choices for a scheduled errand, in minutes from when it's posted. null = as soon as possible. */
export const WINDOW_CHOICES = [null, 60, 120, 180, 240, 360, 480] as const;

export type Rule =
  | { kind: 'once'; at: Date }
  | { kind: 'weekly'; weekdays: number[]; localTime: string; untilDate: string | null; timeZone: string };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isLocalTime(v: unknown): v is string {
  return typeof v === 'string' && TIME.test(v);
}
export function isLocalDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
/** Sorted, unique ISO weekdays (1 = Monday … 7 = Sunday), or null if none valid. */
export function cleanWeekdays(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  const days = [...new Set(v.map(Number))].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort((a, b) => a - b);
  return days.length && days.length === new Set(v.map(String)).size ? days : null;
}

/** ISO weekday of a local date string. */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The first run strictly after `after`, or null when there is none (a one-off already past, or past
 * the until date). A local time the clocks skip on a DST change day moves forward by the gap (01:30
 * becomes 02:30); one that happens twice runs once.
 */
export function nextRun(rule: Rule, after: Date): Date | null {
  if (rule.kind === 'once') return rule.at.getTime() > after.getTime() ? rule.at : null;
  const start = localDate(after, rule.timeZone);
  for (let i = 0; i <= 7; i++) {
    const date = addDays(start, i);
    if (rule.untilDate && date > rule.untilDate) return null;
    if (!rule.weekdays.includes(isoWeekday(date))) continue;
    const at = zonedLocalToUtc(`${date}T${rule.localTime}`, rule.timeZone);
    if (at && at.getTime() > after.getTime()) return at;
  }
  return null;
}

export type RunDecision = 'post' | 'missed';
/** Post a due run, or skip it when the sweep reaches it too late to be useful. */
export function runDecision(dueAt: Date, now: Date): RunDecision {
  return now.getTime() - dueAt.getTime() > MISSED_AFTER_MINUTES * 60_000 ? 'missed' : 'post';
}

/** Should the poster be reminded about the run due at `dueAt` now? Once per run, never for a schedule made within the hour. */
export function reminderDue(s: { nextRunAt: Date; remindedFor: Date | null; createdAt: Date }, now: Date): boolean {
  const lead = REMIND_BEFORE_MINUTES * 60_000;
  if (s.remindedFor && s.remindedFor.getTime() === s.nextRunAt.getTime()) return false;
  if (s.createdAt.getTime() > s.nextRunAt.getTime() - lead) return false;
  const left = s.nextRunAt.getTime() - now.getTime();
  return left <= lead && left > 5 * 60_000;
}

/** Is a first run time acceptable for a new schedule (or a one-off)? */
export function firstRunAllowed(at: Date, now: Date, kind: Rule['kind']): boolean {
  const t = at.getTime(), n = now.getTime();
  if (t < n + MIN_LEAD_MINUTES * 60_000) return false;
  return kind === 'weekly' || t <= n + MAX_AHEAD_DAYS * 86_400_000;
}

export function isWindowChoice(v: unknown): v is (typeof WINDOW_CHOICES)[number] {
  return (WINDOW_CHOICES as readonly unknown[]).includes(v);
}
