import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandEvents, errandLocations, errands, handoverCodes, runnerProfiles, safetyAlerts, serviceAreas } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { exportAccountData } from '@/modules/identity/export';
import { acceptErrand, createErrand } from '@/modules/errands/service';
import { completeErrand, startErrand } from '@/modules/errands/fulfilment';
import { storeImage } from '@/modules/media/service';
import { CHECK_IN_ANSWER_MINUTES, CHECK_IN_FIRST_AFTER_MINUTES, HANDOVER_MAX_ATTEMPTS, LOCATION_RETENTION_DAYS, MIN_POINT_INTERVAL_SECONDS } from '@/modules/safety/domain/safety';
import {
  acknowledgeAlert, alertContacts, answerCheckIn, checkInsDue, getAlert, handoverCodeFor, handoverVerified, latestLocation, listAlerts, locationTrail,
  myActiveAlert, purgeOldLocations, raiseSos, recordLocation, resolveAlert, safetyStaffFor, trackingView, verifyHandover,
} from '@/modules/safety/service';
import { LocalObjectStore } from '@/providers/storage/local';
import { ALL_MARKET_CODES, firstAreaSlug, marketConfig, otherMarketCode } from '../fixtures/markets';
import { fund } from './pay-helpers';
import { db, expectDbError, makeAdmin, makeUser, market, randomMobile } from './helpers';

const MIN = 60_000;
const dir = `/tmp/claude-0/em-test-safety-${process.pid}`;
const store = new LocalObjectStore(dir);
afterAll(async () => { await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })); });

async function areaOf(code: string) {
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, firstAreaSlug(code))));
  return a!;
}
async function verifiedRunner(code: string, opts: { emergencyContact?: boolean; vehicle?: 'none' | 'motorbike' } = {}) {
  const u = await makeUser(code, 'Rita');
  await becomeRunner(db(), u.id);
  const contactPhone = opts.emergencyContact ? randomMobile(marketConfig(code).phoneRegions[0]!) : null;
  await updateRunnerProfile(db(), u.claims, {
    bio: null, vehicle: opts.vehicle ?? 'none', emergencyContactName: contactPhone ? 'Mum' : null, emergencyContactPhone: contactPhone, serviceAreaIds: [(await areaOf(code)).id],
  });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return { ...u, contactPhone };
}
async function proof(ownerId: string, code: string) {
  const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#4a7' } }).png().toBuffer();
  return (await storeImage(db(), store, { ownerId, marketId: (await market(code)).id, marketCode: code, kind: 'proof', bytes: new Uint8Array(png) })).id;
}

/** Customer + Runner with a paid errand, optionally started. The drop-off is pinned at the area centre. */
async function errandAt(code: string, stage: 'funded' | 'in_progress', runnerOpts: Parameters<typeof verifiedRunner>[1] = {}) {
  const customer = await makeUser(code, 'Cora');
  const runner = await verifiedRunner(code, runnerOpts);
  const area = await areaOf(code);
  const { errandId } = await createErrand(db(), {
    customerId: customer.id, marketId: customer.marketId, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: 'Ada', contactPhoneE164: null, instructions: null }],
  });
  await acceptErrand(db(), runner.id, errandId, 250000n);
  await fund(customer.id, errandId);
  if (stage === 'in_progress') await startErrand(db(), runner.id, errandId);
  return { customer, runner, errandId, area };
}
const near = (area: { centerLat: string | null; centerLng: string | null }, dLat = 0.01) => ({ lat: Number(area.centerLat) + dLat, lng: Number(area.centerLng), accuracyM: 15 });

