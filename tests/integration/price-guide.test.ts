import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandCategories, errandEvents, errands, priceGuideSettings, priceGuideStarts, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand, editPrice } from '@/modules/errands/service';
import { GUIDE_MIN_SAMPLES, nudgeTarget, pickGuide } from '@/modules/pricing/domain/guide';
import { GuideError, guideData, guideOverview, guideStats, priceNudgesDue, setGuidanceEnabled, setStartingPrice } from '@/modules/pricing/guide';
import { marketHealth } from '@/modules/insights/service';
import { periodWindow } from '@/modules/insights/domain/health';
import { ALL_MARKET_CODES, firstAreaSlug, marketConfig, otherMarketCode } from '../fixtures/markets';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

const MIN = 60_000;

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function verifiedRunner(code: string) {
  const u = await makeUser(code, 'Rita');
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await areaOf(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
/** A kind of errand of this test's own, so errands other test files post don't move its prices. */
async function ownCategory(marketId: string) {
  // Keys are lowercase letters and underscores (the market config schema checks every category it loads).
  const key = `guide_${Array.from(randomUUID().replace(/-/g, '').slice(0, 10), (ch) => String.fromCharCode(97 + (parseInt(ch, 16) % 26))).join('')}`;
  await db().insert(errandCategories).values({ marketId, key, nameKey: 'categories.delivery.name', descriptionKey: 'categories.delivery.description', purchaseAllowed: false, sort: 999 });
  return key;
}
async function post(code: string, customer: { id: string; marketId: string }, categoryKey: string, priceMinor: bigint, now = new Date()) {
  const area = await areaOf(code);
  return (await createErrand(db(), {
    customerId: customer.id, marketId: customer.marketId, categoryKey, title: 'Deliver a parcel', description: 'Small box', priceMinor,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: null, contactPhoneE164: null, instructions: null }],
  }, now)).errandId;
}
const row = async (id: string) => (await db().select().from(errands).where(eq(errands.id, id)))[0]!;

