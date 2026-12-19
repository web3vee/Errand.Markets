import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { adminAuditLog, adminGrants, markets, staffAlerts, staffAlertSettings, staffAlertSubscriptions, userRoles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import {
  ALERT_KINDS, cleanSettings, decide, defaultChannels, defaultSettings, isAlertKind, KINDS, SNOOZE_HOURS,
  type AlertKind, type Channels, type Finding, type Settings, type StaffPermission,
} from './domain/alerts';

/**
 * Staff alerts (docs/architecture/32). Each sweep checks every live market for problems staff should
 * act on, opens one alert per market and kind when a problem starts, reminds every few hours while
 * nobody has acknowledged or snoozed it, and resolves it when the check stops finding it. The caller
 * (the sweep) sends the notifications this returns.
 */

export class AlertError extends Error {
  constructor(public readonly code: 'not_found' | 'not_allowed' | 'invalid') { super(code); }
}

/** Markets where an admin holds each permission ('all', ids, or none), as `adminScope` gives them. */
export type StaffScopes = Record<StaffPermission, 'all' | string[]>;
const covers = (scope: 'all' | string[], marketId: string) => scope === 'all' || scope.includes(marketId);
export const canSeeKind = (scopes: StaffScopes, kind: AlertKind, marketId: string) => covers(scopes[ALERT_KINDS[kind].perm], marketId);

type Row = Record<string, unknown>;
const at = (v: unknown) => (v === null || v === undefined ? null : new Date(String(v)));

/** What each kind of check finds in one market right now. `minutes` is how long something must have waited. */
export async function measure(tx: Tx, marketId: string, kind: Exclude<AlertKind, 'setup_failing'>, minutes: number, now: Date): Promise<Finding> {
  const cutoff = new Date(now.getTime() - minutes * 60_000).toISOString();
  const nowIso = now.toISOString();
  const q = {
    // Open errands nobody has taken, not counting ones still held for a saved Runner (17).
    unfilled_errands: sql`select count(*)::int as n, min(published_at) as oldest from errands
      where market_id = ${marketId} and status = 'open' and published_at < ${cutoff} and (reserved_until is null or reserved_until < ${nowIso})`,
    // Runners whose identity check came back and wait for an admin's decision.
    kyc_waiting: sql`select count(*)::int as n, min(updated_at) as oldest from runner_profiles
      where market_id = ${marketId} and kyc_status = 'in_review' and updated_at < ${cutoff}`,
    disputes_waiting: sql`select count(*)::int as n, min(created_at) as oldest from disputes
      where market_id = ${marketId} and status = 'open' and created_at < ${cutoff}`,
    // Support chats where the person spoke last and nobody from staff has answered.
    support_waiting: sql`select count(*)::int as n, min(last_message_at) as oldest from support_threads
      where market_id = ${marketId} and status = 'open' and not last_message_from_staff and last_message_at < ${cutoff}`,
    // Refunds the provider refused or that need doing by hand, and ones still not sent after a while.
    // Invoice payments that weren't owed (22) count too: refused or by hand, or still not back after a while.
    refunds_stuck: sql`select count(*)::int as n, min(at) as oldest from (
        select created_at as at from refunds
          where market_id = ${marketId} and (status in ('failed', 'manual_required') or (status in ('requested', 'pending') and created_at < ${cutoff}))
        union all
        select succeeded_at from business_invoice_payments
          where market_id = ${marketId} and (status = 'refund_failed' or (status in ('refund_due', 'refund_pending') and succeeded_at < ${cutoff}))
      ) s`,
    // A Runner's latest payout failed (a newer one, paid or on its way, means it was dealt with).
    payouts_failed: sql`select count(*)::int as n, min(p.updated_at) as oldest from payouts p
      where p.market_id = ${marketId} and p.status = 'failed'
        and not exists (select 1 from payouts q where q.runner_id = p.runner_id and q.created_at > p.created_at)`,
    // The provider and our books disagree (13): money taken that we didn't record, and the like.
    recon_issues: sql`select count(*)::int as n, min(first_seen_at) as oldest from reconciliation_issues
      where market_id = ${marketId} and status = 'open'`,
  }[kind];
  const [r] = (await tx.execute(q)) as unknown as Row[];
  return { count: Number(r?.n ?? 0), oldestAt: at(r?.oldest) };
}

async function settingsFor(tx: Tx, marketId: string): Promise<Record<AlertKind, Settings & { lastCheckedAt: Date | null }>> {
  const rows = await tx.select().from(staffAlertSettings).where(eq(staffAlertSettings.marketId, marketId));
  const out = {} as Record<AlertKind, Settings & { lastCheckedAt: Date | null }>;
  for (const k of KINDS) {
    const r = rows.find((x) => x.kind === k);
    out[k] = r ? { enabled: r.enabled, minutes: r.minutes, minCount: r.minCount, lastCheckedAt: r.lastCheckedAt } : { ...defaultSettings(k), lastCheckedAt: null };
  }
  return out;
}

/** Staff who hear about a kind of alert in a market, with the channels each chose. */
export async function recipientsFor(db: Db, marketId: string, kind: AlertKind): Promise<{ userId: string; channels: Channels }[]> {
  const perm = ALERT_KINDS[kind].perm;
  return asSystem(db, 'alerts.recipients (staff for a market)', async (tx) => {
    const staff = await tx.selectDistinct({ id: adminGrants.userId }).from(adminGrants)
      .innerJoin(userRoles, and(eq(userRoles.userId, adminGrants.userId), eq(userRoles.role, 'admin'), eq(userRoles.status, 'active')))
      .innerJoin(users, and(eq(users.id, adminGrants.userId), eq(users.status, 'active')))
      .where(and(isNull(adminGrants.revokedAt), or(isNull(adminGrants.marketId), eq(adminGrants.marketId, marketId)),
        sql`(${perm} = any(${adminGrants.permissions}) or 'super' = any(${adminGrants.permissions}))`));
    if (!staff.length) return [];
    const subs = await tx.select().from(staffAlertSubscriptions)
      .where(and(eq(staffAlertSubscriptions.kind, kind), inArray(staffAlertSubscriptions.userId, staff.map((s) => s.id))));
    return staff.map((s) => {
      const sub = subs.find((x) => x.userId === s.id);
      return { userId: s.id, channels: sub ? { push: sub.push, sms: sub.sms, email: sub.email } : defaultChannels(kind) };
    });
  });
}

export type AlertNotice = {
  alertId: string; marketId: string; kind: AlertKind; event: 'opened' | 'reminder' | 'resolved'; count: number; oldestAt: Date | null;
  recipients: { userId: string; channels: Channels }[];
};

/**
 * Check every live market (or `only` these) and update its alerts. `setup` carries today's setup check
 * results per market id (24); a market missing from it keeps its setup alert as it is.
 */
export async function runStaffAlerts(db: Db, now = new Date(), opts: { only?: string[]; setup?: Map<string, Finding | null> } = {}): Promise<AlertNotice[]> {
  const list = await asSystem(db, 'alerts.markets', (tx) => tx.select({ id: markets.id }).from(markets)
    .where(opts.only ? inArray(markets.id, opts.only) : eq(markets.status, 'active')));
  const notices: AlertNotice[] = [];
  for (const m of list) {
    const settings = await asSystem(db, 'alerts.settings', (tx) => settingsFor(tx, m.id));
    for (const kind of KINDS) {
      if (kind === 'setup_failing' && !opts.setup?.has(m.id)) continue;
      const s = settings[kind];
      const notice = await asSystem(db, `alerts.check ${kind}`, async (tx) => {
        // One check per market and kind at a time, so two sweeps can't both open or resolve it.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`staff_alert:${m.id}:${kind}`}, 0))`);
        const finding = kind === 'setup_failing' ? (opts.setup!.get(m.id) ?? null) : s.enabled ? await measure(tx, m.id, kind, s.minutes, now) : null;
        const [open] = await tx.select().from(staffAlerts).where(and(eq(staffAlerts.marketId, m.id), eq(staffAlerts.kind, kind), eq(staffAlerts.status, 'open')));
        const d = decide(finding, s, open ?? null, now);
        if (d === 'none') return null;
        if (d === 'resolve') {
          await tx.update(staffAlerts).set({ status: 'resolved', resolvedAt: now, lastSeenAt: now }).where(eq(staffAlerts.id, open!.id));
          return { alertId: open!.id, event: 'resolved' as const, count: 0, oldestAt: null };
        }
        const f = finding!;
        if (d === 'open') {
          const id = uuidv7();
          await tx.insert(staffAlerts).values({ id, marketId: m.id, kind, count: f.count, oldestAt: f.oldestAt, detail: f.detail ?? {}, openedAt: now, lastSeenAt: now, lastNotifiedAt: now });
          return { alertId: id, event: 'opened' as const, count: f.count, oldestAt: f.oldestAt };
        }
        await tx.update(staffAlerts).set({ count: f.count, oldestAt: f.oldestAt, detail: f.detail ?? open!.detail ?? {}, lastSeenAt: now, ...(d === 'remind' ? { lastNotifiedAt: now } : {}) })
          .where(eq(staffAlerts.id, open!.id));
        return d === 'remind' ? { alertId: open!.id, event: 'reminder' as const, count: f.count, oldestAt: f.oldestAt } : null;
      });
      if (notice) notices.push({ ...notice, marketId: m.id, kind, recipients: await recipientsFor(db, m.id, kind) });
    }
  }
  return notices;
}

/** Markets whose daily setup check is due (24 hours since the last), and record that it ran. */
export async function setupChecksDue(db: Db, now = new Date()): Promise<{ id: string; code: string }[]> {
  return asSystem(db, 'alerts.setup due', async (tx) => {
    const rows = (await tx.execute(sql`select m.id, m.code from markets m
      left join staff_alert_settings s on s.market_id = m.id and s.kind = 'setup_failing'
      where m.status = 'active' and coalesce(s.enabled, true)
        and (s.last_checked_at is null or s.last_checked_at < ${new Date(now.getTime() - 24 * 3_600_000).toISOString()})`)) as unknown as { id: string; code: string }[];
    for (const r of rows) {
      const d = defaultSettings('setup_failing');
      await tx.insert(staffAlertSettings).values({ marketId: r.id, kind: 'setup_failing', enabled: d.enabled, minutes: d.minutes, minCount: d.minCount, lastCheckedAt: now })
        .onConflictDoUpdate({ target: [staffAlertSettings.marketId, staffAlertSettings.kind], set: { lastCheckedAt: now } });
    }
    return rows;
  });
}

// ── The admin page ───────────────────────────────────────────────────────────

export type AlertView = {
  id: string; marketId: string; marketCode: string; kind: AlertKind; status: 'open' | 'resolved'; count: number; oldestAt: Date | null;
  detail: Record<string, unknown>; openedAt: Date; resolvedAt: Date | null; acknowledgedBy: string | null; acknowledgedAt: Date | null; snoozedUntil: Date | null;
};

/** Open alerts and the last week's resolved ones the admin may see, newest first. */
export async function listAlerts(db: Db, scopes: StaffScopes, now = new Date()): Promise<{ open: AlertView[]; recent: AlertView[] }> {
  const rows = await asSystem(db, 'alerts.list (admin page, filtered by permission below)', (tx) => tx.select({
    a: staffAlerts, code: markets.code, ackName: users.displayName,
  }).from(staffAlerts).innerJoin(markets, eq(markets.id, staffAlerts.marketId)).leftJoin(users, eq(users.id, staffAlerts.acknowledgedBy))
    .where(or(eq(staffAlerts.status, 'open'), sql`${staffAlerts.resolvedAt} > ${new Date(now.getTime() - 7 * 86_400_000).toISOString()}`))
    .orderBy(desc(staffAlerts.openedAt)).limit(500));
  const views = rows.filter((r) => isAlertKind(r.a.kind) && canSeeKind(scopes, r.a.kind, r.a.marketId)).map((r): AlertView => ({
    id: r.a.id, marketId: r.a.marketId, marketCode: r.code, kind: r.a.kind as AlertKind, status: r.a.status as 'open' | 'resolved', count: r.a.count, oldestAt: r.a.oldestAt,
    detail: (r.a.detail ?? {}) as Record<string, unknown>, openedAt: r.a.openedAt, resolvedAt: r.a.resolvedAt, acknowledgedBy: r.a.acknowledgedBy ? (r.ackName ?? '') : null,
    acknowledgedAt: r.a.acknowledgedAt, snoozedUntil: r.a.snoozedUntil,
  }));
  return { open: views.filter((v) => v.status === 'open'), recent: views.filter((v) => v.status === 'resolved').slice(0, 50) };
}

/** How many open alerts the admin may see (the count in the admin header). */
export async function openAlertCount(db: Db, scopes: StaffScopes) {
  const rows = await asSystem(db, 'alerts.count (admin header)', (tx) => tx.select({ kind: staffAlerts.kind, marketId: staffAlerts.marketId }).from(staffAlerts).where(eq(staffAlerts.status, 'open')));
  return rows.filter((r) => isAlertKind(r.kind) && canSeeKind(scopes, r.kind, r.marketId)).length;
}

async function ownAlert(tx: Tx, scopes: StaffScopes, alertId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(alertId)) throw new AlertError('not_found');
  const [a] = await tx.select().from(staffAlerts).where(eq(staffAlerts.id, alertId)).for('update');
  if (!a || !isAlertKind(a.kind) || !canSeeKind(scopes, a.kind, a.marketId)) throw new AlertError('not_found');
  if (a.status !== 'open') throw new AlertError('not_allowed');
  return a;
}

