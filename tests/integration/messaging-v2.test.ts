import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { conversations, media, runnerProfiles, serviceAreas, supportMessages, supportThreads } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { createErrand } from '@/modules/errands/service';
import { MediaError, resolveMediaForViewer, storeAudio } from '@/modules/media/service';
import { contactGuardFor, getThread, sendMessage, startQuestionThread } from '@/modules/messaging/service';
import { acceptErrand } from '@/modules/errands/service';
import { fund } from './pay-helpers';
import {
  assignSupportThread, getSupportThread, listMySupportThreads, listSupportQueue, openSupportThread, sendSupportMessage, setSupportStatus,
  supportStaffFor, SupportError, unreadSupportCount,
} from '@/modules/messaging/support';
import { LocalObjectStore } from '@/providers/storage/local';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

const dir = join(tmpdir(), `errand-audio-${randomUUID()}`);
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });

const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(200).fill(7)]);

async function verifiedRunner(code: 'NG' | 'VC') {
  const u = await makeUser(code, 'Runner');
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return { ...u, areaId: a!.id };
}
async function errandFor(code: 'NG' | 'VC', customerId: string, areaId: string) {
  const m = await market(code);
  return createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: areaId, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
  });
}

describe('typing indicator', () => {
  it('a heartbeat shows "typing" to the other participant until it expires or a message is sent', async () => {
    const c = await makeUser('VC', 'Cust');
    const r = await verifiedRunner('VC');
    const { errandId } = await errandFor('VC', c.id, r.areaId);
    const conv = await startQuestionThread(db(), r.id, errandId);
    expect((await getThread(db(), c.claims, conv))?.otherTyping).toBe(false);
    await getThread(db(), r.claims, conv, { typing: true });
    expect((await getThread(db(), c.claims, conv))?.otherTyping).toBe(true);
    expect((await getThread(db(), r.claims, conv))?.otherTyping).toBe(false); // never your own
    // Stale heartbeat
    await db().execute(sql`update conversation_reads set typing_at = now() - interval '30 seconds' where conversation_id = ${conv} and user_id = ${r.id}`);
    expect((await getThread(db(), c.claims, conv))?.otherTyping).toBe(false);
    // Sending clears it
    await getThread(db(), r.claims, conv, { typing: true });
    await sendMessage(db(), r.id, conv, 'hi');
    expect((await getThread(db(), c.claims, conv))?.otherTyping).toBe(false);
  });
});

describe('voice notes', () => {
  it('stores sniffed audio, attaches to a chat message, and only participants can fetch it', async () => {
    const c = await makeUser('NG', 'Cust');
    const r = await verifiedRunner('NG');
    const stranger = await makeUser('NG');
    const m = await market('NG');
    const { errandId } = await errandFor('NG', c.id, r.areaId);
    const conv = await startQuestionThread(db(), r.id, errandId);

    await expect(storeAudio(db(), store, { ownerId: r.id, marketId: m.id, marketCode: 'NG', bytes: new TextEncoder().encode('<svg onload=alert(1)>'.padEnd(64)), durationMs: 2000 }))
      .rejects.toBeInstanceOf(MediaError);
    await expect(storeAudio(db(), store, { ownerId: r.id, marketId: m.id, marketCode: 'NG', bytes: WEBM, durationMs: 50 })).rejects.toMatchObject({ code: 'unsupported' });

    const a = await storeAudio(db(), store, { ownerId: r.id, marketId: m.id, marketCode: 'NG', bytes: WEBM, durationMs: 4200 });
    expect((await store.get((await db().select().from(media).where(eq(media.id, a.id)))[0]!.storageKey))?.contentType).toBe('audio/webm');
    const sent = await sendMessage(db(), r.id, conv, '', a.id);
    expect(sent.message).toMatchObject({ mediaKind: 'audio', durationMs: 4200 });
    const th = await getThread(db(), c.claims, conv);
    expect(th?.messages.at(-1)).toMatchObject({ mediaId: a.id, mediaKind: 'audio', durationMs: 4200 });

    expect(await resolveMediaForViewer(db(), c.claims, a.id)).not.toBeNull();
    expect(await resolveMediaForViewer(db(), stranger.claims, a.id)).toBeNull();
    // Can't be reused in another thread
    await expect(sendMessage(db(), r.id, conv, '', a.id)).rejects.toMatchObject({ code: 'not_allowed' });
    // DB guard: audio needs a duration
    await expectDbError(db().update(media).set({ durationMs: null }).where(eq(media.id, a.id)), /media_audio_duration/);
  });
});

