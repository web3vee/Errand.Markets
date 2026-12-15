import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import {
  conversations, disputes, errandStops, errands, media, messages, notifications, payoutAccounts, places, pushSubscriptions, runnerProfiles, runnerServiceAreas,
  serviceAreas, userRoles, users,
} from '../../db/schema';
import { becomeRunner, ensureUser, updateRunnerProfile } from '@/modules/identity/service';
import { deleteAccount, deletionBlockers, identitiesToErase, isDeletedAccount, markIdentityErased } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import { AppAuth } from '@/server/auth/app';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { cancelByCustomer, completeErrand, confirmErrand, rateErrand, startErrand } from '@/modules/errands/fulfilment';
import { getThread, sendMessage, startQuestionThread } from '@/modules/messaging/service';
import { resolveMediaForViewer, storeImage, type MediaKind } from '@/modules/media/service';
import { DELETED_ACCOUNT_MEDIA_RETENTION_DAYS, markMediaRemoved, mediaDueForRemoval } from '@/modules/media/removal';
import { trialBalance } from '@/modules/payments/ledger';
import { payRunnerNow, saveBankAccount } from '@/modules/payments/payouts';
import { SandboxTransfers } from '@/providers/payouts/sandbox';
import { LocalObjectStore } from '@/providers/storage/local';
import { ALL_MARKET_CODES, firstAreaSlug } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { db, expectDbError, makeAdmin, makeUser, market, randomMobile } from './helpers';