/** "I'm on it": no more reminders for this alert; it still resolves by itself. */
export async function acknowledgeAlert(db: Db, args: { adminId: string; scopes: StaffScopes; alertId: string; now?: Date }) {
  const now = args.now ?? new Date();
  await asSystem(db, 'alerts.acknowledge', async (tx) => {
    const a = await ownAlert(tx, args.scopes, args.alertId);
    if (a.acknowledgedAt) return;
    await tx.update(staffAlerts).set({ acknowledgedBy: args.adminId, acknowledgedAt: now }).where(eq(staffAlerts.id, a.id));
    await tx.insert(adminAuditLog).values({ actorId: args.adminId, marketId: a.marketId, action: 'staff_alert.acknowledged', subjectType: 'staff_alert', subjectId: a.id, data: { kind: a.kind } });
  });
}

/** No reminders for a few hours. */
export async function snoozeAlert(db: Db, args: { adminId: string; scopes: StaffScopes; alertId: string; hours: number; now?: Date }) {
  if (!(SNOOZE_HOURS as readonly number[]).includes(args.hours)) throw new AlertError('invalid');
  const now = args.now ?? new Date();
  await asSystem(db, 'alerts.snooze', async (tx) => {
    const a = await ownAlert(tx, args.scopes, args.alertId);
    const until = new Date(now.getTime() + args.hours * 3_600_000);
    await tx.update(staffAlerts).set({ snoozedUntil: until }).where(eq(staffAlerts.id, a.id));
    await tx.insert(adminAuditLog).values({ actorId: args.adminId, marketId: a.marketId, action: 'staff_alert.snoozed', subjectType: 'staff_alert', subjectId: a.id, data: { kind: a.kind, hours: args.hours } });
  });
}