describe.each(ALL_MARKET_CODES)('price guidance — %s', (code) => {
  it('suggests a starting range, then one from taken errands; records what was shown; nudges once', async () => {
    const m = await market(code);
    const unit = 10n ** BigInt(m.currencyMinorUnit);
    const ops = await makeAdmin(code, ['ops']);
    const scope = [m.id];
    const customer = await makeUser(code, 'Cora');
    const cat = await ownCategory(m.id);

    // Nothing to go on: no guide, nothing recorded.
    const bare = await post(code, customer, cat, 500n * unit);
    expect(await row(bare)).toMatchObject({ guideSource: null, guideLowMinor: null, guideHighMinor: null });

    // Ops' starting range. Only for their own market, and it must be a range.
    await expect(setStartingPrice(db(), { adminId: ops.id, scope: [(await market(otherMarketCode(code))).id], marketId: m.id, categoryKey: cat, lowMinor: unit, highMinor: unit }))
      .rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(setStartingPrice(db(), { adminId: ops.id, scope, marketId: m.id, categoryKey: cat, lowMinor: 3000n * unit, highMinor: 2000n * unit }))
      .rejects.toBeInstanceOf(GuideError);
    await expect(setStartingPrice(db(), { adminId: ops.id, scope, marketId: m.id, categoryKey: 'no-such-kind', lowMinor: unit, highMinor: unit }))
      .rejects.toMatchObject({ code: 'invalid_category' });
    await setStartingPrice(db(), { adminId: ops.id, scope, marketId: m.id, categoryKey: cat, lowMinor: 1000n * unit, highMinor: 3000n * unit });

    const started = await post(code, customer, cat, 500n * unit);
    expect(await row(started)).toMatchObject({ guideSource: 'starting', guideLowMinor: 1000n * unit, guideHighMinor: 3000n * unit });
    const [published] = await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, started), eq(errandEvents.event, 'published')));
    expect(published!.data).toMatchObject({ guide: { low: (1000n * unit).toString(), high: (3000n * unit).toString(), source: 'starting' } });

    // Runners take enough errands like it: the range now comes from what they took.
    const runners = await Promise.all(Array.from({ length: Math.ceil(GUIDE_MIN_SAMPLES / 3) }, () => verifiedRunner(code)));
    for (let i = 0; i < GUIDE_MIN_SAMPLES; i++) {
      const price = (2000n + 100n * BigInt(i)) * unit; // 2,000 … 3,900
      const id = await post(code, customer, cat, price);
      await acceptErrand(db(), runners[Math.floor(i / 3)]!.id, id, price);
    }
    const stats = await guideStats(db(), m.id, new Date(), cat);
    const area = await areaOf(code);
    expect(stats.find((s) => s.areaId === null && s.band === null)).toMatchObject({ samples: GUIDE_MIN_SAMPLES, p25: 2400n * unit, p50: 2900n * unit, p75: 3400n * unit });
    expect(stats.find((s) => s.areaId === area.id && s.band === 'short')).toMatchObject({ samples: GUIDE_MIN_SAMPLES });
    const data = await guideData(db(), m.id);
    const g = pickGuide(data!.stats, data!.starting, { categoryKey: cat, areaId: area.id, band: 'short' }, m.currencyMinorUnit)!;
    expect(g).toMatchObject({ source: 'area', lowMinor: 2400n * unit, typicalMinor: 2900n * unit, highMinor: 3400n * unit });
    // The ops page shows the market-wide range for it.
    const overview = await guideOverview(db(), { scope, marketId: m.id, minorUnit: m.currencyMinorUnit });
    expect(overview.categories.find((c) => c.key === cat)).toMatchObject({ samples: GUIDE_MIN_SAMPLES, shown: { source: 'category' } });

    // A low-priced errand records the range shown, and nobody takes it.
    const t0 = new Date();
    const low = await post(code, customer, cat, 1500n * unit, t0);
    expect(await row(low)).toMatchObject({ guideSource: 'area', guideLowMinor: 2400n * unit, guideHighMinor: 3400n * unit });
    // The range is a record of what was shown: fixed once published.
    await expectDbError(db().update(errands).set({ guideLowMinor: unit }).where(eq(errands.id, low)), /fixed once it is published/);

    const due = async (at: Date) => (await priceNudgesDue(db(), at)).filter((n) => n.errandId === low);
    expect(await due(new Date(t0.getTime() + 60 * MIN))).toHaveLength(0); // too soon
    const [n] = await due(new Date(t0.getTime() + 125 * MIN));
    expect(n).toMatchObject({ customerId: customer.id, priceMinor: 1500n * unit, suggestMinor: nudgeTarget(1500n * unit, g)! });
    expect(n!.suggestMinor).toBe(2900n * unit);
    expect(await due(new Date(t0.getTime() + 130 * MIN))).toHaveLength(0); // once
    expect(await row(low)).toMatchObject({ priceNudgeMinor: 2900n * unit });
    await expectDbError(db().update(errands).set({ priceNudgeMinor: unit }).where(eq(errands.id, low)), /nudged once/);

    // The customer raises it with one tap; the event says why.
    await editPrice(db(), customer.id, low, 2900n * unit, (await row(low)).version, { via: 'price_nudge' });
    const [changed] = await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, low), eq(errandEvents.event, 'price_changed')));
    expect(changed!.data).toMatchObject({ from: (1500n * unit).toString(), to: (2900n * unit).toString(), via: 'price_nudge' });

    // An errand already at the top of the range isn't nudged.
    const t1 = new Date();
    const high = await post(code, customer, cat, 3400n * unit, t1);
    expect((await priceNudgesDue(db(), new Date(t1.getTime() + 125 * MIN))).filter((x) => x.errandId === high)).toHaveLength(0);

    // The health page counts guided errands and nudges.
    const h = await marketHealth(db(), { marketId: m.id, timezone: marketConfig(code).timezone, scope, window: periodWindow(new Date(Date.now() + 60 * MIN), 7, marketConfig(code).timezone) });
    expect(h.guidance.guided).toBeGreaterThanOrEqual(GUIDE_MIN_SAMPLES + 3);
    expect(h.guidance.nudged).toBeGreaterThanOrEqual(1);
    expect(h.guidance.raisedAfterNudge).toBeGreaterThanOrEqual(1);
    expect(h.guidance.inRangeFilled).toBeGreaterThanOrEqual(GUIDE_MIN_SAMPLES);

    // Clearing the starting range doesn't touch the data-based one.
    await setStartingPrice(db(), { adminId: ops.id, scope, marketId: m.id, categoryKey: cat, lowMinor: null, highMinor: null });
    expect((await guideData(db(), m.id))!.starting.find((s) => s.categoryKey === cat)).toBeUndefined();
  });

  it('turned off: no guide is shown or recorded, and nobody is nudged', async () => {
    const m = await market(code);
    const unit = 10n ** BigInt(m.currencyMinorUnit);
    const ops = await makeAdmin(code, ['ops']);
    const customer = await makeUser(code, 'Cora');
    const cat = await ownCategory(m.id);
    await setStartingPrice(db(), { adminId: ops.id, scope: [m.id], marketId: m.id, categoryKey: cat, lowMinor: 1000n * unit, highMinor: 3000n * unit });
    const t0 = new Date();
    const guided = await post(code, customer, cat, 500n * unit, t0);
    expect((await row(guided)).guideSource).toBe('starting');
    try {
      await setGuidanceEnabled(db(), { adminId: ops.id, scope: [m.id], marketId: m.id, enabled: false });
      expect(await guideData(db(), m.id)).toBeNull();
      expect((await row(await post(code, customer, cat, 500n * unit))).guideSource).toBeNull();
      expect((await priceNudgesDue(db(), new Date(t0.getTime() + 125 * MIN))).filter((x) => x.errandId === guided)).toHaveLength(0);
    } finally {
      await setGuidanceEnabled(db(), { adminId: ops.id, scope: [m.id], marketId: m.id, enabled: true });
    }
    expect(await guideData(db(), m.id)).not.toBeNull();
  });

  it('clients can neither read nor write starting prices or settings', async () => {
    const m = await market(code);
    const u = await makeUser(code, 'Cora');
    await expectDbError(asUser(db(), u.claims, (tx) => tx.select().from(priceGuideStarts)), /permission denied/);
    await expectDbError(asUser(db(), u.claims, (tx) => tx.insert(priceGuideSettings).values({ marketId: m.id, enabled: false, updatedBy: u.id })), /permission denied/);
    // A starting price must be for one of the market's own kinds of errand.
    const [other] = await db().select().from(errandCategories).where(eq(errandCategories.marketId, (await market(otherMarketCode(code))).id)).limit(1);
    await expectDbError(db().insert(priceGuideStarts).values({ marketId: m.id, categoryId: other!.id, lowMinor: 1n, highMinor: 2n, updatedBy: u.id }), /market's kinds of errand/);
  });
});
