import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { media } from '../../../db/schema';

/**
 * Uploaded files of a deleted account (docs/architecture/14).
 *
 * - **Straight away:** their profile photo, and uploads they never attached to anything.
 * - **After `DELETED_ACCOUNT_MEDIA_RETENTION_DAYS`:** everything else (errand photos, proof and receipt
 *   photos, chat photos and voice notes, support attachments). These are evidence in disputes and card
 *   chargebacks, which can come months after an errand. A file whose errand has an open dispute or
 *   chargeback waits until it closes.
 *
 * The row stays (with `removed_at`), so records still show that a photo existed; only the file goes.
 * Files are deleted by the sweep, outside the account-deletion transaction, because storage calls can
 * fail and are retried.
 */
export const DELETED_ACCOUNT_MEDIA_RETENTION_DAYS = 180;

/** Inside `deleteAccount`'s transaction: set when each of the person's files is due to go. */
export async function scheduleOwnerMediaRemoval(tx: Tx, ownerId: string, now: Date) {
  const mine = and(eq(media.ownerId, ownerId), isNull(media.removeAfter));
  const unused = or(eq(media.kind, 'avatar'), and(isNull(media.errandId), isNull(media.conversationId), isNull(media.supportThreadId)));
  const immediate = await tx.update(media).set({ removeAfter: now }).where(and(mine, unused)).returning({ id: media.id });
  const later = new Date(now.getTime() + DELETED_ACCOUNT_MEDIA_RETENTION_DAYS * 86_400_000);
  const kept = await tx.update(media).set({ removeAfter: later }).where(mine).returning({ id: media.id });
  return { now: immediate.length, later: kept.length };
}

/** The errand a file belongs to: directly, or through its chat thread or support thread. */
const errandOf = sql`coalesce(${media.errandId},
  (select cv.errand_id from conversations cv where cv.id = ${media.conversationId}),
  (select st.errand_id from support_threads st where st.id = ${media.supportThreadId}))`;

/** Files due to be deleted from storage now (oldest first), skipping files of errands with an open dispute or chargeback. */
export async function mediaDueForRemoval(db: Db, now = new Date(), limit = 100) {
  return asSystem(db, 'media.dueForRemoval (sweep)', (tx) => tx.select({ id: media.id, storageKey: media.storageKey }).from(media)
    .where(and(
      isNull(media.removedAt), lte(media.removeAfter, now),
      sql`not exists (select 1 from disputes d where d.errand_id = ${errandOf} and d.status = 'open')`,
      sql`not exists (select 1 from chargebacks c where c.errand_id = ${errandOf} and c.status = 'open')`,
    ))
    .orderBy(asc(media.removeAfter)).limit(limit));
}

export async function markMediaRemoved(db: Db, ids: string[], now = new Date()) {
  if (!ids.length) return;
  await asSystem(db, 'media.markRemoved (sweep)', (tx) =>
    tx.update(media).set({ removedAt: now }).where(and(inArray(media.id, ids), isNull(media.removedAt))));
}
