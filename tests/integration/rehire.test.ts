import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandEvents, errands, favouriteRunners, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, browseOpenErrands, createErrand, ErrandError } from '@/modules/errands/service';
import { completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { storeImage } from '@/modules/media/service';
import { REHIRE_FIRST_MINUTES } from '@/modules/rehire/domain/rehire';
import { isSaved, lapsedOffers, listSavedRunners, openToEveryone, passOnOffer, RehireError, saveRunner, unsaveRunner } from '@/modules/rehire/service';
import { LocalObjectStore } from '@/providers/storage/local';
import { ALL_MARKET_CODES, firstAreaSlug } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { db, expectDbError, makeUser, market } from './helpers';

const MIN = 60_000;
const dir = `/tmp/claude-0/em-test-rehire-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function verifiedRunner(code: string, name: string) {
  const u = await makeUser(code, name);
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await areaOf(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
async function post(code: string, customer: { id: string; marketId: string }, offerFirstTo: string | null = null) {
  const area = await areaOf(code);
  return (await createErrand(db(), {
    customerId: customer.id, marketId: customer.marketId, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true, offerFirstTo,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
  })).errandId;
}
async function proof(ownerId: string, code: string) {
  const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#4a7' } }).png().toBuffer();
  return (await storeImage(db(), store, { ownerId, marketId: (await market(code)).id, marketCode: code, kind: 'proof', bytes: new Uint8Array(png) })).id;
}
const sees = async (runnerId: string, marketId: string, errandId: string) =>
  (await browseOpenErrands(db(), runnerId, { marketId, allAreas: false, limit: 50 })).find((c) => c.id === errandId);
const rejects = async (p: Promise<unknown>, cls: typeof ErrandError | typeof RehireError, code: string) => {
  await expect(p).rejects.toBeInstanceOf(cls);
  await expect(p).rejects.toMatchObject({ code });
};

describe.each(ALL_MARKET_CODES)('rehire — %s', (code) => {
  it('save a Runner after a finished errand, offer them the next one first, then it opens to everyone', async () => {
    const customer = await makeUser(code, 'Cora');
    const rita = await verifiedRunner(code, 'Rita');
    const sam = await verifiedRunner(code, 'Sam');

    // A first errand with Rita. She can't be saved until it's done.
    const first = await post(code, customer);
    await acceptErrand(db(), rita.id, first, 250000n);
    await fund(customer.id, first);
    await startErrand(db(), rita.id, first);
    await completeErrand(db(), rita.id, first, { proofMediaIds: [await proof(rita.id, code)], receiptMediaIds: [], itemActualMinor: null });
    await rejects(saveRunner(db(), customer.id, first), RehireError, 'not_allowed');
    await rejects(saveRunner(db(), sam.id, first), RehireError, 'not_found'); // not their errand
    await confirmErrand(db(), customer.id, first);
    expect(await saveRunner(db(), customer.id, first)).toEqual({ runnerId: rita.id });
    expect(await saveRunner(db(), customer.id, first)).toEqual({ runnerId: rita.id }); // idempotent
    expect(await isSaved(db(), customer.claims, rita.id)).toBe(true);
    const list = await listSavedRunners(db(), customer.claims);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ runnerId: rita.id, name: 'Rita', together: 1, available: true });

    // The list is private: Rita and Sam see nothing of it.
    for (const other of [rita, sam]) {
      expect(await asUser(db(), other.claims, (tx) => tx.select().from(favouriteRunners).where(eq(favouriteRunners.customerId, customer.id)))).toHaveLength(0);
    }
    // Only Runners who finished an errand for you; clients can't write at all.
    await expectDbError(db().insert(favouriteRunners).values({ customerId: customer.id, runnerId: sam.id, marketId: customer.marketId }), /completed an errand for you/);
    await expectDbError(asUser(db(), customer.claims, (tx) => tx.insert(favouriteRunners).values({ customerId: customer.id, runnerId: rita.id, marketId: customer.marketId })), /permission denied/);

    // Offer only to saved Runners.
    await rejects(post(code, customer, sam.id), ErrandError, 'saved_runner_unavailable');

    // Held for Rita: only she sees it and can take it.
    const before = Date.now();
    const held = await post(code, customer, rita.id);
    const [e] = await db().select().from(errands).where(eq(errands.id, held));
    expect(e!.reservedFor).toBe(rita.id);
    expect(e!.reservedUntil!.getTime()).toBeGreaterThanOrEqual(before + REHIRE_FIRST_MINUTES * MIN - 1000);
    expect(e!.reservedUntil!.getTime()).toBeLessThanOrEqual(Date.now() + REHIRE_FIRST_MINUTES * MIN);
    // It comes first on her list, however many other errands are open (a page holds 20).
    const crowd = await makeUser(code, 'Busy');
    for (let i = 0; i < 21; i++) await post(code, crowd);
    expect((await browseOpenErrands(db(), rita.id, { marketId: customer.marketId, allAreas: false }))[0]).toMatchObject({ id: held, offeredToMe: true });
    expect(await sees(sam.id, customer.marketId, held)).toBeUndefined();
    expect(await sees(rita.id, customer.marketId, held)).toMatchObject({ offeredToMe: true });
    await rejects(acceptErrand(db(), sam.id, held, 250000n), ErrandError, 'reserved');
    await expectDbError(db().update(errands).set({ reservedFor: sam.id }).where(eq(errands.id, held)), /cannot change/);

    // Rita passes: it opens to everyone, and Sam can take it.
    await rejects(passOnOffer(db(), sam.id, held), RehireError, 'not_found');
    expect(await passOnOffer(db(), rita.id, held)).toMatchObject({ errandId: held, runnerId: rita.id, customerId: customer.id });
    await rejects(passOnOffer(db(), rita.id, held), RehireError, 'not_held');
    expect(await sees(sam.id, customer.marketId, held)).toMatchObject({ offeredToMe: false });
    await acceptErrand(db(), sam.id, held, 250000n);
  });

  it('a hold lapses in the sweep, the customer can open it early, and the saved Runner can accept while held', async () => {
    const customer = await makeUser(code, 'Cora');
    const rita = await verifiedRunner(code, 'Rita');
    const sam = await verifiedRunner(code, 'Sam');
    const first = await post(code, customer);
    await acceptErrand(db(), rita.id, first, 250000n);
    await fund(customer.id, first);
    await startErrand(db(), rita.id, first);
    await completeErrand(db(), rita.id, first, { proofMediaIds: [await proof(rita.id, code)], receiptMediaIds: [], itemActualMinor: null });
    await confirmErrand(db(), customer.id, first);
    await saveRunner(db(), customer.id, first);

    // Lapses: the sweep ends the hold once its time is up.
    const lapsing = await post(code, customer, rita.id);
    expect((await lapsedOffers(db(), new Date())).some((h) => h.errandId === lapsing)).toBe(false);
    const due = await lapsedOffers(db(), new Date(Date.now() + (REHIRE_FIRST_MINUTES + 1) * MIN));
    expect(due.find((h) => h.errandId === lapsing)).toMatchObject({ runnerId: rita.id, customerId: customer.id });
    expect(await sees(sam.id, customer.marketId, lapsing)).toBeDefined();
    const evs = await db().select({ ev: errandEvents.event }).from(errandEvents).where(eq(errandEvents.errandId, lapsing)).orderBy(errandEvents.id);
    expect(evs.map((x) => x.ev)).toEqual(['created', 'published', 'offer_lapsed']);

    // The customer stops waiting.
    const early = await post(code, customer, rita.id);
    await rejects(openToEveryone(db(), sam.id, early), RehireError, 'not_found');
    await openToEveryone(db(), customer.id, early);
    await rejects(openToEveryone(db(), customer.id, early), RehireError, 'not_held');
    expect(await sees(sam.id, customer.marketId, early)).toBeDefined();

    // Rita takes one while it's held.
    const taken = await post(code, customer, rita.id);
    await acceptErrand(db(), rita.id, taken, 250000n);
    const [t] = await db().select().from(errands).where(eq(errands.id, taken));
    expect(t!.reservationEndedAt).not.toBeNull();
    const [ev] = await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, taken), eq(errandEvents.event, 'runner_accepted')));
    expect(ev!.data).toMatchObject({ rehired: true });

    // Removed: no longer offered first.
    await unsaveRunner(db(), customer.id, rita.id);
    expect(await listSavedRunners(db(), customer.claims)).toEqual([]);
    await rejects(post(code, customer, rita.id), ErrandError, 'saved_runner_unavailable');
    const [{ n }] = (await db().execute(sql`select count(*)::int as n from favourite_runners where customer_id = ${customer.id}`)) as unknown as [{ n: number }];
    expect(n).toBe(0);
  });
});
