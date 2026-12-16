/**
 * Profile photos and Runner skills (docs/architecture/30).
 */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { asSystem, type Db } from '../../../db/client';
import { errandCategories, media, users } from '../../../db/schema';

export class ProfileError extends Error {
  constructor(readonly code: 'photo_not_found') { super(code); }
}

/**
 * Make one of the user's own avatar uploads their profile photo. The previous photo's file is deleted
 * by the media sweep straight away (its row stays, as for every removed file).
 */
export async function setProfilePhoto(db: Db, userId: string, mediaId: string, now = new Date()) {
  return asSystem(db, 'profile.setPhoto (owner checked)', async (tx) => {
    const [m] = await tx.select({ id: media.id }).from(media).where(and(
      eq(media.id, mediaId), eq(media.ownerId, userId), eq(media.kind, 'avatar'), isNull(media.removedAt), isNull(media.removeAfter),
    ));
    if (!m) throw new ProfileError('photo_not_found');
    const [u] = await tx.select({ old: users.avatarMediaId }).from(users).where(eq(users.id, userId)).for('update');
    if (u?.old === mediaId) return;
    await tx.update(users).set({ avatarMediaId: mediaId, updatedAt: now }).where(eq(users.id, userId));
    if (u?.old) await tx.update(media).set({ removeAfter: now }).where(and(eq(media.id, u.old), isNull(media.removeAfter)));
  });
}

/** Remove the profile photo; its file goes with the next media sweep. */
export async function removeProfilePhoto(db: Db, userId: string, now = new Date()) {
  return asSystem(db, 'profile.removePhoto (own account)', async (tx) => {
    const [u] = await tx.select({ old: users.avatarMediaId }).from(users).where(eq(users.id, userId)).for('update');
    if (!u?.old) return;
    await tx.update(users).set({ avatarMediaId: null, updatedAt: now }).where(eq(users.id, userId));
    await tx.update(media).set({ removeAfter: now }).where(and(eq(media.id, u.old), isNull(media.removeAfter)));
  });
}

/** The market's kinds of errand a Runner can pick as skills. */
export async function listSkillOptions(db: Db, marketId: string) {
  return db.select({ id: errandCategories.id, key: errandCategories.key, nameKey: errandCategories.nameKey })
    .from(errandCategories).where(and(eq(errandCategories.marketId, marketId), eq(errandCategories.active, true))).orderBy(asc(errandCategories.sort));
}
