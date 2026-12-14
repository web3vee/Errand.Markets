import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandSchedules, errands, serviceAreas } from '../../db/schema';
import { ErrandError } from '@/modules/errands/service';
import { createBusiness, inviteMember, removeMember, respondToInvite, setLimits } from '@/modules/business/service';
import { deleteAccount } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import {
  claimDueRuns, createSchedule, listSchedules, pauseSchedule, postRun, remindersDue, resumeSchedule, ScheduleError, skipNextRun, stopSchedule,
  type RuleInput, type TemplateInput,
} from '@/modules/schedules/service';
import { ALL_MARKET_CODES, firstAreaSlug } from '../fixtures/markets';
import { db, expectDbError, makeUser, market } from './helpers';

const H = 3_600_000, MIN = 60_000, DAY = 86_400_000;
/** A fixed timeline far from real time: Monday 1 March 2027, 00:00 UTC. */
const T0 = new Date('2027-03-01T00:00:00Z');

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function template(code: string, over: Partial<TemplateInput> = {}): Promise<TemplateInput> {
  const area = await areaOf(code);
  return {
    categoryKey: 'delivery', title: 'Weekly bread run', description: 'From the usual bakery', priceMinor: 100000n, requiresPurchase: false, items: [],
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Green gate by the pharmacy', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
    windowMinutes: 120, offerFirstTo: null, ...over,
  };
}
type Who = { id: string; marketId: string };
async function schedule(code: string, who: Who, rule: RuleInput, over: Partial<TemplateInput> = {}, opts: { businessId?: string | null; now?: Date } = {}) {
  return createSchedule(db(), { customerId: who.id, marketId: who.marketId, businessAccountId: opts.businessId ?? null, template: await template(code, over), rule }, opts.now ?? T0);
}
const weeklyMon = { kind: 'weekly' as const, weekdays: [1], localTime: '09:00', untilDate: null };
async function row(id: string) {
  const [s] = await db().select().from(errandSchedules).where(eq(errandSchedules.id, id));
  return s!;
}
const rejects = async (p: Promise<unknown>, cls: typeof ScheduleError | typeof ErrandError, code: string) => {
  await expect(p).rejects.toBeInstanceOf(cls);
  await expect(p).rejects.toMatchObject({ code });
};
/** Run the sweep's schedule step for these schedules at `now`. */
async function sweepAt(now: Date, ids: string[]) {
  const out = [];
  for (const run of await claimDueRuns(db(), now, ids)) out.push({ run, result: run.decision === 'post' ? await postRun(db(), run, now) : null });
  return out;
}

/** The one run a sweep claimed. */
async function onlyRun(now: Date, ids: string[]) {
  const out = await sweepAt(now, ids);
  expect(out).toHaveLength(1);
  return out[0]!;
}

