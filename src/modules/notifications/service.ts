import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { markets, notificationDeliveries, notificationPreferences, notifications, pushSubscriptions, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { channelsFor, DEFAULT_PREFS, digestDue, isHHMM, isSwitchable, JOBS_MODES, quietUntil, type JobsMode, type Prefs, type TypeSpec } from './domain/preferences';

/**
 * Notification types and default channels. In-app is always recorded; push goes to every
 * subscribed device; SMS only for events where missing it costs someone money or a job.
 * `category` is what people can switch off (21; payments, disputes, safety and account can't be);
 * `urgent` ones are never held back by quiet hours.
 */
export const NOTIFICATION_TYPES = {
  errand_nearby: { push: true, sms: false, category: 'jobs', urgent: false },
  errand_accepted: { push: true, sms: true, category: 'money', urgent: true },
  errand_taken: { push: false, sms: false, category: 'errands', urgent: false },
  errand_expired: { push: true, sms: false, category: 'errands', urgent: false },
  errand_review_cleared: { push: true, sms: false, category: 'errands', urgent: false },
  errand_review_rejected: { push: true, sms: true, category: 'errands', urgent: false },
  new_message: { push: true, sms: false, category: 'messages', urgent: true },
  // Support chat
  support_reply: { push: true, sms: false, category: 'messages', urgent: false },
  support_new: { push: true, sms: false, category: 'messages', urgent: false },
  support_message: { push: true, sms: false, category: 'messages', urgent: false },
  kyc_approved: { push: true, sms: true, category: 'account', urgent: false },
  kyc_rejected: { push: true, sms: true, category: 'account', urgent: false },
  kyc_resubmission: { push: true, sms: true, category: 'account', urgent: false },
  // Stage 5: fulfilment
  errand_paid: { push: true, sms: true, category: 'money', urgent: true },
  errand_started: { push: true, sms: false, category: 'errands', urgent: true },
  errand_completed: { push: true, sms: true, category: 'errands', urgent: false },
  confirm_reminder: { push: true, sms: true, category: 'errands', urgent: false },
  errand_confirmed: { push: true, sms: true, category: 'errands', urgent: false },
  errand_auto_confirmed: { push: true, sms: false, category: 'errands', urgent: false },
  errand_cancelled: { push: true, sms: true, category: 'errands', urgent: true },
  runner_withdrew: { push: true, sms: true, category: 'errands', urgent: true },
  errand_disputed: { push: true, sms: true, category: 'money', urgent: false },
  dispute_resolved: { push: true, sms: true, category: 'money', urgent: false },
  rating_received: { push: true, sms: false, category: 'errands', urgent: false },
  // Stage 6: payouts
  payout_paid: { push: true, sms: true, email: true, category: 'money', urgent: false },
  payout_failed: { push: true, sms: true, category: 'money', urgent: false },
  runner_withdrew_paid: { push: true, sms: true, category: 'money', urgent: true },
  funding_timeout_customer: { push: true, sms: false, category: 'money', urgent: true },
  funding_timeout_runner: { push: true, sms: false, category: 'money', urgent: true },
  topup_requested: { push: true, sms: true, category: 'money', urgent: true },
  topup_declined: { push: true, sms: false, category: 'money', urgent: true },
  topup_paid: { push: true, sms: true, category: 'money', urgent: true },
  // Safety (docs/architecture/15): alerts reach staff by SMS too; a missed check-in costs someone their safety.
  safety_alert: { push: true, sms: true, category: 'safety', urgent: true },
  safety_check_in: { push: true, sms: true, category: 'safety', urgent: true },
  safety_acknowledged: { push: true, sms: true, category: 'safety', urgent: true },
  safety_resolved: { push: true, sms: false, category: 'safety', urgent: false },
  // Rehire (docs/architecture/17): a saved Runner's head start is short, so it goes by SMS too.
  rehire_offer: { push: true, sms: true, category: 'errands', urgent: true },
  rehire_opened: { push: true, sms: false, category: 'errands', urgent: false },
  // Business accounts (docs/architecture/18): in-app and push only (never an SMS to a number we were given).
  business_invite: { push: true, sms: false, category: 'team', urgent: false },
  business_joined: { push: true, sms: false, category: 'team', urgent: false },
  // A team admin confirmed or cancelled an errand this person posted for the team.
  team_errand_handled: { push: true, sms: false, category: 'team', urgent: false },
  // The team's errands have used most of this month's budget; to its admins.
  business_budget_warning: { push: true, sms: false, category: 'team', urgent: false },
  // Scheduled errands (docs/architecture/19).
  schedule_reminder: { push: true, sms: false, category: 'scheduled', urgent: false },
  schedule_posted: { push: true, sms: false, category: 'scheduled', urgent: false },
  schedule_skipped: { push: true, sms: false, category: 'scheduled', urgent: false },
  // Tips (docs/architecture/20).
  tip_received: { push: true, sms: false, category: 'money', urgent: false },
  // Notification settings (docs/architecture/21): the daily summary of new errands near a Runner.
  jobs_digest: { push: true, sms: false, category: 'jobs', urgent: false },
  // Business invoicing (22): sent to the business's admins.
  business_invoice_issued: { push: true, sms: false, email: true, category: 'money', urgent: false },
  business_invoice_overdue: { push: true, sms: true, email: true, category: 'money', urgent: false },
  business_invoice_paid: { push: true, sms: false, category: 'money', urgent: false },
  business_invoice_refunded: { push: true, sms: false, category: 'money', urgent: false },
  // Price guidance (29): nobody has taken an errand yet; a price to raise it to.
  price_nudge: { push: true, sms: false, category: 'errands', urgent: false },
  // Marketplace health (16, Q33): the daily check found something; to the market's ops admins.
  health_alert: { push: true, sms: false, category: 'account', urgent: false },
  // Referrals (25): credit or a bonus for an invite.
  referral_reward: { push: true, sms: false, category: 'money', urgent: false },
  // Receipts (27): in-app and by email; a refund is worth a push too.
  payment_receipt: { push: false, sms: false, email: true, category: 'money', urgent: false },
  refund_receipt: { push: true, sms: false, email: true, category: 'money', urgent: false },
  business_invoice_due_soon: { push: true, sms: false, email: true, category: 'money', urgent: false },
  // Staff alerts (32): to staff whose permission covers the market. Each person chooses push, SMS and
  // email per kind of alert (passed as `channels`); 'account' so the general settings don't switch them off.
  staff_alert: { push: true, sms: true, email: true, category: 'account', urgent: false },
  staff_alert_urgent: { push: true, sms: true, email: true, category: 'account', urgent: true },
  staff_alert_resolved: { push: true, sms: false, email: false, category: 'account', urgent: false },
} as const satisfies Record<string, TypeSpec>;
export type NotificationType = keyof typeof NOTIFICATION_TYPES;

/**
 * Record notifications and queue deliveries; returns delivery ids for the job runner.
 * `coalesceKey`: skip users who already have an UNREAD notification with the same key
 * (e.g. one "new messages" alert per conversation, not one per message).
 */
export async function notify(db: Db, input: {
  userIds: string[]; marketId: string; type: NotificationType; payload: Record<string, unknown>; coalesceKey?: string; now?: Date;
  /** Narrow the channels per person (staff alerts, 32): a channel goes out only if this allows it too. */
  channels?: Map<string, { push: boolean; sms: boolean; email: boolean }>;
}) {
  const ids = [...new Set(input.userIds)];
  if (!ids.length) return [];
  return asSystem(db, `notifications.notify ${input.type}`, async (tx) => {
    let targets = ids;
    if (input.coalesceKey) {
      const existing = await tx.select({ userId: notifications.userId }).from(notifications)
        .where(and(inArray(notifications.userId, ids), eq(notifications.type, input.type), isNull(notifications.readAt), sql`${notifications.payload}->>'coalesceKey' = ${input.coalesceKey}`));
      const skip = new Set(existing.map((e) => e.userId));
      targets = ids.filter((id) => !skip.has(id));
    }
    if (!targets.length) return [];
    // Each person's settings (21): channels they switched off, and quiet hours for what can wait.
    const spec: TypeSpec = NOTIFICATION_TYPES[input.type];
    const prefs = await prefsFor(tx, targets);
    const emails = spec.email ? new Set((await tx.select({ id: users.id }).from(users).where(and(inArray(users.id, targets), sql`${users.email} is not null`))).map((u) => u.id)) : new Set<string>();
    const [m] = await tx.select({ timeZone: markets.timezone }).from(markets).where(eq(markets.id, input.marketId));
    const now = input.now ?? new Date();
    const rows = targets.map((userId) => ({ id: uuidv7(), userId, marketId: input.marketId, type: input.type, payload: { ...input.payload, coalesceKey: input.coalesceKey ?? null }, createdAt: now }));
    await tx.insert(notifications).values(rows);
    const deliveries = rows.flatMap((n) => {
      const p = prefs.get(n.userId) ?? DEFAULT_PREFS;
      const base = channelsFor(spec, p);
      const only = input.channels?.get(n.userId);
      const ch = only ? { push: base.push && only.push, sms: base.sms && only.sms, email: base.email && only.email } : base;
      const notBefore = m ? quietUntil(now, p, m.timeZone, spec.urgent) : null;
      return [
        ...(ch.push ? [{ id: uuidv7(), notificationId: n.id, channel: 'push' as const, notBefore }] : []),
        ...(ch.sms ? [{ id: uuidv7(), notificationId: n.id, channel: 'sms' as const, notBefore }] : []),
        // Email (27) never waits for quiet hours: nobody is woken by one.
        ...(ch.email && emails.has(n.userId) ? [{ id: uuidv7(), notificationId: n.id, channel: 'email' as const, notBefore: null }] : []),
      ];
    });
    if (deliveries.length) await tx.insert(notificationDeliveries).values(deliveries);
    return deliveries.map((d) => d.id);
  });
}

// ── Settings (21) ────────────────────────────────────────────────────────────
type Row = typeof notificationPreferences.$inferSelect;
const toPrefs = (r: Row): Prefs => ({ pushOff: r.pushOff, smsOff: r.smsOff, quietStart: r.quietStart, quietEnd: r.quietEnd, jobsMode: r.jobsMode as JobsMode, emailOff: r.emailOff });

async function prefsFor(tx: Tx, userIds: string[]) {
  const rows = await tx.select().from(notificationPreferences).where(inArray(notificationPreferences.userId, userIds));
  return new Map(rows.map((r) => [r.userId, toPrefs(r)]));
}

export class PreferencesError extends Error {
  constructor(public readonly code: string) { super(code); }
}

/** One person's settings (RLS: their own row only); defaults when they never changed anything. */
export async function getPreferences(db: Db, claims: JwtClaims): Promise<Prefs> {
  const [r] = await asUser(db, claims, (tx) => tx.select().from(notificationPreferences).where(eq(notificationPreferences.userId, claims.sub)));
  return r ? toPrefs(r) : DEFAULT_PREFS;
}

/** Save someone's settings. Locked categories can't be switched off; quiet hours need both times. */
export async function savePreferences(db: Db, userId: string, input: { pushOff: string[]; smsOff: string[]; quietStart: string | null; quietEnd: string | null; jobsMode: string; emailOff?: string[] }) {
  const pushOff = [...new Set(input.pushOff)];
  const smsOff = [...new Set(input.smsOff)];
  if (![...pushOff, ...smsOff].every(isSwitchable)) throw new PreferencesError('locked');
  const quiet = input.quietStart || input.quietEnd ? [input.quietStart, input.quietEnd] : [null, null];
  if (quiet[0] !== null && (!isHHMM(quiet[0]) || !isHHMM(quiet[1]) || quiet[0] === quiet[1])) throw new PreferencesError('invalid_quiet');
  if (!(JOBS_MODES as readonly string[]).includes(input.jobsMode)) throw new PreferencesError('invalid_jobs');
  const emailOff = input.emailOff === undefined ? await asSystem(db, 'notifications.emailOff (self)', async (tx) =>
    (await tx.select({ e: notificationPreferences.emailOff }).from(notificationPreferences).where(eq(notificationPreferences.userId, userId)))[0]?.e ?? []) : [...new Set(input.emailOff)];
  if (!emailOff.every((c) => c === 'money')) throw new PreferencesError('locked');
  const values = { pushOff, smsOff, emailOff, quietStart: quiet[0], quietEnd: quiet[1], jobsMode: input.jobsMode, updatedAt: new Date() };
  await asSystem(db, 'notifications.savePreferences (self-service)', (tx) => tx.insert(notificationPreferences).values({ userId, ...values })
    .onConflictDoUpdate({ target: notificationPreferences.userId, set: values }));
}

/** Push and SMS held for quiet hours whose time has come: released (once) for the job runner. */
export async function releaseHeld(db: Db, now = new Date(), limit = 500) {
  const rows = await asSystem(db, 'notifications.releaseHeld', (tx) => tx.execute(sql`
    update notification_deliveries d set not_before = null
    where d.id in (select id from notification_deliveries where status = 'queued' and not_before is not null and not_before <= ${now.toISOString()}::timestamptz
                   order by not_before limit ${limit} for update skip locked)
    returning d.id`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Runners who chose a daily summary of new errands and are due one: how many arrived since the last.
 * Marks them sent in the same transaction, so a summary goes out once.
 */
export async function digestsDue(db: Db, now = new Date()) {
  return asSystem(db, 'notifications.digestsDue', async (tx) => {
    const rows = await tx.select({ p: notificationPreferences, marketId: users.marketId, timeZone: markets.timezone })
      .from(notificationPreferences).innerJoin(users, eq(users.id, notificationPreferences.userId)).innerJoin(markets, eq(markets.id, users.marketId))
      .where(and(eq(notificationPreferences.jobsMode, 'digest'), eq(users.status, 'active'))).for('update', { of: notificationPreferences, skipLocked: true });
    const out: { userId: string; marketId: string; count: number }[] = [];
    for (const r of rows) {
      if (!digestDue(now, toPrefs(r.p), r.p.digestSentAt, r.timeZone)) continue;
      const since = r.p.digestSentAt ?? new Date(now.getTime() - 24 * 3600_000);
      const [c] = await tx.select({ n: sql<number>`count(*)::int` }).from(notifications)
        .where(and(eq(notifications.userId, r.p.userId), eq(notifications.type, 'errand_nearby'), sql`${notifications.createdAt} > ${since.toISOString()}::timestamptz`));
      await tx.update(notificationPreferences).set({ digestSentAt: now }).where(eq(notificationPreferences.userId, r.p.userId));
      if (c && c.n > 0) out.push({ userId: r.p.userId, marketId: r.marketId, count: c.n });
    }
    return out;
  });
}

export async function listNotifications(db: Db, claims: JwtClaims, limit = 50) {
  return asUser(db, claims, (tx) => tx.select().from(notifications).where(eq(notifications.userId, claims.sub)).orderBy(desc(notifications.createdAt)).limit(limit));
}
export async function unreadCount(db: Db, claims: JwtClaims) {
  const [r] = await asUser(db, claims, (tx) => tx.select({ n: sql<number>`count(*)::int` }).from(notifications).where(and(eq(notifications.userId, claims.sub), isNull(notifications.readAt))));
  return r?.n ?? 0;
}
/** Runs as the user: RLS + column grant allow only read_at on their own rows. */
export async function markAllRead(db: Db, claims: JwtClaims) {
  await asUser(db, claims, (tx) => tx.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, claims.sub), isNull(notifications.readAt))));
}
export async function markReadByKey(db: Db, claims: JwtClaims, coalesceKey: string) {
  await asUser(db, claims, (tx) => tx.update(notifications).set({ readAt: new Date() })
    .where(and(eq(notifications.userId, claims.sub), isNull(notifications.readAt), sql`${notifications.payload}->>'coalesceKey' = ${coalesceKey}`)));
}

export async function savePushSubscription(db: Db, userId: string, sub: { endpoint: string; p256dh: string; auth: string; userAgent: string | null }) {
  await asSystem(db, 'push.subscribe (self-service)', (tx) => tx.insert(pushSubscriptions).values({ id: uuidv7(), userId, ...sub })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId, p256dh: sub.p256dh, auth: sub.auth, userAgent: sub.userAgent } }));
}
export async function deletePushSubscription(db: Db, claims: JwtClaims, endpoint: string) {
  await asUser(db, claims, (tx) => tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, claims.sub), eq(pushSubscriptions.endpoint, endpoint))));
}
