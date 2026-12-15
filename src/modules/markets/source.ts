import 'server-only';
import { asc, eq } from 'drizzle-orm';
import { cache } from 'react';
import { defaultDb, hasDatabase } from '../../../db/client';
import { errandCategories, markets, runnerRules, serviceAreas } from '../../../db/schema';
import { MARKET_SEED } from '../../../db/seed/markets';
import { and, isNull } from 'drizzle-orm';
import { MarketConfig } from './domain/schema';

export type MarketRecord = MarketConfig & { id: string | null; kycAutoApprove: boolean; roundingMode: 'half_up' | 'half_even' };

/** Where market configuration is read from. Business logic depends on this, not on a backend. */
export interface MarketConfigSource {
  list(): Promise<MarketRecord[]>;
  bySlug(slug: string): Promise<MarketRecord | null>;
  byCode(code: string): Promise<MarketRecord | null>;
}

/** Fallback when no database is configured (e.g. a static preview build). Same data as the DB seed. */
class SeedMarketSource implements MarketConfigSource {
  private readonly all = MARKET_SEED.map((m) => ({ ...MarketConfig.parse(m), id: null, kycAutoApprove: false, roundingMode: 'half_up' as const }));
  async list() { return this.all.filter((m) => m.status === 'active'); }
  async bySlug(slug: string) { return this.all.find((m) => m.slug === slug && m.status === 'active') ?? null; }
  async byCode(code: string) { return this.all.find((m) => m.code === code && m.status === 'active') ?? null; }
}

/** Market text stored as a bare string (not keyed by language) is read as English. */
const text = (v: unknown) => (typeof v === 'string' ? { en: v } : v);

/** Source of truth: the `markets` table and its config tables. */
class DbMarketSource implements MarketConfigSource {
  private load = cache(async (): Promise<MarketRecord[]> => {
    const db = defaultDb();
    const rows = await db.select().from(markets).where(eq(markets.status, 'active')).orderBy(asc(markets.code));
    const areas = await db.select().from(serviceAreas).orderBy(asc(serviceAreas.sort));
    const cats = await db.select().from(errandCategories).orderBy(asc(errandCategories.sort));
    return rows.map((m) => MarketConfig.parse({
      code: m.code, slug: m.slug, status: m.status, name: text(m.name), launchRegion: text(m.launchRegion), runnerIdRequirement: text(m.runnerIdRequirement),
      currency: { code: m.currencyCode, minorUnit: m.currencyMinorUnit, displaySymbol: m.currencyDisplaySymbol },
      timezone: m.timezone, phoneRegions: m.phoneRegions, emergencyNumbers: m.emergencyNumbers, kycDocuments: m.kycDocuments, payoutBatchSchedule: m.payoutBatchSchedule ?? undefined, tips: m.tipSettings ?? undefined, formatLocale: m.formatLocale,
      uiLanguages: m.uiLanguages, dataRegion: m.dataRegion,
      providers: { payment: m.paymentProvider, payout: m.payoutProvider, kyc: m.kycProvider, sms: m.smsProvider, maps: m.mapsProvider },
      geoCountries: m.geoCountries,
      serviceAreas: areas.filter((a) => a.marketId === m.id).map((a) => ({ slug: a.slug, name: text(a.name), island: a.island, active: a.active })),
      categories: cats.filter((c) => c.marketId === m.id).map((c) => ({ key: c.key, nameKey: c.nameKey, descriptionKey: c.descriptionKey, purchaseAllowed: c.purchaseAllowed, sort: c.sort, active: c.active })),
    })).map((cfg, i) => ({ ...cfg, id: rows[i]!.id, kycAutoApprove: rows[i]!.kycAutoApprove, roundingMode: (rows[i]!.roundingMode === 'half_even' ? 'half_even' : 'half_up') as 'half_up' | 'half_even' }));
  });
  async list() { return this.load(); }
  async bySlug(slug: string) { return (await this.load()).find((m) => m.slug === slug) ?? null; }
  async byCode(code: string) { return (await this.load()).find((m) => m.code === code) ?? null; }
}

/**
 * `next build` prerenders the public pages from the seed (what `pnpm db:migrate` writes), so a build never
 * waits on the database: build machines may be far from it, and its pooler has hung builds. The pages
 * revalidate, so they pick up the database's values at runtime.
 */
const isBuild = () => process.env.NEXT_PHASE === 'phase-production-build';

export function marketSource(): MarketConfigSource {
  return hasDatabase() && !isBuild() ? new DbMarketSource() : new SeedMarketSource();
}

/** Current runner rules for a market (DB only). */
export async function currentRunnerRules(marketId: string) {
  const [r] = await defaultDb().select().from(runnerRules)
    .where(and(eq(runnerRules.marketId, marketId), isNull(runnerRules.effectiveTo)));
  return r ?? null;
}

export { activeMarketRouting, uiLanguages } from './static-routing';
