import { and, eq, isNull } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errands, marketFeeSchedules } from '../../db/schema';
import { browseOpenErrands, createErrand, ErrandError, publishDraft } from '@/modules/errands/service';
import { balanceOf } from '@/modules/payments/ledger';
import { errandReceipt } from '@/modules/payments/receipts';
import { db, expectDbError, makeUser, market } from './helpers';
import { acceptedErrand, approvedRunner, finishErrand, payFor, wuse2 } from './errand-helpers';

// Priority errands (docs/architecture/26).
async function post(customerId: string, opts: { priority?: boolean; publish?: boolean; title?: string } = {}) {
  const m = await market('NG');
  return createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: opts.title ?? 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: opts.publish ?? true, priority: opts.priority,
    stops: [{ kind: 'dropoff', serviceAreaId: (await wuse2()).id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
}

describe('priority errands — NG', () => {
  it('the customer pays the priority fee on top, and all of it goes to the Runner', async () => {
    const customer = await makeUser('NG', 'Uche');
    const runner = await approvedRunner();
    const id = await acceptedErrand(customer.id, runner.id, { priority: true });
    const intent = await payFor(customer.id, id);
    expect(intent.amountMinor).toBe(12500n); // ₦100 price + ₦20 priority (20%) + ₦5 service fee (5% of the price)
    await finishErrand(runner.id, customer.id, id);
    const m = await market('NG');
    expect(await balanceOf(db(), { marketId: m.id, currency: 'NGN', purpose: 'runner_payable', owner: { type: 'user', id: runner.id } })).toBe(12000n);
    const receipt = await errandReceipt(db(), { viewerId: customer.id, errandId: id, staff: false });
    expect(receipt!.payments[0]!.lines).toEqual([
      { key: 'price', amountMinor: 10000n }, { key: 'priority', amountMinor: 2000n }, { key: 'service', amountMinor: 500n },
    ]);
  });

  it('Runners see urgent errands first, with the fee included in what they earn', async () => {
    const customer = await makeUser('NG', 'Ada');
    const runner = await approvedRunner('Bola');
    const standard = (await post(customer.id, { title: 'Standard parcel' })).errandId;
    const urgent = (await post(customer.id, { priority: true, title: 'Urgent parcel' })).errandId;
    const m = await market('NG');

    const all = await browseOpenErrands(db(), runner.id, { marketId: m.id, allAreas: true, limit: 50 });
    const iUrgent = all.findIndex((c) => c.id === urgent), iStandard = all.findIndex((c) => c.id === standard);
    expect(iUrgent).toBeGreaterThanOrEqual(0);
    expect(iUrgent).toBeLessThan(iStandard); // posted later, but listed first even before newer standard ones
    expect(all.slice(0, iUrgent).every((c) => c.priority || c.offeredToMe)).toBe(true);
    expect(all[iUrgent]).toMatchObject({ priority: true, priorityFeeMinor: 2000n });
    expect(all[iStandard]).toMatchObject({ priority: false, priorityFeeMinor: 0n });

    const only = await browseOpenErrands(db(), runner.id, { marketId: m.id, allAreas: true, limit: 50, priority: 'only' });
    expect(only.every((c) => c.priority)).toBe(true);
    expect(only.some((c) => c.id === urgent)).toBe(true);
    const rest = await browseOpenErrands(db(), runner.id, { marketId: m.id, allAreas: true, limit: 50, priority: 'exclude' });
    expect(rest.some((c) => c.id === urgent)).toBe(false);
    expect(rest.some((c) => c.id === standard)).toBe(true);
  });

  it("can't be posted, or a draft published, where the market doesn't offer priority", async () => {
    const customer = await makeUser('NG', 'Kemi');
    const m = await market('NG');
    const draft = (await post(customer.id, { priority: true, publish: false })).errandId;
    const current = and(eq(marketFeeSchedules.marketId, m.id), isNull(marketFeeSchedules.effectiveTo));
    const [before] = await db().select({ bps: marketFeeSchedules.priorityFeeBps }).from(marketFeeSchedules).where(current);
    await db().update(marketFeeSchedules).set({ priorityFeeBps: null }).where(current);
    try {
      await expect(post(customer.id, { priority: true })).rejects.toMatchObject({ code: 'priority_unavailable' });
      await expect(publishDraft(db(), customer.id, draft)).rejects.toBeInstanceOf(ErrandError);
      expect((await post(customer.id)).status).toBe('open'); // standard errands are unaffected
    } finally {
      await db().update(marketFeeSchedules).set({ priorityFeeBps: before!.bps }).where(current);
    }
  });

  it('the database only knows standard and priority', async () => {
    const customer = await makeUser('NG', 'Femi');
    const id = (await post(customer.id, { publish: false })).errandId;
    await expectDbError(db().update(errands).set({ priority: 'rush' }).where(eq(errands.id, id)), /errands_priority/);
    await expectDbError(db().update(marketFeeSchedules).set({ priorityFeeBps: 0 }).where(eq(marketFeeSchedules.marketId, (await market('NG')).id)), /priority_fee/);
  });
});
