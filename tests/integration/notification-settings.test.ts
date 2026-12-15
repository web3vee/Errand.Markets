import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { notificationDeliveries, notificationPreferences, notifications } from '../../db/schema';
import { digestsDue, getPreferences, notify, PreferencesError, releaseHeld, savePreferences } from '@/modules/notifications/service';
import { exportAccountData } from '@/modules/identity/export';
import { db, expectDbError, makeUser, market } from './helpers';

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
    expect(await due(new Date('2027-03-02T07:00:00Z'))).toEqual([{ userId: rita.id, marketId: m.id, count: 3 }]);
    expect(await due(new Date('2027-03-02T12:00:00Z'))).toEqual([]); // once a day
    expect(await due(new Date('2027-03-03T07:00:00Z'))).toEqual([]); // nothing new: no summary
  });
});
