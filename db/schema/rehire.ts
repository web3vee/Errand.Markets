import { index, pgTable, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './identity';
import { markets } from './markets';

/**
 * "Your Runners" (docs/architecture/17): Runners a customer saved after an errand they did. Private to
 * the customer; the Runner is never told they were saved. A customer can only save a Runner who has
 * completed an errand for them (enforced in the database). Used to offer a new errand to one of them
 * first, for a few minutes, before it opens to everyone.
 */
export const favouriteRunners = pgTable(
  'favourite_runners',
  {
    customerId: uuid('customer_id').notNull().references(() => users.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.customerId, t.runnerId] }), index('favourite_runners_runner').on(t.runnerId)],
);
