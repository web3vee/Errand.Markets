import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { webhookStatus } from './enums';
import { markets } from './markets';
import { users } from './identity';

/** Every inbound provider webhook, deduplicated by (provider, event_id). */
export const providerWebhookEvents = pgTable(
  'provider_webhook_events',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    provider: text('provider').notNull(),
    marketId: uuid('market_id').references(() => markets.id),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    signatureValid: boolean('signature_valid').notNull(),
    payload: jsonb('payload').notNull(),
    status: webhookStatus('status').notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('provider_webhook_events_dedupe').on(t.provider, t.eventId)],
);

/** Fixed-window counters for rate limiting (OTP sends, verifies, etc.). */
export const rateLimits = pgTable(
  'rate_limits',
  {
    key: text('key').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);

/** SANDBOX ONLY: messages the sandbox SMS adapter "sent". Never written in live mode. */
export const sandboxOutbox = pgTable(
  'sandbox_outbox',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    channel: text('channel').notNull(),
    toAddress: text('to_address').notNull(),
    body: text('body').notNull(),
    marketCode: text('market_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('sandbox_outbox_to').on(t.toAddress, t.createdAt)],
);

/** Append-only log of admin actions. */
export const adminAuditLog = pgTable(
  'admin_audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorId: uuid('actor_id').notNull(),
    marketId: uuid('market_id').references(() => markets.id),
    action: text('action').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    data: jsonb('data').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('admin_audit_market_time').on(t.marketId, t.createdAt)],
);

/**
 * Health alerts to ops (docs/architecture/16, Q33): one row per market per local day once the daily
 * check has run, with what it found (possibly nothing), so each day is checked and told once.
 */
export const opsHealthChecks = pgTable(
  'ops_health_checks',
  {
    marketId: uuid('market_id').notNull().references(() => markets.id),
    day: text('day').notNull(),
    alerts: jsonb('alerts').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.marketId, t.day] })],
);

/**
 * Receipts sent (docs/architecture/27): one row per payment or refund we sent a receipt for, so each
 * goes out once whatever path settled the money. `kind`: 'payment' (payment_intents.id) or 'refund' (refunds.id).
 */
export const receiptsSent = pgTable('receipts_sent', {
  kind: text('kind').notNull(),
  refId: uuid('ref_id').notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.kind, t.refId] })]);

/**
 * Staff alerts (docs/architecture/32): a problem in a market that staff should act on (errands nobody
 * takes, people waiting, money stuck, setup failing). One open row per market and kind; it is opened
 * once, updated while it lasts and resolved when the check stops finding it. Server-only.
 */
export const staffAlerts = pgTable(
  'staff_alerts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('open'),
    /** How many things the check found, and since when the oldest has waited. */
    count: integer('count').notNull(),
    oldestAt: timestamp('oldest_at', { withTimezone: true }),
    detail: jsonb('detail').notNull().default({}),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    acknowledgedBy: uuid('acknowledged_by').references(() => users.id),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('staff_alerts_one_open').on(t.marketId, t.kind).where(sql`status = 'open'`),
    index('staff_alerts_market_opened').on(t.marketId, t.openedAt),
  ],
);

/** Per-market thresholds for each kind of staff alert (32). No row: the defaults in code. */
export const staffAlertSettings = pgTable(
  'staff_alert_settings',
  {
    marketId: uuid('market_id').notNull().references(() => markets.id),
    kind: text('kind').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** How long something must wait before it counts, and how many make an alert. */
    minutes: integer('minutes').notNull(),
    minCount: integer('min_count').notNull(),
    /** The setup check (24) runs once a day: when it last ran for this market. */
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    updatedBy: uuid('updated_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.marketId, t.kind] })],
);

/** How each staff member hears about each kind of alert (32). No row: the defaults in code. In-app is always recorded. */
export const staffAlertSubscriptions = pgTable(
  'staff_alert_subscriptions',
  {
    userId: uuid('user_id').notNull().references(() => users.id),
    kind: text('kind').notNull(),
    push: boolean('push').notNull(),
    sms: boolean('sms').notNull(),
    email: boolean('email').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
);
