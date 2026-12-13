import { sql } from 'drizzle-orm';
import { bigserial, index, integer, numeric, pgTable, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { partyRole, safetyAlertKind, safetyAlertStatus } from './enums';
import { users } from './identity';
import { errands } from './marketplace';
import { markets } from './markets';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Safety: where the assigned Runner was while an errand was in progress (docs/architecture/15).
 * Written by the server from the Runner's device, only while the errand is `in_progress` and the
 * Runner has chosen to share. The customer sees the latest point while it's in progress; ops and
 * support admins see the trail. Purged after the retention period by the sweep.
 */
export const errandLocations = pgTable(
  'errand_locations',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    lat: numeric('lat', { precision: 9, scale: 6 }).notNull(),
    lng: numeric('lng', { precision: 9, scale: 6 }).notNull(),
    /** Device-reported accuracy radius in metres (display only). */
    accuracyM: integer('accuracy_m'),
    /** Server time the point arrived (device clocks aren't trusted). */
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('errand_locations_errand').on(t.errandId, t.recordedAt), index('errand_locations_recorded').on(t.recordedAt)],
);

/**
 * A safety alert: someone pressed "Get help" on an errand (`sos`), or the Runner didn't answer a
 * check-in (`missed_check_in`). Goes to the market's ops and support admins. The other party is NOT
 * told: in a real emergency that could make things worse.
 */
export const safetyAlerts = pgTable(
  'safety_alerts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    kind: safetyAlertKind('kind').notNull(),
    /** Who pressed the button (null for system alerts). */
    raisedBy: uuid('raised_by').references(() => users.id),
    raisedRole: partyRole('raised_role'),
    /** Where the person was when they raised it, if their device shared it (else the Runner's last point). */
    lat: numeric('lat', { precision: 9, scale: 6 }),
    lng: numeric('lng', { precision: 9, scale: 6 }),
    note: text('note'),
    status: safetyAlertStatus('status').notNull().default('open'),
    /** When the Runner's emergency contact was sent an SMS (Runner-raised SOS only). */
    contactNotifiedAt: timestamp('contact_notified_at', { withTimezone: true }),
    acknowledgedBy: uuid('acknowledged_by').references(() => users.id),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolutionNote: text('resolution_note'),
    createdAt,
  },
  (t) => [
    index('safety_alerts_market_status').on(t.marketId, t.status, t.createdAt),
    index('safety_alerts_errand').on(t.errandId),
    // Pressing the button twice doesn't open two alerts; one system alert per kind at a time.
    uniqueIndex('safety_alerts_one_open_sos').on(t.errandId, t.raisedBy).where(sql`kind = 'sos' and status <> 'resolved'`),
    uniqueIndex('safety_alerts_one_open_system').on(t.errandId, t.kind).where(sql`raised_by is null and status <> 'resolved'`),
  ],
);

/**
 * The handover code: four digits the customer (or whoever receives) reads to the Runner at the door.
 * Only the customer and admins can read it; the Runner never can, so entering it proves the handover.
 */
export const handoverCodes = pgTable('handover_codes', {
  errandId: uuid('errand_id').primaryKey().references(() => errands.id),
  marketId: uuid('market_id').notNull().references(() => markets.id),
  code: text('code').notNull(),
  attempts: smallint('attempts').notNull().default(0),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  createdAt,
});
