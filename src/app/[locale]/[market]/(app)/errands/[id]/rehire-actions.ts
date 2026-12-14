'use server';

import { redirect } from 'next/navigation';
import { openToEveryone, RehireError, saveRunner } from '@/modules/rehire/service';
import { defaultDb, requireAccount } from '@/server/context';
import { onOfferEnded } from '@/server/workflows';

/** Rehire steps on the customer's errand page (docs/architecture/17). The service re-checks who and when. */
const errandPath = (locale: string, slug: string, id: string, q = '') => `/${locale}/${slug}/errands/${id}${q}`;

export async function saveRunnerAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, errandPath(locale, slug, id));
  let q = '?f=runner_saved';
  try {
    await saveRunner(defaultDb(), account.id, id);
  } catch (e) {
    if (!(e instanceof RehireError)) throw e;
    q = `?ferr=rehire_${e.code}`;
  }
  redirect(errandPath(locale, slug, id, q));
}

export async function openToEveryoneAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, errandPath(locale, slug, id));
  let q = '?f=opened';
  try {
    const h = await openToEveryone(defaultDb(), account.id, id);
    await onOfferEnded(h, 'opened');
  } catch (e) {
    if (!(e instanceof RehireError)) throw e;
    q = ''; // the hold already ended (accepted, passed or ran out): the page shows where things stand
  }
  redirect(errandPath(locale, slug, id, q));
}