/** A market's thresholds, every kind (defaults where none were set). */
export async function alertSettings(db: Db, marketId: string): Promise<Record<AlertKind, Settings>> {
  return asSystem(db, 'alerts.settings (admin page)', (tx) => settingsFor(tx, marketId));
}

/** Change a market's thresholds for one kind. Needs that kind's permission for the market. */
export async function saveAlertSettings(db: Db, args: { adminId: string; scopes: StaffScopes; marketId: string; kind: string; settings: { enabled: boolean; minutes: number; minCount: number }; now?: Date }) {
  if (!isAlertKind(args.kind)) throw new AlertError('invalid');
  const kind = args.kind;
  if (!canSeeKind(args.scopes, kind, args.marketId)) throw new AlertError('not_allowed');
  const s = cleanSettings(kind, args.settings);
  if (!s) throw new AlertError('invalid');
  const now = args.now ?? new Date();
  await asSystem(db, 'alerts.saveSettings', async (tx) => {
    await tx.insert(staffAlertSettings).values({ marketId: args.marketId, kind, ...s, updatedBy: args.adminId, updatedAt: now })
      .onConflictDoUpdate({ target: [staffAlertSettings.marketId, staffAlertSettings.kind], set: { ...s, updatedBy: args.adminId, updatedAt: now } });
    await tx.insert(adminAuditLog).values({ actorId: args.adminId, marketId: args.marketId, action: 'staff_alert.settings', subjectType: 'staff_alert_settings', subjectId: kind, data: s });
  });
  return s;
}

