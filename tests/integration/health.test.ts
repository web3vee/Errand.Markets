import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errands, paymentIntents, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { periodWindow } from '@/modules/insights/domain/health';
import { InsightsError, marketHealth } from '@/modules/insights/service';
import { ALL_MARKET_CODES, firstAreaSlug, marketConfig, otherMarketCode } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { db, makeUser, market } from './helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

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
async function post(code: string, customer: { id: string; marketId: string }) {
  const area = await areaOf(code);
  const { errandId } = await createErrand(db(), {
    customerId: customer.id, marketId: customer.marketId, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
  });
  return errandId;
}

/**
 * Move history into a past window no other test writes to. Errand events are append-only, so this
 * runs with triggers off for the one transaction (the test database role owns the schema).
 */
async function rewrite(fn: (q: (s: ReturnType<typeof sql>) => Promise<unknown>) => Promise<void>) {
  await db().transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await fn((s) => tx.execute(s));
  });
}
const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;

describe.each(ALL_MARKET_CODES)('marketplace health — %s', (code) => {
  it('measures matching, outcomes after payment, people, money and areas for one period and the one before', async () => {
    const tz = marketConfig(code).timezone;
    // A random past week, far from "now", so only this test's errands are in it.
    const now = new Date(Date.UTC(1975 + Math.floor(Math.random() * 40), Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 27), 12));
    const w = periodWindow(now, 7, tz);
    const F = w.from.getTime();

    const customer = await makeUser(code, 'Cora');
    const [a, b, c] = [await verifiedRunner(code), await verifiedRunner(code), await verifiedRunner(code)];
    const e5 = await post(code, customer); // the previous period
    const [e1, e2, e3, e4] = [await post(code, customer), await post(code, customer), await post(code, customer), await post(code, customer)];
    await acceptErrand(db(), a.id, e1, 250000n);
    await fund(customer.id, e1);
    await acceptErrand(db(), b.id, e2, 250000n);
    await fund(customer.id, e2);
    await acceptErrand(db(), c.id, e5, 250000n);

    await rewrite(async (q) => {
      const place = async (id: string, published: number, accepted: number | null, paid: number | null, status?: string) => {
        await q(sql`update errands set published_at = ${at(new Date(published))} ${status ? sql`, status = ${status}::errand_status` : sql``} where id = ${id}`);
        if (accepted !== null) await q(sql`update errand_events set at = ${at(new Date(accepted))} where errand_id = ${id} and event = 'runner_accepted'`);
        if (paid !== null) {
          await q(sql`update errand_events set at = ${at(new Date(paid))} where errand_id = ${id} and event = 'payment_confirmed'`);
          await q(sql`update payment_intents set succeeded_at = ${at(new Date(paid))} where errand_id = ${id} and status = 'succeeded'`);
        }
      };
      await place(e1, F + HOUR, F + HOUR + 10 * MIN, F + 2 * HOUR, 'confirmed');
      await place(e2, F + DAY, F + DAY + 30 * MIN, F + DAY + HOUR, 'refunded');
      await place(e3, F + 2 * DAY, null, null, 'expired');
      await place(e4, F + 2 * DAY + HOUR, null, null);
      await place(e5, w.prevFrom.getTime() + HOUR, w.prevFrom.getTime() + 2 * HOUR, null);
      await q(sql`insert into disputes (id, market_id, errand_id, raised_by, raised_role, from_status, reason_code)
        values (gen_random_uuid(), ${customer.marketId}, ${e2}, ${customer.id}, 'customer', 'in_progress', 'not_done')`);
      await q(sql`update runner_profiles set kyc_approved_at = ${at(new Date(F + 3 * HOUR))} where user_id = ${a.id}`);
      // e1 went to a saved Runner (17), who was tipped (20).
      await q(sql`update errand_events set data = data || '{"rehired": true}'::jsonb where errand_id = ${e1} and event = 'runner_accepted'`);
      await q(sql`insert into payment_intents (id, market_id, errand_id, customer_id, purpose, provider, amount_minor, currency, quote, status, succeeded_at)
        select gen_random_uuid(), market_id, errand_id, customer_id, 'tip', provider, 50000, currency, '{}'::jsonb, 'succeeded', succeeded_at
        from payment_intents where errand_id = ${e1} and purpose = 'escrow_funding' and status = 'succeeded'`);
    });

    const h = await marketHealth(db(), { marketId: customer.marketId, timezone: tz, scope: [customer.marketId], window: w });
    const cur = h.current;
    expect(cur).toMatchObject({
      posted: 4, filled: 2, expiredUnfilled: 1, paid: 2, completed: 1, paidThenCancelled: 1, disputed: 1,
      activeRunners: 2, newRunners: 1, customers: 1, returningCustomers: 1, safetyAlerts: 0, runnerWithdrawals: 0,
      accepts: 2, rehiredAccepts: 1, tips: 1, tipsMinor: 50000n,
    });
    expect(cur.medianAcceptMin).toBeCloseTo(20, 5);
    expect(cur.p90AcceptMin).toBeCloseTo(28, 5);
    const intents = await db().select({ amount: paymentIntents.amountMinor }).from(paymentIntents)
      .where(and(sql`${paymentIntents.errandId} in (${e1}, ${e2})`, eq(paymentIntents.status, 'succeeded')));
    expect(cur.paidIn).toBe(intents.reduce((s, i) => s + i.amount, 0n));
    expect(cur.paidIn > 0n).toBe(true);
    expect(cur.refunded).toBe(0n);
    expect(cur.paidOut).toBe(0n);

    expect(h.previous).toMatchObject({ posted: 1, filled: 1, expiredUnfilled: 0, paid: 0, activeRunners: 1, customers: 1, returningCustomers: 0, accepts: 1, rehiredAccepts: 0, tips: 0 });
    expect(h.previous.medianAcceptMin).toBeCloseTo(60, 5);

    // Days in the market's time zone, zero-filled.
    expect(h.daily).toHaveLength(7);
    expect(h.daily.map((d) => d.posted)).toEqual([1, 1, 2, 0, 0, 0, 0]);
    expect(h.daily.map((d) => d.filled)).toEqual([1, 1, 0, 0, 0, 0, 0]);

    const area = await areaOf(code);
    const row = h.areas.find((r) => r.areaId === area.id)!;
    expect(row).toMatchObject({ posted: 4, filled: 2, expiredUnfilled: 1 });
    expect(row.medianAcceptMin).toBeCloseTo(20, 5);
    expect(row.runners).toBeGreaterThanOrEqual(3);
    expect(h.areas[0]!.areaId).toBe(area.id); // busiest first
    expect(h.verifiedRunners).toBeGreaterThanOrEqual(3);
    const [e] = await db().select({ status: errands.status }).from(errands).where(eq(errands.id, e4));
    expect(e!.status).toBe('open');
  });

  it('refuses a market outside the admin’s scope', async () => {
    const other = await market(otherMarketCode(code));
    const m = await market(code);
    const w = periodWindow(new Date(), 7, marketConfig(code).timezone);
    await expect(marketHealth(db(), { marketId: m.id, timezone: 'UTC', scope: [other.id], window: w })).rejects.toBeInstanceOf(InsightsError);
    await expect(marketHealth(db(), { marketId: m.id, timezone: 'UTC', scope: [], window: w })).rejects.toBeInstanceOf(InsightsError);
  });
});
