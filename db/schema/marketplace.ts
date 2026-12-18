import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, char, index, integer, numeric, pgTable, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { actorType, disputeOutcome, disputeStatus, errandReviewState, errandStatus, mediaKind, offerKind, offerStatus, partyRole, pinSource, pricingMode, stopKind, timeWindowKind } from './enums';
import { users } from './identity';
import { errandCategories, marketFeeSchedules, markets, serviceAreas } from './markets';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** A location: map pin + landmark note + contact phone (landmark-based addresses are the norm). */
export const places = pgTable('places', {
  id: uuid('id').primaryKey(),
  marketId: uuid('market_id').notNull().references(() => markets.id),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  lat: numeric('lat', { precision: 9, scale: 6 }).notNull(),
  lng: numeric('lng', { precision: 9, scale: 6 }).notNull(),
  pinSource: pinSource('pin_source').notNull(),
  serviceAreaId: uuid('service_area_id').notNull().references(() => serviceAreas.id),
  landmark: text('landmark').notNull(),
  addressText: text('address_text'),
  contactName: text('contact_name'),
  contactPhoneE164: text('contact_phone_e164'),
  createdAt,
});

/**
 * Saved places (docs/architecture/31): a customer's own reusable stops ("Home", "Office"). Private to
 * them; an errand gets its own copy in `places`, so editing or deleting a saved place never changes an
 * errand, and Runners never see this table. No pin (null lat/lng) means "the area's centre".
 */
export const savedPlaces = pgTable(
  'saved_places',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    label: text('label').notNull(),
    serviceAreaId: uuid('service_area_id').notNull().references(() => serviceAreas.id),
    lat: numeric('lat', { precision: 9, scale: 6 }),
    lng: numeric('lng', { precision: 9, scale: 6 }),
    pinSource: pinSource('pin_source').notNull(),
    landmark: text('landmark').notNull(),
    contactName: text('contact_name'),
    contactPhoneE164: text('contact_phone_e164'),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('saved_places_label').on(t.userId, sql`lower(${t.label})`)],
);

export const errands = pgTable(
  'errands',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    runnerId: uuid('runner_id').references(() => users.id),
    categoryId: uuid('category_id').notNull().references(() => errandCategories.id),
    title: text('title').notNull(),
    description: text('description').notNull(),
    status: errandStatus('status').notNull().default('draft'),
    reviewState: errandReviewState('review_state').notNull().default('none'),
    reviewNote: text('review_note'),
    version: integer('version').notNull().default(1),
    pricingMode: pricingMode('pricing_mode').notNull().default('fixed'),
    currency: char('currency', { length: 3 }).notNull(),
    priceMinor: bigint('price_minor', { mode: 'bigint' }).notNull(),
    requiresPurchase: boolean('requires_purchase').notNull().default(false),
    itemEstimateMinor: bigint('item_estimate_minor', { mode: 'bigint' }).notNull().default(sql`0`),
    feeScheduleId: uuid('fee_schedule_id').references(() => marketFeeSchedules.id),
    acceptedOfferId: uuid('accepted_offer_id'),
    originServiceAreaId: uuid('origin_service_area_id').notNull().references(() => serviceAreas.id),
    windowKind: timeWindowKind('window_kind').notNull().default('asap'),
    windowEnd: timestamp('window_end', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    fundedAt: timestamp('funded_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    autoReleaseAt: timestamp('auto_release_at', { withTimezone: true }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by'),
    cancelReasonCode: text('cancel_reason_code'),
    /** Stage 5: what the Runner actually spent on items (from the receipt); settled against the estimate in Stage 6. */
    itemActualMinor: bigint('item_actual_minor', { mode: 'bigint' }),
    /** Stage 5: how many "please confirm" reminders have gone out (index into the fee schedule's reminder offsets). */
    remindersSent: smallint('reminders_sent').notNull().default(0),
    /** Safety: when the Runner is next asked "Are you OK?" while in progress (docs/architecture/15). */
    checkInDueAt: timestamp('check_in_due_at', { withTimezone: true }),
    /** Safety: when that question went out (cleared when they answer). Unanswered → an alert for staff. */
    checkInPromptedAt: timestamp('check_in_prompted_at', { withTimezone: true }),
    /**
     * Rehire (docs/architecture/17): offered first to this saved Runner. While `reserved_until` is in the
     * future and `reservation_ended_at` is null, only they see and can accept it; then it opens to everyone.
     */
    reservedFor: uuid('reserved_for').references(() => users.id),
    reservedUntil: timestamp('reserved_until', { withTimezone: true }),
    /** When the hold ended: accepted, passed, opened early by the customer, or lapsed (sweep). */
    reservationEndedAt: timestamp('reservation_ended_at', { withTimezone: true }),
    priority: text('priority').notNull().default('standard'), // 'standard' | 'priority' (28)
    /** Business accounts (docs/architecture/18): posted for this team. Fixed at creation. */
    businessAccountId: uuid('business_account_id'),
    /** Scheduled errands (docs/architecture/19): posted by this schedule. */
    scheduleId: uuid('schedule_id'),
    /**
     * Price guidance (docs/architecture/29): the suggested range shown for an errand like this when it
     * was published (NULL: none could be shown), and where it came from. Kept to measure whether
     * errands priced inside it are taken more often.
     */
    guideLowMinor: bigint('guide_low_minor', { mode: 'bigint' }),
    guideHighMinor: bigint('guide_high_minor', { mode: 'bigint' }),
    guideSource: text('guide_source'),
    /** When the customer was told nobody had taken it yet, with a price to raise it to (one nudge each). */
    priceNudgedAt: timestamp('price_nudged_at', { withTimezone: true }),
    /** The price that nudge suggested. */
    priceNudgeMinor: bigint('price_nudge_minor', { mode: 'bigint' }),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('errands_market_status').on(t.marketId, t.status, t.publishedAt),
    index('errands_customer').on(t.customerId, t.createdAt),
    index('errands_runner').on(t.runnerId, t.status),
    index('errands_expiry').on(t.status, t.expiresAt),
    index('errands_reserved_for').on(t.reservedFor).where(sql`reserved_for is not null`),
    index('errands_business').on(t.businessAccountId, t.createdAt).where(sql`business_account_id is not null`),
  ],
);

