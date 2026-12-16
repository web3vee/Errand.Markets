'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { editPrice, ErrandError, getErrandForParticipant, publishDraft } from '@/modules/errands/service';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { onErrandPublished } from '@/server/workflows';

export type SimpleState = { error?: string; ok?: string } | null;

export async function editPriceAction(locale: string, marketSlug: string, errandId: string, _prev: SimpleState, form: FormData): Promise<SimpleState> {
  const { account, market } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/errands/${errandId}`);
  const t = await getTranslations({ locale });
  const price = parseAmountToMinor(String(form.get('price') ?? ''), market.currency.minorUnit, market.formatLocale);
  const version = Number(form.get('version'));
  if (price === null || !Number.isInteger(version)) return { error: t('post.errors.amount') };
  try {
    await editPrice(defaultDb(), account.id, errandId, price, version);
  } catch (e) {
    if (e instanceof ErrandError) {
      if (e.code === 'price_below_minimum') return { error: t('post.errors.price_below_minimum', { amount: money(market, e.detail!.min as bigint, true) }) };
      if (e.code === 'price_locked') return { error: t('errands.priceLocked') };
      if (e.code === 'stale') return { error: t('errands.stale') };
      return { error: t('common.error') };
    }
    throw e;
  }
  redirect(`/${locale}/${marketSlug}/errands/${errandId}?price=1`);
}

export async function publishDraftAction(locale: string, marketSlug: string, errandId: string): Promise<void> {
  const { account } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/errands/${errandId}`);
  let q = 'posted=1';
  try {
    const r = await publishDraft(defaultDb(), account.id, errandId);
    if (r.heldForReview) q = 'held=1';
    else await onErrandPublished(errandId);
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    q = `error=${encodeURIComponent(e.code)}`;
  }
  redirect(`/${locale}/${marketSlug}/errands/${errandId}?${q}`);
}

/** Price guidance (29): one tap to raise an untaken errand to the price we suggested (read from the errand, not the form). */
export async function raiseToSuggestedAction(locale: string, marketSlug: string, errandId: string, form: FormData): Promise<void> {
  const { account, session } = await requireAccount(locale, marketSlug, `/${locale}/${marketSlug}/errands/${errandId}`);
  const db = defaultDb();
  const data = await getErrandForParticipant(db, session.claims, errandId);
  const e = data?.errand;
  const version = Number(form.get('version'));
  let q = 'price=1';
  if (!e || e.customerId !== account.id || !e.priceNudgeMinor || e.priceNudgeMinor <= e.priceMinor || !Number.isInteger(version)) {
    q = 'raise=failed';
  } else {
    try {
      await editPrice(db, account.id, errandId, e.priceNudgeMinor, version, { via: 'price_nudge' });
    } catch (err) {
      if (!(err instanceof ErrandError)) throw err;
      // Over a team's limits: say so. Otherwise it was taken, paid for or changed meanwhile, and the page shows where it stands.
      q = err.code.startsWith('business_') ? `error=${encodeURIComponent(err.code)}` : 'raise=failed';
    }
  }
  redirect(`/${locale}/${marketSlug}/errands/${errandId}?${q}#price-row`);
}
