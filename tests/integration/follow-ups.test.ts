import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errandSchedules, errands, favouriteRunners, opsHealthChecks, runnerProfiles, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { zonedLocalToUtc } from '@/lib/time';
import { ErrandError, createErrand } from '@/modules/errands/service';
import { cancelByCustomer } from '@/modules/errands/fulfilment';
import { errandCopy } from '@/modules/errands/copy';
import { healthAlertsDue } from '@/modules/insights/alerts';
import { localDate } from '@/modules/insights/domain/health';
import { createSchedule, ScheduleError, scheduleForEdit, stopSchedule, updateSchedule, type TemplateInput } from '@/modules/schedules/service';
import { ALL_MARKET_CODES, firstAreaSlug, marketConfig } from '../fixtures/markets';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

const H = 3_600_000, DAY = 86_400_000;
/** Monday 1 March 2027, 00:00 UTC: far from real time. */
const T0 = new Date('2027-03-01T00:00:00Z');

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function template(code: string): Promise<TemplateInput> {
  const area = await areaOf(code);
  return {
    categoryKey: 'delivery', title: 'Weekly bread run', description: 'From the usual bakery', priceMinor: 100000n, requiresPurchase: false, items: [],
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Green gate by the pharmacy', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
    windowMinutes: 120, offerFirstTo: null,
  };
}
const rejects = async (p: Promise<unknown>, cls: typeof ScheduleError | typeof ErrandError, code: string) => {
  await expect(p).rejects.toBeInstanceOf(cls);
  await expect(p).rejects.toMatchObject({ code });
};

