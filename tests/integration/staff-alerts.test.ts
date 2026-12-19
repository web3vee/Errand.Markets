import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { notificationDeliveries, notifications, reconciliationIssues, serviceAreas, staffAlerts, staffAlertSettings } from '../../db/schema';
import { asSystem } from '../../db/client';
import { REMIND_HOURS } from '@/modules/alerts/domain/alerts';
import {
  acknowledgeAlert, AlertError, alertSettings, listAlerts, measure, mySubscriptions, openAlertCount, recipientsFor, runStaffAlerts,
  saveAlertSettings, saveSubscriptions, setupChecksDue, snoozeAlert, type StaffScopes,
} from '@/modules/alerts/service';
import { createErrand } from '@/modules/errands/service';
import { notify } from '@/modules/notifications/service';
import { firstAreaSlug } from '../fixtures/markets';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

/**
 * Staff alerts (docs/architecture/32). Lifecycle tests use reconciliation issues in the XW fixture
 * market, which no other test file creates, so the counts are exact even with files running at once.
 */
const H = 3_600_000;
const none: StaffScopes = { ops: [], support: [], finance: [], config: [] };
const issue = async (marketId: string) => {
  const id = randomUUID();
  await db().insert(reconciliationIssues).values({ id, marketId, kind: 'test_mismatch', subjectKey: id, detail: {} });
  return id;
};
const resolveIssues = (marketId: string) => db().update(reconciliationIssues).set({ status: 'resolved', resolvedAt: new Date() })
  .where(and(eq(reconciliationIssues.marketId, marketId), eq(reconciliationIssues.status, 'open')));
const reconNotices = async (marketId: string, now: Date) => (await runStaffAlerts(db(), now, { only: [marketId] })).filter((n) => n.kind === 'recon_issues');

