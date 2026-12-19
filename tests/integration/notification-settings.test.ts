import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandMutes, notificationDeliveries, notificationPreferences, notifications, users } from '../../db/schema';
import { digestsDue, getPreferences, isErrandMuted, mutedErrands, muteErrand, notify, PreferencesError, releaseHeld, savePreferences, unmuteErrand } from '@/modules/notifications/service';
import { deleteAccount } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import { db, expectDbError, makeUser, market } from './helpers';
import { acceptedErrand, approvedRunner } from './errand-helpers';

const deliveriesFor = async (ids: string[]) => db().select().from(notificationDeliveries).where(inArray(notificationDeliveries.id, ids));
const rejects = async (p: Promise<unknown>, code: string) => { await expect(p).rejects.toBeInstanceOf(PreferencesError); await expect(p).rejects.toMatchObject({ code }); };
const base = { pushOff: [] as string[], smsOff: [] as string[], quietStart: null, quietEnd: null, jobsMode: 'instant' };

describe('notification settings (NG, Africa/Lagos)', () => {
  it('are private, validated, and locked categories stay on', async () => {
    const ada = await makeUser('NG', 'Ada');
    const eve = await makeUser('NG', 'Eve');
    expect(await getPreferences(db(), ada.claims)).toMatchObject({ pushOff: [], jobsMode: 'instant', quietStart: null });
    await rejects(savePreferences(db(), ada.id, { ...base, pushOff: ['money'] }), 'locked');
    await rejects(savePreferences(db(), ada.id, { ...base, smsOff: ['safety'] }), 'locked');
    await rejects(savePreferences(db(), ada.id, { ...base, quietStart: '22:00', quietEnd: null }), 'invalid_quiet');
    await rejects(savePreferences(db(), ada.id, { ...base, quietStart: '22:00', quietEnd: '22:00' }), 'invalid_quiet');
    await rejects(savePreferences(db(), ada.id, { ...base, jobsMode: 'hourly' }), 'invalid_jobs');
    await savePreferences(db(), ada.id, { ...base, smsOff: ['errands'], quietStart: '22:00', quietEnd: '07:00' });
    expect(await getPreferences(db(), ada.claims)).toMatchObject({ smsOff: ['errands'], quietStart: '22:00', quietEnd: '07:00' });
    expect(await getPreferences(db(), eve.claims)).toMatchObject({ smsOff: [] }); // can't read Ada's
    // Only the server writes, and the database refuses locked categories too.
    await expectDbError(asUser(db(), ada.claims, (tx) => tx.update(notificationPreferences).set({ smsOff: [] }).where(eq(notificationPreferences.userId, ada.id))), /permission denied/);
    await expectDbError(db().update(notificationPreferences).set({ pushOff: ['money'] }).where(eq(notificationPreferences.userId, ada.id)), /categories/);
    expect((await exportAccountData(db(), ada.id) as unknown as { notificationSettings: unknown }).notificationSettings).toMatchObject({ sms_off: ['errands'], quiet_start: '22:00' });
  });

  it('switched-off channels are not sent; in-app is still recorded; payments always go', async () => {
    const m = await market('NG');
    const ada = await makeUser('NG', 'Ada');
    await savePreferences(db(), ada.id, { ...base, pushOff: ['errands', 'messages'], smsOff: ['errands'] });
    const at = new Date('2027-03-01T12:00:00Z');
    expect(await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'errand_completed', payload: {}, now: at })).toEqual([]);
    expect(await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'new_message', payload: {}, now: at })).toEqual([]);
    const paid = await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'payout_paid', payload: {}, now: at });
    expect((await deliveriesFor(paid)).map((d) => d.channel).sort()).toEqual(['push', 'sms']);
    const inApp = await db().select({ type: notifications.type }).from(notifications).where(eq(notifications.userId, ada.id));
    expect(inApp.map((n) => n.type).sort()).toEqual(['errand_completed', 'new_message', 'payout_paid']);
  });

  it('quiet hours hold what can wait until they end; the sweep releases it once', async () => {
    const m = await market('NG');
    const ada = await makeUser('NG', 'Ada');
    await savePreferences(db(), ada.id, { ...base, quietStart: '22:00', quietEnd: '07:00' });
    const night = new Date('2027-03-01T23:00:00Z'); // 00:00 in Lagos
    const end = new Date('2027-03-02T06:00:00Z'); // 07:00 in Lagos
    const held = await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'rating_received', payload: {}, now: night });
    const urgent = await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'safety_check_in', payload: {}, now: night });
    expect((await deliveriesFor(held)).map((d) => d.notBefore)).toEqual([end]);
    expect((await deliveriesFor(urgent)).every((d) => d.notBefore === null)).toBe(true);
    expect((await releaseHeld(db(), new Date(end.getTime() - 60_000))).filter((id) => held.includes(id))).toEqual([]);
    expect((await releaseHeld(db(), end)).filter((id) => held.includes(id))).toEqual(held);
    expect((await releaseHeld(db(), end)).filter((id) => held.includes(id))).toEqual([]); // once
    expect((await deliveriesFor(held))[0]).toMatchObject({ status: 'queued', notBefore: null });
  });

  it('a Runner on the daily summary gets no push per errand, then one summary a day', async () => {
    const m = await market('NG');
    const rita = await makeUser('NG', 'Rita');
    await savePreferences(db(), rita.id, { ...base, jobsMode: 'digest' });
    const day = new Date('2027-03-01T10:00:00Z');
    for (let i = 0; i < 3; i++) expect(await notify(db(), { userIds: [rita.id], marketId: m.id, type: 'errand_nearby', payload: {}, now: day })).toEqual([]);
    const due = (now: Date) => digestsDue(db(), now).then((all) => all.filter((d) => d.userId === rita.id));
    expect(await due(new Date('2027-03-02T06:00:00Z'))).toEqual([]); // 07:00 in Lagos: not yet
    expect(await due(new Date('2027-03-02T07:00:00Z'))).toEqual([{ userId: rita.id, marketId: m.id, count: 3, updates: 0,
      channels: { jobs: { push: true, sms: false, email: false }, updates: { push: false, sms: false, email: false } } }]);
    expect(await due(new Date('2027-03-02T12:00:00Z'))).toEqual([]); // once a day
    expect(await due(new Date('2027-03-03T07:00:00Z'))).toEqual([]); // nothing new: no summary
  });

  it('email for other categories only when chosen, to accounts with an address; the database checks the lists', async () => {
    const m = await market('NG');
    const ada = await makeUser('NG', 'Ada');
    await db().update(users).set({ email: `ada-${ada.id.slice(0, 8)}@example.com` }).where(eq(users.id, ada.id));
    const at = new Date('2027-03-01T12:00:00Z');
    const send = async () => (await deliveriesFor(await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'errand_completed', payload: {}, now: at }))).map((d) => d.channel).sort();
    expect(await send()).toEqual(['push', 'sms']);
    await rejects(savePreferences(db(), ada.id, { ...base, emailOn: ['jobs'] }), 'invalid_email');
    await rejects(savePreferences(db(), ada.id, { ...base, summaryOn: ['messages'] }), 'invalid_summary');
    await savePreferences(db(), ada.id, { ...base, emailOn: ['errands'], pushOff: ['errands'], smsOff: ['errands'] });
    expect(await send()).toEqual(['email']);
    // Saving without the email lists (an account the page shows no email to) keeps them.
    await savePreferences(db(), ada.id, { ...base });
    expect(await getPreferences(db(), ada.claims)).toMatchObject({ emailOn: ['errands'], summaryOn: [] });
    await expectDbError(db().update(notificationPreferences).set({ emailOn: ['jobs'] }).where(eq(notificationPreferences.userId, ada.id)), /email_on/);
    await expectDbError(db().update(notificationPreferences).set({ summaryOn: ['money'] }).where(eq(notificationPreferences.userId, ada.id)), /summary_on/);
    expect((await exportAccountData(db(), ada.id) as unknown as { notificationSettings: unknown }).notificationSettings).toMatchObject({ email_on: ['errands'] });
  });

  it('a muted errand stays in the app only; urgent and payment news still comes; others are not affected', async () => {
    const m = await market('NG');
    const ada = await makeUser('NG', 'Ada');
    const rita = await approvedRunner();
    const eve = await makeUser('NG', 'Eve');
    const errandId = await acceptedErrand(ada.id, rita.id);
    await rejects(muteErrand(db(), eve.claims, errandId), 'not_found'); // can't see it
    await muteErrand(db(), ada.claims, errandId);
    await muteErrand(db(), ada.claims, errandId); // twice is fine
    expect(await isErrandMuted(db(), ada.claims, errandId)).toBe(true);
    expect(await isErrandMuted(db(), rita.claims, errandId)).toBe(false);
    expect((await mutedErrands(db(), ada.claims)).map((x) => x.errandId)).toEqual([errandId]);
    expect(await mutedErrands(db(), eve.claims)).toEqual([]);
    const at = new Date('2027-03-01T12:00:00Z');
    const channels = async (type: 'errand_completed' | 'errand_cancelled' | 'dispute_resolved', userId = ada.id) =>
      (await deliveriesFor(await notify(db(), { userIds: [userId], marketId: m.id, type, payload: { errandId }, now: at }))).map((d) => d.channel).sort();
    expect(await channels('errand_completed')).toEqual([]);
    expect(await channels('errand_completed', rita.id)).toEqual(['push', 'sms']);
    expect(await channels('errand_cancelled')).toEqual(['push', 'sms']); // urgent
    expect(await channels('dispute_resolved')).toEqual(['push', 'sms']); // locked
    expect((await db().select().from(notifications).where(and(eq(notifications.userId, ada.id), eq(notifications.type, 'errand_completed')))).length).toBe(1);
    // Only the server writes; private to their owner.
    await expectDbError(asUser(db(), ada.claims, (tx) => tx.delete(errandMutes).where(eq(errandMutes.userId, ada.id))), /permission denied/);
    expect(await asUser(db(), rita.claims, (tx) => tx.select().from(errandMutes).where(eq(errandMutes.errandId, errandId)))).toEqual([]);
    expect((await exportAccountData(db(), ada.id) as unknown as { mutedErrands: unknown[] }).mutedErrands).toHaveLength(1);
    await unmuteErrand(db(), ada.claims, errandId);
    expect(await channels('errand_completed')).toEqual(['push', 'sms']);
    // Deleting an account deletes its mutes (Ada has an errand under way, so Eve).
    await db().insert(errandMutes).values({ userId: eve.id, errandId });
    expect(await deleteAccount(db(), eve.id)).toEqual({ ok: true });
    expect(await db().select().from(errandMutes).where(eq(errandMutes.userId, eve.id))).toEqual([]);
  });

  it('categories on the daily summary wait; one summary of unread updates goes by the chosen channels', async () => {
    const m = await market('NG');
    const ada = await makeUser('NG', 'Ada');
    await db().update(users).set({ email: `ada-${ada.id.slice(0, 8)}@example.com` }).where(eq(users.id, ada.id));
    await savePreferences(db(), ada.id, { ...base, summaryOn: ['errands', 'scheduled'], pushOff: ['errands', 'scheduled'], emailOn: ['scheduled'] });
    const day = new Date('2027-03-01T10:00:00Z');
    const send = (type: 'errand_completed' | 'schedule_posted' | 'errand_cancelled' | 'business_invite') => notify(db(), { userIds: [ada.id], marketId: m.id, type, payload: {}, now: day });
    expect(await send('errand_completed')).toEqual([]);
    expect(await send('schedule_posted')).toEqual([]); // email waits for the summary too
    expect(await send('schedule_posted')).toEqual([]);
    expect(await send('errand_cancelled')).toHaveLength(1); // urgent: SMS still comes (push is off)
    expect(await send('business_invite')).toHaveLength(1); // team isn't on the summary
    const due = (now: Date) => digestsDue(db(), now).then((all) => all.filter((d) => d.userId === ada.id));
    expect(await due(new Date('2027-03-02T06:59:00Z'))).toEqual([]);
    const [s] = await due(new Date('2027-03-02T07:00:00Z'));
    expect(s).toMatchObject({ count: 0, updates: 3, channels: { updates: { push: false, sms: false, email: true } } });
    expect(await due(new Date('2027-03-02T12:00:00Z'))).toEqual([]);
    const ids = await notify(db(), { userIds: [ada.id], marketId: m.id, type: 'daily_summary', payload: { count: 3 }, channels: new Map([[ada.id, s!.channels.updates]]) });
    expect((await deliveriesFor(ids)).map((d) => d.channel)).toEqual(['email']);
  });
});
