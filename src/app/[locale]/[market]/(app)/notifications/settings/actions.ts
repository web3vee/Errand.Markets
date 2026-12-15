'use server';

import { redirect } from 'next/navigation';
import { PreferencesError, savePreferences } from '@/modules/notifications/service';
import { CATEGORIES, isSwitchable } from '@/modules/notifications/domain/preferences';
import { defaultDb, requireAccount } from '@/server/context';

/** Save notification settings (docs/architecture/21). Unticked boxes are what's switched off. */
export async function savePreferencesAction(locale: string, slug: string, form: FormData) {
  const back = `/${locale}/${slug}/notifications/settings`;
  const { account } = await requireAccount(locale, slug, back);
  const shown = String(form.get('shown') ?? '').split(',').filter(isSwitchable);
  const off = (ch: 'push' | 'sms') => CATEGORIES.filter((c) => isSwitchable(c) && shown.includes(c) && form.has(`${ch}_${c}_shown`) && !form.has(`${ch}_${c}`));
  const quiet = form.get('quiet') === 'on';
  let q = '?ok=1';
  try {
    await savePreferences(defaultDb(), account.id, {
      pushOff: off('push'), smsOff: off('sms'),
      // Email (27): receipts and invoices; only shown (and so only changed) for accounts with an email.
      emailOff: form.has('email_shown') ? (form.has('email_money') ? [] : ['money']) : undefined,
      quietStart: quiet ? String(form.get('quietStart') ?? '') : null, quietEnd: quiet ? String(form.get('quietEnd') ?? '') : null,
      jobsMode: String(form.get('jobsMode') ?? 'instant'),
    });
  } catch (e) {
    if (!(e instanceof PreferencesError)) throw e;
    q = `?err=${e.code}`;
  }
  redirect(back + q);
}