describe.each(ALL_MARKET_CODES)('scheduled errands — %s', (code) => {
  it('checks a schedule when it is made, and keeps it private', async () => {
    const cora = await makeUser(code, 'Cora');
    const eve = await makeUser(code, 'Eve');
    await rejects(schedule(code, cora, { kind: 'weekly', weekdays: [], localTime: '09:00', untilDate: null }), ScheduleError, 'invalid_days');
    await rejects(schedule(code, cora, { kind: 'weekly', weekdays: [1], localTime: '9am', untilDate: null }), ScheduleError, 'invalid_time');
    await rejects(schedule(code, cora, { kind: 'weekly', weekdays: [1], localTime: '09:00', untilDate: '2027-02-30' }), ScheduleError, 'invalid_until');
    await rejects(schedule(code, cora, { kind: 'weekly', weekdays: [5], localTime: '09:00', untilDate: '2027-03-03' }), ScheduleError, 'no_runs');
    await rejects(schedule(code, cora, { kind: 'once', at: new Date(T0.getTime() + 2 * MIN) }), ScheduleError, 'invalid_time');
    await rejects(schedule(code, cora, { kind: 'once', at: new Date(T0.getTime() + 31 * DAY) }), ScheduleError, 'invalid_time');
    await rejects(schedule(code, cora, weeklyMon, { windowMinutes: 45 }), ScheduleError, 'invalid_window');
    // The errand itself is checked as if posted at the first run.
    await rejects(schedule(code, cora, weeklyMon, { categoryKey: 'nope' }), ErrandError, 'invalid_category');
    await rejects(schedule(code, cora, weeklyMon, { title: 'Email me at ada@example.com' }), ErrandError, 'contact_details');
    await rejects(schedule(code, cora, weeklyMon, { offerFirstTo: eve.id }), ErrandError, 'saved_runner_unavailable');

    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    const m = await market(code);
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: m.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(firstRunAt)).toBe('Mon 09:00');
    expect(await listSchedules(db(), cora.claims)).toMatchObject([{ id: scheduleId, title: 'Weekly bread run', status: 'active', nextRunAt: firstRunAt, priceMinor: 100000n, windowMinutes: 120 }]);
    expect(await listSchedules(db(), eve.claims)).toEqual([]);
    // Clients can't write; schedules aren't deleted.
    await expectDbError(asUser(db(), cora.claims, (tx) => tx.update(errandSchedules).set({ status: 'ended' }).where(eq(errandSchedules.id, scheduleId))), /permission denied/);
    await expectDbError(db().delete(errandSchedules).where(eq(errandSchedules.id, scheduleId)), /.+/);
    await stopSchedule(db(), cora.id, scheduleId);
  });

  it('posts each run as an ordinary errand, once, and moves on to the next week', async () => {
    const cora = await makeUser(code, 'Cora');
    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    expect(await sweepAt(new Date(firstRunAt.getTime() - MIN), [scheduleId])).toEqual([]); // not yet

    const at = new Date(firstRunAt.getTime() + 2 * MIN);
    const { run, result } = await onlyRun(at, [scheduleId]);
    expect(run.decision).toBe('post');
    expect(result).toMatchObject({ ok: true, outcome: { status: 'open' } });
    if (!result?.ok) throw new Error('expected a posted run');
    const [e] = await db().select().from(errands).where(eq(errands.id, result.outcome.errandId));
    expect(e).toMatchObject({ customerId: cora.id, scheduleId, title: 'Weekly bread run', status: 'open', windowKind: 'by_time' });
    expect(e!.windowEnd!.getTime()).toBe(at.getTime() + 120 * MIN);
    expect(await row(scheduleId)).toMatchObject({ status: 'active', runs: 1, lastErrandId: e!.id, lastSkipReason: null, nextRunAt: new Date(firstRunAt.getTime() + 7 * DAY) });
    expect(await sweepAt(at, [scheduleId])).toEqual([]); // claimed once only
    // The errand can't be moved to another schedule, or posted from someone else's.
    await expectDbError(db().update(errands).set({ scheduleId: null }).where(eq(errands.id, e!.id)), /cannot change/);
    await stopSchedule(db(), cora.id, scheduleId);
  });

  it('skips a run the sweep reaches too late, without posting a backlog', async () => {
    const cora = await makeUser(code, 'Cora');
    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    const late = new Date(firstRunAt.getTime() + 15 * DAY); // two runs missed
    const out = await sweepAt(late, [scheduleId]);
    expect(out.map((o) => o.run.decision)).toEqual(['missed']);
    const s = await row(scheduleId);
    expect(s).toMatchObject({ runs: 0, lastSkipReason: 'missed', lastErrandId: null, nextRunAt: new Date(firstRunAt.getTime() + 21 * DAY) });
    expect(await db().select().from(errands).where(eq(errands.scheduleId, scheduleId))).toEqual([]);
    await stopSchedule(db(), cora.id, scheduleId);
  });

  it('pause, resume, skip next, stop; a one-off ends after it runs', async () => {
    const cora = await makeUser(code, 'Cora');
    const eve = await makeUser(code, 'Eve');
    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    await rejects(pauseSchedule(db(), eve.id, scheduleId), ScheduleError, 'not_found');
    await pauseSchedule(db(), cora.id, scheduleId);
    expect(await sweepAt(new Date(firstRunAt.getTime() + MIN), [scheduleId])).toEqual([]); // paused: nothing
    // Resumed two weeks later: carries on from the next run, not the missed ones.
    const later = new Date(firstRunAt.getTime() + 14 * DAY + H);
    expect((await resumeSchedule(db(), cora.id, scheduleId, later)).nextRunAt).toEqual(new Date(firstRunAt.getTime() + 21 * DAY));
    await rejects(resumeSchedule(db(), cora.id, scheduleId), ScheduleError, 'not_paused');
    expect((await skipNextRun(db(), cora.id, scheduleId)).nextRunAt).toEqual(new Date(firstRunAt.getTime() + 28 * DAY));
    await stopSchedule(db(), cora.id, scheduleId);
    expect(await row(scheduleId)).toMatchObject({ status: 'ended', nextRunAt: null });
    await rejects(skipNextRun(db(), cora.id, scheduleId), ScheduleError, 'ended');
    await expectDbError(db().update(errandSchedules).set({ status: 'active', nextRunAt: T0 }).where(eq(errandSchedules.id, scheduleId)), /cannot restart/);

    const once = await schedule(code, cora, { kind: 'once', at: new Date(T0.getTime() + 3 * DAY) });
    const { result } = await onlyRun(new Date(T0.getTime() + 3 * DAY), [once.scheduleId]);
    expect(result).toMatchObject({ ok: true });
    expect(await row(once.scheduleId)).toMatchObject({ status: 'ended', nextRunAt: null, runs: 1 });
  });

  it('reminds the poster once, an hour ahead', async () => {
    const cora = await makeUser(code, 'Cora');
    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    expect(await remindersDue(db(), new Date(firstRunAt.getTime() - 2 * H), [scheduleId])).toEqual([]);
    const soon = new Date(firstRunAt.getTime() - 40 * MIN);
    expect(await remindersDue(db(), soon, [scheduleId])).toMatchObject([{ scheduleId, customerId: cora.id, title: 'Weekly bread run', dueAt: firstRunAt }]);
    expect(await remindersDue(db(), new Date(soon.getTime() + 10 * MIN), [scheduleId])).toEqual([]);
    await stopSchedule(db(), cora.id, scheduleId);
  });

  it('a saved Runner who is no longer available: posted to everyone instead', async () => {
    const cora = await makeUser(code, 'Cora');
    const gone = await makeUser(code, 'Gone');
    const { scheduleId, firstRunAt } = await schedule(code, cora, weeklyMon);
    // As if the Runner was saved when the schedule was made and has since become unavailable.
    await db().execute(sql`update errand_schedules set template = jsonb_set(template, '{offerFirstTo}', to_jsonb(${gone.id}::text)) where id = ${scheduleId}`);
    const { result } = await onlyRun(new Date(firstRunAt.getTime() + MIN), [scheduleId]);
    expect(result).toMatchObject({ ok: true, offeredToSavedRunner: false });
    const [e] = await db().select().from(errands).where(eq(errands.scheduleId, scheduleId));
    expect(e!.reservedFor).toBeNull();
    await stopSchedule(db(), cora.id, scheduleId);
  });

  it('team schedules: the budget is checked at each run; leaving the team ends the schedule', async () => {
    const ada = await makeUser(code, 'Ada');
    const pat = await makeUser(code, 'Pat');
    const val = await makeUser(code, 'Val');
    const { businessId } = await createBusiness(db(), ada.id, ada.marketId, 'Kola Foods');
    for (const [who, role] of [[pat, 'poster'], [val, 'viewer']] as const) {
      await respondToInvite(db(), who.id, (await inviteMember(db(), ada.id, businessId, who.phone, role)).inviteId, true);
    }
    await expect(schedule(code, val, weeklyMon, {}, { businessId })).rejects.toMatchObject({ code: 'business_not_allowed' });
    await setLimits(db(), ada.id, businessId, { monthlyBudgetMinor: 150000n, errandCapMinor: 120000n });
    await expect(schedule(code, pat, weeklyMon, { priceMinor: 130000n }, { businessId })).rejects.toMatchObject({ code: 'business_over_cap' });

    const { scheduleId, firstRunAt } = await schedule(code, pat, weeklyMon, {}, { businessId });
    const [first] = await sweepAt(new Date(firstRunAt.getTime() + MIN), [scheduleId]);
    expect(first!.result).toMatchObject({ ok: true });
    const [e] = await db().select().from(errands).where(eq(errands.scheduleId, scheduleId));
    expect(e!.businessAccountId).toBe(businessId);
    // Week 2, same month: 100 000 + 100 000 > 150 000.
    const [second] = await sweepAt(new Date(firstRunAt.getTime() + 7 * DAY + MIN), [scheduleId]);
    expect(second!.result).toEqual({ ok: false, reason: 'business_over_budget', ended: false });
    expect(await row(scheduleId)).toMatchObject({ status: 'active', lastSkipReason: 'business_over_budget' });
    // Removed from the team: it can never post again, so it ends.
    await removeMember(db(), ada.id, businessId, pat.id);
    const [third] = await sweepAt(new Date(firstRunAt.getTime() + 14 * DAY + MIN), [scheduleId]);
    expect(third!.result).toEqual({ ok: false, reason: 'business_not_allowed', ended: true });
    expect(await row(scheduleId)).toMatchObject({ status: 'ended', nextRunAt: null });
  });

  it('account deletion ends schedules and clears their templates; export lists them', async () => {
    const cora = await makeUser(code, 'Cora');
    const { scheduleId } = await schedule(code, cora, weeklyMon, { stops: (await template(code)).stops.map((s) => ({ ...s, contactName: 'Private Person' })) });
    const data = await exportAccountData(db(), cora.id);
    expect(data!.scheduledErrands).toMatchObject([{ id: scheduleId, title: 'Weekly bread run', kind: 'weekly', status: 'active' }]);
    expect((await deleteAccount(db(), cora.id)).ok).toBe(true);
    const s = await row(scheduleId);
    expect(s).toMatchObject({ status: 'ended', nextRunAt: null, template: {} });
  });
});
