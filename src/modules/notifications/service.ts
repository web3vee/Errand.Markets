import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { notificationDeliveries, notifications, pushSubscriptions } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';

/**
 * Notification types and default channels. In-app is always recorded; push goes to every
 * subscribed device; SMS only for events where missing it costs someone money or a job.
 */
export const NOTIFICATION_TYPES = {
  errand_nearby: { push: true, sms: false },
  errand_accepted: { push: true, sms: true },
  errand_taken: { push: false, sms: false },
  errand_expired: { push: true, sms: false },
  errand_review_cleared: { push: true, sms: false },
  errand_review_rejected: { push: true, sms: true },
  new_message: { push: true, sms: false },
  // Support chat
  support_reply: { push: true, sms: false },
  support_new: { push: true, sms: false },
  support_message: { push: true, sms: false },
  kyc_approved: { push: true, sms: true },
  kyc_rejected: { push: true, sms: true },
  kyc_resubmission: { push: true, sms: true },
  // Stage 5: fulfilment
  errand_paid: { push: true, sms: true },
  errand_started: { push: true, sms: false },
  errand_completed: { push: true, sms: true },
  confirm_reminder: { push: true, sms: true },
  errand_confirmed: { push: true, sms: true },
  errand_auto_confirmed: { push: true, sms: false },
  errand_cancelled: { push: true, sms: true },
  runner_withdrew: { push: true, sms: true },
  errand_disputed: { push: true, sms: true },
  dispute_resolved: { push: true, sms: true },
  rating_received: { push: true, sms: false },
  // Stage 6: payouts
  payout_paid: { push: true, sms: true },
  payout_failed: { push: true, sms: true },
  runner_withdrew_paid: { push: true, sms: true },
  funding_timeout_customer: { push: true, sms: false },
  funding_timeout_runner: { push: true, sms: false },
  topup_requested: { push: true, sms: true },
  topup_declined: { push: true, sms: false },
  topup_paid: { push: true, sms: true },
  // Tips (docs/architecture/20): good news, not urgent.
  tip_received: { push: true, sms: false },
  // Safety (docs/architecture/15): alerts reach staff by SMS too; a missed check-in costs someone their safety.
  safety_alert: { push: true, sms: true },
  safety_check_in: { push: true, sms: true },
  safety_acknowledged: { push: true, sms: true },
  safety_resolved: { push: true, sms: false },
  // Rehire (docs/architecture/17): a saved Runner's head start is short, so it goes by SMS too.
  rehire_offer: { push: true, sms: true },
  rehire_opened: { push: true, sms: false },
  // Business accounts (docs/architecture/18): in-app and push only (never an SMS to a number we were given).
  business_invite: { push: true, sms: false },
  business_joined: { push: true, sms: false },
  // Scheduled errands (docs/architecture/19).
  schedule_reminder: { push: true, sms: false },
  schedule_posted: { push: true, sms: false },
  schedule_skipped: { push: true, sms: false },
} as const;
export type NotificationType = keyof typeof NOTIFICATION_TYPES;

/**
 * Record notifications and queue deliveries; returns delivery ids for the job runner.
 * `coalesceKey`: skip users who already have an UNREAD notification with the same key
 * (e.g. one "new messages" alert per conversation, not one per message).
 */
export async function notify(db: Db, input: { userIds: string[]; marketId: string; type: NotificationType; payload: Record<string, unknown>; coalesceKey?: string }) {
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
    const ch = NOTIFICATION_TYPES[input.type];
    const rows = targets.map((userId) => ({ id: uuidv7(), userId, marketId: input.marketId, type: input.type, payload: { ...input.payload, coalesceKey: input.coalesceKey ?? null } }));
    await tx.insert(notifications).values(rows);
    const deliveries = rows.flatMap((n) => [
      ...(ch.push ? [{ id: uuidv7(), notificationId: n.id, channel: 'push' as const }] : []),
      ...(ch.sms ? [{ id: uuidv7(), notificationId: n.id, channel: 'sms' as const }] : []),
    ]);
    if (deliveries.length) await tx.insert(notificationDeliveries).values(deliveries);
    return deliveries.map((d) => d.id);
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