describe('support chat', () => {
  it('user ↔ market support staff: open, reply, claim, receipts, typing, resolve/reopen, privacy', async () => {
    const u = await makeUser('NG', 'Uche');
    const other = await makeUser('NG', 'Other');
    const ngStaff = await makeAdmin('NG', ['support']);
    const vcStaff = await makeAdmin('VC', ['support']);
    const opsOnly = await makeAdmin('NG', ['ops']);
    const r = await verifiedRunner('NG');
    const ng = await market('NG');
    const { errandId } = await errandFor('NG', u.id, r.areaId);
    const { errandId: othersErrand } = await errandFor('NG', other.id, r.areaId);

    await expect(openSupportThread(db(), { id: u.id, marketId: ng.id }, { topic: 'payment', errandId: othersErrand, body: 'hi', mediaId: null }))
      .rejects.toMatchObject({ code: 'bad_errand' });
    await expect(openSupportThread(db(), { id: u.id, marketId: ng.id }, { topic: 'payment', errandId, body: '  ', mediaId: null }))
      .rejects.toMatchObject({ code: 'empty' });
    const { threadId } = await openSupportThread(db(), { id: u.id, marketId: ng.id }, { topic: 'payment', errandId, body: 'I was charged twice', mediaId: null });

    // Who is alerted: NG support staff only
    const staffIds = await supportStaffFor(db(), ng.id);
    expect(staffIds).toContain(ngStaff.id);
    expect(staffIds).not.toContain(vcStaff.id);
    expect(staffIds).not.toContain(opsOnly.id);

    // RLS: user, in-market support staff only
    expect(await getSupportThread(db(), other.claims, threadId, 'user')).toBeNull();
    expect(await getSupportThread(db(), vcStaff.claims, threadId, 'staff')).toBeNull();
    expect(await getSupportThread(db(), opsOnly.claims, threadId, 'staff')).toBeNull();
    const ngScope = [ng.id];
    const queue = await listSupportQueue(db(), ngStaff.claims, { status: 'open', marketIds: ngScope });
    expect(queue.find((q) => q.id === threadId)).toMatchObject({ unread: true, last: { fromStaff: false, body: 'I was charged twice' } });
    expect((await listSupportQueue(db(), vcStaff.claims, { status: 'all', marketIds: 'all' })).some((q) => q.id === threadId)).toBe(false);

    // Writes: wrong user / out-of-scope staff are refused
    await expect(sendSupportMessage(db(), other.id, threadId, 'me too', null, null)).rejects.toBeInstanceOf(SupportError);
    await expect(sendSupportMessage(db(), vcStaff.id, threadId, 'hello', null, [(await market('VC')).id])).rejects.toMatchObject({ code: 'not_found' });

    // Staff open it (receipt for the user), type, then reply (claims it)
    expect((await getSupportThread(db(), u.claims, threadId, 'user'))?.otherReadAt).toBeNull();
    await getSupportThread(db(), ngStaff.claims, threadId, 'staff', { typing: true });
    const userView = await getSupportThread(db(), u.claims, threadId, 'user');
    expect(userView?.otherReadAt).not.toBeNull();
    expect(userView?.otherTyping).toBe(true);
    const reply = await sendSupportMessage(db(), ngStaff.id, threadId, 'Refund on its way', null, ngScope);
    expect(reply.thread.assignedTo).toBe(ngStaff.id);
    expect(reply.message.fromStaff).toBe(true);
    expect(await unreadSupportCount(db(), u.claims)).toBe(1);
    expect((await getSupportThread(db(), u.claims, threadId, 'user'))?.messages.map((m) => [m.fromStaff, m.body]))
      .toEqual([[false, 'I was charged twice'], [true, 'Refund on its way']]);
    expect(await unreadSupportCount(db(), u.claims)).toBe(0);

    // Resolve, then the user writing again reopens it
    await setSupportStatus(db(), ngStaff.id, ngScope, threadId, 'resolved');
    expect((await listMySupportThreads(db(), u.claims))[0]?.status).toBe('resolved');
    const again = await sendSupportMessage(db(), u.id, threadId, 'Still not received', null, null);
    expect(again.thread.reopened).toBe(true);
    expect((await db().select().from(supportThreads).where(eq(supportThreads.id, threadId)))[0]?.status).toBe('open');
    await assignSupportThread(db(), ngScope, threadId, null);
    await expect(assignSupportThread(db(), [(await market('VC')).id], threadId, vcStaff.id)).rejects.toMatchObject({ code: 'not_found' });

    // Voice note in support: visible to the user and staff, not others
    const a = await storeAudio(db(), store, { ownerId: u.id, marketId: ng.id, marketCode: 'NG', bytes: WEBM, durationMs: 3000 });
    await sendSupportMessage(db(), u.id, threadId, '', a.id, null);
    expect(await resolveMediaForViewer(db(), ngStaff.claims, a.id)).not.toBeNull();
    expect(await resolveMediaForViewer(db(), other.claims, a.id)).toBeNull();

    // Append-only, and clients can't write
    await expectDbError(db().update(supportMessages).set({ body: 'x' }).where(eq(supportMessages.threadId, threadId)), /append-only|not allowed|forbid/i);
    await expectDbError(asUser(db(), u.claims, (tx) => tx.update(supportThreads).set({ status: 'resolved' }).where(eq(supportThreads.id, threadId))), /permission denied/);
  });
});

