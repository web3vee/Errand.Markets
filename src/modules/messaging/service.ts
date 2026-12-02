import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { blocks, conversationReads, conversations, errands, markets, media, messages, reports, runnerProfiles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { isBlockedEitherWay } from '../errands/service';
import { FULL_DETAIL_STATUSES } from '../errands/domain/state-machine';
import { contactGuardApplies, findContactDetails, type ContactKind } from './domain/contact-guard';
import { MESSAGE_MAX } from './domain/limits';
import { DomainError } from '@/lib/errors';

export class MessagingError extends DomainError<'not_found' | 'not_allowed' | 'read_only' | 'blocked' | 'empty' | 'too_long' | 'not_verified' | 'contact_details'> {
  /** For `contact_details`: what kind of contact detail was found. */
  constructor(code: MessagingError['code'], public readonly kinds: ContactKind[] = []) { super(code); }
}
export { MESSAGE_MAX };
export const CHAT_MEDIA_KINDS = ['message_photo', 'message_audio'] as const;
export type ChatMediaKind = 'photo' | 'audio';
/** How long a typing heartbeat counts as "typing…" (the client sends one with each poll while typing). */
export const TYPING_TTL_MS = 6_000;
export const isTyping = (at: Date | null | undefined, now = Date.now()) => !!at && now - at.getTime() < TYPING_TTL_MS;
export const mediaKindOf = (k: string | null): ChatMediaKind | null => (k === 'message_audio' ? 'audio' : k ? 'photo' : null);

/** A verified Runner asks about an OPEN errand (Q10). Idempotent: returns the existing thread. */
export async function startQuestionThread(db: Db, runnerId: string, errandId: string) {
  return asSystem(db, 'messaging.startQuestionThread (runner verified here)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId));
    const [rp] = await tx.select({ kyc: runnerProfiles.kycStatus, marketId: runnerProfiles.marketId }).from(runnerProfiles).where(eq(runnerProfiles.userId, runnerId));
    if (!e) throw new MessagingError('not_found');
    const [existing] = await tx.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.errandId, errandId), eq(conversations.runnerId, runnerId)));
    if (existing) return existing.id;
    if (e.status !== 'open' || e.customerId === runnerId) throw new MessagingError('not_allowed');
    if (rp?.kyc !== 'approved' || rp.marketId !== e.marketId) throw new MessagingError('not_verified');
    if (await isBlockedEitherWay(tx, runnerId, e.customerId)) throw new MessagingError('blocked');
    const id = uuidv7();
    await tx.insert(conversations).values({ id, marketId: e.marketId, errandId, customerId: e.customerId, runnerId }).onConflictDoNothing();
    const [c] = await tx.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.errandId, errandId), eq(conversations.runnerId, runnerId)));
    return c!.id;
  });
}

/** Send a message. Returns the recipient so the caller can notify them. */
export async function sendMessage(db: Db, senderId: string, conversationId: string, body: string, mediaId: string | null = null) {
  const text = body.trim();
  if (!text && !mediaId) throw new MessagingError('empty');
  if (text.length > MESSAGE_MAX) throw new MessagingError('too_long');
  if (text) {
    const kinds = await contactDetailsBlocked(db, senderId, conversationId, text);
    if (kinds.length) {
      // Never log the message itself: it contains the very details we're keeping private.
      console.warn(JSON.stringify({ level: 'warn', msg: 'chat.contact_blocked', senderId, conversationId, kinds }));
      throw new MessagingError('contact_details', kinds);
    }
  }
  return asSystem(db, 'messaging.send (participant checked here)', async (tx) => {
    const [c] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
    if (!c || (c.customerId !== senderId && c.runnerId !== senderId)) throw new MessagingError('not_found');
    if (c.status !== 'open') throw new MessagingError('read_only');
    const recipientId = c.customerId === senderId ? c.runnerId : c.customerId;
    if (await isBlockedEitherWay(tx, senderId, recipientId)) throw new MessagingError('blocked');
    let attached: { kind: ChatMediaKind; durationMs: number | null } | null = null;
    if (mediaId) {
      const att = await tx.update(media).set({ conversationId })
        .where(and(eq(media.id, mediaId), eq(media.ownerId, senderId), inArray(media.kind, CHAT_MEDIA_KINDS), isNull(media.conversationId), isNull(media.supportThreadId)))
        .returning({ kind: media.kind, durationMs: media.durationMs });
      if (!att.length) throw new MessagingError('not_allowed');
      attached = { kind: att[0]!.kind === 'message_audio' ? 'audio' : 'photo', durationMs: att[0]!.durationMs };
    }
    const id = uuidv7();
    const now = new Date();
    await tx.insert(messages).values({ id, conversationId, senderId, body: text, mediaId, createdAt: now });
    await tx.update(conversations).set({ lastMessageAt: now }).where(eq(conversations.id, conversationId));
    await tx.insert(conversationReads).values({ conversationId, userId: senderId, lastReadAt: now, typingAt: null })
      .onConflictDoUpdate({ target: [conversationReads.conversationId, conversationReads.userId], set: { lastReadAt: now, typingAt: null } });
    return {
      messageId: id, recipientId, marketId: c.marketId, errandId: c.errandId,
      message: { id, senderId, body: text, mediaId, mediaKind: attached?.kind ?? null, durationMs: attached?.durationMs ?? null, createdAt: now },
    };
  });
}

