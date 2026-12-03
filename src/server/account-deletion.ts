import 'server-only';
import { identitiesToErase, markIdentityErased } from '@/modules/identity/deletion';
import { auth } from './auth';
import { defaultDb } from './context';

/** Erase a deleted account's sign-in identity. Failures are logged; the sweep retries them. */
export async function eraseIdentityNow(userId: string): Promise<boolean> {
  try {
    await auth().eraseIdentity(userId);
    await markIdentityErased(defaultDb(), userId);
    return true;
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'account.identity_erase_failed', userId, error: String(e) }));
    return false;
  }
}

/** Sweep step: retry identity erasure for deleted accounts that still have one. */
export async function eraseDeletedIdentities(): Promise<number> {
  let done = 0;
  for (const id of await identitiesToErase(defaultDb())) if (await eraseIdentityNow(id)) done++;
  return done;
}
