import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { adminAuditLog, errandCategories, errandStops, errands, places, priceGuideSettings, priceGuideStarts } from '../../../db/schema';
import {
  bandForStops, GUIDE_LOOKBACK_DAYS, NUDGE_AFTER_MINUTES, nudgeDue, nudgeTarget, pickGuide, type DistanceBand, type Guide, type GuideStat, type StartingPrice,
} from './domain/guide';

/**
 * Price guidance (docs/architecture/25). Suggests a price range for a new errand from what Runners
 * took for errands like it (or ops' starting price), records the range shown when an errand is
 * published, and finds untaken errands whose customer should be told what to raise the price to.
 * Prices only: no person is named and nothing here is shown to Runners.
 */

type DbLike = Db | Tx;
type Row = Record<string, unknown>;
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export class GuideError extends Error {
  constructor(public readonly code: 'out_of_scope' | 'invalid_category' | 'invalid_range') { super(code); }
}

/** Is guidance on in this market? (No settings row: on.) */
export async function guidanceEnabled(db: DbLike, marketId: string): Promise<boolean> {
  const [s] = await db.select({ enabled: priceGuideSettings.enabled }).from(priceGuideSettings).where(eq(priceGuideSettings.marketId, marketId));
  return s?.enabled ?? true;
}

/**
 * Quartiles of the price Runners first accepted, for errands published in the last 90 days, grouped
 * by (kind, area, distance), (kind, distance) and (kind). Distance is straight-line, first stop to
 * last, from the stops' pins (an area's centre when no pin was dropped).
 */
export async function guideStats(db: DbLike, marketId: string, now: Date, categoryKey?: string): Promise<GuideStat[]> {
  const since = new Date(now.getTime() - GUIDE_LOOKBACK_DAYS * 86_400_000);
  const rows = (await db.execute(sql`
    with f as (
      select c.key as category_key, e.origin_service_area_id as area_id, acc.price,
        case when d.km is null or d.km < 3 then 'short' when d.km < 10 then 'medium' else 'long' end as band
      from errands e
      join errand_categories c on c.id = e.category_id
      join lateral (
        select (v.data->>'price')::bigint as price from errand_events v
        where v.errand_id = e.id and v.event = 'runner_accepted' and v.data ? 'price' order by v.id limit 1
      ) acc on true
      left join lateral (
        select 2 * 6371 * asin(least(1, sqrt(power(sin(radians(b.lat - a.lat) / 2), 2) + cos(radians(a.lat)) * cos(radians(b.lat)) * power(sin(radians(b.lng - a.lng) / 2), 2)))) as km
        from (select p.lat::float8 as lat, p.lng::float8 as lng from errand_stops s join places p on p.id = s.place_id where s.errand_id = e.id order by s.seq asc limit 1) a,
             (select p.lat::float8 as lat, p.lng::float8 as lng from errand_stops s join places p on p.id = s.place_id where s.errand_id = e.id order by s.seq desc limit 1) b
      ) d on true
      where e.market_id = ${marketId} and e.published_at >= ${ts(since)} and e.published_at < ${ts(now)} and acc.price > 0
        ${categoryKey ? sql`and c.key = ${categoryKey}` : sql``}
    )
    select category_key, case when grouping(area_id) = 1 then null else area_id end as area_id,
      case when grouping(band) = 1 then null else band end as band, count(*)::int as n,
      percentile_disc(0.25) within group (order by price)::text as p25,
      percentile_disc(0.5) within group (order by price)::text as p50,
      percentile_disc(0.75) within group (order by price)::text as p75
    from f group by grouping sets ((category_key, area_id, band), (category_key, band), (category_key))`)) as unknown as Row[];
  return rows.map((r) => ({
    categoryKey: String(r.category_key), areaId: r.area_id === null ? null : String(r.area_id), band: (r.band ?? null) as DistanceBand | null,
    samples: Number(r.n), p25: BigInt(String(r.p25)), p50: BigInt(String(r.p50)), p75: BigInt(String(r.p75)),
  }));
}

export async function startingPrices(db: DbLike, marketId: string): Promise<(StartingPrice & { updatedAt: Date })[]> {
  const rows = await db.select({ key: errandCategories.key, low: priceGuideStarts.lowMinor, high: priceGuideStarts.highMinor, at: priceGuideStarts.updatedAt })
    .from(priceGuideStarts).innerJoin(errandCategories, eq(errandCategories.id, priceGuideStarts.categoryId))
    .where(eq(priceGuideStarts.marketId, marketId));
  return rows.map((r) => ({ categoryKey: r.key, lowMinor: r.low, highMinor: r.high, updatedAt: r.at }));
}

