/**
 * Safety during an errand (docs/architecture/15-safety.md): live location while in progress, "Get help"
 * alerts, Runner check-ins, and the handover code.
 *
 * Nothing here is written to errand_events: the errand timeline is shown to BOTH parties, and the other
 * side must never learn that someone asked for help. Alerts keep their own record instead.
 */
import { randomInt } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { adminGrants, errandLocations, errands, errandStops, handoverCodes, places, runnerProfiles, safetyAlerts, userRoles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { partyOf } from '@/modules/errands/domain/fulfilment';
import {
  checkHandover, checkInStep, distanceAndEta, firstCheckInDue, isStale, mapLink, handoverCode, LOCATION_RETENTION_DAYS, nextCheckInDue, NOTE_MAX, pointDue, SOS_STATUSES, TRACKING_STATUS,
  type HandoverCheck, type LocationPoint, type SafetyParty,
} from './domain/safety';

export class SafetyError extends Error {
  constructor(public readonly code: string) { super(code); }
}

type ErrandRow = typeof errands.$inferSelect;
const UUID = /^[0-9a-f-]{36}$/;

async function lockErrand(tx: Tx, errandId: string): Promise<ErrandRow> {
  if (!UUID.test(errandId)) throw new SafetyError('not_found');
  const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
  if (!e) throw new SafetyError('not_found');
  return e;
}
const num = (v: string | null) => (v === null ? null : Number(v));

// ── Starting an errand (called from fulfilment.startErrand, same transaction) ──
/** Sets up safety for an errand the Runner has just started: the first check-in and the handover code. */
export async function onErrandStarted(tx: Tx, e: { id: string; marketId: string; windowEnd: Date | null }, now: Date) {
  await tx.update(errands).set({ checkInDueAt: firstCheckInDue({ startedAt: now, windowEnd: e.windowEnd }), checkInPromptedAt: null }).where(eq(errands.id, e.id));
  // Kept if the errand is restarted by another Runner after a back-out: the customer's code doesn't change.
  await tx.insert(handoverCodes).values({ errandId: e.id, marketId: e.marketId, code: handoverCode(randomInt) }).onConflictDoNothing();
}

// ── Live location ────────────────────────────────────────────────────────────
/**
 * A point from the assigned Runner's device. Only while the errand is in progress; points arriving
 * faster than the minimum interval are dropped (`kept: false`), not treated as errors.
 */
export async function recordLocation(db: Db, runnerId: string, errandId: string, p: LocationPoint, now = new Date()) {
  return asSystem(db, 'safety.recordLocation (assigned runner checked)', async (tx) => {
    if (!UUID.test(errandId)) throw new SafetyError('not_found');
    const [e] = await tx.select({ runnerId: errands.runnerId, marketId: errands.marketId, status: errands.status }).from(errands).where(eq(errands.id, errandId));
    if (!e || e.runnerId !== runnerId) throw new SafetyError('not_found');
    if (e.status !== TRACKING_STATUS) throw new SafetyError('not_tracking');
    const [last] = await tx.select({ at: errandLocations.recordedAt }).from(errandLocations)
      .where(eq(errandLocations.errandId, errandId)).orderBy(desc(errandLocations.recordedAt)).limit(1);
    if (!pointDue(last?.at ?? null, now)) return { kept: false };
    await tx.insert(errandLocations).values({ marketId: e.marketId, errandId, runnerId, lat: String(p.lat), lng: String(p.lng), accuracyM: p.accuracyM, recordedAt: now });
    return { kept: true };
  });
}

/** The latest point the viewer may see (RLS: the Runner; the customer only while in progress; staff). */
export async function latestLocation(db: Db, claims: JwtClaims, errandId: string) {
  if (!UUID.test(errandId)) return null;
  const [p] = await asUser(db, claims, (tx) => tx.select().from(errandLocations)
    .where(eq(errandLocations.errandId, errandId)).orderBy(desc(errandLocations.recordedAt)).limit(1));
  return p ? { lat: Number(p.lat), lng: Number(p.lng), accuracyM: p.accuracyM, recordedAt: p.recordedAt } : null;
}

/**
 * What the customer's page shows: the Runner's latest point, how old it is, and roughly how far they
 * are from the last stop. Null when the viewer can't see a point (RLS) or none has been shared.
 */
export async function trackingView(db: Db, claims: JwtClaims, errandId: string, now = new Date()) {
  const point = await latestLocation(db, claims, errandId);
  if (!point) return null;
  const [dest] = await asUser(db, claims, (tx) => tx.select({ lat: places.lat, lng: places.lng }).from(errandStops)
    .innerJoin(places, eq(places.id, errandStops.placeId)).where(eq(errandStops.errandId, errandId)).orderBy(desc(errandStops.seq)).limit(1));
  const [vehicle] = await asSystem(db, 'safety.trackingView vehicle (viewer may see the point)', (tx) => tx.select({ v: runnerProfiles.vehicle }).from(errands)
    .innerJoin(runnerProfiles, eq(runnerProfiles.userId, errands.runnerId)).where(eq(errands.id, errandId)));
  const toDest = dest ? distanceAndEta(point, { lat: Number(dest.lat), lng: Number(dest.lng) }, vehicle?.v ?? 'none') : null;
  return {
    lat: point.lat, lng: point.lng, accuracyM: point.accuracyM, recordedAt: point.recordedAt.toISOString(),
    stale: isStale(point.recordedAt, now), km: toDest?.km ?? null, minutes: toDest?.minutes ?? null, mapUrl: mapLink(point),
  };
}

/** Recent points, newest first (staff, during an alert). */
export async function locationTrail(db: Db, claims: JwtClaims, errandId: string, limit = 30) {
  const rows = await asUser(db, claims, (tx) => tx.select().from(errandLocations)
    .where(eq(errandLocations.errandId, errandId)).orderBy(desc(errandLocations.recordedAt)).limit(limit));
  return rows.map((p) => ({ id: p.id, lat: Number(p.lat), lng: Number(p.lng), accuracyM: p.accuracyM, recordedAt: p.recordedAt }));
}

/** Sweep: delete points past the retention period (alerts keep their own snapshot of where it happened). */
export async function purgeOldLocations(db: Db, now = new Date()) {
  const cutoff = new Date(now.getTime() - LOCATION_RETENTION_DAYS * 86_400_000);
  const rows = await asSystem(db, 'safety.purgeOldLocations sweeper', (tx) =>
    tx.delete(errandLocations).where(lt(errandLocations.recordedAt, cutoff)).returning({ id: errandLocations.id }));
  return rows.length;
}

// ── Handover code ────────────────────────────────────────────────────────────
/** The code, for the customer (RLS: the customer and staff only; never the Runner). */
export async function handoverCodeFor(db: Db, claims: JwtClaims, errandId: string) {
  const [h] = await asUser(db, claims, (tx) => tx.select().from(handoverCodes).where(eq(handoverCodes.errandId, errandId)));
  return h ? { code: h.code, verifiedAt: h.verifiedAt } : null;
}

/** Whether the handover was confirmed with the code (no code itself: safe to show the Runner). */
export async function handoverVerified(db: Db, errandId: string) {
  const [h] = await asSystem(db, 'safety.handoverVerified (status only)', (tx) =>
    tx.select({ verifiedAt: handoverCodes.verifiedAt, attempts: handoverCodes.attempts }).from(handoverCodes).where(eq(handoverCodes.errandId, errandId)));
  return h ? { verified: h.verifiedAt !== null, verifiedAt: h.verifiedAt, attempts: h.attempts } : null;
}

/**
 * The Runner enters the code they were given at the door. Runs in its own transaction, so a wrong
 * attempt is counted even though marking the errand done then stops.
 */
export async function verifyHandover(db: Db, runnerId: string, errandId: string, entered: string, now = new Date()): Promise<HandoverCheck> {
  return asSystem(db, 'safety.verifyHandover (assigned runner checked)', async (tx) => {
    const e = await lockErrand(tx, errandId);
    if (e.runnerId !== runnerId) throw new SafetyError('not_found');
    if (e.status !== 'in_progress') throw new SafetyError('wrong_status');
    const [h] = await tx.select().from(handoverCodes).where(eq(handoverCodes.errandId, errandId)).for('update');
    if (!h) throw new SafetyError('not_found');
    const result = checkHandover({ code: h.code, entered, attempts: h.attempts, verifiedAt: h.verifiedAt });
    if (result === 'verified') await tx.update(handoverCodes).set({ verifiedAt: now }).where(eq(handoverCodes.errandId, errandId));
    if (result === 'wrong') await tx.update(handoverCodes).set({ attempts: h.attempts + 1 }).where(eq(handoverCodes.errandId, errandId));
    return result;
  });
}

// ── Check-ins ────────────────────────────────────────────────────────────────
/** The Runner answers "I'm OK": the question clears and the next one is scheduled. */
export async function answerCheckIn(db: Db, runnerId: string, errandId: string, now = new Date()) {
  return asSystem(db, 'safety.answerCheckIn (assigned runner checked)', async (tx) => {
    const e = await lockErrand(tx, errandId);
    if (e.runnerId !== runnerId) throw new SafetyError('not_found');
    if (e.status !== 'in_progress') throw new SafetyError('wrong_status');
    const next = nextCheckInDue(now);
    await tx.update(errands).set({ checkInPromptedAt: null, checkInDueAt: next }).where(eq(errands.id, e.id));
    return { nextAt: next };
  });
}

type CheckInOut = { errandId: string; marketId: string; runnerId: string; customerId: string; title: string };

/**
 * Sweep: ask Runners whose check-in is due, and turn unanswered ones into an alert for staff.
 * After escalating, the Runner is asked again later (staff may already be calling them).
 */
export async function checkInsDue(db: Db, now = new Date()) {
  return asSystem(db, 'safety.checkIns sweeper', async (tx) => {
    const rows = await tx.select().from(errands)
      .where(and(eq(errands.status, 'in_progress'), or(and(isNull(errands.checkInPromptedAt), lte(errands.checkInDueAt, now)), isNotNull(errands.checkInPromptedAt))))
      .for('update', { skipLocked: true });
    const prompts: CheckInOut[] = [];
    const alerts: (CheckInOut & { alertId: string })[] = [];
    for (const e of rows) {
      const step = checkInStep({ dueAt: e.checkInDueAt, promptedAt: e.checkInPromptedAt, now });
      if (!step || !e.runnerId) continue;
      const out = { errandId: e.id, marketId: e.marketId, runnerId: e.runnerId, customerId: e.customerId, title: e.title };
      if (step === 'prompt') {
        await tx.update(errands).set({ checkInPromptedAt: now }).where(eq(errands.id, e.id));
        prompts.push(out);
        continue;
      }
      const [last] = await tx.select({ lat: errandLocations.lat, lng: errandLocations.lng }).from(errandLocations)
        .where(eq(errandLocations.errandId, e.id)).orderBy(desc(errandLocations.recordedAt)).limit(1);
      const alertId = uuidv7();
      // One open missed-check-in alert per errand (partial unique index): a repeat miss joins the open one.
      const inserted = await tx.insert(safetyAlerts).values({ id: alertId, marketId: e.marketId, errandId: e.id, kind: 'missed_check_in', lat: last?.lat ?? null, lng: last?.lng ?? null })
        .onConflictDoNothing().returning({ id: safetyAlerts.id });
      await tx.update(errands).set({ checkInPromptedAt: null, checkInDueAt: nextCheckInDue(now) }).where(eq(errands.id, e.id));
      if (inserted.length) alerts.push({ ...out, alertId });
    }
    return { prompts, alerts };
  });
}

// ── "Get help" ───────────────────────────────────────────────────────────────
/**
 * The customer or the assigned Runner asks for help. Staff are alerted; for a Runner, their emergency
 * contact too (the caller sends that SMS). The other party is not told. Pressing it again while an
 * alert is still open returns that alert (`existing: true`) instead of opening another.
 */
export async function raiseSos(db: Db, userId: string, errandId: string, input: { point: LocationPoint | null; note: string | null }, now = new Date()) {
  const note = input.note?.trim().slice(0, NOTE_MAX) || null;
  return asSystem(db, 'safety.raiseSos (participant checked)', async (tx) => {
    const e = await lockErrand(tx, errandId);
    const role: SafetyParty | null = partyOf(e, userId);
    if (!role) throw new SafetyError('not_found');
    if (!SOS_STATUSES.includes(e.status)) throw new SafetyError('wrong_status');
    const base = { errandId: e.id, marketId: e.marketId, title: e.title, raisedBy: userId, raisedRole: role, customerId: e.customerId, runnerId: e.runnerId };
    const [open] = await tx.select({ id: safetyAlerts.id }).from(safetyAlerts)
      .where(and(eq(safetyAlerts.errandId, e.id), eq(safetyAlerts.raisedBy, userId), eq(safetyAlerts.kind, 'sos'), ne(safetyAlerts.status, 'resolved')));
    if (open) return { ...base, alertId: open.id, existing: true, contact: null, point: null };
    // No position from the device: fall back to the Runner's last shared point (staff need somewhere to start).
    let point: { lat: number; lng: number } | null = input.point;
    if (!point) {
      const [last] = await tx.select({ lat: errandLocations.lat, lng: errandLocations.lng }).from(errandLocations)
        .where(eq(errandLocations.errandId, e.id)).orderBy(desc(errandLocations.recordedAt)).limit(1);
      point = last ? { lat: Number(last.lat), lng: Number(last.lng) } : null;
    }
    const alertId = uuidv7();
    await tx.insert(safetyAlerts).values({
      id: alertId, marketId: e.marketId, errandId: e.id, kind: 'sos', raisedBy: userId, raisedRole: role, note, createdAt: now,
      lat: point ? String(point.lat) : null, lng: point ? String(point.lng) : null,
    });
    let contact: { name: string | null; phone: string; runnerName: string | null } | null = null;
    if (role === 'runner') {
      const [rp] = await tx.select({ name: runnerProfiles.emergencyContactName, phone: runnerProfiles.emergencyContactPhone, runnerName: users.displayName })
        .from(runnerProfiles).innerJoin(users, eq(users.id, runnerProfiles.userId)).where(eq(runnerProfiles.userId, userId));
      if (rp?.phone) contact = { name: rp.name, phone: rp.phone, runnerName: rp.runnerName };
    }
    return { ...base, alertId, existing: false, contact, point };
  });
}

export async function markContactNotified(db: Db, alertId: string, now = new Date()) {
  await asSystem(db, 'safety.markContactNotified', (tx) => tx.update(safetyAlerts).set({ contactNotifiedAt: now }).where(eq(safetyAlerts.id, alertId)));
}

/** The viewer's own unresolved alert on this errand, if any (RLS: own alerts only). */
export async function myActiveAlert(db: Db, claims: JwtClaims, errandId: string) {
  const [a] = await asUser(db, claims, (tx) => tx.select().from(safetyAlerts)
    .where(and(eq(safetyAlerts.errandId, errandId), eq(safetyAlerts.raisedBy, claims.sub), ne(safetyAlerts.status, 'resolved')))
    .orderBy(desc(safetyAlerts.createdAt)).limit(1));
  return a ?? null;
}

// ── Staff ────────────────────────────────────────────────────────────────────
/** Admins who handle safety alerts in a market: ops or support (or super), active. */
export async function safetyStaffFor(db: Db, marketId: string) {
  const rows = await asSystem(db, 'safety.staff list (notifications)', (tx) => tx.selectDistinct({ id: adminGrants.userId }).from(adminGrants)
    .innerJoin(userRoles, and(eq(userRoles.userId, adminGrants.userId), eq(userRoles.role, 'admin'), eq(userRoles.status, 'active')))
    .innerJoin(users, and(eq(users.id, adminGrants.userId), eq(users.status, 'active')))
    .where(and(isNull(adminGrants.revokedAt), or(isNull(adminGrants.marketId), eq(adminGrants.marketId, marketId)),
      sql`('ops' = any(${adminGrants.permissions}) or 'support' = any(${adminGrants.permissions}) or 'super' = any(${adminGrants.permissions}))`)));
  return rows.map((r) => r.id);
}

export type AlertFilter = 'active' | 'resolved' | 'all';

/** Alerts visible to an admin (RLS: ops/support in their markets). Unresolved first, then newest. */
export async function listAlerts(db: Db, claims: JwtClaims, opts: { status: AlertFilter; marketIds: 'all' | string[] }) {
  return asUser(db, claims, async (tx) => {
    const conds = [];
    if (opts.status === 'active') conds.push(ne(safetyAlerts.status, 'resolved'));
    if (opts.status === 'resolved') conds.push(eq(safetyAlerts.status, 'resolved'));
    if (opts.marketIds !== 'all') {
      if (!opts.marketIds.length) return [];
      conds.push(inArray(safetyAlerts.marketId, opts.marketIds));
    }
    return tx.select({ a: safetyAlerts, title: errands.title, errandStatus: errands.status }).from(safetyAlerts)
      .innerJoin(errands, eq(errands.id, safetyAlerts.errandId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(sql`case when ${safetyAlerts.status} = 'open' then 0 when ${safetyAlerts.status} = 'acknowledged' then 1 else 2 end`, desc(safetyAlerts.createdAt))
      .limit(200);
  });
}

export async function getAlert(db: Db, claims: JwtClaims, alertId: string) {
  if (!UUID.test(alertId)) return null;
  const [a] = await asUser(db, claims, (tx) => tx.select().from(safetyAlerts).where(eq(safetyAlerts.id, alertId)));
  return a ?? null;
}

/**
 * Who to call, for staff on an alert they can already see: both parties' numbers and the Runner's
 * emergency contact. Read as the system because staff RLS on runner profiles is ops-only.
 */
export async function alertContacts(db: Db, errand: { customerId: string; runnerId: string | null }) {
  return asSystem(db, 'safety.alertContacts (admin, alert visibility checked by caller)', async (tx) => {
    const ids = [errand.customerId, ...(errand.runnerId ? [errand.runnerId] : [])];
    const people = await tx.select({ id: users.id, name: users.displayName, phone: users.phoneE164 }).from(users).where(inArray(users.id, ids));
    const [rp] = errand.runnerId
      ? await tx.select({ name: runnerProfiles.emergencyContactName, phone: runnerProfiles.emergencyContactPhone, vehicle: runnerProfiles.vehicle })
        .from(runnerProfiles).where(eq(runnerProfiles.userId, errand.runnerId))
      : [];
    const byId = new Map(people.map((p) => [p.id, p]));
    return {
      customer: byId.get(errand.customerId) ?? null,
      runner: errand.runnerId ? byId.get(errand.runnerId) ?? null : null,
      emergencyContact: rp?.phone ? { name: rp.name, phone: rp.phone } : null,
      vehicle: rp?.vehicle ?? null,
    };
  });
}

type StaffInput = { adminId: string; adminScope: 'all' | string[]; alertId: string };

async function lockAlert(tx: Tx, input: StaffInput) {
  if (!UUID.test(input.alertId)) throw new SafetyError('not_found');
  const [a] = await tx.select().from(safetyAlerts).where(eq(safetyAlerts.id, input.alertId)).for('update');
  if (!a) throw new SafetyError('not_found');
  if (input.adminScope !== 'all' && !input.adminScope.includes(a.marketId)) throw new SafetyError('out_of_scope');
  if (a.status === 'resolved') throw new SafetyError('already_resolved');
  const [e] = await tx.select({ title: errands.title }).from(errands).where(eq(errands.id, a.errandId));
  return { a, title: e?.title ?? '' };
}
const audit = (tx: Tx, adminId: string, marketId: string, action: string, alertId: string, data: Record<string, unknown>) =>
  tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
    values (${adminId}, ${marketId}, ${action}, 'safety_alert', ${alertId}, ${JSON.stringify(data)}::jsonb)`);

/** "I'm on it": tells the person who asked that someone is handling it. */
export async function acknowledgeAlert(db: Db, input: StaffInput, now = new Date()) {
  return asSystem(db, 'safety.acknowledge (admin, scope checked)', async (tx) => {
    const { a, title } = await lockAlert(tx, input);
    if (a.status !== 'open') throw new SafetyError('already_acknowledged');
    await tx.update(safetyAlerts).set({ status: 'acknowledged', acknowledgedBy: input.adminId, acknowledgedAt: now }).where(eq(safetyAlerts.id, a.id));
    await audit(tx, input.adminId, a.marketId, 'safety.acknowledge', a.id, { errandId: a.errandId });
    return { alertId: a.id, marketId: a.marketId, errandId: a.errandId, raisedBy: a.raisedBy, title };
  });
}

/** Close an alert with a note on what happened. Final. */
export async function resolveAlert(db: Db, input: StaffInput & { note: string | null }, now = new Date()) {
  const note = input.note?.trim().slice(0, 1000) || null;
  return asSystem(db, 'safety.resolve (admin, scope checked)', async (tx) => {
    const { a, title } = await lockAlert(tx, input);
    if (!note) throw new SafetyError('note_required');
    await tx.update(safetyAlerts).set({
      status: 'resolved', resolvedBy: input.adminId, resolvedAt: now, resolutionNote: note,
      ...(a.acknowledgedAt ? {} : { acknowledgedBy: input.adminId, acknowledgedAt: now }),
    }).where(eq(safetyAlerts.id, a.id));
    await audit(tx, input.adminId, a.marketId, 'safety.resolve', a.id, { errandId: a.errandId, note });
    return { alertId: a.id, marketId: a.marketId, errandId: a.errandId, raisedBy: a.raisedBy, title };
  });
}

export const alertPoint = (a: { lat: string | null; lng: string | null }) => (a.lat !== null && a.lng !== null ? { lat: num(a.lat)!, lng: num(a.lng)! } : null);
