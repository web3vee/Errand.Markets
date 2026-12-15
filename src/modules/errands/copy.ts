import { asc, eq } from 'drizzle-orm';
import { asUser, type Db, type JwtClaims } from '../../../db/client';
import { errandCategories, errandItems, errands, errandStops, places } from '../../../db/schema';

/**
 * "Post this again" (docs/architecture/19): what a finished errand of the caller's own looked like, to
 * fill in a new post form. Nothing is posted or scheduled here; the form goes through the usual checks.
 * Photos aren't copied (uploads belong to one errand).
 */
export const COPYABLE_STATUSES = ['confirmed', 'paid_out', 'cancelled', 'refunded', 'expired'] as const;
export const canCopy = (status: string) => (COPYABLE_STATUSES as readonly string[]).includes(status);

export type ErrandCopy = {
  categoryKey: string; title: string; description: string; priceMinor: bigint; requiresPurchase: boolean;
  items: { name: string; qty: number; estUnitPriceMinor: bigint }[];
  stops: { kind: 'pickup' | 'purchase' | 'collect' | 'dropoff'; serviceAreaId: string; lat: number; lng: number; pinSource: 'area_center' | 'device' | 'map';
    landmark: string; contactName: string | null; contactPhoneE164: string | null; instructions: string | null }[];
  businessAccountId: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function errandCopy(db: Db, claims: JwtClaims, errandId: string): Promise<ErrandCopy | null> {
  if (!UUID.test(errandId)) return null;
  return asUser(db, claims, async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId));
    if (!e || e.customerId !== claims.sub || !canCopy(e.status)) return null;
    const [c] = await tx.select({ key: errandCategories.key }).from(errandCategories).where(eq(errandCategories.id, e.categoryId));
    const items = e.requiresPurchase ? await tx.select().from(errandItems).where(eq(errandItems.errandId, e.id)) : [];
    const stops = await tx.select({ s: errandStops, p: places }).from(errandStops).innerJoin(places, eq(places.id, errandStops.placeId))
      .where(eq(errandStops.errandId, e.id)).orderBy(asc(errandStops.seq));
    return {
      categoryKey: c?.key ?? '', title: e.title, description: e.description, priceMinor: e.priceMinor, requiresPurchase: e.requiresPurchase,
      items: items.map((i) => ({ name: i.name, qty: i.qty, estUnitPriceMinor: i.estUnitPriceMinor })),
      stops: stops.map(({ s, p }) => ({ kind: s.kind as ErrandCopy['stops'][number]['kind'], serviceAreaId: p.serviceAreaId, lat: Number(p.lat), lng: Number(p.lng), pinSource: p.pinSource,
        landmark: p.landmark, contactName: p.contactName, contactPhoneE164: p.contactPhoneE164, instructions: s.instructions })),
      businessAccountId: e.businessAccountId,
    };
  });
}