const dir = `/tmp/em-test-deletion-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });

async function area(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function runner(code: string, name = 'Rita') {
  const u = await makeUser(code, name);
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: 'Fast and careful', vehicle: 'bicycle', emergencyContactName: 'Mum', emergencyContactPhone: '+15555550100', serviceAreaIds: [(await area(code)).id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return u;
}
async function post(code: string, customerId: string, priceMinor = 10000n, mediaIds: string[] = []) {
  const m = await market(code);
  const { errandId } = await createErrand(db(), {
    customerId, marketId: m.id, categoryKey: 'delivery', title: 'Parcel', description: 'A small box', priceMinor, requiresPurchase: false, items: [],
    windowKind: 'asap', windowEnd: null, mediaIds, publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: (await area(code)).id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate by the pharmacy',
      contactName: 'Auntie Ngozi', contactPhoneE164: null, instructions: 'Call on arrival' }],
  });
  return errandId;
}
async function upload(code: string, ownerId: string, kind: MediaKind) {
  const m = await market(code);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
  return (await storeImage(db(), store, { ownerId, marketId: m.id, marketCode: code, kind, bytes: new Uint8Array(png) })).id;
}
const proof = (code: string, ownerId: string) => upload(code, ownerId, 'proof');
/** Accepted → paid → started → completed → confirmed. */
async function runToConfirmed(code: string, customerId: string, runnerId: string, errandId: string) {
  await acceptErrand(db(), runnerId, errandId, 10000n);
  await fund(customerId, errandId);
  await startErrand(db(), runnerId, errandId);
  await completeErrand(db(), runnerId, errandId, { proofMediaIds: [await proof(code, runnerId)], receiptMediaIds: [], itemActualMinor: null });
  await confirmErrand(db(), customerId, errandId);
}
const userRow = async (id: string) => (await db().select().from(users).where(eq(users.id, id)))[0]!;

describe.each(ALL_MARKET_CODES)('account deletion — %s', (code) => {
  it('a fresh account can be deleted; details are cleared and the number can sign up again as a new account', async () => {
    const u = await makeUser(code, 'Dele');
    await db().insert(pushSubscriptions).values({ id: randomUUID(), userId: u.id, endpoint: `https://push.example/${randomUUID()}`, p256dh: 'k', auth: 'a' });
    await db().insert(notifications).values({ id: randomUUID(), userId: u.id, marketId: u.marketId, type: 'test', payload: {} });
    expect(await deletionBlockers(db(), u.id)).toEqual([]);

    expect(await deleteAccount(db(), u.id)).toEqual({ ok: true });
    const row = await userRow(u.id);
    expect([row.status, row.phoneE164, row.email, row.displayName]).toEqual(['deleted', null, null, null]);
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(await isDeletedAccount(db(), u.id)).toBe(true);
    expect((await db().select().from(userRoles).where(eq(userRoles.userId, u.id))).every((r) => r.status === 'revoked')).toBe(true);
    expect(await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, u.id))).toEqual([]);
    expect(await db().select().from(notifications).where(eq(notifications.userId, u.id))).toEqual([]);

    // Twice is refused, not repeated.
    expect(await deleteAccount(db(), u.id)).toEqual({ ok: false, reason: 'not_active' });

    // The sweep erases the sign-in identity and stops listing it.
    expect(await identitiesToErase(db(), 500)).toContain(u.id);
    await new AppAuth('local').eraseIdentity(u.id);
    await markIdentityErased(db(), u.id);
    expect(await identitiesToErase(db(), 500)).not.toContain(u.id);
    const [identity] = (await db().execute(sql`select phone_e164, email, google_uid, erased_at from auth_identities where id = ${u.id}`)) as unknown as Record<string, unknown>[];
    expect(identity).toMatchObject({ phone_e164: null, email: null, google_uid: null });
    expect(identity!.erased_at).toBeTruthy();

    // Same number, new sign-in identity → a brand-new account.
    const again = randomUUID();
    await db().execute(sql`insert into auth_identities (id, phone_e164) values (${again}, ${u.phone})`);
    const created = await ensureUser(db(), { authUserId: again, phoneE164: u.phone, marketId: u.marketId, locale: 'en' });
    expect(created.created).toBe(true);
    expect((await userRow(again)).status).toBe('active');
  });

  it('a deleted account stays deleted: the database refuses to bring it back, even as the user', async () => {
    const u = await makeUser(code, 'Zed');
    await deleteAccount(db(), u.id);
    await expectDbError(db().update(users).set({ status: 'active' }).where(eq(users.id, u.id)), /account is deleted/);
    await expectDbError(db().update(users).set({ phoneE164: randomMobile('NG') }).where(eq(users.id, u.id)), /account is deleted/);
    await expectDbError(asUser(db(), u.claims, (tx) => tx.update(users).set({ displayName: 'Back again' }).where(eq(users.id, u.id))), /account is deleted/);
    // And an account can't be marked deleted with its details still in place.
    const v = await makeUser(code, 'Vee');
    await expectDbError(db().update(users).set({ status: 'deleted', deletedAt: new Date() }).where(eq(users.id, v.id)), /personal details cleared/);
  });

  it('an open errand blocks deletion until it is cancelled; addresses are then cleared', async () => {
    const c = await makeUser(code, 'Cleo');
    const errandId = await post(code, c.id);
    expect(await deletionBlockers(db(), c.id)).toEqual(['open_errands']);
    expect(await deleteAccount(db(), c.id)).toEqual({ ok: false, blockers: ['open_errands'] });
    expect((await userRow(c.id)).status).toBe('active');

    await cancelByCustomer(db(), c.id, errandId, null);
    expect(await deleteAccount(db(), c.id)).toEqual({ ok: true });
    const [stop] = await db().select().from(errandStops).where(eq(errandStops.errandId, errandId));
    const [place] = await db().select().from(places).where(eq(places.id, stop!.placeId));
    expect([place!.landmark, place!.contactName, place!.contactPhoneE164, place!.addressText]).toEqual(['', null, null, null]);
    expect(place!.lat.split('.')[1]!.replace(/0+$/, '').length).toBeLessThanOrEqual(2);
    // The errand itself stays (it's the other side's record too).
    expect((await db().select({ s: errands.status }).from(errands).where(eq(errands.id, errandId)))[0]!.s).toBe('cancelled');
  });

  it('a deleted account can no longer post or accept errands', async () => {
    const c = await makeUser(code, 'Cass');
    const r = await runner(code);
    await deleteAccount(db(), r.id);
    const errandId = await post(code, c.id);
    await expect(acceptErrand(db(), r.id, errandId, 10000n)).rejects.toMatchObject({ code: 'not_verified' });
    const gone = await makeUser(code, 'Gone');
    await deleteAccount(db(), gone.id);
    await expect(post(code, gone.id)).rejects.toMatchObject({ code: 'account_not_allowed' });
  });

  it('staff must lose their admin access first', async () => {
    const a = await makeAdmin(code, ['ops']);
    expect(await deletionBlockers(db(), a.id)).toEqual(['admin_access']);
  });
});