describe('staff alerts', () => {
  it('opens once, reminds every few hours until someone is on it, and resolves by itself', async () => {
    const xw = await market('XW');
    const fin = await makeAdmin('XW', ['finance']);
    const ops = await makeAdmin('XW', ['ops']);
    const scopes: StaffScopes = { ...none, finance: [xw.id] };
    const t0 = new Date(Date.now() + 1000 * H); // well after anything other tests leave behind
    await resolveIssues(xw.id);
    expect(await reconNotices(xw.id, t0)).toEqual([]);

    await issue(xw.id);
    await issue(xw.id);
    const [opened] = await reconNotices(xw.id, t0);
    expect(opened).toMatchObject({ event: 'opened', count: 2, kind: 'recon_issues', marketId: xw.id });
    expect(opened!.recipients.map((r) => r.userId)).toContain(fin.id);
    expect(opened!.recipients.map((r) => r.userId)).not.toContain(ops.id); // ops don't hear about money
    expect(opened!.recipients.find((r) => r.userId === fin.id)!.channels).toEqual({ push: true, sms: true, email: true });

    // Still there a minute later: updated quietly, not said again.
    await issue(xw.id);
    expect(await reconNotices(xw.id, new Date(t0.getTime() + 60_000))).toEqual([]);
    const [row] = await db().select().from(staffAlerts).where(and(eq(staffAlerts.marketId, xw.id), eq(staffAlerts.kind, 'recon_issues'), eq(staffAlerts.status, 'open')));
    expect(row!.count).toBe(3);

    // Hours later with nobody on it: a reminder. Then snoozed, then acknowledged: no more.
    const t1 = new Date(t0.getTime() + REMIND_HOURS * H);
    expect((await reconNotices(xw.id, t1)).map((n) => n.event)).toEqual(['reminder']);
    await snoozeAlert(db(), { adminId: fin.id, scopes, alertId: row!.id, hours: 24, now: t1 });
    expect(await reconNotices(xw.id, new Date(t1.getTime() + 2 * REMIND_HOURS * H))).toEqual([]);
    await acknowledgeAlert(db(), { adminId: fin.id, scopes, alertId: row!.id, now: t1 });
    expect(await reconNotices(xw.id, new Date(t1.getTime() + 30 * H))).toEqual([]);
    const { open } = await listAlerts(db(), scopes, t1);
    expect(open.find((a) => a.id === row!.id)).toMatchObject({ count: 3, acknowledgedBy: 'Admin' });
    expect(await openAlertCount(db(), scopes)).toBeGreaterThanOrEqual(1);
    // Others can't see or act on it.
    expect((await listAlerts(db(), { ...none, ops: [xw.id] }, t1)).open.find((a) => a.id === row!.id)).toBeUndefined();
    await expect(acknowledgeAlert(db(), { adminId: ops.id, scopes: { ...none, ops: [xw.id] }, alertId: row!.id })).rejects.toBeInstanceOf(AlertError);

    // Fixed: resolved once, and final.
    await resolveIssues(xw.id);
    const t2 = new Date(t1.getTime() + 31 * H);
    expect((await reconNotices(xw.id, t2)).map((n) => [n.event, n.alertId])).toEqual([['resolved', row!.id]]);
    expect(await reconNotices(xw.id, new Date(t2.getTime() + H))).toEqual([]);
    const [done] = await db().select().from(staffAlerts).where(eq(staffAlerts.id, row!.id));
    expect([done!.status, done!.resolvedAt?.getTime()]).toEqual(['resolved', t2.getTime()]);
    await expect(snoozeAlert(db(), { adminId: fin.id, scopes, alertId: row!.id, hours: 4 })).rejects.toMatchObject({ code: 'not_allowed' });
    await expectDbError(db().update(staffAlerts).set({ count: 9 }).where(eq(staffAlerts.id, row!.id)), /final/);
    await expectDbError(db().delete(staffAlerts).where(eq(staffAlerts.id, row!.id)), /./);

    // A new problem later is a new alert.
    await issue(xw.id);
    const [again] = await reconNotices(xw.id, new Date(t2.getTime() + 2 * H));
    expect(again).toMatchObject({ event: 'opened', count: 1 });
    expect(again!.alertId).not.toBe(row!.id);
    await resolveIssues(xw.id);
    await reconNotices(xw.id, new Date(t2.getTime() + 3 * H));
  });

  it('thresholds per market: who may change them, and switching a kind off resolves it', async () => {
    const xw = await market('XW');
    const fin = await makeAdmin('XW', ['finance']);
    const scopes: StaffScopes = { ...none, finance: [xw.id] };
    await expect(saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'unfilled_errands', settings: { enabled: true, minutes: 30, minCount: 1 } }))
      .rejects.toMatchObject({ code: 'not_allowed' });
    await expect(saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'recon_issues', settings: { enabled: true, minutes: 0, minCount: 0 } }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'nope', settings: { enabled: true, minutes: 0, minCount: 1 } }))
      .rejects.toMatchObject({ code: 'invalid' });

    const t0 = new Date(Date.now() + 2000 * H);
    await resolveIssues(xw.id);
    await issue(xw.id);
    await saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'recon_issues', settings: { enabled: true, minutes: 0, minCount: 2 } });
    expect((await alertSettings(db(), xw.id)).recon_issues).toEqual({ enabled: true, minutes: 0, minCount: 2, lastCheckedAt: null });
    expect(await reconNotices(xw.id, t0)).toEqual([]); // 1 < 2
    await issue(xw.id);
    expect((await reconNotices(xw.id, t0)).map((n) => n.event)).toEqual(['opened']);
    await saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'recon_issues', settings: { enabled: false, minutes: 0, minCount: 2 } });
    expect((await reconNotices(xw.id, new Date(t0.getTime() + 60_000))).map((n) => n.event)).toEqual(['resolved']);
    await saveAlertSettings(db(), { adminId: fin.id, scopes, marketId: xw.id, kind: 'recon_issues', settings: { enabled: true, minutes: 0, minCount: 1 } });
    await resolveIssues(xw.id);
    await reconNotices(xw.id, new Date(t0.getTime() + 120_000));
    await expectDbError(db().insert(staffAlertSettings).values({ marketId: xw.id, kind: 'recon_issues', minutes: 99999, minCount: 1 })
      .onConflictDoUpdate({ target: [staffAlertSettings.marketId, staffAlertSettings.kind], set: { minutes: 99999 } }), /staff_alert_settings_range/);
  });

  it('goes to staff whose permission covers the market, by the channels each chose', async () => {
    const xw = await market('XW');
    const ng = await market('NG');
    const fin = await makeAdmin('XW', ['finance']);
    const sup = await makeAdmin('ALL', ['super']);
    const elsewhere = await makeAdmin('NG', ['finance']);
    const support = await makeAdmin('XW', ['support']);
    const ids = (await recipientsFor(db(), xw.id, 'recon_issues')).map((r) => r.userId);
    expect(ids).toEqual(expect.arrayContaining([fin.id, sup.id]));
    expect(ids).not.toContain(elsewhere.id);
    expect(ids).not.toContain(support.id);
    expect((await recipientsFor(db(), xw.id, 'support_waiting')).map((r) => r.userId)).toContain(support.id);
    expect((await recipientsFor(db(), ng.id, 'recon_issues')).map((r) => r.userId)).toContain(elsewhere.id);

    await saveSubscriptions(db(), fin.id, { recon_issues: { push: false, sms: true, email: false }, bogus: { push: true, sms: true, email: true } });
    expect((await mySubscriptions(db(), fin.id)).recon_issues).toEqual({ push: false, sms: true, email: false });
    expect((await mySubscriptions(db(), fin.id)).support_waiting).toEqual({ push: true, sms: false, email: true }); // default
    const mine = (await recipientsFor(db(), xw.id, 'recon_issues')).find((r) => r.userId === fin.id)!;
    expect(mine.channels).toEqual({ push: false, sms: true, email: false });

    // notify() honours the per-person channels: only the SMS is queued.
    const delivered = await notify(db(), { userIds: [fin.id], marketId: xw.id, type: 'staff_alert_urgent', payload: { kind: 'recon_issues', market: 'XW', count: 1, reminder: 'no' },
      channels: new Map([[fin.id, mine.channels]]) });
    const rows = await asSystem(db(), 'test', (tx) => tx.select({ channel: notificationDeliveries.channel }).from(notificationDeliveries)
      .innerJoin(notifications, eq(notifications.id, notificationDeliveries.notificationId)).where(eq(notifications.userId, fin.id)));
    expect(delivered).toHaveLength(1);
    expect(rows.map((r) => r.channel)).toEqual(['sms']);
  });

  it('the setup check: opens on failures, resolves when they pass, and runs once a day', async () => {
    const xw = await market('XW');
    const t0 = new Date(Date.now() + 3000 * H);
    const run = (setup?: Map<string, { count: number; oldestAt: null; detail?: Record<string, unknown> } | null>) =>
      runStaffAlerts(db(), t0, { only: [xw.id], setup }).then((ns) => ns.filter((n) => n.kind === 'setup_failing'));
    expect((await run(new Map([[xw.id, { count: 2, oldestAt: null, detail: { codes: ['termii.balance'] } }]]))).map((n) => n.event)).toEqual(['opened']);
    expect(await run()).toEqual([]); // not run this time: left as it is
    const [open] = await db().select().from(staffAlerts).where(and(eq(staffAlerts.marketId, xw.id), eq(staffAlerts.kind, 'setup_failing'), eq(staffAlerts.status, 'open')));
    expect(open!.detail).toEqual({ codes: ['termii.balance'] });
    expect((await run(new Map([[xw.id, null]]))).map((n) => n.event)).toEqual(['resolved']);

    const later = new Date(Date.now() + 4000 * H);
    expect((await setupChecksDue(db(), later)).map((m) => m.code)).toContain('XW');
    expect((await setupChecksDue(db(), new Date(later.getTime() + H))).map((m) => m.code)).not.toContain('XW');
    expect((await setupChecksDue(db(), new Date(later.getTime() + 25 * H))).map((m) => m.code)).toContain('XW');
  });

  it('each check finds what it should', async () => {
    const xw = await market('XW');
    const c = await makeUser('XW', 'Poster');
    const [area] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, xw.id), eq(serviceAreas.slug, firstAreaSlug('XW'))));
    await createErrand(db(), { customerId: c.id, marketId: xw.id, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 2500n,
      requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true, offerFirstTo: null,
      stops: [{ kind: 'dropoff', serviceAreaId: area!.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: null, contactPhoneE164: null, instructions: null }] });
    const soon = new Date(Date.now() + 2 * H);
    const m = (kind: Parameters<typeof measure>[2], minutes: number, now: Date) => asSystem(db(), 'test', (tx) => measure(tx, xw.id, kind, minutes, now));
    const unfilled = await m('unfilled_errands', 60, soon);
    expect(unfilled.count).toBeGreaterThanOrEqual(1);
    expect(unfilled.oldestAt).not.toBeNull();
    expect((await m('unfilled_errands', 60, new Date())).count).toBeLessThan(unfilled.count + 1); // just posted: not yet waiting an hour

    // Support: the person wrote last and nobody answered.
    const threadId = randomUUID();
    await db().execute(sql`insert into support_threads (id, market_id, user_id, topic, status, last_message_at, last_message_from_staff) values (${threadId}, ${xw.id}, ${c.id}, 'other', 'open', now(), false)`);
    expect((await m('support_waiting', 60, soon)).count).toBeGreaterThanOrEqual(1);
    const before = (await m('support_waiting', 60, soon)).count;
    await db().execute(sql`update support_threads set last_message_from_staff = true where id = ${threadId}`);
    expect((await m('support_waiting', 60, soon)).count).toBe(before - 1);

    // The rest run and return numbers.
    for (const kind of ['kyc_waiting', 'disputes_waiting', 'refunds_stuck', 'payouts_failed', 'recon_issues'] as const) {
      const f = await m(kind, 60, soon);
      expect(Number.isInteger(f.count)).toBe(true);
    }
  });
});
