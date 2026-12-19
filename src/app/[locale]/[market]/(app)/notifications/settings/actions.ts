'use server';

import { redirect } from 'next/navigation';
import { PreferencesError, savePreferences, unmuteErrand } from '@/modules/notifications/service';
import { CATEGORIES, EMAIL_CATEGORIES, isSwitchable, SUMMARY_CATEGORIES, type Category } from '@/modules/notifications/domain/preferences';
import { defaultDb, requireAccount } from '@/server/context';

/** Save notification settings (docs/architecture/21). Unticked boxes are what's switched off. */
export async function savePreferencesAction(locale: string, slug: string, form: FormData) {
  const back = `/${locale}/${slug}/notifications/settings`;
  const { account } = await requireAccount(locale, slug, back);
  const ticked = (prefix: string, cats: readonly Category[]) => cats.filter((c) => shown.includes(c) && form.has(`${prefix}_${c}`));
  const shown = String(form.get('shown') ?? '').split(',').filter(isSwitchable);
  const off = (ch: 'push' | 'sms') => CATEGORIES.filter((c) => isSwitchable(c) && shown.includes(c) && form.has(`${ch}_${c}_shown`) && !form.has(`${ch}_${c}`));
  const quiet = form.get('quiet') === 'on';
  let q = '?ok=1';
  try {
    await savePreferences(defaultDb(), account.id, {
      pushOff: off('push'), smsOff: off('sms'),
      // Email (27): only shown (and so only changed) for accounts with an email. Receipts and invoices
      // go unless switched off; the other categories only if ticked.
      emailOff: form.has('email_shown') ? (form.has('email_money') ? [] : ['money']) : undefined,
      emailOn: form.has('email_shown') ? ticked('email', EMAIL_CATEGORIES) : undefined,
      summaryOn: ticked('summary', SUMMARY_CATEGORIES),
      quietStart: quiet ? String(form.get('quietStart') ?? '') : null, quietEnd: quiet ? String(form.get('quietEnd') ?? '') : null,
      jobsMode: String(form.get('jobsMode') ?? 'instant'),
    });
  } catch (e) {
    if (!(e instanceof PreferencesError)) throw e;
    q = `?err=${e.code}`;
  }
  redirect(back + q);
}

/** Unmute an errand from the settings page's list (21). */
export async function unmuteFromSettingsAction(locale: string, slug: string, errandId: string) {
  const back = `/${locale}/${slug}/notifications/settings`;
  const { session } = await requireAccount(locale, slug, back);
  await unmuteErrand(defaultDb(), session.claims, errandId);
  redirect(`${back}?ok=1`);
}
