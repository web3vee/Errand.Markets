import { sql } from 'drizzle-orm';
import { char, index, integer, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { scheduleStatus } from './enums';
import { users } from './identity';
import { markets } from './markets';
import { businessAccounts } from './business';

/**
 * Scheduled and recurring errands (docs/architecture/19). A schedule holds an errand template and when
 * to post it: once at a set time, or weekly on chosen days at a local time (market time zone). The
 * sweep posts each occurrence as an ordinary errand, so every marketplace rule applies at that moment.
 * Private to the customer who made it (the template holds stop contacts).
 */
export const errandSchedules = pgTable(
  'errand_schedules',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    /** Post each occurrence for this team (docs/architecture/18). */
    businessAccountId: uuid('business_account_id').references(() => businessAccounts.id),
    /** Copied from the template for lists and notifications. */
    title: text('title').notNull(),
    /** What to post: category, title, details, price, items, stops, who to offer it first to (domain/schedule.ts). */
    template: jsonb('template').notNull(),
    /** 'once' (at `first_run_at`) or 'weekly' (on `weekdays` at `local_time`, market time). */
    kind: text('kind').notNull(),
    /** ISO weekdays, 1 = Monday … 7 = Sunday. Weekly only. */
    weekdays: smallint('weekdays').array(),
    /** HH:MM in the market's time zone. Weekly only. */
    localTime: char('local_time', { length: 5 }),
    /** Last local date (YYYY-MM-DD) it may run on, inclusive. NULL = until stopped. */
    untilDate: text('until_date'),
    firstRunAt: timestamp('first_run_at', { withTimezone: true }).notNull(),
    /** When it is next due. NULL once it has ended. */
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    status: scheduleStatus('status').notNull().default('active'),
    /** The occurrence the poster was last reminded about (one reminder each). */
    remindedFor: timestamp('reminded_for', { withTimezone: true }),
    runs: integer('runs').notNull().default(0),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastErrandId: uuid('last_errand_id'),
    /** Why the last occurrence wasn't posted (e.g. missed, business_over_budget). NULL when it was. */
    lastSkipReason: text('last_skip_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('errand_schedules_customer').on(t.customerId, t.createdAt),
    index('errand_schedules_due').on(t.nextRunAt).where(sql`status = 'active'`),
  ],
);
