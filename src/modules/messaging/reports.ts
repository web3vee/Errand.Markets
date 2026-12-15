import { and, asc, desc, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { adminAuditLog, conversations, errands, media, messages, reports, runnerProfiles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { hitRateLimit } from '../platform/rate-limit';
import type { ContactKind } from './domain/contact-guard';
import { attachmentCols } from './attachment';

/**
 * Trust & safety review. People report each other from chats; the system also files a report when
 * someone keeps trying to share contact details before payment. Support staff (the `support`
 * permission for the market) read reports through RLS and resolve them here, after a scope check.
 */
export type StaffScope = 'all' | string[];
const covers = (scope: StaffScope, marketId: string) => scope === 'all' || scope.includes(marketId);

export class ReportError extends Error {
  constructor(public readonly code: 'not_found' | 'note_required' | 'not_allowed') { super(code); }
}

/** Blocked attempts per sender per day before the system files a report (once a day). */
export const CONTACT_ATTEMPTS_BEFORE_FLAG = 3;

export async function flagRepeatedContactAttempts(db: Db, senderId: string, conversationId: string, kinds: ContactKind[], now = new Date()) {
  const hit = await hitRateLimit(db, `contact-attempt:${senderId}`, CONTACT_ATTEMPTS_BEFORE_FLAG - 1, 86_400, now);
  if (hit.count !== CONTACT_ATTEMPTS_BEFORE_FLAG) return false;
  await asSystem(db, 'trust.autoflag contact details (system report)', async (tx) => {
    const [c] = await tx.select({ marketId: conversations.marketId }).from(conversations).where(eq(conversations.id, conversationId));
    if (!c) return;
    await tx.insert(reports).values({
      id: uuidv7(), marketId: c.marketId, reporterId: null, source: 'system', subjectType: 'user', subjectId: senderId, conversationId,
      reasonCode: 'contact_details', details: JSON.stringify({ attempts: CONTACT_ATTEMPTS_BEFORE_FLAG, kinds }),
    });
  });
  return true;
}

export type ReportRow = typeof reports.$inferSelect & { openOnSubject: number };

/** Review queue (RLS: support staff of the report's market). Open first, newest first. */
export async function listReports(db: Db, claims: JwtClaims, opts: { status: 'open' | 'actioned' | 'dismissed' | 'all'; marketIds: StaffScope; mine?: boolean }) {
  return asUser(db, claims, async (tx) => {
    const conds: SQL[] = [];
    if (opts.status !== 'all') conds.push(eq(reports.status, opts.status));
    if (opts.mine) conds.push(eq(reports.assignedTo, claims.sub));
    if (opts.marketIds !== 'all') conds.push(inArray(reports.marketId, opts.marketIds.length ? opts.marketIds : ['00000000-0000-0000-0000-000000000000']));
    const rows = await tx.select().from(reports).where(conds.length ? and(...conds) : undefined)
      .orderBy(sql`${reports.status} = 'open' desc`, desc(reports.createdAt)).limit(200);
    if (!rows.length) return [] as ReportRow[];
    const counts = await tx.select({ subjectId: reports.subjectId, n: sql<number>`count(*)::int` }).from(reports)
      .where(and(eq(reports.status, 'open'), inArray(reports.subjectId, [...new Set(rows.map((r) => r.subjectId))]))).groupBy(reports.subjectId);
    const by = new Map(counts.map((c) => [c.subjectId, c.n]));
    return rows.map((r) => ({ ...r, openOnSubject: by.get(r.subjectId) ?? 0 }));
  });
}

/** One report with what a reviewer needs: the person, their history, and the chat it came from. */
export async function getReport(db: Db, claims: JwtClaims, reportId: string) {
  const found = await asUser(db, claims, async (tx) => {
    const [r] = await tx.select().from(reports).where(eq(reports.id, reportId)); // RLS
    if (!r) return null;
    const [subject] = r.subjectType === 'user'
      ? await tx.select({ id: users.id, name: users.displayName, phone: users.phoneE164, status: users.status, marketId: users.marketId, createdAt: users.createdAt }).from(users).where(eq(users.id, r.subjectId))
      : [];
    const history = await tx.select().from(reports)
      .where(and(eq(reports.subjectType, r.subjectType), eq(reports.subjectId, r.subjectId), ne(reports.id, r.id))).orderBy(desc(reports.createdAt)).limit(50);
    // Support staff can read errand chats in their markets (RLS: app.is_conversation_participant).
    const [conv] = r.conversationId
      ? await tx.select({ id: conversations.id, customerId: conversations.customerId, runnerId: conversations.runnerId, errandId: conversations.errandId, errandTitle: errands.title, errandStatus: errands.status })
        .from(conversations).innerJoin(errands, eq(errands.id, conversations.errandId)).where(eq(conversations.id, r.conversationId))
      : [];
    const transcript = conv
      ? await tx.select({ id: messages.id, senderId: messages.senderId, body: messages.body, createdAt: messages.createdAt, ...attachmentCols(messages.mediaId) })
        .from(messages).leftJoin(media, eq(media.id, messages.mediaId)).where(eq(messages.conversationId, conv.id)).orderBy(asc(messages.id)).limit(500)
      : [];
    return { report: r, subject, history, conversation: conv ?? null, transcript };
  });
  if (!found) return null;
  // Runner profiles are ops data under RLS; the reviewer only needs the verification status of the
  // person this (RLS-visible) report is about.
  const [runner] = found.subject
    ? await asSystem(db, 'trust.report subject kyc status (report visible via RLS)', (tx) => tx.select({ kyc: runnerProfiles.kycStatus }).from(runnerProfiles).where(eq(runnerProfiles.userId, found.subject!.id)))
    : [];
  return { ...found, subject: found.subject ? { ...found.subject, runnerKyc: runner?.kyc ?? null } : null };
}

async function scoped(db: Db, scope: StaffScope, reportId: string) {
  const [r] = await db.select({ marketId: reports.marketId, status: reports.status, subjectId: reports.subjectId }).from(reports).where(eq(reports.id, reportId));
  if (!r || !covers(scope, r.marketId)) throw new ReportError('not_found');
  return r;
}

/** Close a report: `actioned` (something was done) or `dismissed` (nothing to do). A note is required. */
export async function resolveReport(db: Db, adminId: string, scope: StaffScope, reportId: string, outcome: 'actioned' | 'dismissed', note: string) {
  const text = note.trim();
  if (!text) throw new ReportError('note_required');
  const r = await scoped(db, scope, reportId);
  await asSystem(db, 'trust.resolve (staff scope checked)', async (tx) => {
    await tx.update(reports).set({ status: outcome, resolutionNote: text.slice(0, 1000), resolvedBy: adminId, resolvedAt: new Date(), assignedTo: sql`coalesce(${reports.assignedTo}, ${adminId})` }).where(eq(reports.id, reportId));
    await tx.insert(adminAuditLog).values({ actorId: adminId, marketId: r.marketId, action: `report.${outcome}`, subjectType: 'report', subjectId: reportId, data: { note: text.slice(0, 1000) } });
  });
}
export async function reopenReport(db: Db, adminId: string, scope: StaffScope, reportId: string) {
  const r = await scoped(db, scope, reportId);
  await asSystem(db, 'trust.reopen (staff scope checked)', async (tx) => {
    await tx.update(reports).set({ status: 'open', resolutionNote: null, resolvedBy: null, resolvedAt: null }).where(eq(reports.id, reportId));
    await tx.insert(adminAuditLog).values({ actorId: adminId, marketId: r.marketId, action: 'report.reopened', subjectType: 'report', subjectId: reportId });
  });
}
export async function assignReport(db: Db, scope: StaffScope, reportId: string, adminId: string | null) {
  await scoped(db, scope, reportId);
  await asSystem(db, 'trust.assign (staff scope checked)', (tx) => tx.update(reports).set({ assignedTo: adminId }).where(eq(reports.id, reportId)));
}

/**
 * Suspend or reinstate an account (note required, audit-logged). A suspended account is stopped
 * on every page and action (`requireAccount`). Staff can't suspend themselves or other admins.
 */
export async function setAccountStatus(db: Db, adminId: string, scope: StaffScope, userId: string, status: 'suspended' | 'active', note: string) {
  const text = note.trim();
  if (!text) throw new ReportError('note_required');
  if (userId === adminId) throw new ReportError('not_allowed');
  await asSystem(db, 'trust.accountStatus (staff scope checked)', async (tx) => {
    const [u] = await tx.select({ marketId: users.marketId, status: users.status }).from(users).where(eq(users.id, userId));
    if (!u || !covers(scope, u.marketId)) throw new ReportError('not_found');
    if (u.status === 'banned' || u.status === 'deleted') throw new ReportError('not_allowed');
    const isAdmin = await tx.execute(sql`select 1 from user_roles where user_id = ${userId} and role = 'admin' and status = 'active'`);
    if ((isAdmin as unknown as unknown[]).length) throw new ReportError('not_allowed');
    await tx.update(users).set({ status }).where(eq(users.id, userId));
    await tx.insert(adminAuditLog).values({ actorId: adminId, marketId: u.marketId, action: status === 'suspended' ? 'user.suspended' : 'user.reinstated', subjectType: 'user', subjectId: userId, data: { note: text.slice(0, 1000), from: u.status } });
  });
}

/** Recent suspend/reinstate decisions about a person (support staff read the audit log through the service). */
export async function accountHistory(db: Db, scope: StaffScope, userId: string) {
  return asSystem(db, 'trust.accountHistory (scope filtered)', async (tx) => {
    const rows = await tx.select().from(adminAuditLog)
      .where(and(eq(adminAuditLog.subjectType, 'user'), eq(adminAuditLog.subjectId, userId))).orderBy(desc(adminAuditLog.createdAt)).limit(20);
    return rows.filter((r) => !r.marketId || covers(scope, r.marketId));
  });
}
