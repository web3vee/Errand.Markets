import { boolean, check, pgTable, primaryKey, timestamp, uuid, bigint } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { errandCategories, markets } from './markets';

/**
 * Price guidance (docs/architecture/29). A starting price range per market and kind of errand, set by
 * ops. It is shown while there are too few filled errands like it to suggest a price from them.
 * Server only: clients never read or write it.
 */
export const priceGuideStarts = pgTable(
  'price_guide_starts',
  {
    marketId: uuid('market_id').notNull().references(() => markets.id),
    categoryId: uuid('category_id').notNull().references(() => errandCategories.id),
    lowMinor: bigint('low_minor', { mode: 'bigint' }).notNull(),
    highMinor: bigint('high_minor', { mode: 'bigint' }).notNull(),
    updatedBy: uuid('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.marketId, t.categoryId] }),
    check('price_guide_starts_range', sql`${t.lowMinor} > 0 and ${t.highMinor} >= ${t.lowMinor}`),
  ],
);

/** Price guidance on or off per market (no row: on). */
export const priceGuideSettings = pgTable('price_guide_settings', {
  marketId: uuid('market_id').primaryKey().references(() => markets.id),
  enabled: boolean('enabled').notNull(),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