export const errandStops = pgTable(
  'errand_stops',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    errandId: uuid('errand_id').notNull().references(() => errands.id, { onDelete: 'cascade' }),
    seq: smallint('seq').notNull(),
    kind: stopKind('kind').notNull(),
    placeId: uuid('place_id').notNull().references(() => places.id),
    instructions: text('instructions'),
  },
  (t) => [uniqueIndex('errand_stops_seq').on(t.errandId, t.seq)],
);

export const errandItems = pgTable('errand_items', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  errandId: uuid('errand_id').notNull().references(() => errands.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  qty: integer('qty').notNull(),
  estUnitPriceMinor: bigint('est_unit_price_minor', { mode: 'bigint' }).notNull(),
  notes: text('notes'),
});

/** Uploaded images (EXIF/GPS stripped, re-encoded) and voice notes. Bytes live in object storage. */
export const media = pgTable(
  'media',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    ownerId: uuid('owner_id').notNull().references(() => users.id),
    kind: mediaKind('kind').notNull(),
    errandId: uuid('errand_id').references(() => errands.id),
    conversationId: uuid('conversation_id'),
    supportThreadId: uuid('support_thread_id'),
    storageKey: text('storage_key').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    /** Voice notes only (as reported by the recorder; display only). */
    durationMs: integer('duration_ms'),
    sha256: char('sha256', { length: 64 }).notNull(),
    /** Set when the owner deletes their account: when the file is due to go (docs/architecture/14). */
    removeAfter: timestamp('remove_after', { withTimezone: true }),
    /** When the file was deleted from storage (the row stays, as a record that it existed). */
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [index('media_errand').on(t.errandId), index('media_conversation').on(t.conversationId), index('media_support_thread').on(t.supportThreadId),
    index('media_remove_due').on(t.removeAfter).where(sql`removed_at is null and remove_after is not null`)],
);

/** Acceptances (customer-price mode) and, when enabled per market, counter-offers. */
export const offers = pgTable(
  'offers',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    kind: offerKind('kind').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    message: text('message'),
    status: offerStatus('status').notNull(),
    createdAt,
  },
  (t) => [
    index('offers_errand').on(t.errandId),
    uniqueIndex('offers_one_accepted_per_errand').on(t.errandId).where(sql`status = 'accepted'`),
  ],
);

/** Append-only audit of every errand state change (written in the same transaction). */
export const errandEvents = pgTable(
  'errand_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    event: text('event').notNull(),
    actorType: actorType('actor_type').notNull(),
    actorId: uuid('actor_id'),
    data: jsonb('data').notNull().default({}),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('errand_events_errand').on(t.errandId, t.at)],
);

/** Stage 5: a problem raised by the customer or Runner. Freezes the errand until an admin resolves it. */
export const disputes = pgTable(
  'disputes',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    raisedBy: uuid('raised_by').notNull().references(() => users.id),
    raisedRole: partyRole('raised_role').notNull(),
    fromStatus: errandStatus('from_status').notNull(),
    reasonCode: text('reason_code').notNull(),
    details: text('details'),
    status: disputeStatus('status').notNull().default('open'),
    outcome: disputeOutcome('outcome'),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolutionNote: text('resolution_note'),
    createdAt,
  },
  (t) => [
    index('disputes_market_status').on(t.marketId, t.status, t.createdAt),
    uniqueIndex('disputes_one_open_per_errand').on(t.errandId).where(sql`status = 'open'`),
  ],
);

/**
 * Stage 5: two-way ratings after an errand is confirmed. Blind: each side sees the other's rating
 * only once both have rated or the rating window has closed (app.rating_revealed).
 */
export const ratings = pgTable(
  'ratings',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    raterId: uuid('rater_id').notNull().references(() => users.id),
    rateeId: uuid('ratee_id').notNull().references(() => users.id),
    raterRole: partyRole('rater_role').notNull(),
    stars: smallint('stars').notNull(),
    comment: text('comment'),
    createdAt,
  },
  (t) => [uniqueIndex('ratings_one_per_rater').on(t.errandId, t.raterId), index('ratings_ratee').on(t.rateeId)],
);
