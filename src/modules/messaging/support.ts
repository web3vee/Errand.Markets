import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { adminGrants, errands, media, supportMessages, supportThreads, userRoles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { MESSAGE_MAX } from './domain/limits';
import { CHAT_MEDIA_KINDS, isTyping, mediaKindOf, previewText, type ChatMediaKind } from './service';
import { attachmentCols } from './attachment';

/**
 * Help desk: a user (customer or Runner) talks to the support team of their market.
 * Any admin with the `support` permission for the market can read and reply (RLS). Writes run here,
 * after an explicit check: the thread's own user, or staff whose scope covers the thread's market.
 */
export const SUPPORT_TOPICS = ['errand', 'payment', 'payout', 'account', 'safety', 'other'] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];
/** 'all' or the market ids an admin's `support` permission covers (from `adminScope`). */
export type StaffScope = 'all' | string[];

export class SupportError extends Error {
  constructor(public readonly code: 'not_found' | 'not_allowed' | 'empty' | 'too_long' | 'bad_errand') { super(code); }
}

const covers = (scope: StaffScope, marketId: string) => scope === 'all' || scope.includes(marketId);

function checkBody(body: string, mediaId: string | null) {
  const text = body.trim();
  if (!text && !mediaId) throw new SupportError('empty');
  if (text.length > MESSAGE_MAX) throw new SupportError('too_long');
  return text;
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
async function attachMedia(tx: Tx, ownerId: string, threadId: string, mediaId: string | null) {
  if (!mediaId) return null;
  const att = await tx.update(media).set({ supportThreadId: threadId })
    .where(and(eq(media.id, mediaId), eq(media.ownerId, ownerId), inArray(media.kind, CHAT_MEDIA_KINDS), isNull(media.conversationId), isNull(media.supportThreadId), isNull(media.errandId)))
    .returning({ kind: media.kind, durationMs: media.durationMs });
  if (!att.length) throw new SupportError('not_allowed');
  return { kind: mediaKindOf(att[0]!.kind)!, durationMs: att[0]!.durationMs };
}

/** A user opens a conversation with support, optionally about one of their own errands. */
export async function openSupportThread(db: Db, user: { id: string; marketId: string }, input: { topic: SupportTopic; errandId: string | null; body: string; mediaId: string | null }) {
  if (!SUPPORT_TOPICS.includes(input.topic)) throw new SupportError('not_allowed');
  const text = checkBody(input.body, input.mediaId);
  return asSystem(db, 'support.open (user is the opener)', async (tx) => {
    if (input.errandId) {
      const [e] = await tx.select({ c: errands.customerId, r: errands.runnerId, m: errands.marketId }).from(errands).where(eq(errands.id, input.errandId));
      if (!e || (e.c !== user.id && e.r !== user.id) || e.m !== user.marketId) throw new SupportError('bad_errand');
    }
    const id = uuidv7();
    const now = new Date();
    await tx.insert(supportThreads).values({
      id, marketId: user.marketId, userId: user.id, topic: input.topic, errandId: input.errandId,
      lastMessageAt: now, lastMessageFromStaff: false, userReadAt: now,
    });
    await attachMedia(tx, user.id, id, input.mediaId);
    await tx.insert(supportMessages).values({ id: uuidv7(), threadId: id, senderId: user.id, fromStaff: false, body: text, mediaId: input.mediaId, createdAt: now });
    return { threadId: id, marketId: user.marketId };
  });
}

/**
 * Send in a support thread. `staff` = the sender's support scope when replying as staff, or null for the
 * thread's own user. A user writing to a resolved thread reopens it; the first staff reply claims it.
 */
export async function sendSupportMessage(db: Db, senderId: string, threadId: string, body: string, mediaId: string | null, staff: StaffScope | null) {
  const text = checkBody(body, mediaId);
  return asSystem(db, 'support.send (user or in-scope staff checked here)', async (tx) => {
    const [th] = await tx.select().from(supportThreads).where(eq(supportThreads.id, threadId));
    if (!th) throw new SupportError('not_found');
    if (staff ? !covers(staff, th.marketId) : th.userId !== senderId) throw new SupportError('not_found');
    const attached = await attachMedia(tx, senderId, threadId, mediaId);
    const id = uuidv7();
    const now = new Date();
    await tx.insert(supportMessages).values({ id, threadId, senderId, fromStaff: !!staff, body: text, mediaId, createdAt: now });
    const patch = staff
      ? { lastMessageAt: now, lastMessageFromStaff: true, staffReadAt: now, staffTypingAt: null, assignedTo: th.assignedTo ?? senderId }
      : { lastMessageAt: now, lastMessageFromStaff: false, userReadAt: now, userTypingAt: null, status: 'open' as const, resolvedAt: null };
    await tx.update(supportThreads).set(patch).where(eq(supportThreads.id, threadId));
    return {
      thread: { id: th.id, marketId: th.marketId, userId: th.userId, assignedTo: patch.assignedTo ?? th.assignedTo, reopened: !staff && th.status === 'resolved' },
      message: { id, senderId, fromStaff: !!staff, body: text, mediaId, mediaKind: attached?.kind ?? null, durationMs: attached?.durationMs ?? null, createdAt: now },
    };
  });
}

export type SupportRow = typeof supportThreads.$inferSelect & {
  unread: boolean; last: { fromStaff: boolean; body: string; media: ChatMediaKind | null } | null;
};

async function withLast(tx: Tx, rows: (typeof supportThreads.$inferSelect)[], unread: (r: typeof supportThreads.$inferSelect) => boolean): Promise<SupportRow[]> {
  if (!rows.length) return [];
  const last = await tx.selectDistinctOn([supportMessages.threadId], { threadId: supportMessages.threadId, fromStaff: supportMessages.fromStaff, body: supportMessages.body, mediaKind: media.kind })
    .from(supportMessages).leftJoin(media, eq(media.id, supportMessages.mediaId))
    .where(inArray(supportMessages.threadId, rows.map((r) => r.id))).orderBy(supportMessages.threadId, desc(supportMessages.id));
  const by = new Map(last.map((m) => [m.threadId, m]));
  return rows.map((r) => {
    const m = by.get(r.id);
    return { ...r, unread: unread(r), last: m ? { fromStaff: m.fromStaff, body: previewText(m.body), media: mediaKindOf(m.mediaKind) } : null };
  });
}

const userUnread = (r: typeof supportThreads.$inferSelect) => !!r.lastMessageAt && r.lastMessageFromStaff && (!r.userReadAt || r.userReadAt < r.lastMessageAt);
const staffUnread = (r: typeof supportThreads.$inferSelect) => !!r.lastMessageAt && !r.lastMessageFromStaff && (!r.staffReadAt || r.staffReadAt < r.lastMessageAt);

/** The signed-in user's own support threads (RLS). */
export async function listMySupportThreads(db: Db, claims: JwtClaims) {
  return asUser(db, claims, async (tx) => {
    const rows = await tx.select().from(supportThreads).where(eq(supportThreads.userId, claims.sub)).orderBy(sql`${supportThreads.lastMessageAt} desc nulls last`).limit(50);
    return withLast(tx, rows, userUnread);
  });
}
export async function unreadSupportCount(db: Db, claims: JwtClaims) {
  return (await listMySupportThreads(db, claims)).filter((r) => r.unread).length;
}

/** Staff queue (RLS limits it to markets the admin supports). Waiting-on-us first, then newest. */
export async function listSupportQueue(db: Db, claims: JwtClaims, opts: { status: 'open' | 'resolved' | 'all'; mine?: boolean; marketIds: StaffScope }) {
  return asUser(db, claims, async (tx) => {
    const conds: SQL[] = [];
    if (opts.status !== 'all') conds.push(eq(supportThreads.status, opts.status));
    if (opts.mine) conds.push(eq(supportThreads.assignedTo, claims.sub));
    if (opts.marketIds !== 'all') conds.push(inArray(supportThreads.marketId, opts.marketIds.length ? opts.marketIds : ['00000000-0000-0000-0000-000000000000']));
    if (!opts.mine) conds.push(sql`${supportThreads.userId} <> ${claims.sub}`); // your own help requests aren't your queue
    const rows = await tx.select().from(supportThreads).where(and(...conds))
      .orderBy(sql`${supportThreads.lastMessageFromStaff} asc`, sql`${supportThreads.lastMessageAt} desc nulls last`).limit(200);
    return withLast(tx, rows, staffUnread);
  });
}

/**
 * One thread with messages (newest page / after / before a cursor). `side` says who is reading:
 * the thread's user or staff. Marks that side read, records its typing heartbeat, and returns the
 * other side's read time and typing state.
 */
export async function getSupportThread(db: Db, claims: JwtClaims, threadId: string, side: 'user' | 'staff', opts: { afterId?: string | null; beforeId?: string | null; limit?: number; typing?: boolean } = {}) {
  const limit = Math.min(opts.limit ?? 50, 100);
  const found = await asUser(db, claims, async (tx) => {
    const [th] = await tx.select().from(supportThreads).where(eq(supportThreads.id, threadId));
    if (!th) return null;
    const conds = [eq(supportMessages.threadId, threadId)];
    if (opts.afterId) conds.push(gt(supportMessages.id, opts.afterId));
    if (opts.beforeId) conds.push(lt(supportMessages.id, opts.beforeId));
    const cols = {
      id: supportMessages.id, senderId: supportMessages.senderId, fromStaff: supportMessages.fromStaff, body: supportMessages.body,
      createdAt: supportMessages.createdAt, ...attachmentCols(supportMessages.mediaId),
    };
    const q = () => tx.select(cols).from(supportMessages).leftJoin(media, eq(media.id, supportMessages.mediaId)).where(and(...conds));
    const raw = opts.afterId ? await q().orderBy(asc(supportMessages.id)).limit(limit) : (await q().orderBy(desc(supportMessages.id)).limit(limit + 1)).reverse();
    const hasOlder = !opts.afterId && raw.length > limit;
    const rows = (hasOlder ? raw.slice(1) : raw).map((m) => ({ ...m, mediaKind: mediaKindOf(m.mediaKind) }));
    return { thread: th, messages: rows, hasOlder };
  });
  if (!found) return null;
  const th = found.thread;
  // Only the thread's own user reads as 'user'; staff reading their own help request also counts as the user.
  const effective: 'user' | 'staff' = th.userId === claims.sub ? 'user' : side;
  const now = new Date();
  const typingAt = opts.typing === undefined ? undefined : opts.typing ? now : null;
  const patch = effective === 'user'
    ? { userReadAt: now, ...(typingAt !== undefined ? { userTypingAt: typingAt } : {}) }
    : { staffReadAt: now, ...(typingAt !== undefined ? { staffTypingAt: typingAt } : {}) };
  await asSystem(db, 'support.markRead + typing (visibility checked via RLS above)', (tx) => tx.update(supportThreads).set(patch).where(eq(supportThreads.id, threadId)));
  return {
    ...found,
    side: effective,
    otherReadAt: effective === 'user' ? th.staffReadAt : th.userReadAt,
    otherTyping: isTyping(effective === 'user' ? th.staffTypingAt : th.userTypingAt),
  };
}

/** Staff actions: resolve / reopen / claim. */
export async function setSupportStatus(db: Db, staffId: string, scope: StaffScope, threadId: string, status: 'open' | 'resolved') {
  return asSystem(db, 'support.status (staff scope checked here)', async (tx) => {
    const [th] = await tx.select({ marketId: supportThreads.marketId, userId: supportThreads.userId, assignedTo: supportThreads.assignedTo }).from(supportThreads).where(eq(supportThreads.id, threadId));
    if (!th || !covers(scope, th.marketId)) throw new SupportError('not_found');
    await tx.update(supportThreads).set({ status, resolvedAt: status === 'resolved' ? new Date() : null, assignedTo: th.assignedTo ?? staffId }).where(eq(supportThreads.id, threadId));
    return th;
  });
}
export async function assignSupportThread(db: Db, scope: StaffScope, threadId: string, adminId: string | null) {
  await asSystem(db, 'support.assign (staff scope checked here)', async (tx) => {
    const [th] = await tx.select({ marketId: supportThreads.marketId }).from(supportThreads).where(eq(supportThreads.id, threadId));
    if (!th || !covers(scope, th.marketId)) throw new SupportError('not_found');
    await tx.update(supportThreads).set({ assignedTo: adminId }).where(eq(supportThreads.id, threadId));
  });
}

/** Active admins whose `support` (or `super`) grant covers a market: who to alert about a new thread. */
export async function supportStaffFor(db: Db, marketId: string) {
  const rows = await asSystem(db, 'support.staff list (notifications)', (tx) => tx.selectDistinct({ id: adminGrants.userId }).from(adminGrants)
    .innerJoin(userRoles, and(eq(userRoles.userId, adminGrants.userId), eq(userRoles.role, 'admin'), eq(userRoles.status, 'active')))
    .innerJoin(users, and(eq(users.id, adminGrants.userId), eq(users.status, 'active')))
    .where(and(isNull(adminGrants.revokedAt), or(isNull(adminGrants.marketId), eq(adminGrants.marketId, marketId)),
      sql`('support' = any(${adminGrants.permissions}) or 'super' = any(${adminGrants.permissions}))`)));
  return rows.map((r) => r.id);
}

/** The caller's recent errands (as customer or Runner), to say what a support request is about. RLS. */
export async function errandsForSupport(db: Db, claims: JwtClaims) {
  return asUser(db, claims, (tx) => tx.select({ id: errands.id, title: errands.title, status: errands.status }).from(errands)
    .where(or(eq(errands.customerId, claims.sub), eq(errands.runnerId, claims.sub))).orderBy(desc(errands.createdAt)).limit(30));
}
