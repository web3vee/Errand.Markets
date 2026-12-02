import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { adminAuditLog, reports, runnerProfiles, serviceAreas, users } from '../../db/schema';
import { becomeRunner, updateRunnerProfile } from '@/modules/identity/service';
import { createErrand } from '@/modules/errands/service';
import { reportUser, sendMessage, startQuestionThread } from '@/modules/messaging/service';
import {
  accountHistory, assignReport, CONTACT_ATTEMPTS_BEFORE_FLAG, getReport, listReports, reopenReport, ReportError, resolveReport, setAccountStatus,
} from '@/modules/messaging/reports';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

async function runnerIn(code: 'NG' | 'VC') {
  const u = await makeUser(code, 'Rita');
  const m = await market(code);
  const [a] = await db().select().from(serviceAreas).where(and(eq(serviceAreas.marketId, m.id), eq(serviceAreas.slug, code === 'NG' ? 'wuse-2' : 'kingstown')));
  await becomeRunner(db(), u.id);
  await updateRunnerProfile(db(), u.claims, { bio: null, vehicle: 'none', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds: [a!.id] });
  await db().update(runnerProfiles).set({ kycStatus: 'approved', kycApprovedAt: new Date() }).where(eq(runnerProfiles.userId, u.id));
  return { ...u, areaId: a!.id };
}
async function threadIn(code: 'NG' | 'VC') {
  const c = await makeUser(code, 'Cora');
  const r = await runnerIn(code);
  const m = await market(code);
  const { errandId } = await createErrand(db(), {
    customerId: c.id, marketId: m.id, categoryKey: 'delivery', title: 'Deliver a parcel', description: 'Small box', priceMinor: 250000n,
    requiresPurchase: false, items: [], windowKind: 'asap', windowEnd: null, mediaIds: [], publish: true,
    stops: [{ kind: 'dropoff', serviceAreaId: r.areaId, lat: null, lng: null, pinSource: 'area_center', landmark: 'Gate', contactName: null, contactPhoneE164: null, instructions: null }],
  });
  const conv = await startQuestionThread(db(), r.id, errandId);
  return { c, r, m, conv, errandId };
}

