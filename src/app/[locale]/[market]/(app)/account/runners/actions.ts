'use server';

import { redirect } from 'next/navigation';
import { unsaveRunner } from '@/modules/rehire/service';
import { defaultDb, requireAccount } from '@/server/context';

export async function removeSavedRunnerAction(locale: string, slug: string, runnerId: string) {
  const { account } = await requireAccount(locale, slug, `/${locale}/${slug}/account/runners`);
  await unsaveRunner(defaultDb(), account.id, runnerId);
  redirect(`/${locale}/${slug}/account/runners?removed=1`);
}
