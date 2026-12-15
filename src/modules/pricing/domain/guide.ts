/**
 * Price guidance (docs/architecture/25). Pure rules: which suggested range to show for an errand,
 * how to round it, what a price is compared with it, and when and to what to nudge a customer whose
 * errand nobody has taken. Integer minor units only. The same code runs in the post form (browser)
 * and on the server (publishing, the sweep), so what the customer saw is what is recorded.
 */
import { haversineKm, type LatLng } from '@/modules/errands/domain/geo';

/** Filled errands needed before a range is suggested from them rather than from ops' starting price. */
export const GUIDE_MIN_SAMPLES = 20;
/** How far back filled errands count (by when they were published). */
export const GUIDE_LOOKBACK_DAYS = 90;
/** Nudge "raise the price" this long after publishing, or halfway to expiry if that comes first. */
export const NUDGE_AFTER_MINUTES = 120;
/** No nudge with less than this left before the errand expires: too late to help. */
export const NUDGE_MIN_LEFT_MINUTES = 15;

/** Straight-line distance between the first stop and the drop-off. */
export const DISTANCE_BANDS = ['short', 'medium', 'long'] as const;
export type DistanceBand = (typeof DISTANCE_BANDS)[number];
export const BAND_LIMITS_KM = { short: 3, medium: 10 } as const;

export function distanceBand(km: number | null): DistanceBand {
  if (km === null || !Number.isFinite(km) || km < BAND_LIMITS_KM.short) return 'short';
  return km < BAND_LIMITS_KM.medium ? 'medium' : 'long';
}

/** The band for an errand with these stops in order (one stop, or the first one at the drop-off: short). */
export function bandForStops(stops: LatLng[]): DistanceBand {
  if (stops.length < 2) return 'short';
  return distanceBand(haversineKm(stops[0]!, stops[stops.length - 1]!));
}

/**
 * Prices of filled errands, as quartiles. `areaId` and `band` are null when the row covers every
 * area or every distance (the SQL's grouping sets): (category, area, band), (category, band), (category).
 */
export type GuideStat = { categoryKey: string; areaId: string | null; band: DistanceBand | null; samples: number; p25: bigint; p50: bigint; p75: bigint };
/** Ops' starting range for a kind of errand. */
export type StartingPrice = { categoryKey: string; lowMinor: bigint; highMinor: bigint };
/** Where a guide came from, most specific first. */
export type GuideSource = 'area' | 'distance' | 'category' | 'starting';
export type Guide = { lowMinor: bigint; typicalMinor: bigint; highMinor: bigint; source: GuideSource; samples: number };
export type GuideQuery = { categoryKey: string; areaId: string | null; band: DistanceBand };

/**
 * The range to suggest: from errands like this one (same area and distance, then same distance
 * anywhere, then the kind of errand anywhere), the first with enough of them; otherwise ops'
 * starting price; otherwise none.
 */
export function pickGuide(stats: GuideStat[], starting: StartingPrice[], q: GuideQuery, minorUnit: number): Guide | null {
  const tiers: [GuideSource, (s: GuideStat) => boolean][] = [
    ['area', (s) => q.areaId !== null && s.areaId === q.areaId && s.band === q.band],
    ['distance', (s) => s.areaId === null && s.band === q.band],
    ['category', (s) => s.areaId === null && s.band === null],
  ];
  for (const [source, match] of tiers) {
    const s = stats.find((x) => x.categoryKey === q.categoryKey && match(x));
    if (s && s.samples >= GUIDE_MIN_SAMPLES) return shape(s.p25, s.p50, s.p75, source, s.samples, minorUnit);
  }
  const st = starting.find((x) => x.categoryKey === q.categoryKey);
  if (!st) return null;
  return shape(st.lowMinor, (st.lowMinor + st.highMinor) / 2n, st.highMinor, 'starting', 0, minorUnit);
}

function shape(p25: bigint, p50: bigint, p75: bigint, source: GuideSource, samples: number, minorUnit: number): Guide {
  const lowMinor = roundNice(p25, minorUnit, 'down');
  const highMinor = roundNice(p75 < p25 ? p25 : p75, minorUnit, 'up');
  let typicalMinor = roundNice(p50, minorUnit, 'nearest');
  if (typicalMinor < lowMinor) typicalMinor = lowMinor;
  if (typicalMinor > highMinor) typicalMinor = highMinor;
  return { lowMinor, typicalMinor, highMinor, source, samples };
}

