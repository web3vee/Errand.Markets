import { sql } from 'drizzle-orm';
import { boolean, char, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { conversationStatus, deliveryChannel, deliveryStatus, reportStatus, supportStatus, supportTopic } from './enums';
import { users } from './identity';
import { errands } from './marketplace';
import { markets } from './markets';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** One thread per (errand, runner): supports questions before acceptance (Q10). */
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    status: conversationStatus('status').notNull().default('open'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [uniqueIndex('conversations_errand_runner').on(t.errandId, t.runnerId), index('conversations_customer').on(t.customerId), index('conversations_runner').on(t.runnerId)],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey(),
    conversationId: uuid('conversation_id').notNull().references(() => conversations.id),
    senderId: uuid('sender_id').notNull().references(() => users.id),
    body: text('body').notNull(),
    mediaId: uuid('media_id'),
    createdAt,
  },
  (t) => [index('messages_conversation').on(t.conversationId, t.id)],
);

export const conversationReads = pgTable(
  'conversation_reads',
  {
    conversationId: uuid('conversation_id').notNull().references(() => conversations.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull(),
    /** Heartbeat while this participant is typing (shown to the other side for a few seconds). */
    typingAt: timestamp('typing_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
);

/**
 * Help-desk conversations between one user (customer or Runner) and the support team of their market.
 * Any admin with the `support` permission for the market can read and reply; `assignedTo` is who's on it.
 */
export const supportThreads = pgTable(
  'support_threads',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    topic: supportTopic('topic').notNull(),
    errandId: uuid('errand_id').references(() => errands.id),
    status: supportStatus('status').notNull().default('open'),
    assignedTo: uuid('assigned_to').references(() => users.id),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    lastMessageFromStaff: boolean('last_message_from_staff').notNull().default(false),
    userReadAt: timestamp('user_read_at', { withTimezone: true }),
    staffReadAt: timestamp('staff_read_at', { withTimezone: true }),
    userTypingAt: timestamp('user_typing_at', { withTimezone: true }),
    staffTypingAt: timestamp('staff_typing_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [index('support_threads_user').on(t.userId), index('support_threads_queue').on(t.marketId, t.status, t.lastMessageAt)],
);

export const supportMessages = pgTable(
  'support_messages',
  {
    id: uuid('id').primaryKey(),
    threadId: uuid('thread_id').notNull().references(() => supportThreads.id),
    senderId: uuid('sender_id').notNull().references(() => users.id),
    fromStaff: boolean('from_staff').notNull(),
    body: text('body').notNull(),
    mediaId: uuid('media_id'),
    createdAt,
  },
  (t) => [index('support_messages_thread').on(t.threadId, t.id)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull().default({}),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [index('notifications_user').on(t.userId, t.createdAt)],
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').primaryKey(),
    notificationId: uuid('notification_id').notNull().references(() => notifications.id),
    channel: deliveryChannel('channel').notNull(),
    status: deliveryStatus('status').notNull().default('queued'),
    providerRef: text('provider_ref'),
    error: text('error'),
    createdAt,
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** Held for the person's quiet hours (21): not sent before this; the sweep releases it. */
    notBefore: timestamp('not_before', { withTimezone: true }),
  },
  (t) => [
    index('notification_deliveries_notification').on(t.notificationId),
    index('notification_deliveries_held').on(t.notBefore).where(sql`not_before is not null and status = 'queued'`),
  ],
);

/**
 * Notification settings (docs/architecture/21). One row per person who changed anything; no row means
 * everything on, no quiet hours, new errands one by one.
 */
export const notificationPreferences = pgTable('notification_preferences', {
  userId: uuid('user_id').primaryKey().references(() => users.id),
  /** Categories with push or SMS switched off (never the locked ones). */
  pushOff: text('push_off').array().notNull().default(sql`'{}'::text[]`),
  /** Email (27): only 'money' (receipts, invoices) can be switched off. */
  emailOff: text('email_off').array().notNull().default(sql`'{}'::text[]`),
  /** Switchable categories the person also wants by email (off unless chosen). */
  emailOn: text('email_on').array().notNull().default(sql`'{}'::text[]`),
  /** Switchable categories that wait for the daily summary instead of interrupting. */
  summaryOn: text('summary_on').array().notNull().default(sql`'{}'::text[]`),
  smsOff: text('sms_off').array().notNull().default(sql`'{}'::text[]`),
  /** Quiet hours, HH:MM in the person's market time; both or neither. */
  quietStart: char('quiet_start', { length: 5 }),
  quietEnd: char('quiet_end', { length: 5 }),
  /** New errands near a Runner: one by one, a daily summary, or not at all. */
  jobsMode: text('jobs_mode').notNull().default('instant'),
  digestSentAt: timestamp('digest_sent_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** "Stop telling me about this errand" (21): its non-urgent updates stay in the app only. */
export const errandMutes = pgTable('errand_mutes', {
  userId: uuid('user_id').notNull().references(() => users.id),
  errandId: uuid('errand_id').notNull().references(() => errands.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.errandId] }), index('errand_mutes_errand_idx').on(t.errandId)]);

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userAgent: text('user_agent'),
  createdAt,
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
});

export const blocks = pgTable(
  'blocks',
  {
    blockerId: uuid('blocker_id').notNull().references(() => users.id),
    blockedId: uuid('blocked_id').notNull().references(() => users.id),
    createdAt,
  },
  (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] }), index('blocks_blocked').on(t.blockedId)],
);

export const reports = pgTable(
  'reports',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    /** Null for reports the system files itself (`source = 'system'`). */
    reporterId: uuid('reporter_id').references(() => users.id),
    source: text('source').notNull().default('user'),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    /** The chat the report was filed from, so reviewers can read it. */
    conversationId: uuid('conversation_id').references(() => conversations.id),
    reasonCode: text('reason_code').notNull(),
    details: text('details'),
    status: reportStatus('status').notNull().default('open'),
    assignedTo: uuid('assigned_to'),
    resolutionNote: text('resolution_note'),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [index('reports_market_status').on(t.marketId, t.status), index('reports_subject').on(t.subjectType, t.subjectId)],
);