export type InboxRow = {
  id: string; errandId: string; errandTitle: string; customerId: string; runnerId: string;
  status: 'open' | 'read_only'; lastMessageAt: Date | null; unread: boolean;
  last: { senderId: string; body: string; media: ChatMediaKind | null } | null;
};

/** Is the contact-details guard on for this thread right now? (Q10: until the errand is paid for.) */
export async function contactGuardFor(db: Db, conversationId: string, participantId: string) {
  const [r] = await asSystem(db, 'messaging.contactGuard (participant checked here)', (tx) => tx.select({
    status: errands.status, errandRunnerId: errands.runnerId, conversationRunnerId: conversations.runnerId, customerId: conversations.customerId, region: markets.phoneRegion,
  }).from(conversations).innerJoin(errands, eq(errands.id, conversations.errandId)).innerJoin(markets, eq(markets.id, conversations.marketId))
    .where(eq(conversations.id, conversationId)));
  if (!r || (r.customerId !== participantId && r.conversationRunnerId !== participantId)) return null;
  return { on: contactGuardApplies(r.status, r.conversationRunnerId, r.errandRunnerId, FULL_DETAIL_STATUSES), region: r.region };
}

async function contactDetailsBlocked(db: Db, senderId: string, conversationId: string, text: string): Promise<ContactKind[]> {
  const g = await contactGuardFor(db, conversationId, senderId);
  if (!g?.on) return []; // not a participant: the send below reports not_found
  return findContactDetails(text, g.region);
}

/** Inbox for the signed-in user (RLS), newest first, with the latest message as a preview. */
export async function listConversations(db: Db, claims: JwtClaims): Promise<InboxRow[]> {
  const found = await asUser(db, claims, async (tx) => {
    const rows = await tx.select({
      id: conversations.id, errandId: conversations.errandId, customerId: conversations.customerId, runnerId: conversations.runnerId,
      status: conversations.status, lastMessageAt: conversations.lastMessageAt,
    }).from(conversations)
      .where(or(eq(conversations.customerId, claims.sub), eq(conversations.runnerId, claims.sub)))
      .orderBy(sql`${conversations.lastMessageAt} desc nulls last`).limit(100);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const reads = await tx.select().from(conversationReads).where(and(eq(conversationReads.userId, claims.sub), inArray(conversationReads.conversationId, ids)));
    // Latest message per thread (ids are UUIDv7, so the max id is the newest).
    const lastRows = await tx.selectDistinctOn([messages.conversationId], {
      conversationId: messages.conversationId, senderId: messages.senderId, body: messages.body, mediaKind: media.kind,
    }).from(messages).leftJoin(media, eq(media.id, messages.mediaId))
      .where(inArray(messages.conversationId, ids)).orderBy(messages.conversationId, desc(messages.id));
    const lastBy = new Map(lastRows.map((m) => [m.conversationId, m]));
    return rows.map((r) => {
      const readAt = reads.find((x) => x.conversationId === r.id)?.lastReadAt;
      const m = lastBy.get(r.id);
      return {
        ...r,
        unread: !!r.lastMessageAt && (!readAt || readAt < r.lastMessageAt) && m?.senderId !== claims.sub,
        last: m ? { senderId: m.senderId, body: previewText(m.body), media: mediaKindOf(m.mediaKind) } : null,
      };
    });
  });
  if (!found.length) return [];
  // Titles only. RLS hides an open errand from a Runner who is just asking about it, but they are
  // a participant in its thread (rows above came through RLS), so its title is theirs to see.
  const titles = await asSystem(db, 'messaging.inbox titles (thread participant)', (tx) =>
    tx.select({ id: errands.id, title: errands.title }).from(errands).where(inArray(errands.id, [...new Set(found.map((r) => r.errandId))])));
  const titleBy = new Map(titles.map((x) => [x.id, x.title]));
  return found.map((r) => ({ ...r, errandTitle: titleBy.get(r.errandId) ?? '' }));
}

/** Number of threads with messages the caller hasn't seen (for the nav badge). */
export async function unreadConversationCount(db: Db, claims: JwtClaims) {
  return (await listConversations(db, claims)).filter((c) => c.unread).length;
}

