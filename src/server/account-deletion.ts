import 'server-only';
import { identitiesToErase, markIdentityErased } from '@/modules/identity/deletion';
import { markMediaRemoved, mediaDueForRemoval } from '@/modules/media/removal';
import { objectStore } from '@/providers/registry';
import { auth } from './auth';
import { defaultDb } from './context';
import { reportError } from './observability';

/** Erase a deleted account's sign-in identity. Failures are logged; the sweep retries them. */
export async function eraseIdentityNow(userId: string): Promise<boolean> {
  try {
    await auth().eraseIdentity(userId);
    await markIdentityErased(defaultDb(), userId);
    return true;
  } catch (e) {
    reportError('account.identity_erase_failed', e, { userId });
    return false;
  }
}

/** Sweep step: retry identity erasure for deleted accounts that still have one. */
export async function eraseDeletedIdentities(): Promise<number> {
  let done = 0;
  for (const id of await identitiesToErase(defaultDb())) if (await eraseIdentityNow(id)) done++;
  return done;
}

/**
 * Delete the files that are due to go (deleted accounts, docs/architecture/14) from storage.
 * Runs right after an account is deleted and on every sweep; a file that fails is retried next time.
 */
export async function removeDueMedia(now = new Date()): Promise<number> {
  const db = defaultDb();
  const store = objectStore();
  const done: string[] = [];
  for (const m of await mediaDueForRemoval(db, now)) {
    try {
      await store.delete(m.storageKey);
      done.push(m.id);
    } catch (e) {
      reportError('account.media_remove_failed', e, { mediaId: m.id });
    }
  }
  await markMediaRemoved(db, done, now);
  return done.length;
}
