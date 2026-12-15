import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { asSystem } from '../../db/client';
import { runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { completeErrand, confirmErrand, startErrand } from '@/modules/errands/fulfilment';
import { applyPaymentSucceeded, attachCheckout, beginFunding } from '@/modules/payments/service';
import { storeImage } from '@/modules/media/service';
import { LocalObjectStore } from '@/providers/storage/local';
import { db, makeUser, market } from './helpers';

/** A whole NG errand from posting to confirmation, for tests that need finished errands. */
const store = new LocalObjectStore(`/tmp/claude-0/em-test-errands-${process.pid}`);

export async function wuse2() {
  const m = await market('NG');
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, 'wuse-2')));
  return a!;
}
export async function approvedRunner(name = 'Rita') {
  const u = await makeUser('NG', name);
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: 'Quick and careful.', vehicle: 'motorbike', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [(await wuse2()).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
export async function acceptedErrand(customerId: string, runnerId: string, opts: { priority?: boolean } = {}) {
  const m = await market('NG');
  const { errandId } = await createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'Box', priceMinor: 10000n, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true, ...(opts.priority ? { priority: true } : {}),
    stops: [{ kind: 'dropoff', serviceAreaId: (await wuse2()).id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  } as Parameters<typeof createErrand>[1]);
  await acceptErrand(db(), runnerId, errandId, 10000n);
  return errandId;
}
export async function payFor(customerId: string, errandId: string) {
  const { intent } = await beginFunding(db(), { customerId, errandId, provider: 'sandbox-pay' });
  await attachCheckout(db(), intent.id, { providerRef: `sandbox-${intent.id}`, checkoutUrl: `/pay/sandbox?i=${intent.id}` });
  await asSystem(db(), 'test pay', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `sandbox-${intent.id}`, amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
  return intent;
}
export async function finishErrand(runnerId: string, customerId: string, errandId: string) {
  const m = await market('NG');
  await startErrand(db(), runnerId, errandId);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  const proof = (await storeImage(db(), store, { ownerId: runnerId, marketId: m.id, marketCode: 'NG', kind: 'proof', bytes: new Uint8Array(png) })).id;
  await completeErrand(db(), runnerId, errandId, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });
  await confirmErrand(db(), customerId, errandId);
}
/** Posted, accepted, paid and confirmed. */
export async function confirmedErrand(customerId: string, runnerId: string) {
  const id = await acceptedErrand(customerId, runnerId);
  await payFor(customerId, id);
  await finishErrand(runnerId, customerId, id);
  return id;
}
