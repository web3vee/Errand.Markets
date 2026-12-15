'use server';

import { redirect } from 'next/navigation';
import { deleteAccount, type DeletionBlocker } from '@/modules/identity/deletion';
import { eraseIdentityNow, removeDueMedia } from '@/server/account-deletion';
import { auth } from '@/server/auth';
import { defaultDb, getSession } from '@/server/context';
import { reportError } from '@/server/observability';

export type DeleteState = { error?: 'confirm'; blockers?: DeletionBlocker[] } | null;

export async function deleteAccountAction(locale: string, marketSlug: string, _prev: DeleteState, form: FormData): Promise<DeleteState> {
  const session = await getSession();
  if (!session) redirect(`/${locale}/${marketSlug}/sign-in`);
  if (form.get('confirm') !== 'yes') return { error: 'confirm' };
  const result = await deleteAccount(defaultDb(), session.userId);
  if (!result.ok) {
    if ('blockers' in result) return { blockers: result.blockers };
    redirect(`/${locale}/${marketSlug}/account/suspended`);
  }
  console.info(JSON.stringify({ level: 'info', msg: 'account.deleted', userId: session.userId }));
  await eraseIdentityNow(session.userId); // on failure the sweep retries; the account is already closed
  // Their profile photo and unused uploads go now (anything else due too); failures are retried by the sweep.
  await removeDueMedia().catch((e) => reportError('account.media_remove_failed', e));
  await auth().signOut();
  redirect(`/${locale}/${marketSlug}/account/deleted`);
}