/** How this staff member hears about each kind (defaults where they haven't chosen). */
export async function mySubscriptions(db: Db, userId: string): Promise<Record<AlertKind, Channels>> {
  const rows = await asSystem(db, 'alerts.subscriptions (own)', (tx) => tx.select().from(staffAlertSubscriptions).where(eq(staffAlertSubscriptions.userId, userId)));
  const out = {} as Record<AlertKind, Channels>;
  for (const k of KINDS) {
    const r = rows.find((x) => x.kind === k);
    out[k] = r ? { push: r.push, sms: r.sms, email: r.email } : defaultChannels(k);
  }
  return out;
}

export async function saveSubscriptions(db: Db, userId: string, choices: Partial<Record<string, Channels>>, now = new Date()) {
  const valid = Object.entries(choices).filter(([k]) => isAlertKind(k)) as [AlertKind, Channels][];
  if (!valid.length) return;
  await asSystem(db, 'alerts.saveSubscriptions (own)', async (tx) => {
    for (const [kind, c] of valid) {
      const v = { push: !!c.push, sms: !!c.sms, email: !!c.email, updatedAt: now };
      await tx.insert(staffAlertSubscriptions).values({ userId, kind, ...v })
        .onConflictDoUpdate({ target: [staffAlertSubscriptions.userId, staffAlertSubscriptions.kind], set: v });
    }
  });
}