describe.each(ALL_MARKET_CODES)('safety — %s', (code) => {
  it('starting an errand creates a handover code only the customer can read, and schedules the first check-in', async () => {
    const { customer, runner, errandId } = await errandAt(code, 'in_progress');
    const [e] = await db().select().from(errands).where(eq(errands.id, errandId));
    expect(e!.startedAt).toBeTruthy();
    expect(e!.checkInDueAt!.getTime() - e!.startedAt!.getTime()).toBe(CHECK_IN_FIRST_AFTER_MINUTES * MIN);
    const mine = await handoverCodeFor(db(), customer.claims, errandId);
    expect(mine?.code).toMatch(/^\d{4}$/);
    expect(await handoverCodeFor(db(), runner.claims, errandId)).toBeNull(); // RLS: never the Runner
    expect(await asUser(db(), runner.claims, (tx) => tx.select().from(handoverCodes))).toEqual([]);
    // The code can't be swapped for another one.
    await expectDbError(db().update(handoverCodes).set({ code: '0000' }).where(eq(handoverCodes.errandId, errandId)), /cannot change/);
  });

  it('live location: only the assigned Runner, only in progress; the customer sees the latest point until it is done', async () => {
    const { customer, runner, errandId, area } = await errandAt(code, 'funded', { vehicle: 'motorbike' });
    const stranger = await makeUser(code, 'Sam');
    const t0 = new Date();
    await expect(recordLocation(db(), runner.id, errandId, near(area), t0)).rejects.toMatchObject({ code: 'not_tracking' });
    await startErrand(db(), runner.id, errandId);
    await expect(recordLocation(db(), stranger.id, errandId, near(area), t0)).rejects.toMatchObject({ code: 'not_found' });
    await expect(recordLocation(db(), customer.id, errandId, near(area), t0)).rejects.toMatchObject({ code: 'not_found' });

    expect(await recordLocation(db(), runner.id, errandId, near(area, 0.02), t0)).toEqual({ kept: true });
    // Too soon after the last one: dropped, not an error.
    expect(await recordLocation(db(), runner.id, errandId, near(area, 0.03), new Date(t0.getTime() + 1000))).toEqual({ kept: false });
    const t1 = new Date(t0.getTime() + MIN_POINT_INTERVAL_SECONDS * 1000);
    expect(await recordLocation(db(), runner.id, errandId, near(area, 0.01), t1)).toEqual({ kept: true });

    const seen = await latestLocation(db(), customer.claims, errandId);
    expect(seen).toMatchObject({ lat: Number(area.centerLat) + 0.01, accuracyM: 15 });
    const view = await trackingView(db(), customer.claims, errandId, t1);
    expect(view).toMatchObject({ stale: false });
    expect(view!.km).toBeGreaterThan(0.5); // ~1.1 km north of the drop-off
    expect(view!.minutes).toBeGreaterThanOrEqual(1);
    expect(await latestLocation(db(), stranger.claims, errandId)).toBeNull();

    // A point can't be written for someone else, or edited afterwards.
    await expectDbError(db().insert(errandLocations).values({ marketId: runner.marketId, errandId, runnerId: stranger.id, lat: '1', lng: '1' }), /only the assigned Runner/);
    await expectDbError(db().update(errandLocations).set({ lat: '1' }).where(eq(errandLocations.errandId, errandId)), /cannot be changed/);

    // Done: the customer stops seeing it; the Runner still sees their own; sharing stops.
    await completeErrand(db(), runner.id, errandId, { proofMediaIds: [await proof(runner.id, code)], receiptMediaIds: [], itemActualMinor: null });
    expect(await latestLocation(db(), customer.claims, errandId)).toBeNull();
    expect(await latestLocation(db(), runner.claims, errandId)).not.toBeNull();
    await expect(recordLocation(db(), runner.id, errandId, near(area), new Date(t1.getTime() + MIN))).rejects.toMatchObject({ code: 'not_tracking' });

    // Staff of the market see the trail; staff of another market don't.
    const ops = await makeAdmin(code, ['ops']);
    const elsewhere = await makeAdmin(otherMarketCode(code), ['support']);
    expect(await locationTrail(db(), ops.claims, errandId)).toHaveLength(2);
    expect(await locationTrail(db(), elsewhere.claims, errandId)).toEqual([]);
    // The Runner's export includes what they shared.
    expect((await exportAccountData(db(), runner.id))!.locationsShared).toHaveLength(2);
  });

  it('handover code: wrong tries are counted and lock; the right one is recorded on completion', async () => {
    const { customer, runner, errandId } = await errandAt(code, 'in_progress');
    const { code: right } = (await handoverCodeFor(db(), customer.claims, errandId))!;
    const wrong = right === '0000' ? '1111' : '0000';
    await expect(verifyHandover(db(), customer.id, errandId, right)).rejects.toMatchObject({ code: 'not_found' });
    expect(await verifyHandover(db(), runner.id, errandId, wrong)).toBe('wrong');
    expect((await handoverVerified(db(), errandId))!.attempts).toBe(1);
    expect(await verifyHandover(db(), runner.id, errandId, right)).toBe('verified');
    expect(await verifyHandover(db(), runner.id, errandId, wrong)).toBe('already_verified');
    await completeErrand(db(), runner.id, errandId, { proofMediaIds: [await proof(runner.id, code)], receiptMediaIds: [], itemActualMinor: null });
    const [ev] = await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, errandId), eq(errandEvents.event, 'completed')));
    expect(ev!.data).toMatchObject({ handover: 'verified' });

    // Another errand: too many wrong codes lock it; completing then shows "not verified".
    const other = await errandAt(code, 'in_progress');
    const otherCode = (await handoverCodeFor(db(), other.customer.claims, other.errandId))!.code;
    const bad = otherCode === '0000' ? '1111' : '0000';
    for (let i = 0; i < HANDOVER_MAX_ATTEMPTS; i++) expect(await verifyHandover(db(), other.runner.id, other.errandId, bad)).toBe('wrong');
    expect(await verifyHandover(db(), other.runner.id, other.errandId, otherCode)).toBe('locked');
    await completeErrand(db(), other.runner.id, other.errandId, { proofMediaIds: [await proof(other.runner.id, code)], receiptMediaIds: [], itemActualMinor: null });
    const [ev2] = await db().select().from(errandEvents).where(and(eq(errandEvents.errandId, other.errandId), eq(errandEvents.event, 'completed')));
    expect(ev2!.data).toMatchObject({ handover: 'not_verified' });
  });

  it('"Get help": staff see it, the other party never does; one open alert per person; staff handle it', async () => {
    const { customer, runner, errandId, area } = await errandAt(code, 'in_progress', { emergencyContact: true });
    const stranger = await makeUser(code, 'Sam');
    const ops = await makeAdmin(code, ['ops']);
    const support = await makeAdmin(code, ['support']);
    const finance = await makeAdmin(code, ['finance']);
    const elsewhere = await makeAdmin(otherMarketCode(code), ['ops']);
    await recordLocation(db(), runner.id, errandId, near(area, 0.005));

    await expect(raiseSos(db(), stranger.id, errandId, { point: null, note: null })).rejects.toMatchObject({ code: 'not_found' });

    // Customer, from their phone's position.
    const c = await raiseSos(db(), customer.id, errandId, { point: { lat: 9.1, lng: 7.4, accuracyM: 20 }, note: '  Runner is being aggressive  ' });
    expect(c).toMatchObject({ existing: false, raisedRole: 'customer', contact: null });
    expect((await raiseSos(db(), customer.id, errandId, { point: null, note: null }))).toMatchObject({ existing: true, alertId: c.alertId });
    expect(await myActiveAlert(db(), customer.claims, errandId)).toMatchObject({ id: c.alertId, note: 'Runner is being aggressive', lat: '9.100000' });
    expect(await myActiveAlert(db(), runner.claims, errandId)).toBeNull(); // RLS: the Runner can't see it
    expect(await asUser(db(), runner.claims, (tx) => tx.select().from(safetyAlerts))).toEqual([]);
    // Nothing on the shared timeline either.
    const events = await db().select({ e: errandEvents.event }).from(errandEvents).where(eq(errandEvents.errandId, errandId));
    expect(events.map((x) => x.e).join(',')).not.toMatch(/sos|safety|alert/);

    // Runner, without a position: falls back to their last point and returns their emergency contact.
    const r = await raiseSos(db(), runner.id, errandId, { point: null, note: null });
    expect(r.contact).toMatchObject({ name: 'Mum', phone: runner.contactPhone });
    expect(r.point!.lat).toBeCloseTo(Number(area.centerLat) + 0.005, 6);
    expect(r.point!.lng).toBeCloseTo(Number(area.centerLng), 6);

    // Who hears about it: ops and support of this market (and all-market admins), not finance or other markets.
    const staff = await safetyStaffFor(db(), runner.marketId);
    expect(staff).toEqual(expect.arrayContaining([ops.id, support.id]));
    expect(staff).not.toContain(finance.id);
    expect(staff).not.toContain(elsewhere.id);
    const listed = await listAlerts(db(), support.claims, { status: 'active', marketIds: [runner.marketId] });
    expect(listed.map((x) => x.a.id)).toEqual(expect.arrayContaining([c.alertId, r.alertId]));
    expect(await listAlerts(db(), elsewhere.claims, { status: 'all', marketIds: 'all' }).then((x) => x.filter((y) => y.a.errandId === errandId))).toEqual([]);
    expect(await getAlert(db(), finance.claims, c.alertId)).toBeNull();
    const contacts = await alertContacts(db(), { customerId: customer.id, runnerId: runner.id });
    expect(contacts).toMatchObject({ customer: { phone: customer.phone }, runner: { phone: runner.phone }, emergencyContact: { phone: runner.contactPhone } });

    // Handling: scope, acknowledge once, resolve needs a note and is final; every step is audited.
    const otherScope = (await market(otherMarketCode(code))).id;
    await expect(acknowledgeAlert(db(), { adminId: elsewhere.id, adminScope: [otherScope], alertId: c.alertId })).rejects.toMatchObject({ code: 'out_of_scope' });
    expect(await acknowledgeAlert(db(), { adminId: ops.id, adminScope: [runner.marketId], alertId: c.alertId })).toMatchObject({ raisedBy: customer.id });
    await expect(acknowledgeAlert(db(), { adminId: support.id, adminScope: [runner.marketId], alertId: c.alertId })).rejects.toMatchObject({ code: 'already_acknowledged' });
    await expect(resolveAlert(db(), { adminId: ops.id, adminScope: [runner.marketId], alertId: c.alertId, note: '  ' })).rejects.toMatchObject({ code: 'note_required' });
    await resolveAlert(db(), { adminId: ops.id, adminScope: [runner.marketId], alertId: c.alertId, note: 'Called both; customer safe, errand cancelled' });
    await expect(resolveAlert(db(), { adminId: ops.id, adminScope: [runner.marketId], alertId: c.alertId, note: 'again' })).rejects.toMatchObject({ code: 'already_resolved' });
    // Resolving straight from open records who picked it up too.
    const resolvedR = await resolveAlert(db(), { adminId: support.id, adminScope: 'all', alertId: r.alertId, note: 'False alarm, pocket press' });
    expect(resolvedR.raisedBy).toBe(runner.id);
    const [rr] = await db().select().from(safetyAlerts).where(eq(safetyAlerts.id, r.alertId));
    expect(rr).toMatchObject({ status: 'resolved', acknowledgedBy: support.id, resolvedBy: support.id });
    const audits = (await db().execute(sql`select action from admin_audit_log where subject_type = 'safety_alert' and subject_id in (${c.alertId}, ${r.alertId}) order by created_at`)) as unknown as { action: string }[];
    expect(audits.map((a) => a.action)).toEqual(['safety.acknowledge', 'safety.resolve', 'safety.resolve']);
    // Alerts are records: no edits to what was reported, no deletes.
    await expectDbError(db().update(safetyAlerts).set({ note: 'changed' }).where(eq(safetyAlerts.id, c.alertId)), /only the handling/);
    await expectDbError(db().delete(safetyAlerts).where(eq(safetyAlerts.id, c.alertId)), /kept for the record/);
    // Resolved → the person can ask again.
    expect(await raiseSos(db(), customer.id, errandId, { point: null, note: null })).toMatchObject({ existing: false });
    expect((await exportAccountData(db(), customer.id))!.safetyAlertsRaised).toHaveLength(2);
  });

  it('"Get help" needs a paid errand', async () => {
    const customer = await makeUser(code, 'Cora');
    const area = await areaOf(code);
    const { errandId } = await createErrand(db(), {
      customerId: customer.id, marketId: customer.marketId, categoryKey: 'delivery', title: 'Open errand', description: 'x', priceMinor: 100000n,
      requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
      stops: [{ kind: 'dropoff', serviceAreaId: area.id, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
    });
    await expect(raiseSos(db(), customer.id, errandId, { point: null, note: null })).rejects.toMatchObject({ code: 'wrong_status' });
  });

  it('check-ins: asked when due, cleared by "I\'m OK", unanswered → one alert for staff', async () => {
    const { runner, errandId, area } = await errandAt(code, 'in_progress');
    await recordLocation(db(), runner.id, errandId, near(area));
    const [e] = await db().select().from(errands).where(eq(errands.id, errandId));
    const due = e!.checkInDueAt!;
    const mine = (r: Awaited<ReturnType<typeof checkInsDue>>) => ({ prompts: r.prompts.filter((p) => p.errandId === errandId), alerts: r.alerts.filter((a) => a.errandId === errandId) });

    expect(mine(await checkInsDue(db(), new Date(due.getTime() - MIN)))).toEqual({ prompts: [], alerts: [] });
    expect(mine(await checkInsDue(db(), due)).prompts).toHaveLength(1);
    expect(mine(await checkInsDue(db(), new Date(due.getTime() + MIN)))).toEqual({ prompts: [], alerts: [] }); // asked once
    await expect(answerCheckIn(db(), (await makeUser(code)).id, errandId)).rejects.toMatchObject({ code: 'not_found' });
    const { nextAt } = await answerCheckIn(db(), runner.id, errandId, new Date(due.getTime() + 2 * MIN));

    // Asked again later; no answer → alert with the Runner's last point.
    expect(mine(await checkInsDue(db(), nextAt)).prompts).toHaveLength(1);
    const late = new Date(nextAt.getTime() + CHECK_IN_ANSWER_MINUTES * MIN);
    const escalated = mine(await checkInsDue(db(), late));
    expect(escalated.alerts).toHaveLength(1);
    const [alert] = await db().select().from(safetyAlerts).where(eq(safetyAlerts.id, escalated.alerts[0]!.alertId));
    expect(alert).toMatchObject({ kind: 'missed_check_in', raisedBy: null, status: 'open', lat: near(area).lat.toFixed(6) });

    // Missing the next one too joins the open alert instead of opening another.
    const [after] = await db().select().from(errands).where(eq(errands.id, errandId));
    await checkInsDue(db(), after!.checkInDueAt!);
    expect(mine(await checkInsDue(db(), new Date(after!.checkInDueAt!.getTime() + CHECK_IN_ANSWER_MINUTES * MIN))).alerts).toEqual([]);
    expect(await db().select().from(safetyAlerts).where(and(eq(safetyAlerts.errandId, errandId), eq(safetyAlerts.kind, 'missed_check_in')))).toHaveLength(1);
  });

  it('old location points are purged after the retention period', async () => {
    const { runner, errandId, area } = await errandAt(code, 'in_progress');
    const now = new Date();
    const old = new Date(now.getTime() - (LOCATION_RETENTION_DAYS + 1) * 86_400_000);
    await db().insert(errandLocations).values({ marketId: runner.marketId, errandId, runnerId: runner.id, lat: '1.5', lng: '1.5', recordedAt: old });
    await recordLocation(db(), runner.id, errandId, near(area), now);
    expect(await purgeOldLocations(db(), now)).toBeGreaterThanOrEqual(1);
    const left = await db().select().from(errandLocations).where(eq(errandLocations.errandId, errandId));
    expect(left).toHaveLength(1);
    expect(left[0]!.recordedAt.getTime()).toBe(now.getTime());
  });
});
