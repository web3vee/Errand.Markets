import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { users } from './identity';
import { markets } from './markets';
import { errands } from './marketplace';
import { paymentIntents } from './money';

/**
 * Promo codes and referrals (docs/architecture/23). Discounts are paid by the platform: the customer's
 * card pays less, and marketing_expense (or the customer's credit) tops escrow up to the full price, so
 * the Runner's earnings never change.
 */
export const promoCodes = pgTable(
  'promo_codes',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    /** Upper case letters and digits; customers may type it in any case. */
    code: text('code').notNull(),
    /** 'fixed' (amount_minor off) or 'percent' (percent_bps of the errand price and service fee). */
    kind: text('kind').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }),
    percentBps: integer('percent_bps'),
    /** Cap on a percent discount. */
    maxDiscountMinor: bigint('max_discount_minor', { mode: 'bigint' }),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    /** Total uses across all customers. NULL: no limit. Each customer can use a code once. */
    maxUses: integer('max_uses'),
    /** Only for a customer's first paid errand. */
    firstErrandOnly: boolean('first_errand_only').notNull().default(false),
    active: boolean('active').notNull().default(true),
    note: text('note'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('promo_codes_market_code').on(t.marketId, t.code)],
);

/** A paid errand that used a code. Released (and usable again) if the discount went back in full. */
export const promoRedemptions = pgTable(
  'promo_redemptions',
  {
    id: uuid('id').primaryKey(),
    promoId: uuid('promo_id').notNull().references(() => promoCodes.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    paymentIntentId: uuid('payment_intent_id').notNull().references(() => paymentIntents.id).unique(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('promo_redemptions_once').on(t.promoId, t.customerId).where(sql`released_at is null`),
    index('promo_redemptions_promo').on(t.promoId),
  ],
);

/** Referral rewards per market. NULL amount: that reward is off. */
export const referralPrograms = pgTable('referral_programs', {
  marketId: uuid('market_id').primaryKey().references(() => markets.id),
  active: boolean('active').notNull().default(false),
  /** Credit for both people when the invited customer's first errand is confirmed. */
  rewardMinor: bigint('reward_minor', { mode: 'bigint' }),
  /** Paid to a Runner whose invitee completes `runner_errands` errands as a Runner. */
  runnerBonusMinor: bigint('runner_bonus_minor', { mode: 'bigint' }),
  runnerErrands: integer('runner_errands').notNull().default(3),
  /** Most people one person can invite for a reward. */
  maxPerReferrer: integer('max_per_referrer').notNull().default(50),
  updatedBy: uuid('updated_by').references(() => users.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Each person's invite code (made the first time they open their invite page). */
export const referralCodes = pgTable('referral_codes', {
  userId: uuid('user_id').primaryKey().references(() => users.id),
  code: text('code').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Who invited whom. A person can be invited once. */
export const referrals = pgTable(
  'referrals',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    referrerId: uuid('referrer_id').notNull().references(() => users.id),
    referredId: uuid('referred_id').notNull().references(() => users.id).unique(),
    /** The invitee's first confirmed errand as a customer: both got credit. */
    customerErrandId: uuid('customer_errand_id').references(() => errands.id),
    customerRewardedAt: timestamp('customer_rewarded_at', { withTimezone: true }),
    /** The invitee's Nth confirmed errand as a Runner: the inviter got the Runner bonus. */
    runnerErrandId: uuid('runner_errand_id').references(() => errands.id),
    runnerRewardedAt: timestamp('runner_rewarded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('referrals_referrer').on(t.referrerId)],
);
