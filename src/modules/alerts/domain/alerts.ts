/**
 * Staff alerts (docs/architecture/32), the pure half: the kinds of alert, who hears about each, their
 * default thresholds and channels, and what one check means for an alert (open, keep, remind, resolve).
 * No database here.
 */

export type StaffPermission = 'ops' | 'support' | 'finance' | 'config';

export type KindSpec = {
  /** Staff with this permission (or super) for the market hear about it. */
  perm: StaffPermission;
  /** Urgent ones don't wait for quiet hours and go by SMS by default. */
  urgent: boolean;
  /** How long something must wait before it counts (0: as soon as it happens), and how many make an alert. */
  minutes: number;
  minCount: number;
  /** Can ops change the waiting time? (Some kinds count only things that already failed.) */
  minutesMatter: boolean;
  /** The admin page to open. */
  path: string;
};

export const ALERT_KINDS = {
  unfilled_errands: { perm: 'ops', urgent: false, minutes: 60, minCount: 3, minutesMatter: true, path: '/admin/errands' },
  kyc_waiting: { perm: 'ops', urgent: false, minutes: 24 * 60, minCount: 1, minutesMatter: true, path: '/admin/runners' },
  disputes_waiting: { perm: 'ops', urgent: false, minutes: 24 * 60, minCount: 1, minutesMatter: true, path: '/admin/disputes' },
  support_waiting: { perm: 'support', urgent: false, minutes: 60, minCount: 1, minutesMatter: true, path: '/admin/support' },
  refunds_stuck: { perm: 'finance', urgent: false, minutes: 24 * 60, minCount: 1, minutesMatter: true, path: '/admin/refunds' },
  payouts_failed: { perm: 'finance', urgent: true, minutes: 0, minCount: 1, minutesMatter: false, path: '/admin/payouts' },
  recon_issues: { perm: 'finance', urgent: true, minutes: 0, minCount: 1, minutesMatter: false, path: '/admin/payouts' },
  setup_failing: { perm: 'config', urgent: true, minutes: 0, minCount: 1, minutesMatter: false, path: '/admin/setup' },
} as const satisfies Record<string, KindSpec>;

export type AlertKind = keyof typeof ALERT_KINDS;
export const KINDS = Object.keys(ALERT_KINDS) as AlertKind[];
export const isAlertKind = (k: unknown): k is AlertKind => typeof k === 'string' && k in ALERT_KINDS;

/** Remind staff of an alert nobody has acknowledged or snoozed, this often (Q62). */
export const REMIND_HOURS = 4;
/** Snooze choices on the admin page, in hours. */
export const SNOOZE_HOURS = [1, 4, 24] as const;
export const MAX_MINUTES = 30 * 24 * 60;
export const MAX_MIN_COUNT = 1000;

export type Settings = { enabled: boolean; minutes: number; minCount: number };
export const defaultSettings = (k: AlertKind): Settings => ({ enabled: true, minutes: ALERT_KINDS[k].minutes, minCount: ALERT_KINDS[k].minCount });

export type Channels = { push: boolean; sms: boolean; email: boolean };
/** Until someone chooses: push and email always, SMS only for urgent kinds. */
export const defaultChannels = (k: AlertKind): Channels => ({ push: true, sms: ALERT_KINDS[k].urgent, email: true });

/** What a check found: how many, and since when the oldest has waited. */
export type Finding = { count: number; oldestAt: Date | null; detail?: Record<string, unknown> };
export type OpenAlert = { lastNotifiedAt: Date | null; acknowledgedAt: Date | null; snoozedUntil: Date | null };

export type Decision = 'open' | 'update' | 'remind' | 'resolve' | 'none';

/** Does a finding count as a problem under these settings? */
export function isProblem(f: Finding | null, s: Settings): f is Finding {
  return !!f && s.enabled && f.count >= s.minCount;
}

/**
 * One check for one market and kind. A problem with no open alert opens one; a problem that's already
 * open is updated, and staff are reminded every few hours unless someone acknowledged or snoozed it;
 * no problem with an open alert resolves it. Nothing is said twice for the same state.
 */
export function decide(f: Finding | null, s: Settings, open: OpenAlert | null, now: Date): Decision {
  const problem = isProblem(f, s);
  if (!open) return problem ? 'open' : 'none';
  if (!problem) return 'resolve';
  if (open.acknowledgedAt) return 'update';
  if (open.snoozedUntil && open.snoozedUntil.getTime() > now.getTime()) return 'update';
  const last = open.lastNotifiedAt?.getTime() ?? 0;
  return now.getTime() - last >= REMIND_HOURS * 3_600_000 ? 'remind' : 'update';
}

/** Check and tidy thresholds from the admin page. Null: not valid. */
export function cleanSettings(k: AlertKind, input: { enabled: boolean; minutes: number; minCount: number }): Settings | null {
  const minutes = ALERT_KINDS[k].minutesMatter ? Math.round(input.minutes) : 0;
  const minCount = Math.round(input.minCount);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_MINUTES) return null;
  if (!Number.isFinite(minCount) || minCount < 1 || minCount > MAX_MIN_COUNT) return null;
  return { enabled: !!input.enabled, minutes, minCount };
}

/** Setup check results for one market (24), reduced to what the alert needs: how many checks fail, and which. */
export type SetupResult = { status: string; code: string };
export function setupFinding(results: SetupResult[]): Finding | null {
  const failing = results.filter((r) => r.status === 'fail');
  if (!failing.length) return null;
  return { count: failing.length, oldestAt: null, detail: { codes: [...new Set(failing.map((r) => r.code))].slice(0, 10) } };
}
