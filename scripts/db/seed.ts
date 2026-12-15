import { and, eq, isNull, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../../db/schema';
import { MARKET_SEED } from '../../db/seed/markets';
import { MarketConfig } from '../../src/modules/markets/domain/schema';
import { runnerRulesFor } from '../../db/seed/runner-rules';
import { FEE_SCHEDULE_SEED } from '../../db/seed/fee-schedules';
import { circlePolygon } from '../../src/modules/errands/domain/geo';

/**
 * Idempotent: upserts markets, current runner rules, service areas and categories.
 * `markets` defaults to the real seed; tests pass extra fixture markets.
 */
export async function seed(db: PostgresJsDatabase<typeof schema>, markets: MarketConfig[] = MARKET_SEED) {
  for (const raw of markets) {
    const m = MarketConfig.parse(raw);
    const values = {
      code: m.code, slug: m.slug, status: m.status, name: m.name, launchRegion: m.launchRegion, runnerIdRequirement: m.runnerIdRequirement,
      currencyCode: m.currency.code, currencyMinorUnit: m.currency.minorUnit, currencyDisplaySymbol: m.currency.displaySymbol,
      timezone: m.timezone, phoneRegions: m.phoneRegions, emergencyNumbers: m.emergencyNumbers, kycDocuments: m.kycDocuments, payoutBatchSchedule: m.payoutBatchSchedule ?? null, tipSettings: m.tips ?? null, formatLocale: m.formatLocale,
      uiLanguages: m.uiLanguages, dataRegion: m.dataRegion, paymentProvider: m.providers.payment, payoutProvider: m.providers.payout,
      kycProvider: m.providers.kyc, smsProvider: m.providers.sms, mapsProvider: m.providers.maps, geoCountries: m.geoCountries,
    };
    const [row] = await db.insert(schema.markets).values(values)
      .onConflictDoUpdate({ target: schema.markets.code, set: values }).returning({ id: schema.markets.id });
    const marketId = row!.id;

    const current = await db.select().from(schema.runnerRules)
      .where(and(eq(schema.runnerRules.marketId, marketId), isNull(schema.runnerRules.effectiveTo)));
    if (current.length === 0) await db.insert(schema.runnerRules).values({ marketId, ...runnerRulesFor(m.code) });
    const currentFees = await db.select({ id: schema.marketFeeSchedules.id }).from(schema.marketFeeSchedules)
      .where(and(eq(schema.marketFeeSchedules.marketId, marketId), isNull(schema.marketFeeSchedules.effectiveTo)));
    if (currentFees.length === 0) await db.insert(schema.marketFeeSchedules).values({ marketId, ...FEE_SCHEDULE_SEED, reminderOffsetsHours: [...FEE_SCHEDULE_SEED.reminderOffsetsHours] });
    for (const [i, a] of m.serviceAreas.entries()) {
      const geo = a.center && a.radiusKm
        ? { centerLat: String(a.center.lat), centerLng: String(a.center.lng), boundary: circlePolygon(a.center, a.radiusKm), boundaryStatus: 'approximate' }
        : {};
      const v = { name: a.name, island: a.island, active: a.active, sort: i, ...geo };
      // Never overwrite a boundary an admin has confirmed.
      const [existing] = await db.select({ status: schema.serviceAreas.boundaryStatus }).from(schema.serviceAreas)
        .where(and(eq(schema.serviceAreas.marketId, marketId), eq(schema.serviceAreas.slug, a.slug)));
      const set = existing?.status === 'confirmed' ? { name: a.name, island: a.island, active: a.active, sort: i } : v;
      await db.insert(schema.serviceAreas).values({ marketId, slug: a.slug, ...v })
        .onConflictDoUpdate({ target: [schema.serviceAreas.marketId, schema.serviceAreas.slug], set });
    }
    for (const c of m.categories) {
      const v = { nameKey: c.nameKey, descriptionKey: c.descriptionKey, purchaseAllowed: c.purchaseAllowed, sort: c.sort, active: c.active };
      await db.insert(schema.errandCategories).values({ marketId, key: c.key, ...v })
        .onConflictDoUpdate({ target: [schema.errandCategories.marketId, schema.errandCategories.key], set: v });
    }
  }
  const [{ n }] = (await db.execute(sql`select count(*)::int as n from markets`)) as unknown as [{ n: number }];
  return { markets: n };
}
