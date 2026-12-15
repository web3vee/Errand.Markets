'use server';

import { redirect } from 'next/navigation';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { PaymentError } from '@/modules/payments/service';
import { requireVerifiedPhone } from '@/server/context';
import { startTipCheckout } from '@/server/payments';

/** Tip the Runner (docs/architecture/20). The service re-checks who, when and how much. */
export async function tipAction(locale: string, slug: string, id: string, form: FormData) {
  const back = `/${locale}/${slug}/errands/${id}`;
  const { account, market } = await requireVerifiedPhone(locale, slug, back);
  const choice = String(form.get('tip') ?? '');
  const typed = choice === 'other' ? String(form.get('tipOther') ?? '') : choice;
  const amountMinor = choice === 'other' ? parseAmountToMinor(typed, market.currency.minorUnit, market.formatLocale)
    : /^\d{1,15}$/.test(typed) ? BigInt(typed) : null;
  if (!amountMinor || amountMinor <= 0n) redirect(`${back}?ferr=tip_invalid#tip`);
  let url: string;
  try {
    url = await startTipCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164, email: account.email }, id, amountMinor, String(form.get('tipNote') ?? ''));
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    redirect(`${back}?ferr=${encodeURIComponent(e.code)}#tip`);
  }
  redirect(url);
}
