import { and, eq, inArray, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { savedPlaces, serviceAreas, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { isValidLatLng, pointInGeometry, type AreaGeometry } from '../errands/domain/geo';
import {
  cleanPlaceLabel, MAX_SAVED_PLACES, normalisePin, PLACE_LANDMARK_MAX, PLACE_LANDMARK_MIN, RECENT_PLACES, sameLabel, samePlace, type PinSource,
} from './domain/places';

/**
 * Saved places (docs/architecture/31): a customer's reusable stops. The list is read under RLS (own
 * rows only); writes go through these use cases, which check the area and pin the same way posting an
 * errand does. Saving never touches an errand: errands keep their own copy in `places`.
 */

export class PlaceError extends Error {
  constructor(public readonly code: 'too_many' | 'label' | 'label_taken' | 'landmark' | 'invalid_area' | 'pin_outside_area' | 'not_found') { super(code); }
}

export type SavedPlace = {
  id: string; label: string; serviceAreaId: string; lat: number | null; lng: number | null; pinSource: PinSource;
  landmark: string; contactName: string | null; contactPhoneE164: string | null; lastUsedAt: Date | null; createdAt: Date;
};

export type PlaceInput = {
  label: string; serviceAreaId: string; lat: number | null; lng: number | null; pinSource: PinSource;
  landmark: string; contactName: string | null; contactPhoneE164: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toPlace(r: typeof savedPlaces.$inferSelect): SavedPlace {
  return {
    id: r.id, label: r.label, serviceAreaId: r.serviceAreaId, lat: r.lat === null ? null : Number(r.lat), lng: r.lng === null ? null : Number(r.lng),
    pinSource: r.pinSource, landmark: r.landmark, contactName: r.contactName, contactPhoneE164: r.contactPhoneE164, lastUsedAt: r.lastUsedAt, createdAt: r.createdAt,
  };
}

/** The caller's saved places, most recently used first (never-used ones by when they were saved). */
export async function listSavedPlaces(db: Db, claims: JwtClaims): Promise<SavedPlace[]> {
  const rows = await asUser(db, claims, (tx) => tx.select().from(savedPlaces)
    .orderBy(sql`${savedPlaces.lastUsedAt} desc nulls last`, sql`${savedPlaces.createdAt} desc`));
  return rows.map(toPlace);
}

/** Check and tidy one place: label, landmark, area in the market, pin inside the area. */
async function prepare(tx: Tx, marketId: string, input: PlaceInput) {
  const label = cleanPlaceLabel(input.label);
  if (!label) throw new PlaceError('label');
  const landmark = input.landmark.trim();
  if (landmark.length < PLACE_LANDMARK_MIN || landmark.length > PLACE_LANDMARK_MAX) throw new PlaceError('landmark');
  if (!UUID.test(input.serviceAreaId)) throw new PlaceError('invalid_area');
  const [area] = await tx.select().from(serviceAreas)
    .where(and(eq(serviceAreas.id, input.serviceAreaId), eq(serviceAreas.marketId, marketId), eq(serviceAreas.active, true)));
  if (!area) throw new PlaceError('invalid_area');
  const pin = normalisePin(input);
  if (pin.lat !== null && pin.lng !== null) {
    const p = { lat: pin.lat, lng: pin.lng };
    if (!isValidLatLng(p) || !area.boundary || !pointInGeometry(p, area.boundary as AreaGeometry)) throw new PlaceError('pin_outside_area');
  }
  return {
    label, serviceAreaId: area.id, lat: pin.lat === null ? null : pin.lat.toFixed(6), lng: pin.lng === null ? null : pin.lng.toFixed(6), pinSource: pin.pinSource,
    landmark, contactName: input.contactName?.trim() || null, contactPhoneE164: input.contactPhoneE164 || null,
  };
}

/**
 * Save a place. With `id`, change that place (the caller's own). Without, add one; if the label is
 * already used, `onClash` decides: 'replace' updates that place ("save as Home" again), 'error' refuses.
 */
export async function savePlace(db: Db, args: { userId: string; id?: string | null; place: PlaceInput; onClash: 'replace' | 'error'; now?: Date }) {
  const now = args.now ?? new Date();
  return asSystem(db, 'places.savePlace (own saved places)', async (tx) => {
    const [u] = await tx.select({ marketId: users.marketId }).from(users).where(eq(users.id, args.userId));
    if (!u?.marketId) throw new PlaceError('not_found');
    const values = await prepare(tx, u.marketId, args.place);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'saved_places:' + args.userId}, 0))`);
    const mine = await tx.select().from(savedPlaces).where(eq(savedPlaces.userId, args.userId));
    const clash = mine.find((m) => sameLabel(m.label, values.label) && m.id !== args.id);
    if (args.id) {
      if (!mine.some((m) => m.id === args.id)) throw new PlaceError('not_found');
      if (clash) throw new PlaceError('label_taken');
      await tx.update(savedPlaces).set({ ...values, updatedAt: now }).where(and(eq(savedPlaces.id, args.id), eq(savedPlaces.userId, args.userId)));
      return { id: args.id, created: false };
    }
    if (clash) {
      if (args.onClash === 'error') throw new PlaceError('label_taken');
      await tx.update(savedPlaces).set({ ...values, updatedAt: now }).where(eq(savedPlaces.id, clash.id));
      return { id: clash.id, created: false };
    }
    if (mine.length >= MAX_SAVED_PLACES) throw new PlaceError('too_many');
    const id = uuidv7();
    await tx.insert(savedPlaces).values({ id, userId: args.userId, marketId: u.marketId, ...values, createdAt: now, updatedAt: now });
    return { id, created: true };
  });
}

/** How many new places these labels would add (labels already saved are replaced, not added). */
export async function placesToAdd(db: Db, claims: JwtClaims, labels: string[]) {
  const mine = await listSavedPlaces(db, claims);
  const fresh: string[] = [];
  for (const l of labels) {
    const c = cleanPlaceLabel(l);
    if (c && !mine.some((m) => sameLabel(m.label, c)) && !fresh.some((f) => sameLabel(f, c))) fresh.push(c);
  }
  return { count: mine.length, adding: fresh.length };
}

/** Remove one of the caller's saved places. Errands that used it keep their own copy. */
export async function deleteSavedPlace(db: Db, userId: string, id: string) {
  if (!UUID.test(id)) return;
  await asSystem(db, 'places.deleteSavedPlace (own saved places)', (tx) =>
    tx.delete(savedPlaces).where(and(eq(savedPlaces.id, id), eq(savedPlaces.userId, userId))));
}

/** Note that these places were used on an errand, so they come first next time. */
export async function markPlacesUsed(db: Db, userId: string, ids: string[], now = new Date()) {
  const ok = ids.filter((i) => UUID.test(i));
  if (!ok.length) return;
  await asSystem(db, 'places.markPlacesUsed (own saved places)', (tx) =>
    tx.update(savedPlaces).set({ lastUsedAt: now }).where(and(eq(savedPlaces.userId, userId), inArray(savedPlaces.id, ok))));
}

export type RecentPlace = Omit<PlaceInput, 'label'> & { usedAt: Date };

/**
 * Stops from the caller's own recent errands that aren't saved yet, newest first, one per area and
 * landmark. Only areas still in service are offered.
 */
export async function recentPlaces(db: Db, claims: JwtClaims, limit = RECENT_PLACES): Promise<RecentPlace[]> {
  const saved = await listSavedPlaces(db, claims);
  const rows = (await asSystem(db, 'places.recentPlaces (stops of the caller\'s own errands)', (tx) => tx.execute(sql`
    select p.service_area_id, p.lat::float as lat, p.lng::float as lng, p.pin_source, p.landmark, p.contact_name, p.contact_phone_e164, p.created_at
    from places p
    join errand_stops s on s.place_id = p.id
    join errands e on e.id = s.errand_id and e.customer_id = ${claims.sub}
    join service_areas a on a.id = p.service_area_id and a.active
    where p.owner_id = ${claims.sub}
    order by p.created_at desc
    limit 60`))) as unknown as { service_area_id: string; lat: number; lng: number; pin_source: PinSource; landmark: string; contact_name: string | null; contact_phone_e164: string | null; created_at: Date | string }[];
  const out: RecentPlace[] = [];
  for (const r of rows) {
    const candidate = { serviceAreaId: r.service_area_id, landmark: r.landmark };
    if (saved.some((s) => samePlace(s, candidate)) || out.some((o) => samePlace(o, candidate))) continue;
    out.push({ ...candidate, ...normalisePin({ lat: r.lat, lng: r.lng, pinSource: r.pin_source }), contactName: r.contact_name, contactPhoneE164: r.contact_phone_e164,
      usedAt: new Date(r.created_at) });
    if (out.length >= limit) break;
  }
  return out;
}
