'use server';

import { redirect } from 'next/navigation';
import { muteErrand, PreferencesError, unmuteErrand } from '@/modules/notifications/service';
import { defaultDb, requireAccount } from '@/server/context';

/** "Stop telling me about this errand" (docs/architecture/21): its non-urgent updates stay in the app. */
export async function muteErrandAction(locale: string, slug: string, id: string, mute: boolean) {
  const back = `/${locale}/${slug}/errands/${id}`;
  const { session } = await requireAccount(locale, slug, back);
  try {
    if (mute) await muteErrand(defaultDb(), session.claims, id);
    else await unmuteErrand(defaultDb(), session.claims, id);
  } catch (e) {
    if (!(e instanceof PreferencesError)) throw e;
    redirect(`${back}?ferr=${e.code}#mute`);
  }
  redirect(`${back}#mute`);
}
