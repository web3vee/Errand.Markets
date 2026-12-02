'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import { ErrandError } from '@/modules/errands/service';
import { PaymentError } from '@/modules/payments/service';
import { requireAccount } from '@/server/context';
import {
  cancelErrandStep, completeErrandStep, confirmErrandStep, declineTopupStep, raiseDisputeStep, rateErrandStep, requestTopupStep, startErrandStep, withdrawErrandStep,
} from '@/server/errand-steps';
import { startCheckout, startTopupCheckout } from '@/server/payments';

/**
 * Fulfilment steps on the errand page. Each one re-checks the actor and status inside the service
 * (row lock); server/errand-steps runs what follows (refunds, notifications, payouts).
 * Errors come back as ?ferr=<code> on the errand page.
 */
type Ctx = { locale: string; slug: string; id: string };
const errandPath = (c: Ctx, q = '') => `/${c.locale}/${c.slug}/errands/${c.id}${q}`;

async function run(c: Ctx, step: (accountId: string) => Promise<string>) {
  const { account } = await requireAccount(c.locale, c.slug, errandPath(c));
  let q: string;
  try {
    q = `?f=${await step(account.id)}`;
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath(c, q));
}

/** Customer pays: create/resume the payment intent and go to the provider's checkout page. */
export async function payAction(locale: string, slug: string, id: string) {
  const { account, market } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  let url: string;
  try {
    url = await startCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164 }, id);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    redirect(errandPath({ locale, slug, id }, `?ferr=${encodeURIComponent(e.code)}`));
  }
  redirect(url);
}

export async function startAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    await startErrandStep(me, id);
    return 'started';
  });
}

export type CompleteState = { error?: string } | null;

/** Called from the client form (photos are uploaded first; their ids come in as hidden fields). */
export async function completeAction(locale: string, slug: string, id: string, _prev: CompleteState, form: FormData): Promise<CompleteState> {
  const { account, market } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  const t = await getTranslations({ locale });
  const ids = (k: string) => form.getAll(k).map(String).filter((v) => /^[0-9a-f-]{36}$/.test(v)).slice(0, 6);
  const spentRaw = String(form.get('spent') ?? '').trim();
  const spent = spentRaw ? parseAmountToMinor(spentRaw, market.currency.minorUnit, market.formatLocale) : null;
  if (spentRaw && spent === null) return { error: t('post.errors.amount') };
  try {
    await completeErrandStep(account.id, id, { proofMediaIds: ids('proof'), receiptMediaIds: ids('receipt'), itemActualMinor: spent });
  } catch (e) {
    if (e instanceof ErrandError) return { error: t.has(`fulfil.errors.${e.code}`) ? t(`fulfil.errors.${e.code}` as never) : t('common.error') };
    throw e;
  }
  redirect(errandPath({ locale, slug, id }, '?f=completed'));
}

export async function confirmAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    await confirmErrandStep(me, id);
    return 'confirmed';
  });
}

export async function cancelAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    await cancelErrandStep(me, id);
    return 'cancelled';
  });
}

export async function withdrawAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  try {
    await withdrawErrandStep(account.id, id);
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    redirect(errandPath({ locale, slug, id }, `?ferr=${encodeURIComponent(e.code)}`));
  }
  // The Runner can no longer see the errand: back to their jobs.
  redirect(`/${locale}/${slug}/runner/jobs?withdrawn=1`);
}

export async function disputeAction(locale: string, slug: string, id: string, form: FormData) {
  await run({ locale, slug, id }, async (me) => {
    await raiseDisputeStep(me, id, { reasonCode: String(form.get('reason') ?? ''), details: String(form.get('details') ?? '') });
    return 'disputed';
  });
}

export async function rateAction(locale: string, slug: string, id: string, form: FormData) {
  await run({ locale, slug, id }, async (me) => {
    await rateErrandStep(me, id, { stars: Number(form.get('stars')), comment: String(form.get('comment') ?? '') });
    return 'rated';
  });
}

// ── Item top-ups (Q17/Q18) ───────────────────────────────────────────────────
export async function requestTopupAction(locale: string, slug: string, id: string, form: FormData) {
  const { account, market } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  const amount = parseAmountToMinor(String(form.get('amount') ?? ''), market.currency.minorUnit, market.formatLocale);
  let q = '?f=topup_requested';
  try {
    if (amount === null) throw new PaymentError('invalid_amount');
    await requestTopupStep(account.id, id, { amountMinor: amount, note: String(form.get('note') ?? '') });
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}

export async function payTopupAction(locale: string, slug: string, id: string, topupId: string) {
  const { account, market } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  let url: string;
  try {
    url = await startTopupCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164 }, topupId);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    redirect(errandPath({ locale, slug, id }, `?ferr=${encodeURIComponent(e.code)}`));
  }
  redirect(url);
}

export async function declineTopupAction(locale: string, slug: string, id: string, topupId: string) {
  const { account } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  let q = '';
  try {
    await declineTopupStep(account.id, topupId);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}
