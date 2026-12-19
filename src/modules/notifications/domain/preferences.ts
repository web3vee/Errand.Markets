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

/**
 * `emailOff`: locked categories with email switched off (only 'money'). `emailOn`: switchable categories
 * someone asked to get by email too (off unless chosen). `summaryOn`: switchable categories that wait
 * for the daily summary instead of interrupting.
 */
export type Prefs = {
  pushOff: string[]; smsOff: string[]; quietStart: string | null; quietEnd: string | null; jobsMode: JobsMode;
  emailOff?: string[]; emailOn?: string[]; summaryOn?: string[];
};
export const DEFAULT_PREFS: Prefs = { pushOff: [], smsOff: [], quietStart: null, quietEnd: null, jobsMode: 'instant', emailOff: [], emailOn: [], summaryOn: [] };
/** Categories that can be emailed on request. New errands near a Runner never are (there are too many). */
export const EMAIL_CATEGORIES: readonly Category[] = ['errands', 'messages', 'scheduled', 'team'];
/**
 * Categories that can wait for the daily summary. Messages can't: a message is someone waiting on you.
 * New errands near a Runner have their own summary (`jobsMode`).
 */
export const SUMMARY_CATEGORIES: readonly Category[] = ['errands', 'scheduled', 'team'];
/** When the daily summary goes out if there are no quiet hours (market time). */
export const DIGEST_DEFAULT_TIME = '08:00';

/**
 * `email` (27): the type can go by email, to people with an email address. Money documents go unless
 * switched off; switchable categories only if the person asked (`emailOn`).
 */
export type TypeSpec = { push: boolean; sms: boolean; email?: boolean; category: Category; urgent: boolean };

export const isHHMM = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const isSwitchable = (c: string): c is Category => (CATEGORIES as readonly string[]).includes(c) && !LOCKED.includes(c as Category);

export type Channels = { push: boolean; sms: boolean; email: boolean };
const NONE: Channels = { push: false, sms: false, email: false };

/**
 * The channels one notification goes out on for one person. In-app is always recorded; this decides
 * what interrupts them. `muted`: they muted the errand it's about. Muting and the daily summary only
 * hold back what isn't urgent (a cancellation, a Runner withdrawing or starting still comes through).
 */
export function channelsFor(spec: TypeSpec, prefs: Prefs, opts: { muted?: boolean } = {}): Channels {
  if (LOCKED.includes(spec.category)) return { push: spec.push, sms: spec.sms, email: !!spec.email && !(prefs.emailOff ?? []).includes(spec.category) };
  if (!spec.urgent && (opts.muted || (prefs.summaryOn ?? []).includes(spec.category))) return NONE;
  const jobsQuiet = spec.category === 'jobs' && prefs.jobsMode !== 'instant';
  return {
    push: spec.push && !jobsQuiet && !prefs.pushOff.includes(spec.category),
    sms: spec.sms && !jobsQuiet && !prefs.smsOff.includes(spec.category),
    email: !!spec.email && (prefs.emailOn ?? []).includes(spec.category),
  };
}

/**
 * How the daily summaries reach someone. The summary of new errands goes by push unless they switched
 * push off for new errands. The summary of other updates goes by push if push is on for any category
 * it covers, by email if they chose email for any of them. Neither goes by SMS.
 */
export function summaryChannels(prefs: Prefs): { jobs: Channels; updates: Channels } {
  const on = prefs.summaryOn ?? [];
  return {
    jobs: { push: !prefs.pushOff.includes('jobs'), sms: false, email: false },
    updates: { push: on.some((c) => !prefs.pushOff.includes(c)), sms: false, email: on.some((c) => (prefs.emailOn ?? []).includes(c)) },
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

/** Does this person get a daily summary (of new errands, or of the categories they chose)? */
export const wantsSummary = (prefs: Prefs) => prefs.jobsMode === 'digest' || (prefs.summaryOn ?? []).length > 0;

/**
 * Is the daily summary due? Once a day, at the end of quiet hours (or 08:00), for people who chose one.
 */
export function digestDue(now: Date, prefs: Prefs, lastSentAt: Date | null, timeZone: string): boolean {
  if (!wantsSummary(prefs)) return false;
  const at = prefs.quietEnd && prefs.quietStart ? prefs.quietEnd : DIGEST_DEFAULT_TIME;
  const local = utcToZonedLocal(now, timeZone);
  if (local.slice(11, 16) < at) return false;
  const todays = zonedLocalToUtc(`${local.slice(0, 10)}T${at}`, timeZone);
  return !!todays && (!lastSentAt || lastSentAt < todays);
}