/** Everything the post form needs to suggest a price, or null when guidance is off in the market. */
export async function guideData(db: Db, marketId: string, now = new Date()) {
  return asSystem(db, 'pricing.guideData (aggregate prices only)', async (tx) => {
    if (!(await guidanceEnabled(tx, marketId))) return null;
    return { stats: await guideStats(tx, marketId, now), starting: await startingPrices(tx, marketId) };
  });
}

/** The guide for an existing errand, from its kind, first stop's area and stops. Null when off or none. */
export async function guideForErrand(tx: Tx, errandId: string, minorUnit: number, now: Date): Promise<Guide | null> {
  const [e] = await tx.select({ marketId: errands.marketId, areaId: errands.originServiceAreaId, key: errandCategories.key })
    .from(errands).innerJoin(errandCategories, eq(errandCategories.id, errands.categoryId)).where(eq(errands.id, errandId));
  if (!e || !(await guidanceEnabled(tx, e.marketId))) return null;
  const stops = await tx.select({ lat: places.lat, lng: places.lng }).from(errandStops).innerJoin(places, eq(places.id, errandStops.placeId))
    .where(eq(errandStops.errandId, errandId)).orderBy(errandStops.seq);
  const band = bandForStops(stops.map((s) => ({ lat: Number(s.lat), lng: Number(s.lng) })));
  return pickGuide(await guideStats(tx, e.marketId, now, e.key), await startingPrices(tx, e.marketId), { categoryKey: e.key, areaId: e.areaId, band }, minorUnit);
}

/**
 * Called as an errand is published (same transaction): the range the customer was shown, as the columns
 * to set in the same update that opens it (the database only accepts them then).
 */
export async function guideAtPublish(tx: Tx, errandId: string, now: Date) {
  const [m] = (await tx.execute(sql`select m.currency_minor_unit as mu from errands e join markets m on m.id = e.market_id where e.id = ${errandId}`)) as unknown as { mu: number }[];
  const g = await guideForErrand(tx, errandId, Number(m!.mu), now);
  return g ? { guide: g, columns: { guideLowMinor: g.lowMinor, guideHighMinor: g.highMinor, guideSource: g.source } } : null;
}

// ── Nudges ───────────────────────────────────────────────────────────────────

export type PriceNudge = { errandId: string; marketId: string; customerId: string; title: string; priceMinor: bigint; suggestMinor: bigint };

/**
 * Open errands nobody has taken, published long enough ago (two hours, or halfway to expiry), that had
 * a guide when published and are priced below the top of today's range: claim each (once) and return
 * the price to suggest. Skipped: a saved Runner's head start still running, an errand reopened after
 * payment (its price is locked), and markets where guidance is now off.
 */
export async function priceNudgesDue(db: Db, now = new Date()): Promise<PriceNudge[]> {
  return asSystem(db, 'pricing.priceNudgesDue sweeper', async (tx) => {
    const candidates = await tx.select({ id: errands.id }).from(errands)
      .where(and(eq(errands.status, 'open'), isNull(errands.priceNudgedAt), isNotNull(errands.guideSource), lte(errands.publishedAt, now),
        sql`${errands.publishedAt} + least(${NUDGE_AFTER_MINUTES} * interval '1 minute', coalesce(${errands.expiresAt} - ${errands.publishedAt}, interval '0') / 2) <= ${ts(now)}`))
      .orderBy(errands.publishedAt).limit(500);
    const out: PriceNudge[] = [];
    for (const { id } of candidates) {
      const [e] = await tx.select().from(errands).where(eq(errands.id, id)).for('update', { skipLocked: true });
      if (!e || e.status !== 'open' || e.priceNudgedAt || !nudgeDue(e, now)) continue;
      if (e.reservedFor && !e.reservationEndedAt && e.reservedUntil && e.reservedUntil > now) continue;
      if (await escrowHeld(tx, e.id)) continue;
      const [m] = (await tx.execute(sql`select currency_minor_unit as mu from markets where id = ${e.marketId}`)) as unknown as { mu: number }[];
      const g = await guideForErrand(tx, e.id, Number(m!.mu), now);
      const target = g ? nudgeTarget(e.priceMinor, g) : null;
      if (!target) continue;
      await tx.update(errands).set({ priceNudgedAt: now, priceNudgeMinor: target }).where(eq(errands.id, e.id));
      out.push({ errandId: e.id, marketId: e.marketId, customerId: e.customerId, title: e.title, priceMinor: e.priceMinor, suggestMinor: target });
    }
    return out;
  });
}

