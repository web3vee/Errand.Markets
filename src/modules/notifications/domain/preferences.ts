/**
 * Notification settings (docs/architecture/21). Pure rules: which channels a notification goes out on
 * for one person, whether it waits for the end of their quiet hours, and when their daily summary of
 * new errands is due. In-app notifications are always recorded.
 */
import { utcToZonedLocal, zonedLocalToUtc } from '@/lib/time';

/** What people can switch. Locked categories always go out (payments, disputes, safety, account). */
export const CATEGORIES = ['errands', 'messages', 'jobs', 'scheduled', 'team', 'money', 'safety', 'account'] as const;
export type Category = (typeof CATEGORIES)[number];
export const LOCKED: readonly Category[] = ['money', 'safety', 'account'];
export const JOBS_MODES = ['instant', 'digest', 'off'] as const;
export type JobsMode = (typeof JOBS_MODES)[number];

export type Prefs = { pushOff: string[]; smsOff: string[]; quietStart: string | null; quietEnd: string | null; jobsMode: JobsMode; emailOff?: string[] };
export const DEFAULT_PREFS: Prefs = { pushOff: [], smsOff: [], quietStart: null, quietEnd: null, jobsMode: 'instant' };
/** When the daily summary goes out if there are no quiet hours (market time). */
export const DIGEST_DEFAULT_TIME = '08:00';

/** `email` (25): receipts and invoices, to people with an email address. Only 'money' can be switched off. */
export type TypeSpec = { push: boolean; sms: boolean; email?: boolean; category: Category; urgent: boolean };

export const isHHMM = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const isSwitchable = (c: string): c is Category => (CATEGORIES as readonly string[]).includes(c) && !LOCKED.includes(c as Category);

/** The channels one notification goes out on for one person. */
export function channelsFor(spec: TypeSpec, prefs: Prefs): { push: boolean; sms: boolean; email: boolean } {
  const email = !!spec.email && !(prefs.emailOff ?? []).includes(spec.category);
  if (LOCKED.includes(spec.category)) return { push: spec.push, sms: spec.sms, email };
  const jobsQuiet = spec.category === 'jobs' && prefs.jobsMode !== 'instant';
  return {
    push: spec.push && !jobsQuiet && !prefs.pushOff.includes(spec.category),
    sms: spec.sms && !jobsQuiet && !prefs.smsOff.includes(spec.category),
    email,
  };
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * If `now` falls in the person's quiet hours (local time, may run past midnight), the instant they end;
 * otherwise null. Urgent notifications never wait.
 */
export function quietUntil(now: Date, prefs: Prefs, timeZone: string, urgent = false): Date | null {
  if (urgent || !prefs.quietStart || !prefs.quietEnd || prefs.quietStart === prefs.quietEnd) return null;
  const local = utcToZonedLocal(now, timeZone); // YYYY-MM-DDTHH:mm
  const nowM = minutes(local.slice(11, 16));
  const start = minutes(prefs.quietStart);
  const end = minutes(prefs.quietEnd);
  const inside = start < end ? nowM >= start && nowM < end : nowM >= start || nowM < end;
  if (!inside) return null;
  // The end is today if it's still ahead, otherwise tomorrow (local date).
  const day = new Date(`${local.slice(0, 10)}T00:00:00Z`);
  if (nowM >= end) day.setUTCDate(day.getUTCDate() + 1);
  return zonedLocalToUtc(`${day.toISOString().slice(0, 10)}T${prefs.quietEnd}`, timeZone);
}

/**
 * Is the daily summary of new errands due? Once a day, at the end of quiet hours (or 08:00), for
 * people who chose it.
 */
export function digestDue(now: Date, prefs: Prefs, lastSentAt: Date | null, timeZone: string): boolean {
  if (prefs.jobsMode !== 'digest') return false;
  const at = prefs.quietEnd && prefs.quietStart ? prefs.quietEnd : DIGEST_DEFAULT_TIME;
  const local = utcToZonedLocal(now, timeZone);
  if (local.slice(11, 16) < at) return false;
  const todays = zonedLocalToUtc(`${local.slice(0, 10)}T${at}`, timeZone);
  return !!todays && (!lastSentAt || lastSentAt < todays);
}