/**
 * Round to a friendly amount: two significant figures of the whole currency unit (2,437 → 2,400 down,
 * 2,500 up), never finer than one whole unit and never to zero.
 */
export function roundNice(minor: bigint, minorUnit: number, dir: 'down' | 'up' | 'nearest'): bigint {
  const unit = 10n ** BigInt(minorUnit);
  if (minor <= 0n) return unit;
  const major = minor / unit;
  let step = 1n;
  for (let m = major; m >= 100n; m /= 10n) step *= 10n;
  const s = step * unit;
  const floor = (minor / s) * s;
  const rem = minor - floor;
  const out = rem === 0n ? floor : dir === 'down' ? floor : dir === 'up' ? floor + s : rem * 2n >= s ? floor + s : floor;
  return out > 0n ? out : s;
}

export type PricePosition = 'below' | 'within' | 'above';
export function pricePosition(priceMinor: bigint, g: Pick<Guide, 'lowMinor' | 'highMinor'>): PricePosition {
  return priceMinor < g.lowMinor ? 'below' : priceMinor > g.highMinor ? 'above' : 'within';
}

/** What to suggest raising an untaken errand to: the typical price, or the top of the range; null if it's already there. */
export function nudgeTarget(priceMinor: bigint, g: Pick<Guide, 'typicalMinor' | 'highMinor'>): bigint | null {
  if (priceMinor < g.typicalMinor) return g.typicalMinor;
  if (priceMinor < g.highMinor) return g.highMinor;
  return null;
}

/** When to nudge: two hours after publishing, or halfway to expiry if that is sooner. */
export function nudgeDueAt(publishedAt: Date, expiresAt: Date | null): Date {
  const after = publishedAt.getTime() + NUDGE_AFTER_MINUTES * 60_000;
  if (!expiresAt) return new Date(after);
  const half = publishedAt.getTime() + Math.max(0, expiresAt.getTime() - publishedAt.getTime()) / 2;
  return new Date(Math.min(after, half));
}

/** Is a nudge due now for an open errand (and is there still time for it to help)? */
export function nudgeDue(e: { publishedAt: Date | null; expiresAt: Date | null }, now: Date): boolean {
  if (!e.publishedAt) return false;
  if (e.expiresAt && e.expiresAt.getTime() - now.getTime() < NUDGE_MIN_LEFT_MINUTES * 60_000) return false;
  return nudgeDueAt(e.publishedAt, e.expiresAt).getTime() <= now.getTime();
}

/** Compact, JSON-safe form of the stats and starting prices for the post form. */
export type SerializedGuideData = {
  minorUnit: number;
  stats: { c: string; a: string | null; b: DistanceBand | null; n: number; q: [string, string, string] }[];
  starting: { c: string; l: string; h: string }[];
};
export function serializeGuideData(stats: GuideStat[], starting: StartingPrice[], minorUnit: number): SerializedGuideData {
  return {
    minorUnit,
    stats: stats.map((s) => ({ c: s.categoryKey, a: s.areaId, b: s.band, n: s.samples, q: [s.p25.toString(), s.p50.toString(), s.p75.toString()] })),
    starting: starting.map((s) => ({ c: s.categoryKey, l: s.lowMinor.toString(), h: s.highMinor.toString() })),
  };
}
export function deserializeGuideData(d: SerializedGuideData): { stats: GuideStat[]; starting: StartingPrice[]; minorUnit: number } {
  return {
    minorUnit: d.minorUnit,
    stats: d.stats.map((s) => ({ categoryKey: s.c, areaId: s.a, band: s.b, samples: s.n, p25: BigInt(s.q[0]), p50: BigInt(s.q[1]), p75: BigInt(s.q[2]) })),
    starting: d.starting.map((s) => ({ categoryKey: s.c, lowMinor: BigInt(s.l), highMinor: BigInt(s.h) })),
  };
}
