'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { parsePoint } from '@/modules/safety/domain/safety';
import { answerCheckIn, SafetyError } from '@/modules/safety/service';
import { defaultDb, requireAccount } from '@/server/context';
import { raiseSosAndAlert } from '@/server/safety';
import type { SosState } from '@/ui/safety/sos-form';

/** Safety steps on the errand page (docs/architecture/15). The service re-checks who and when. */
const errandPath = (locale: string, slug: string, id: string, q = '') => `/${locale}/${slug}/errands/${id}${q}`;

export async function sosAction(locale: string, slug: string, id: string, _prev: SosState, form: FormData): Promise<SosState> {
  const { account } = await requireAccount(locale, slug, errandPath(locale, slug, id));
  const t = await getTranslations({ locale });
  const point = form.get('lat') ? parsePoint({ lat: form.get('lat'), lng: form.get('lng'), accuracy: form.get('accuracy') }) : null;
  try {
    await raiseSosAndAlert(account.id, id, { point, note: String(form.get('note') ?? '') });
  } catch (e) {
    if (e instanceof SafetyError) return { error: t.has(`safety.errors.${e.code}`) ? t(`safety.errors.${e.code}` as never) : t('common.error') };
    throw e;
  }
  redirect(errandPath(locale, slug, id, '?f=help'));
}

export async function checkInOkAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, errandPath(locale, slug, id));
  let q = '?f=checked_in';
  try {
    await answerCheckIn(defaultDb(), account.id, id);
  } catch (e) {
    if (!(e instanceof SafetyError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath(locale, slug, id, q));
}