describe('contact details before payment (Q10)', () => {
  it('refused until the errand is paid for; then allowed for the chosen Runner only', async () => {
    const c = await makeUser('NG', 'Cust');
    const asker = await verifiedRunner('NG');
    const taker = await verifiedRunner('NG');
    const stranger = await makeUser('NG');
    const { errandId } = await errandFor('NG', c.id, asker.areaId);
    const askerConv = await startQuestionThread(db(), asker.id, errandId);

    await expect(sendMessage(db(), asker.id, askerConv, 'call me 0803 123 4567')).rejects.toMatchObject({ code: 'contact_details', kinds: ['phone'] });
    await expect(sendMessage(db(), c.id, askerConv, 'email ada at gmail dot com')).rejects.toMatchObject({ code: 'contact_details', kinds: ['email'] });
    await sendMessage(db(), c.id, askerConv, 'It costs ₦2,500,000 and weighs 2 kg'); // not flagged
    expect((await contactGuardFor(db(), askerConv, c.id))?.on).toBe(true);
    // Outsiders learn nothing (same error as any unknown thread)
    await expect(sendMessage(db(), stranger.id, askerConv, '08031234567')).rejects.toMatchObject({ code: 'not_found' });
    expect(await contactGuardFor(db(), askerConv, stranger.id)).toBeNull();

    // Accepted but not yet paid: still refused
    await acceptErrand(db(), taker.id, errandId, 250000n);
    const [tc] = await db().select({ id: conversations.id }).from(conversations).where(and(eq(conversations.errandId, errandId), eq(conversations.runnerId, taker.id)));
    const takerConv = tc!.id;
    await expect(sendMessage(db(), taker.id, takerConv, '08031234567')).rejects.toMatchObject({ code: 'contact_details' });

    // Paid: the chosen Runner and the customer can share numbers
    await fund(c.id, errandId);
    expect((await contactGuardFor(db(), takerConv, c.id))?.on).toBe(false);
    await sendMessage(db(), taker.id, takerConv, 'Arriving soon, my number is 0803 123 4567');
    expect((await getThread(db(), c.claims, takerConv))?.messages.at(-1)?.body).toContain('0803 123 4567');
    // …but the Runner who wasn't chosen still can't (their thread is closed anyway, guard runs first)
    expect((await contactGuardFor(db(), askerConv, asker.id))?.on).toBe(true);
  });
});

describe('contact details in errand posts (Q10)', () => {
  it('refused in the title, details and item names; stop contact phone and prices are fine', async () => {
    const c = await makeUser('NG', 'Cust');
    const r = await verifiedRunner('NG');
    const m = await market('NG');
    const base = {
      customerId: c.id, marketId: m.id, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
      requiresPurchase: false, items: [], windowKind: 'asap' as const, windowEnd: null, mediaIds: [], publish: true,
      stops: [{ kind: 'dropoff' as const, serviceAreaId: r.areaId, lat: null, lng: null, pinSource: 'area_center' as const, landmark: 'Gate', contactName: 'Ada', contactPhoneE164: '+2348031234567', instructions: 'Call 0803 123 4567 at the gate' }],
    };
    await expect(createErrand(db(), { ...base, title: 'Call 08031234567 for parcel' })).rejects.toMatchObject({ code: 'contact_details', detail: { field: 'title', kinds: ['phone'] } });
    await expect(createErrand(db(), { ...base, description: 'Details on wa.me/2348031234567' })).rejects.toMatchObject({ code: 'contact_details', detail: { field: 'description' } });
    await expect(createErrand(db(), { ...base, description: 'Email ada at gmail dot com' })).rejects.toMatchObject({ code: 'contact_details', detail: { kinds: ['email'] } });
    // Prices and ordinary numbers pass; the stop's own contact phone and instructions are private until payment, so they're allowed
    const ok = await createErrand(db(), { ...base, description: 'Budget ₦2,500,000, box 2 kg, flat 12B' });
    expect(ok.status).toBe('open');
  });
});
