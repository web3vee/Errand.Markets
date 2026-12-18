import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { savedPlaces, serviceAreas } from '../../db/schema';
import { createErrand } from '@/modules/errands/service';
import { deleteAccount } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import { MAX_SAVED_PLACES } from '@/modules/places/domain/places';
import { deleteSavedPlace, listSavedPlaces, markPlacesUsed, PlaceError, placesToAdd, recentPlaces, savePlace, type PlaceInput } from '@/modules/places/service';
import { firstAreaSlug } from '../fixtures/markets';
import { db, expectDbError, makeUser, market } from './helpers';

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function place(code: string, patch: Partial<PlaceInput> = {}): Promise<PlaceInput> {
  const a = await areaOf(code);
  return { label: 'Home', serviceAreaId: a.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate opposite the church', contactName: 'Ada', contactPhoneE164: null, ...patch };
}
async function rejects(p: Promise<unknown>, code: PlaceError['code']) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof PlaceError && e.code === code);
}

describe('saved places', () => {
  it('saves, lists (own only), edits and removes a place', async () => {
    const u = await makeUser('NG', 'Saver');
    const other = await makeUser('NG', 'Someone else');
    const a = await areaOf('NG');
    const pin = { lat: Number(a.centerLat), lng: Number(a.centerLng), pinSource: 'device' as const };
    const { id, created } = await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { label: '  Home ', ...pin }) });
    expect(created).toBe(true);
    const [p] = await listSavedPlaces(db(), u.claims);
    expect(p).toMatchObject({ id, label: 'Home', serviceAreaId: a.id, pinSource: 'device', landmark: 'Blue gate opposite the church', contactName: 'Ada' });
    expect(p!.lat).toBeCloseTo(pin.lat, 5);
    // Private: RLS hides it from anyone else, and the use cases ignore other people's ids.
    expect(await listSavedPlaces(db(), other.claims)).toEqual([]);
    expect(await asUser(db(), other.claims, (tx) => tx.select().from(savedPlaces).where(eq(savedPlaces.id, id)))).toEqual([]);
    await rejects(savePlace(db(), { userId: other.id, id, onClash: 'error', place: await place('NG', { label: 'Mine now' }) }), 'not_found');
    await deleteSavedPlace(db(), other.id, id);
    expect(await listSavedPlaces(db(), u.claims)).toHaveLength(1);

    await savePlace(db(), { userId: u.id, id, onClash: 'error', place: await place('NG', { label: 'Home', landmark: 'Green gate, flat 3' }) });
    expect((await listSavedPlaces(db(), u.claims))[0]).toMatchObject({ id, landmark: 'Green gate, flat 3', lat: null, pinSource: 'area_center' });
    await deleteSavedPlace(db(), u.id, id);
    expect(await listSavedPlaces(db(), u.claims)).toEqual([]);
  });

  it('a label already in use is replaced from the post form, refused elsewhere', async () => {
    const u = await makeUser('VC', 'Labels');
    const first = await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('VC', { label: 'Office' }) });
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('VC', { label: 'office' }) }), 'label_taken');
    const again = await savePlace(db(), { userId: u.id, onClash: 'replace', place: await place('VC', { label: 'OFFICE', landmark: 'Second floor, red door' }) });
    expect(again).toEqual({ id: first.id, created: false });
    const second = await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('VC', { label: 'Gym' }) });
    await rejects(savePlace(db(), { userId: u.id, id: second.id, onClash: 'error', place: await place('VC', { label: 'Office' }) }), 'label_taken');
    expect((await listSavedPlaces(db(), u.claims)).map((p) => p.landmark).sort()).toEqual(['Blue gate opposite the church', 'Second floor, red door']);
  });

  it('checks the label, landmark, area and pin', async () => {
    const u = await makeUser('NG', 'Checks');
    const vc = await areaOf('VC');
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { label: '   ' }) }), 'label');
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { landmark: 'ab' }) }), 'landmark');
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { serviceAreaId: vc.id }) }), 'invalid_area');
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { lat: Number(vc.centerLat), lng: Number(vc.centerLng), pinSource: 'device' }) }), 'pin_outside_area');
  });

  it(`stops at ${MAX_SAVED_PLACES} places, in the service and in the database`, async () => {
    const u = await makeUser('NG', 'Collector');
    for (let i = 0; i < MAX_SAVED_PLACES; i++) await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { label: `Place ${i}` }) });
    await rejects(savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG', { label: 'One more' }) }), 'too_many');
    // Replacing an existing label still works at the limit.
    expect((await savePlace(db(), { userId: u.id, onClash: 'replace', place: await place('NG', { label: 'Place 0', landmark: 'New directions here' }) })).created).toBe(false);
    expect(await placesToAdd(db(), u.claims, ['place 1', 'Brand new', 'brand  new'])).toEqual({ count: MAX_SAVED_PLACES, adding: 1 });
    const a = await areaOf('NG');
    await expectDbError(db().insert(savedPlaces).values({ id: crypto.randomUUID(), userId: u.id, marketId: u.marketId, label: 'Sneaky', serviceAreaId: a.id, pinSource: 'area_center', landmark: 'Somewhere far' }), /too many saved places/);
  });

  it('the database keeps places in their owner’s market and well-formed', async () => {
    const u = await makeUser('NG', 'Integrity');
    const ng = await areaOf('NG');
    const vc = await areaOf('VC');
    const vcMarket = await market('VC');
    const row = { userId: u.id, marketId: u.marketId, label: 'Home', serviceAreaId: ng.id, pinSource: 'area_center' as const, landmark: 'Blue gate' };
    await expectDbError(db().insert(savedPlaces).values({ ...row, id: crypto.randomUUID(), marketId: vcMarket.id, serviceAreaId: vc.id }), /owner's market/);
    await expectDbError(db().insert(savedPlaces).values({ ...row, id: crypto.randomUUID(), serviceAreaId: vc.id }), /area must be in its market/);
    await expectDbError(db().insert(savedPlaces).values({ ...row, id: crypto.randomUUID(), lat: '9.0', pinSource: 'device' }), /saved_places_pin_shape/);
    await expectDbError(db().insert(savedPlaces).values({ ...row, id: crypto.randomUUID(), label: ' Home' }), /saved_places_label_length/);
    await expectDbError(db().insert(savedPlaces).values({ ...row, id: crypto.randomUUID(), contactPhoneE164: '0803' }), /saved_places_contact_phone/);
    const id = crypto.randomUUID();
    await db().insert(savedPlaces).values({ ...row, id });
    const other = await makeUser('NG', 'Thief');
    await expectDbError(db().update(savedPlaces).set({ userId: other.id }).where(eq(savedPlaces.id, id)), /cannot move/);
    // Clients can read their own places but never write them.
    await expect(asUser(db(), u.claims, (tx) => tx.update(savedPlaces).set({ label: 'Hacked' }).where(eq(savedPlaces.id, id)))).rejects.toThrow();
  });

  it('offers recent errand stops not saved yet, and puts recently used places first', async () => {
    const u = await makeUser('NG', 'Regular');
    const a = await areaOf('NG');
    const stop = (landmark: string) => ({ kind: 'dropoff' as const, serviceAreaId: a.id, lat: null, lng: null, pinSource: 'area_center' as const, landmark, contactName: 'Ada', contactPhoneE164: null, instructions: null });
    for (const landmark of ['Yellow house by the market', 'Yellow house  by the market', 'School gate, Wuse']) {
      await createErrand(db(), { customerId: u.id, marketId: u.marketId, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
        requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: false, offerFirstTo: null, stops: [stop(landmark)] });
    }
    const recent = await recentPlaces(db(), u.claims);
    expect(recent.map((r) => r.landmark)).toEqual(['School gate, Wuse', 'Yellow house  by the market']);
    expect(recent[0]).toMatchObject({ serviceAreaId: a.id, lat: null, pinSource: 'area_center', contactName: 'Ada' });
    // Someone else never sees them.
    expect(await recentPlaces(db(), (await makeUser('NG', 'Stranger')).claims)).toEqual([]);

    const school = await savePlace(db(), { userId: u.id, onClash: 'error', place: { ...recent[0]!, label: 'School' } });
    expect((await recentPlaces(db(), u.claims)).map((r) => r.landmark)).toEqual(['Yellow house  by the market']);
    const home = await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('NG') });
    expect((await listSavedPlaces(db(), u.claims)).map((p) => p.id)).toEqual([home.id, school.id]);
    await markPlacesUsed(db(), u.id, [school.id]);
    expect((await listSavedPlaces(db(), u.claims)).map((p) => p.id)).toEqual([school.id, home.id]);
  });

  it('are in the data export and deleted with the account', async () => {
    const u = await makeUser('VC', 'Leaver');
    await savePlace(db(), { userId: u.id, onClash: 'error', place: await place('VC', { label: 'Home', contactPhoneE164: '+17845551234' }) });
    const data = await exportAccountData(db(), u.id) as unknown as { savedPlaces: { label: string; area: string; landmark: string; contact_phone_e164: string }[] };
    expect(data.savedPlaces).toHaveLength(1);
    expect(data.savedPlaces[0]).toMatchObject({ label: 'Home', area: firstAreaSlug('VC'), landmark: 'Blue gate opposite the church', contact_phone_e164: '+17845551234' });
    expect(await deleteAccount(db(), u.id)).toEqual({ ok: true });
    const [{ n }] = (await db().execute(sql`select count(*)::int as n from saved_places where user_id = ${u.id}`)) as unknown as [{ n: number }];
    expect(n).toBe(0);
  });
});
