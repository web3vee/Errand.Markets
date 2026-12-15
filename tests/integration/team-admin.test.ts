import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { businessAccounts, errandEvents } from '../../db/schema';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { cancelByCustomer, completeErrand, confirmErrand, fulfilmentMedia, startErrand } from '@/modules/errands/fulfilment';
import { budgetWarningsDue, closeBusiness, createBusiness, inviteMember, respondToInvite, setLimits, teamAdminsForErrand } from '@/modules/business/service';
import { budgetNearlyUsed } from '@/modules/business/domain/business';
import { storeImage } from '@/modules/media/service';
import { LocalObjectStore } from '@/providers/storage/local';
import { db, makeUser, market } from './helpers';
import { approvedRunner, payFor, wuse2 } from './errand-helpers';

// Business accounts follow-ups (docs/architecture/18): team admins acting on teammates' errands, budget warnings.
const store = new LocalObjectStore(`/tmp/claude-0/em-test-team-${process.pid}`);

async function team() {
  const ada = await makeUser('NG', 'Ada Admin');
  const pat = await makeUser('NG', 'Pat Poster');
  const val = await makeUser('NG', 'Val Viewer');
  const { businessId } = await createBusiness(db(), ada.id, ada.marketId, 'Kola Foods');
  for (const [who, role] of [[pat, 'poster'], [val, 'viewer']] as const) {
    const inv = await inviteMember(db(), ada.id, businessId, who.phone, role);
    await respondToInvite(db(), who.id, inv.inviteId, true);
  }
  return { ada, pat, val, businessId };
}
async function post(customerId: string, businessId: string, priceMinor = 10000n) {
  const m = await market('NG');
  return (await createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: 'Office parcel', description: 'Box', priceMinor, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true, businessAccountId: businessId,
    stops: [{ kind: 'dropoff', serviceAreaId: (await wuse2()).id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Reception', contactName: null, contactPhoneE164: null, instructions: null }],
  })).errandId;
}

describe('team admins act on teammates’ errands — NG', () => {
  it('an admin sees the proof and confirms a poster’s errand; a viewer or outsider can’t', async () => {
    const { ada, pat, val, businessId } = await team();
    const outsider = await makeUser('NG', 'Olu');
    const rita = await approvedRunner();
    const id = await post(pat.id, businessId);
    await acceptErrand(db(), rita.id, id, 10000n);
    await payFor(pat.id, id);
    await startErrand(db(), rita.id, id);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    const proof = (await storeImage(db(), store, { ownerId: rita.id, marketId: rita.marketId, marketCode: 'NG', kind: 'proof', bytes: new Uint8Array(png) })).id;
    await completeErrand(db(), rita.id, id, { proofMediaIds: [proof], receiptMediaIds: [], itemActualMinor: null });

    // The team's admins hear it's done; the photos are visible to the admin, not to a viewer.
    expect((await teamAdminsForErrand(db(), id))?.adminIds).toEqual([ada.id]);
    expect((await fulfilmentMedia(db(), ada.claims, id)).map((p) => p.id)).toEqual([proof]);
    expect(await fulfilmentMedia(db(), val.claims, id)).toEqual([]);

    await expect(confirmErrand(db(), val.id, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(confirmErrand(db(), outsider.id, id)).rejects.toMatchObject({ code: 'not_found' });
    const f = await confirmErrand(db(), ada.id, id);
    expect(f).toMatchObject({ customerId: pat.id, byTeamAdmin: true });
    const [ev] = await db().select().from(errandEvents).where(eq(errandEvents.errandId, id)).then((rows) => rows.filter((r) => r.event === 'confirmed'));
    expect(ev).toMatchObject({ actorId: ada.id, data: expect.objectContaining({ onBehalfOf: pat.id }) });
  });

  it('an admin cancels a poster’s errand; not once the team is closed', async () => {
    const { ada, pat, val, businessId } = await team();
    const id = await post(pat.id, businessId);
    await expect(cancelByCustomer(db(), val.id, id, null)).rejects.toMatchObject({ code: 'not_found' });
    expect(await cancelByCustomer(db(), ada.id, id, null)).toMatchObject({ customerId: pat.id, byTeamAdmin: true, wasAccepted: false });
    // The poster's own cancel is still theirs.
    const own = await post(pat.id, businessId);
    expect(await cancelByCustomer(db(), pat.id, own, null)).toMatchObject({ byTeamAdmin: false });

    const later = await post(pat.id, businessId);
    await closeBusiness(db(), ada.id, businessId);
    await expect(cancelByCustomer(db(), ada.id, later, null)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('budget nearly used — NG', () => {
  it('warns the admins once a month when errands reach 80% of the budget', async () => {
    expect(budgetNearlyUsed(10000n, 7999n)).toBe(false);
    expect(budgetNearlyUsed(10000n, 8000n)).toBe(true);
    expect(budgetNearlyUsed(null, 99999n)).toBe(false);

    const { ada, pat, businessId } = await team();
    await setLimits(db(), ada.id, businessId, { monthlyBudgetMinor: 100000n, errandCapMinor: null });
    const mine = async () => (await budgetWarningsDue(db())).filter((w) => w.businessId === businessId);
    await post(pat.id, businessId, 70000n);
    expect(await mine()).toEqual([]);
    await post(pat.id, businessId, 15000n);
    const [w] = await mine();
    expect(w).toMatchObject({ adminIds: [ada.id], spentMinor: 85000n, budgetMinor: 100000n, name: 'Kola Foods' });
    expect(await mine()).toEqual([]); // once a month
    const [b] = await db().select({ month: businessAccounts.budgetWarnedMonth }).from(businessAccounts).where(eq(businessAccounts.id, businessId));
    expect(b!.month).toBe(w!.month);
    // Next month starts afresh.
    const next = new Date(Date.now() + 32 * 86_400_000);
    expect((await budgetWarningsDue(db(), next)).filter((x) => x.businessId === businessId)).toEqual([]); // nothing spent yet next month
  });
});