describe.each(['NG', 'VC'] as const)('account deletion with money — %s', (code) => {
  it('blocks both sides while an errand is paid for, the Runner until paid out; the books still balance', async () => {
    const c = await makeUser(code, 'Chi');
    const r = await runner(code);
    const errandId = await post(code, c.id);
    await acceptErrand(db(), r.id, errandId, 10000n);
    await fund(c.id, errandId);
    expect(await deletionBlockers(db(), c.id)).toEqual(['open_errands']);
    expect(await deletionBlockers(db(), r.id)).toEqual(['active_jobs']);

    const [conv] = await db().select().from(conversations).where(and(eq(conversations.errandId, errandId), eq(conversations.runnerId, r.id)));
    if (conv) await sendMessage(db(), c.id, conv.id, 'Thanks, see you soon');
    await startErrand(db(), r.id, errandId);
    await completeErrand(db(), r.id, errandId, { proofMediaIds: [await proof(code, r.id)], receiptMediaIds: [], itemActualMinor: null });
    await confirmErrand(db(), c.id, errandId);
    await rateErrand(db(), c.id, errandId, { stars: 5, comment: 'Great' });

    // Customer is done; the Runner is still owed their earnings.
    expect(await deletionBlockers(db(), c.id)).toEqual([]);
    expect(await deletionBlockers(db(), r.id)).toEqual(['earnings_unpaid']);
    expect(await deleteAccount(db(), c.id)).toEqual({ ok: true });

    const m = await market(code);
    // Pay the Runner out. The rail doesn't matter here (VC's bank batches are covered in payouts.test.ts).
    const transfers = new SandboxTransfers();
    const ctx = { market: { id: m.id, code, currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' as const };
    const { recipientRef } = await transfers.registerRecipient(ctx, { accountNumber: '0123456789' });
    await saveBankAccount(db(), { userId: r.id, marketId: m.id, bankCode: 'SBX001', bankName: 'Sandbox Bank A', branchCode: null, accountNumber: '0123456789', accountName: 'RITA R', nameVerified: true, recipientRef });
    const p = await payRunnerNow(db(), r.id, { id: m.id, currency: m.currencyCode }, transfers, ctx);
    expect(p?.status).toBe('paid');
    expect(await deletionBlockers(db(), r.id)).toEqual([]);
    expect(await deleteAccount(db(), r.id)).toEqual({ ok: true });

    const [acct] = await db().select().from(payoutAccounts).where(eq(payoutAccounts.userId, r.id));
    expect([acct!.status, acct!.accountNumberEnc, acct!.recipientRef, acct!.accountNumberLast4]).toEqual(['replaced', '', null, '6789']);
    const [rp] = await db().select().from(runnerProfiles).where(eq(runnerProfiles.userId, r.id));
    expect([rp!.bio, rp!.emergencyContactName, rp!.emergencyContactPhone, rp!.availability]).toEqual([null, null, null, 'offline']);
    expect(await db().select().from(runnerServiceAreas).where(eq(runnerServiceAreas.userId, r.id))).toEqual([]);
    // Records the money and the other side depend on are untouched.
    expect((await db().select({ s: errands.status }).from(errands).where(eq(errands.id, errandId)))[0]!.s).toBe('paid_out');
    if (conv) expect((await db().select().from(messages).where(eq(messages.conversationId, conv.id))).length).toBeGreaterThan(0);
    expect(await trialBalance(db(), m.id, m.currencyCode)).toBe(0n);
  });
});

describe('uploaded files of a deleted account', () => {
  it('the profile photo and unused uploads go at once; evidence is kept for the retention period, and longer while disputed', async () => {
    const code = 'NG';
    const c = await makeUser(code, 'Pia');
    const r = await runner(code, 'Rob');
    const ref = await upload(code, c.id, 'errand_reference');
    const errandId = await post(code, c.id, 10000n, [ref]);
    const thread = await startQuestionThread(db(), r.id, errandId);
    const chatPhoto = await upload(code, c.id, 'message_photo');
    await sendMessage(db(), c.id, thread, 'This one', chatPhoto);
    const avatar = await upload(code, c.id, 'avatar');
    const unused = await upload(code, c.id, 'message_photo'); // uploaded, never sent
    await runToConfirmed(code, c.id, r.id, errandId);
    const [runnerProof] = await db().select({ id: media.id }).from(media).where(and(eq(media.errandId, errandId), eq(media.kind, 'proof')));
    const ours = [ref, chatPhoto, avatar, unused, runnerProof!.id];
    const due = async (at: Date) => (await mediaDueForRemoval(db(), at, 10_000)).filter((m) => ours.includes(m.id));
    const keyOf = async (id: string) => (await db().select({ k: media.storageKey }).from(media).where(eq(media.id, id)))[0]!.k;

    const now = new Date();
    expect(await deleteAccount(db(), c.id, now)).toEqual({ ok: true });
    expect((await due(now)).map((m) => m.id).sort()).toEqual([avatar, unused].sort());

    // What the sweep does: delete the files, then mark them removed.
    for (const m of await due(now)) await store.delete(m.storageKey);
    await markMediaRemoved(db(), [avatar, unused], now);
    expect(await store.get(await keyOf(avatar))).toBeNull();
    expect(await store.get(await keyOf(ref))).not.toBeNull();
    expect(await due(now)).toEqual([]);

    // After the retention period the rest of the person's files are due; the Runner's own proof photo is not theirs, so stays.
    const later = new Date(now.getTime() + (DELETED_ACCOUNT_MEDIA_RETENTION_DAYS + 1) * 86_400_000);
    expect((await due(later)).map((m) => m.id).sort()).toEqual([ref, chatPhoto].sort());
    // An open dispute on the errand holds its files (the errand's own and its chat's).
    await db().insert(disputes).values({ id: randomUUID(), marketId: c.marketId, errandId, raisedBy: r.id, raisedRole: 'runner', fromStatus: 'confirmed', reasonCode: 'other' });
    expect(await due(later)).toEqual([]);
    const staff = await makeAdmin(code, ['ops']);
    await db().update(disputes).set({ status: 'resolved', outcome: 'release_runner', resolvedAt: later, resolvedBy: staff.id, resolutionNote: 'Checked' }).where(eq(disputes.errandId, errandId));
    expect((await due(later)).map((m) => m.id).sort()).toEqual([ref, chatPhoto].sort());
    await markMediaRemoved(db(), [ref, chatPhoto], later);

    // Removed files aren't served; the chat says the photo was removed.
    expect(await resolveMediaForViewer(db(), r.claims, chatPhoto)).toBeNull();
    expect(await resolveMediaForViewer(db(), r.claims, ref)).toBeNull();
    const t = (await getThread(db(), r.claims, thread))!;
    expect(t.messages.find((m) => m.body === 'This one')).toMatchObject({ mediaId: null, mediaRemoved: true, mediaKind: 'photo' });
    // The rows stay, as a record that the files existed.
    expect(await db().select({ id: media.id }).from(media).where(inArray(media.id, ours))).toHaveLength(5);
  });
});

describe('data export', () => {
  it('contains the person’s own data, keeps blind ratings blind, and leaves out other people’s details', async () => {
    const code = 'NG';
    const c = await makeUser(code, 'Ada Customer');
    const r = await runner(code, 'Rex Runner');
    const errandId = await post(code, c.id);
    const thread = await startQuestionThread(db(), r.id, errandId);
    await sendMessage(db(), r.id, thread, 'Is it heavy?');
    await runToConfirmed(code, c.id, r.id, errandId);
    await rateErrand(db(), c.id, errandId, { stars: 4, comment: 'Good' });

    const mine = (await exportAccountData(db(), c.id))!;
    expect(mine.profile).toMatchObject({ phone: c.phone, name: 'Ada Customer', market: code });
    expect(mine.errandsPosted).toHaveLength(1);
    expect(JSON.stringify(mine.errandsPosted[0])).toContain('Auntie Ngozi'); // their own stop contact
    expect(mine.payments.length).toBeGreaterThan(0);
    expect(mine.ratingsGiven).toHaveLength(1);
    expect(mine.messagesSent).toEqual([]); // the Runner's question is not theirs
    expect(JSON.stringify(mine)).not.toContain(r.phone);

    const theirs = (await exportAccountData(db(), r.id))!;
    expect(theirs.errandsRun).toHaveLength(1);
    expect(JSON.stringify(theirs)).not.toContain('Auntie Ngozi'); // the customer's stop contact
    expect(JSON.stringify(theirs)).not.toContain(c.phone);
    expect(theirs.messagesSent.map((m) => m.body)).toEqual(['Is it heavy?']);
    expect(theirs.ratingsReceived).toEqual([]); // blind until they rate back or the window closes
    expect(theirs.runnerProfile).toMatchObject({ bio: 'Fast and careful', emergency_contact_name: 'Mum', service_areas: [firstAreaSlug(code)] });
    expect(JSON.parse(JSON.stringify(theirs))).toBeTruthy(); // serialisable (no BigInt)

    await rateErrand(db(), r.id, errandId, { stars: 5, comment: null });
    expect((await exportAccountData(db(), r.id))!.ratingsReceived).toHaveLength(1);
    expect(await exportAccountData(db(), randomUUID())).toBeNull();
  });
});