describe.each(ALL_MARKET_CODES)('follow-ups — %s', (code) => {
  const tz = marketConfig(code).timezone;

  it('edits a schedule in place: details, price, window and when; checked like a new one', async () => {
    const ada = await makeUser(code, 'Ada');
    const other = await makeUser(code, 'Bo');
    const t = await template(code);
    const { scheduleId } = await createSchedule(db(), { customerId: ada.id, marketId: ada.marketId, businessAccountId: null, template: t, rule: { kind: 'weekly', weekdays: [1], localTime: '09:00', untilDate: null } }, T0);
    const edit = { title: 'Bread and milk', description: 'Two loaves, one milk', priceMinor: 120000n, windowMinutes: 60, rule: { kind: 'weekly' as const, weekdays: [3, 5], localTime: '18:30', untilDate: '2027-06-30' } };

    await rejects(updateSchedule(db(), other.id, scheduleId, edit, T0), ScheduleError, 'not_found');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, windowMinutes: 45 }, T0), ScheduleError, 'invalid_window');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, rule: { ...edit.rule, weekdays: [] } }, T0), ScheduleError, 'invalid_days');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, rule: { kind: 'once', at: new Date(T0.getTime() + DAY) } }, T0), ScheduleError, 'invalid_time');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, title: 'x' }, T0), ScheduleError, 'invalid_title');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, description: 'Email me at ada@example.com' }, T0), ErrandError, 'contact_details');

    const r = await updateSchedule(db(), ada.id, scheduleId, edit, T0);
    expect(r.nextRunAt).toEqual(zonedLocalToUtc('2027-03-03T18:30', tz));
    const [s] = await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId));
    expect(s).toMatchObject({ title: 'Bread and milk', weekdays: [3, 5], localTime: '18:30', untilDate: '2027-06-30', status: 'active', nextRunAt: r.nextRunAt });
    expect(s!.template).toMatchObject({ title: 'Bread and milk', description: 'Two loaves, one milk', priceMinor: '120000', windowMinutes: 60, stops: t.stops });
    expect(await scheduleForEdit(db(), other.claims, scheduleId)).toBeNull();
    expect((await scheduleForEdit(db(), ada.claims, scheduleId))?.template.title).toBe('Bread and milk');

    // A one-off moves to its new time; a stopped schedule can't be edited.
    const once = await createSchedule(db(), { customerId: ada.id, marketId: ada.marketId, businessAccountId: null, template: t, rule: { kind: 'once', at: new Date(T0.getTime() + DAY) } }, T0);
    const later = new Date(T0.getTime() + 3 * DAY);
    await updateSchedule(db(), ada.id, once.scheduleId, { ...edit, rule: { kind: 'once', at: later } }, T0);
    expect((await db().select().from(errandSchedules).where(eq(errandSchedules.id, once.scheduleId)))[0]).toMatchObject({ firstRunAt: later, nextRunAt: later });
    await stopSchedule(db(), ada.id, once.scheduleId);
    await rejects(updateSchedule(db(), ada.id, once.scheduleId, { ...edit, rule: { kind: 'once', at: later } }, T0), ScheduleError, 'ended');
  });

  it('edits places, items and the saved Runner too; the kind, category and team stay', async () => {
    const ada = await makeUser(code, 'Ada');
    const area = await areaOf(code);
    const base = { ...(await template(code)), categoryKey: 'shopping', requiresPurchase: true, items: [{ name: 'Bread', qty: 2, estUnitPriceMinor: 50000n }] };
    const { scheduleId } = await createSchedule(db(), { customerId: ada.id, marketId: ada.marketId, businessAccountId: null, template: base, rule: { kind: 'weekly', weekdays: [1], localTime: '09:00', untilDate: null } }, T0);
    const rule = { kind: 'weekly' as const, weekdays: [1], localTime: '09:00', untilDate: null };
    const edit = { title: 'Weekly shop', description: 'The usual list', priceMinor: 100000n, windowMinutes: 120, rule };
    const shop = { kind: 'purchase' as const, serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center' as const, landmark: 'Market stall 12', contactName: null, contactPhoneE164: null, instructions: 'Ask for Mama B' };
    const home = { kind: 'dropoff' as const, serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center' as const, landmark: 'Blue door, flat 4', contactName: 'Ada', contactPhoneE164: null, instructions: null };

    // Places and items: checked like a new errand (a drop-off in a served area, items when buying).
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, stops: [] }, T0), ScheduleError, 'invalid_stops');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, stops: [shop] }, T0), ErrandError, 'dropoff_required');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, items: [{ name: '', qty: 1, estUnitPriceMinor: 1n }] }, T0), ScheduleError, 'invalid_items');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, requiresPurchase: true, items: [] }, T0), ErrandError, 'items_required');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, stops: [{ ...home, serviceAreaId: crypto.randomUUID() }] }, T0), ErrandError, 'invalid_area');
    await updateSchedule(db(), ada.id, scheduleId, { ...edit, stops: [shop, home], items: [{ name: 'Rice', qty: 1, estUnitPriceMinor: 80000n }, { name: 'Milk', qty: 3, estUnitPriceMinor: 9000n }] }, T0);
    let [s] = await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId));
    expect(s!.template).toMatchObject({ categoryKey: 'shopping', requiresPurchase: true, stops: [shop, home],
      items: [{ name: 'Rice', qty: 1, estUnitPriceMinor: '80000' }, { name: 'Milk', qty: 3, estUnitPriceMinor: '9000' }] });
    // Not buying any more: items go. Leaving places out keeps them.
    await updateSchedule(db(), ada.id, scheduleId, { ...edit, requiresPurchase: false, items: [] }, T0);
    [s] = await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId));
    expect(s!.template).toMatchObject({ requiresPurchase: false, items: [], stops: [shop, home] });

    // The saved Runner: only one of your own saved, available Runners can be chosen; null offers it to everyone.
    const rita = await makeUser(code, 'Rita');
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, offerFirstTo: rita.id }, T0), ErrandError, 'saved_runner_unavailable');
    await becomeRunner(db(), rita.id);
    await updateRunnerProfile(db(), rita.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [area.id] });
    await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, rita.id));
    // Saved as if after a past errand together (the trigger that checks that is skipped here).
    await db().transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(favouriteRunners).values({ customerId: ada.id, runnerId: rita.id, marketId: ada.marketId });
    });
    await updateSchedule(db(), ada.id, scheduleId, { ...edit, offerFirstTo: rita.id }, T0);
    expect((await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId)))[0]!.template).toMatchObject({ offerFirstTo: rita.id });
    // Rita stops being available: other edits still save and keep her (each run falls back to everyone, Q44).
    await db().update(runnerProfiles).set({ kycStatus: 'rejected' }).where(eq(runnerProfiles.userId, rita.id));
    await updateSchedule(db(), ada.id, scheduleId, { ...edit, title: 'Weekly shop (Mon)' }, T0);
    expect((await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId)))[0]!.template).toMatchObject({ title: 'Weekly shop (Mon)', offerFirstTo: rita.id });
    await updateSchedule(db(), ada.id, scheduleId, { ...edit, offerFirstTo: null }, T0);
    expect((await db().select().from(errandSchedules).where(eq(errandSchedules.id, scheduleId)))[0]!.template).toMatchObject({ offerFirstTo: null });
    await rejects(updateSchedule(db(), ada.id, scheduleId, { ...edit, offerFirstTo: rita.id }, T0), ErrandError, 'saved_runner_unavailable');
  });

  it('"Post this again": a finished errand of your own fills in a new one, without photos or status', async () => {
    const ada = await makeUser(code, 'Ada');
    const bo = await makeUser(code, 'Bo');
    const area = await areaOf(code);
    const { errandId } = await createErrand(db(), {
      customerId: ada.id, marketId: ada.marketId, categoryKey: 'shopping', title: 'Groceries for the week', description: 'The usual list', priceMinor: 150000n,
      requiresPurchase: true, items: [{ name: 'Rice', qty: 2, estUnitPriceMinor: 50000n }], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
      stops: [
        { kind: 'purchase', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Market stall 12', contactName: null, contactPhoneE164: null, instructions: 'Ask for Mama B' },
        { kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Green gate', contactName: 'Ada', contactPhoneE164: null, instructions: null },
      ],
    });
    expect(await errandCopy(db(), ada.claims, errandId)).toBeNull(); // still open: nothing to copy yet
    await cancelByCustomer(db(), ada.id, errandId, null);
    const c = await errandCopy(db(), ada.claims, errandId);
    expect(c).toMatchObject({ categoryKey: 'shopping', title: 'Groceries for the week', description: 'The usual list', priceMinor: 150000n, requiresPurchase: true,
      items: [{ name: 'Rice', qty: 2, estUnitPriceMinor: 50000n }], businessAccountId: null });
    expect(c!.stops.map((s) => [s.kind, s.landmark, s.instructions])).toEqual([['purchase', 'Market stall 12', 'Ask for Mama B'], ['dropoff', 'Green gate', null]]);
    expect(await errandCopy(db(), bo.claims, errandId)).toBeNull();
    expect(await errandCopy(db(), ada.claims, 'not-an-id')).toBeNull();
  });

  it('health alerts: once a day from 09:00, to ops, when the last 7 full days look wrong', async () => {
    const m = await market(code);
    const ops = await makeAdmin(code, ['ops']);
    const fin = await makeAdmin(code, ['finance']);
    // A random past day, so only this test's errands are in the window.
    const base = new Date(Date.UTC(1975 + Math.floor(Math.random() * 40), Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 27), 12));
    const day = localDate(base, tz);
    const at = (hhmm: string) => zonedLocalToUtc(`${day}T${hhmm}`, tz)!;
    const customer = await makeUser(code, 'Cora');
    const area = await areaOf(code);
    // 12 errands in the 7 days before, none taken: low fill, and the area needs Runners.
    for (let i = 0; i < 12; i++) {
      const { errandId } = await createErrand(db(), {
        customerId: customer.id, marketId: customer.marketId, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
        requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
        stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: null, contactPhoneE164: null, instructions: null }],
      });
      await db().update(errands).set({ publishedAt: new Date(at('00:00').getTime() - (1 + (i % 6)) * DAY + 3 * H) }).where(eq(errands.id, errandId));
    }

    expect(await healthAlertsDue(db(), at('08:30'), [m.id])).toEqual([]); // too early: not checked yet
    expect(await db().select().from(opsHealthChecks).where(and(eq(opsHealthChecks.marketId, m.id), eq(opsHealthChecks.day, day)))).toHaveLength(0);
    const [due] = await healthAlertsDue(db(), at('09:05'), [m.id]);
    expect(due).toMatchObject({ marketId: m.id, day });
    expect(due!.alerts.map((a) => a.kind)).toEqual(['low_fill', 'areas']);
    expect(due!.alerts[0]).toMatchObject({ kind: 'low_fill', posted: 12, fillRate: 0 });
    expect([...due!.areaNames.keys()]).toEqual([area.id]);
    expect(due!.opsIds).toContain(ops.id);
    expect(due!.opsIds).not.toContain(fin.id);
    expect(await healthAlertsDue(db(), at('15:00'), [m.id])).toEqual([]); // once a day
    await expectDbError(db().delete(opsHealthChecks).where(and(eq(opsHealthChecks.marketId, m.id), eq(opsHealthChecks.day, day))), /./);
  });
});