export function previewText(body: string, max = 90) {
  const one = body.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/**
 * Thread + messages: the newest page, the ones after a cursor (polling) or before one (older history).
 * Marks the thread read for a participant and returns when the other participant last read it,
 * so the sender can see "Seen".
 */
export async function getThread(db: Db, claims: JwtClaims, conversationId: string, opts: { afterId?: string | null; beforeId?: string | null; limit?: number; typing?: boolean } = {}) {
  const limit = Math.min(opts.limit ?? 50, 100);
  const thread = await asUser(db, claims, async (tx) => {
    const [c] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
    if (!c) return null;
    const conds = [eq(messages.conversationId, conversationId)];
    if (opts.afterId) conds.push(gt(messages.id, opts.afterId));
    if (opts.beforeId) conds.push(lt(messages.id, opts.beforeId));
    // Fetch one extra row to know whether older history exists.
    const cols = { id: messages.id, senderId: messages.senderId, body: messages.body, mediaId: messages.mediaId, createdAt: messages.createdAt, mediaKind: media.kind, durationMs: media.durationMs };
    const q = () => tx.select(cols).from(messages).leftJoin(media, eq(media.id, messages.mediaId)).where(and(...conds));
    const raw = opts.afterId
      ? await q().orderBy(asc(messages.id)).limit(limit)
      : (await q().orderBy(desc(messages.id)).limit(limit + 1)).reverse();
    const rows = raw.map((m) => ({ ...m, mediaKind: mediaKindOf(m.mediaKind) }));
    const hasOlder = !opts.afterId && rows.length > limit;
    return { conversation: c, messages: hasOlder ? rows.slice(1) : rows, hasOlder };
  });
  if (!thread) return null;
  const c = thread.conversation;
  let other: { readAt: Date | null; typing: boolean } = { readAt: null, typing: false };
  if (c.customerId === claims.sub || c.runnerId === claims.sub) {
    const otherId = c.customerId === claims.sub ? c.runnerId : c.customerId;
    const now = new Date();
    // `typing`: the caller is composing (heartbeat sent with the poll); the other side shows "typing…".
    const mine = opts.typing === undefined ? { lastReadAt: now } : { lastReadAt: now, typingAt: opts.typing ? now : null };
    other = await asSystem(db, 'messaging.markRead + receipts/typing (participant)', async (tx) => {
      await tx.insert(conversationReads).values({ conversationId, userId: claims.sub, ...mine })
        .onConflictDoUpdate({ target: [conversationReads.conversationId, conversationReads.userId], set: mine });
      const [r] = await tx.select({ at: conversationReads.lastReadAt, typingAt: conversationReads.typingAt }).from(conversationReads)
        .where(and(eq(conversationReads.conversationId, conversationId), eq(conversationReads.userId, otherId)));
      return { readAt: r?.at ?? null, typing: isTyping(r?.typingAt) };
    });
  }
  return { ...thread, otherReadAt: other.readAt, otherTyping: other.typing };
}

export async function participantNames(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await asSystem(db, 'messaging.names (display names only)', (tx) => tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, ids)));
  return new Map(rows.map((r) => [r.id, r.name ?? '—']));
}

// ── Trust & safety ───────────────────────────────────────────────────────────
export async function blockUser(db: Db, blockerId: string, blockedId: string) {
  if (blockerId === blockedId) throw new MessagingError('not_allowed');
  await asSystem(db, 'trust.block (self-service)', (tx) => tx.insert(blocks).values({ blockerId, blockedId }).onConflictDoNothing());
}
export async function unblockUser(db: Db, blockerId: string, blockedId: string) {
  await asSystem(db, 'trust.unblock (self-service)', (tx) => tx.delete(blocks).where(and(eq(blocks.blockerId, blockerId), eq(blocks.blockedId, blockedId))));
}
export const REPORT_REASONS = ['harassment', 'scam', 'prohibited_item', 'unsafe', 'no_show', 'other'] as const;
export async function reportUser(db: Db, input: { reporterId: string; marketId: string; subjectType: 'user' | 'errand' | 'message'; subjectId: string; reasonCode: (typeof REPORT_REASONS)[number]; details: string | null }) {
  await asSystem(db, 'trust.report (self-service)', (tx) => tx.insert(reports).values({ id: uuidv7(), ...input }));
}
export async function hasBlocked(db: Db, blockerId: string, blockedId: string) {
  const r = await asSystem(db, 'trust.hasBlocked', (tx) => tx.select().from(blocks).where(and(eq(blocks.blockerId, blockerId), eq(blocks.blockedId, blockedId))));
  return r.length > 0;
}

/** Threads on one errand visible to the caller (RLS), with unread flags. */
export async function listErrandConversations(db: Db, claims: JwtClaims, errandId: string) {
  return (await listConversations(db, claims)).filter((c) => c.errandId === errandId);
}

/** The other participant of a conversation `me` is in (null if `me` isn't in it). */
export async function otherParticipant(db: Db, conversationId: string, me: string) {
  const [c] = await asSystem(db, 'messaging.otherParticipant (participant filter)', (tx) => tx.select().from(conversations).where(eq(conversations.id, conversationId)));
  if (!c || (c.customerId !== me && c.runnerId !== me)) return null;
  return { other: c.customerId === me ? c.runnerId : c.customerId, marketId: c.marketId };
}