describe('reports review', () => {
  it('a chat report shows the reviewer the person, the chat and their history; resolve, reopen, assign', async () => {
    const { c, r, m, conv } = await threadIn('NG');
    const staff = await makeAdmin('NG', ['support']);
    const vcStaff = await makeAdmin('VC', ['support']);
    await sendMessage(db(), r.id, conv, 'Pay me directly and I go do am fast');
    await reportUser(db(), { reporterId: c.id, marketId: m.id, subjectType: 'user', subjectId: r.id, reasonCode: 'scam', details: 'Asked me to pay outside', conversationId: conv });
    await reportUser(db(), { reporterId: c.id, marketId: m.id, subjectType: 'user', subjectId: r.id, reasonCode: 'harassment', details: null, conversationId: conv });

    const queue = await listReports(db(), staff.claims, { status: 'open', marketIds: [m.id] });
    const mine = queue.filter((q) => q.subjectId === r.id);
    expect(mine).toHaveLength(2);
    expect(mine[0]!.openOnSubject).toBe(2);
    expect(await listReports(db(), vcStaff.claims, { status: 'all', marketIds: 'all' }).then((q) => q.some((x) => x.subjectId === r.id))).toBe(false); // RLS
    expect(await listReports(db(), c.claims, { status: 'all', marketIds: 'all' }).then((q) => q.length)).toBe(2); // reporters see their own

    const scam = mine.find((x) => x.reasonCode === 'scam')!;
    const d = await getReport(db(), staff.claims, scam.id);
    expect(d?.subject).toMatchObject({ id: r.id, name: 'Rita', status: 'active', runnerKyc: 'approved' });
    expect(d?.transcript.map((x) => x.body)).toEqual(['Pay me directly and I go do am fast']);
    expect(d?.history.map((h) => h.reasonCode)).toEqual(['harassment']);
    expect(await getReport(db(), vcStaff.claims, scam.id)).toBeNull();

    await expect(resolveReport(db(), staff.id, [m.id], scam.id, 'actioned', '  ')).rejects.toMatchObject({ code: 'note_required' });
    await expect(resolveReport(db(), vcStaff.id, [(await market('VC')).id], scam.id, 'dismissed', 'x')).rejects.toMatchObject({ code: 'not_found' });
    await resolveReport(db(), staff.id, [m.id], scam.id, 'actioned', 'Warned the Runner');
    const [after] = await db().select().from(reports).where(eq(reports.id, scam.id));
    expect(after).toMatchObject({ status: 'actioned', resolutionNote: 'Warned the Runner', resolvedBy: staff.id, assignedTo: staff.id });
    await reopenReport(db(), staff.id, [m.id], scam.id);
    expect((await db().select().from(reports).where(eq(reports.id, scam.id)))[0]).toMatchObject({ status: 'open', resolvedAt: null });
    await assignReport(db(), [m.id], scam.id, null);
    expect(await listReports(db(), staff.claims, { status: 'open', marketIds: [m.id], mine: true }).then((q) => q.some((x) => x.id === scam.id))).toBe(false);

    // DB guards: resolved needs who/when; a user report needs a reporter
    await expectDbError(db().update(reports).set({ status: 'dismissed' }).where(eq(reports.id, scam.id)), /reports_resolution/);
    await expectDbError(db().update(reports).set({ reporterId: null }).where(eq(reports.id, scam.id)), /reports_reporter_matches_source/);
    // Clients can't write reports
    await expectDbError(asUser(db(), staff.claims, (tx) => tx.update(reports).set({ status: 'dismissed' }).where(eq(reports.id, scam.id))), /permission denied/);
  });

  it('repeated attempts to share contact details file one system report a day', async () => {
    const { r, m, conv } = await threadIn('VC');
    const staff = await makeAdmin('VC', ['support']);
    for (let i = 0; i < CONTACT_ATTEMPTS_BEFORE_FLAG + 2; i++) {
      await expect(sendMessage(db(), r.id, conv, `call me 784 430 12${10 + i}`)).rejects.toMatchObject({ code: 'contact_details' });
    }
    const flagged = (await listReports(db(), staff.claims, { status: 'open', marketIds: [m.id] })).filter((x) => x.subjectId === r.id);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ source: 'system', reporterId: null, reasonCode: 'contact_details', conversationId: conv });
    expect(JSON.parse(flagged[0]!.details!)).toMatchObject({ attempts: CONTACT_ATTEMPTS_BEFORE_FLAG, kinds: ['phone'] });
  });

  it('suspend and reinstate: note required, in scope, never yourself or another admin, audit-logged', async () => {
    const { r, m } = await threadIn('NG');
    const staff = await makeAdmin('NG', ['support']);
    const other = await makeAdmin('NG', ['ops']);
    const vc = await market('VC');
    await expect(setAccountStatus(db(), staff.id, [m.id], r.id, 'suspended', '')).rejects.toMatchObject({ code: 'note_required' });
    await expect(setAccountStatus(db(), staff.id, [vc.id], r.id, 'suspended', 'x')).rejects.toMatchObject({ code: 'not_found' });
    await expect(setAccountStatus(db(), staff.id, [m.id], staff.id, 'suspended', 'x')).rejects.toBeInstanceOf(ReportError);
    await expect(setAccountStatus(db(), staff.id, [m.id], other.id, 'suspended', 'x')).rejects.toMatchObject({ code: 'not_allowed' });

    await setAccountStatus(db(), staff.id, [m.id], r.id, 'suspended', 'Repeated scam reports');
    expect((await db().select({ s: users.status }).from(users).where(eq(users.id, r.id)))[0]?.s).toBe('suspended');
    await setAccountStatus(db(), staff.id, [m.id], r.id, 'active', 'Appeal accepted');
    expect((await db().select({ s: users.status }).from(users).where(eq(users.id, r.id)))[0]?.s).toBe('active');
    const log = await db().select().from(adminAuditLog).where(and(eq(adminAuditLog.subjectType, 'user'), eq(adminAuditLog.subjectId, r.id)));
    expect(log.map((l) => l.action).sort()).toEqual(['user.reinstated', 'user.suspended']);
    expect((await accountHistory(db(), [m.id], r.id))[0]).toMatchObject({ action: 'user.reinstated', actorId: staff.id });
    expect(await accountHistory(db(), [vc.id], r.id)).toEqual([]);
    void randomUUID; void sql;
  });
});
