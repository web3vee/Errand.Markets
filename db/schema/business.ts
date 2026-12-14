import { sql } from 'drizzle-orm';
import { bigint, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { businessRole, businessStatus } from './enums';
import { users } from './identity';
import { markets } from './markets';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Business accounts (docs/architecture/18): a team that posts errands together in one market. Errands
 * posted for the business carry `errands.business_account_id`; every member can see them, and the
 * admins set an optional monthly budget and a per-errand cap (both enforced in the database).
 * Each errand is still paid for by the member who posted it, as today.
 */
export const businessAccounts = pgTable(
  'business_accounts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    name: text('name').notNull(),
    status: businessStatus('status').notNull().default('active'),
    /** Most the team's errands may add up to in one calendar month (market time). NULL = no budget. */
    monthlyBudgetMinor: bigint('monthly_budget_minor', { mode: 'bigint' }),
    /** Most one errand may be worth. NULL = no cap. */
    errandCapMinor: bigint('errand_cap_minor', { mode: 'bigint' }),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt,
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [index('business_accounts_market').on(t.marketId)],
);

/** Who is on the team, and what they may do: admin (everything), poster (post + see), viewer (see). */
export const businessMembers = pgTable(
  'business_members',
  {
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    role: businessRole('role').notNull(),
    addedBy: uuid('added_by').references(() => users.id),
    createdAt,
  },
  (t) => [primaryKey({ columns: [t.businessId, t.userId] }), index('business_members_user').on(t.userId)],
);

/**
 * An invitation to join, by verified phone number. The invitee sees it once signed in with that
 * number in the same market; nothing is sent to numbers without an account (no unsolicited SMS).
 */
export const businessInvites = pgTable(
  'business_invites',
  {
    id: uuid('id').primaryKey(),
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    phoneE164: text('phone_e164').notNull(),
    role: businessRole('role').notNull(),
    invitedBy: uuid('invited_by').notNull().references(() => users.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when it stops being pending: accepted, declined, revoked, or the business closed. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    outcome: text('outcome'),
    createdAt,
  },
  (t) => [
    index('business_invites_phone').on(t.phoneE164),
    // One pending invite per number per business.
    uniqueIndex('business_invites_one_pending').on(t.businessId, t.phoneE164).where(sql`ended_at is null`),
  ],
);