async function escrowHeld(tx: Tx, errandId: string) {
  const r = (await tx.execute(sql`select coalesce(sum(balance), 0) > 0 as held from ledger_balances
    where purpose = 'customer_escrow' and owner_type = 'errand' and owner_id = ${errandId}`)) as unknown as [{ held: boolean }];
  return r[0].held;
}

// ── Ops controls ─────────────────────────────────────────────────────────────

type Scope = 'all' | string[];
const inScope = (scope: Scope, marketId: string) => scope === 'all' || scope.includes(marketId);

/** Set (or with low = null, clear) ops' starting range for a kind of errand. */
export async function setStartingPrice(db: Db, input: { adminId: string; scope: Scope; marketId: string; categoryKey: string; lowMinor: bigint | null; highMinor: bigint | null }) {
  if (!inScope(input.scope, input.marketId)) throw new GuideError('out_of_scope');
  return asSystem(db, 'pricing.setStartingPrice (ops; market scope checked)', async (tx) => {
    const [cat] = await tx.select({ id: errandCategories.id }).from(errandCategories)
      .where(and(eq(errandCategories.marketId, input.marketId), eq(errandCategories.key, input.categoryKey)));
    if (!cat) throw new GuideError('invalid_category');
    if (input.lowMinor === null) {
      await tx.delete(priceGuideStarts).where(and(eq(priceGuideStarts.marketId, input.marketId), eq(priceGuideStarts.categoryId, cat.id)));
    } else {
      if (input.highMinor === null || input.lowMinor <= 0n || input.highMinor < input.lowMinor) throw new GuideError('invalid_range');
      await tx.insert(priceGuideStarts).values({ marketId: input.marketId, categoryId: cat.id, lowMinor: input.lowMinor, highMinor: input.highMinor, updatedBy: input.adminId })
        .onConflictDoUpdate({ target: [priceGuideStarts.marketId, priceGuideStarts.categoryId], set: { lowMinor: input.lowMinor, highMinor: input.highMinor, updatedBy: input.adminId } });
    }
    await tx.insert(adminAuditLog).values({
      actorId: input.adminId, marketId: input.marketId, action: input.lowMinor === null ? 'price_guide.start_cleared' : 'price_guide.start_set',
      subjectType: 'errand_category', subjectId: cat.id,
      data: input.lowMinor === null ? {} : { low: input.lowMinor.toString(), high: input.highMinor!.toString() },
    });
  });
}

export async function setGuidanceEnabled(db: Db, input: { adminId: string; scope: Scope; marketId: string; enabled: boolean }) {
  if (!inScope(input.scope, input.marketId)) throw new GuideError('out_of_scope');
  return asSystem(db, 'pricing.setGuidanceEnabled (ops; market scope checked)', async (tx) => {
    await tx.insert(priceGuideSettings).values({ marketId: input.marketId, enabled: input.enabled, updatedBy: input.adminId })
      .onConflictDoUpdate({ target: priceGuideSettings.marketId, set: { enabled: input.enabled, updatedBy: input.adminId, updatedAt: new Date() } });
    await tx.insert(adminAuditLog).values({ actorId: input.adminId, marketId: input.marketId, action: input.enabled ? 'price_guide.enabled' : 'price_guide.disabled', subjectType: 'market', subjectId: input.marketId });
  });
}

/** For the ops page: per kind of errand, the market-wide guide (if any) and how much data is behind it. */
export async function guideOverview(db: Db, input: { scope: Scope; marketId: string; minorUnit: number }, now = new Date()) {
  if (!inScope(input.scope, input.marketId)) throw new GuideError('out_of_scope');
  return asSystem(db, 'pricing.guideOverview (aggregates; market scope checked)', async (tx) => {
    const enabled = await guidanceEnabled(tx, input.marketId);
    const stats = await guideStats(tx, input.marketId, now);
    const starting = await startingPrices(tx, input.marketId);
    const cats = await tx.select({ key: errandCategories.key, nameKey: errandCategories.nameKey, active: errandCategories.active, sort: errandCategories.sort })
      .from(errandCategories).where(eq(errandCategories.marketId, input.marketId)).orderBy(errandCategories.sort);
    return {
      enabled,
      categories: cats.map((c) => {
        const all = stats.find((s) => s.categoryKey === c.key && s.areaId === null && s.band === null);
        const start = starting.find((s) => s.categoryKey === c.key) ?? null;
        // The market-wide range for this kind of errand (areas and distances can each have their own).
        const shown = pickGuide(stats.filter((s) => s.areaId === null && s.band === null), starting, { categoryKey: c.key, areaId: null, band: 'short' }, input.minorUnit);
        return { ...c, samples: all?.samples ?? 0, start, shown };
      }),
    };
  });
}
