import { describe, expect, it } from 'vitest';
import {
  bandForStops, deserializeGuideData, distanceBand, GUIDE_MIN_SAMPLES, nudgeDue, nudgeDueAt, nudgeTarget, pickGuide, pricePosition, roundNice, serializeGuideData,
  type GuideStat,
} from '@/modules/pricing/domain/guide';

const stat = (s: Partial<GuideStat>): GuideStat => ({ categoryKey: 'delivery', areaId: null, band: null, samples: GUIDE_MIN_SAMPLES, p25: 200000n, p50: 300000n, p75: 400000n, ...s });

describe('roundNice', () => {
  it('rounds to two significant figures of the whole unit', () => {
    expect(roundNice(243_700n, 2, 'down')).toBe(240_000n); // ₦2,437 → ₦2,400
    expect(roundNice(243_700n, 2, 'up')).toBe(250_000n);
    expect(roundNice(245_000n, 2, 'nearest')).toBe(250_000n);
    expect(roundNice(244_999n, 2, 'nearest')).toBe(240_000n);
  });
  it('keeps exact amounts and small prices to whole units', () => {
    expect(roundNice(250_000n, 2, 'up')).toBe(250_000n);
    expect(roundNice(2_550n, 2, 'down')).toBe(2_500n); // EC$25.50 → EC$25
    expect(roundNice(2_550n, 2, 'up')).toBe(2_600n);
    expect(roundNice(150n, 2, 'down')).toBe(100n);
  });
  it('never rounds to zero', () => {
    expect(roundNice(40n, 2, 'down')).toBe(100n);
    expect(roundNice(0n, 2, 'down')).toBe(100n);
    expect(roundNice(7n, 0, 'down')).toBe(7n);
  });
});

describe('distance bands', () => {
  it('bands straight-line distance', () => {
    expect(distanceBand(null)).toBe('short');
    expect(distanceBand(2.9)).toBe('short');
    expect(distanceBand(3)).toBe('medium');
    expect(distanceBand(9.99)).toBe('medium');
    expect(distanceBand(10)).toBe('long');
  });
  it('one stop is short; otherwise first stop to last', () => {
    expect(bandForStops([{ lat: 9.07, lng: 7.48 }])).toBe('short');
    expect(bandForStops([{ lat: 9.0, lng: 7.4 }, { lat: 9.05, lng: 7.4 }])).toBe('medium'); // ~5.6 km
    expect(bandForStops([{ lat: 9.0, lng: 7.4 }, { lat: 9.2, lng: 7.4 }])).toBe('long');
  });
});

describe('pickGuide', () => {
  const q = { categoryKey: 'delivery', areaId: 'a1', band: 'short' as const };
  it('prefers the same area and distance, then distance, then the kind of errand', () => {
    const stats = [stat({ areaId: 'a1', band: 'short', p25: 100000n }), stat({ band: 'short', p25: 150000n }), stat({ p25: 180000n })];
    expect(pickGuide(stats, [], q, 2)).toMatchObject({ source: 'area', lowMinor: 100000n });
    expect(pickGuide(stats.slice(1), [], q, 2)).toMatchObject({ source: 'distance', lowMinor: 150000n });
    expect(pickGuide(stats.slice(2), [], q, 2)).toMatchObject({ source: 'category', lowMinor: 180000n });
  });
  it('skips groups with too few errands', () => {
    const stats = [stat({ areaId: 'a1', band: 'short', samples: GUIDE_MIN_SAMPLES - 1 }), stat({ samples: 50, p25: 180000n })];
    expect(pickGuide(stats, [], q, 2)).toMatchObject({ source: 'category', samples: 50 });
  });
  it('falls back to the starting range, then nothing', () => {
    const starting = [{ categoryKey: 'delivery', lowMinor: 150000n, highMinor: 300000n }];
    expect(pickGuide([stat({ samples: 3 })], starting, q, 2)).toEqual({ lowMinor: 150000n, typicalMinor: 230000n, highMinor: 300000n, source: 'starting', samples: 0 });
    expect(pickGuide([], starting, { ...q, categoryKey: 'shopping' }, 2)).toBeNull();
  });
  it('rounds outwards and keeps typical inside the range', () => {
    const g = pickGuide([stat({ p25: 243_700n, p50: 243_800n, p75: 244_000n })], [], q, 2)!;
    expect(g).toMatchObject({ lowMinor: 240_000n, highMinor: 250_000n, typicalMinor: 240_000n });
    expect(g.typicalMinor >= g.lowMinor && g.typicalMinor <= g.highMinor).toBe(true);
  });
  it('survives a trip to the browser', () => {
    const stats = [stat({ areaId: 'a1', band: 'short' })];
    const starting = [{ categoryKey: 'x', lowMinor: 1n, highMinor: 2n }];
    const back = deserializeGuideData(JSON.parse(JSON.stringify(serializeGuideData(stats, starting, 2))));
    expect(back).toEqual({ stats, starting, minorUnit: 2 });
  });
});

describe('price position and nudges', () => {
  const g = { lowMinor: 200n, typicalMinor: 300n, highMinor: 400n };
  it('places a price against the range', () => {
    expect(pricePosition(199n, g)).toBe('below');
    expect(pricePosition(200n, g)).toBe('within');
    expect(pricePosition(400n, g)).toBe('within');
    expect(pricePosition(401n, g)).toBe('above');
  });
  it('suggests the typical price, then the top of the range, then nothing', () => {
    expect(nudgeTarget(100n, g)).toBe(300n);
    expect(nudgeTarget(300n, g)).toBe(400n);
    expect(nudgeTarget(400n, g)).toBeNull();
  });
  it('is due two hours after publishing, or halfway to expiry if sooner', () => {
    const pub = new Date('2026-12-15T10:00:00Z');
    expect(nudgeDueAt(pub, new Date('2026-12-17T10:00:00Z')).toISOString()).toBe('2026-12-15T12:00:00.000Z');
    expect(nudgeDueAt(pub, new Date('2026-12-15T11:00:00Z')).toISOString()).toBe('2026-12-15T10:30:00.000Z');
    expect(nudgeDueAt(pub, null).toISOString()).toBe('2026-12-15T12:00:00.000Z');
  });
  it('is not sent with too little time left', () => {
    const pub = new Date('2026-12-15T10:00:00Z');
    const exp = new Date('2026-12-15T11:00:00Z');
    expect(nudgeDue({ publishedAt: pub, expiresAt: exp }, new Date('2026-12-15T10:29:00Z'))).toBe(false);
    expect(nudgeDue({ publishedAt: pub, expiresAt: exp }, new Date('2026-12-15T10:30:00Z'))).toBe(true);
    expect(nudgeDue({ publishedAt: pub, expiresAt: exp }, new Date('2026-12-15T10:50:00Z'))).toBe(false);
    expect(nudgeDue({ publishedAt: null, expiresAt: exp }, new Date('2026-12-15T10:50:00Z'))).toBe(false);
  });
});
