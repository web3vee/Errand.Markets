/**
 * Marketplace health (docs/architecture/16): the pure half. Period windows in the market's time
 * zone, rates, deltas and the daily series. No database here.
 */

/** Period presets, in days. Each period is compared with the one just before it, of the same length. */
export const PERIOD_DAYS = [7, 30, 90] as const;
export type PeriodDays = (typeof PERIOD_DAYS)[number];
export const DEFAULT_PERIOD: PeriodDays = 30;

export function parsePeriod(v: unknown): PeriodDays {
  const n = Number(v);
  return (PERIOD_DAYS as readonly number[]).includes(n) ? (n as PeriodDays) : DEFAULT_PERIOD;
}

/** Areas with at least this many errands posted are judged on their fill rate. Fewer is noise. */
export const AREA_MIN_POSTED = 5;
/** An area filling fewer than this share of its errands needs Runners. */
export const AREA_LOW_FILL = 0.6;

const DAY = 86_400_000;

/** Wall-clock date (YYYY-MM-DD) of an instant in a time zone. */
export function localDate(d: Date, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** The UTC instant of local midnight starting `date` (YYYY-MM-DD) in a time zone. DST-safe (two pass). */
export function localMidnight(date: string, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const offset = (at: number) => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
    const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(at / 1000) * 1000;
  };
  let utc = guess - offset(guess);
  utc = guess - offset(utc);
  return new Date(utc);
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + n * DAY).toISOString().slice(0, 10);
}

export type Window = {
  /** Start of the first day of the period (local midnight), inclusive. */
  from: Date;
  /** Now: the period runs up to this instant, so today is included but not finished. */
  to: Date;
  /** The previous period: the same number of whole days before `from`. */
  prevFrom: Date;
  prevTo: Date;
  /** Local dates in the period, oldest first. Today is last. */
  days: string[];
};

/** The last `days` local days, today included, and the period before. */
export function periodWindow(now: Date, days: number, timeZone: string): Window {
  const today = localDate(now, timeZone);
  const first = addDays(today, -(days - 1));
  const from = localMidnight(first, timeZone);
  const prevFrom = localMidnight(addDays(first, -days), timeZone);
  // Compare like with like: the previous period stops at the same point in its last day as now.
  const prevTo = new Date(prevFrom.getTime() + (now.getTime() - from.getTime()));
  return { from, to: now, prevFrom, prevTo, days: Array.from({ length: days }, (_, i) => addDays(first, i)) };
}

/** n / d, or null when there is nothing to divide by (show "—", not 0%). */
export function rate(n: number, d: number): number | null {
  return d > 0 ? n / d : null;
}

export type Delta =
  /** Counts and amounts: relative change. */
  | { kind: 'pct'; value: number }
  /** Rates: the difference in percentage points. */
  | { kind: 'pts'; value: number }
  /** Durations: the difference in minutes. */
  | { kind: 'min'; value: number }
  /** Nothing to compare with. */
  | { kind: 'none' };

export function countDelta(current: number, previous: number): Delta {
  if (previous === 0) return { kind: 'none' };
  return { kind: 'pct', value: (current - previous) / previous };
}

export function rateDelta(current: number | null, previous: number | null): Delta {
  if (current === null || previous === null) return { kind: 'none' };
  return { kind: 'pts', value: Math.round((current - previous) * 1000) / 10 };
}

export function minutesDelta(current: number | null, previous: number | null): Delta {
  if (current === null || previous === null) return { kind: 'none' };
  return { kind: 'min', value: Math.round(current - previous) };
}

/** Does this change move the metric the right way? Some metrics are better lower (cancellations). */
export function direction(d: Delta, higherIsBetter: boolean): 'better' | 'worse' | 'flat' {
  if (d.kind === 'none' || d.value === 0) return 'flat';
  return d.value > 0 === higherIsBetter ? 'better' : 'worse';
}

export type DayRow = { day: string; posted: number; filled: number };

/** One row per day of the period, zero-filled, in order. Rows for days outside the period are dropped. */
export function fillDays(days: string[], rows: DayRow[]): DayRow[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  return days.map((day) => ({ day, posted: byDay.get(day)?.posted ?? 0, filled: byDay.get(day)?.filled ?? 0 }));
}

/** Is an area short of Runners? Judged only on enough errands. */
export function needsRunners(posted: number, filled: number): boolean {
  return posted >= AREA_MIN_POSTED && filled / posted < AREA_LOW_FILL;
}

/** Minutes, rounded, for display: under an hour in minutes, else hours and minutes. */
export function splitMinutes(min: number): { h: number; m: number } {
  const r = Math.max(0, Math.round(min));
  return { h: Math.floor(r / 60), m: r % 60 };
}
