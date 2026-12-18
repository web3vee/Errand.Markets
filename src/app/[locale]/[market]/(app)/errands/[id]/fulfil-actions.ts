'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import {
  cancelByCustomer, completeErrand, confirmErrand, raiseDispute, rateErrand, startErrand, withdrawByRunner,
} from '@/modules/errands/fulfilment';
import { ErrandError } from '@/modules/errands/service';
import { participantNames } from '@/modules/messaging/service';
import { declineTopup, PaymentError, requestTopup } from '@/modules/payments/service';
import { defaultDb, requireAccount, requireVerifiedPhone } from '@/server/context';
import { chargeToBusiness, chargeTopupToBusiness, sendRefunds, startCheckout, startTipCheckout, startTopupCheckout } from '@/server/payments';
import { payRunnerIfAutomated } from '@/server/payouts';
import { onDispute, onFulfilment, onRated, onTeamAdminActed, onTopup } from '@/server/workflows';
import { HANDOVER_MAX_ATTEMPTS } from '@/modules/safety/domain/safety';
import { handoverVerified, SafetyError, verifyHandover } from '@/modules/safety/service';

/**
 * Fulfilment steps on the errand page. Each one re-checks the actor and status inside the service
 * (row lock), then notifies the other party. Errors come back as ?ferr=<code> on the errand page.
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

const nameOf = async (id: string) => (await participantNames(defaultDb(), [id])).get(id) ?? '';
async function names(f: { customerId: string; runnerId: string | null }) {
  const n = await participantNames(defaultDb(), [f.customerId, ...(f.runnerId ? [f.runnerId] : [])]);
  return { customer: n.get(f.customerId) ?? '', runner: f.runnerId ? n.get(f.runnerId) ?? '' : '' };
}

/** Customer pays: create/resume the payment intent and go to the provider's checkout page. */
export async function payAction(locale: string, slug: string, id: string, form?: FormData) {
  // Only the errand's customer can pay, and posting already required a verified phone.
  const { account, market } = await requireVerifiedPhone(locale, slug, errandPath({ locale, slug, id }));
  let url: string;
  try {
    const promo = String(form?.get('promo') ?? '').slice(0, 30) || null;
    url = await startCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164, email: account.email }, id, promo);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    redirect(errandPath({ locale, slug, id }, `?ferr=${encodeURIComponent(e.code)}`));
  }
  redirect(url);
}

/** Business invoicing (22): charge the errand to the team's account instead of paying by card. */
export async function chargeToBusinessAction(locale: string, slug: string, id: string) {
  const { account } = await requireVerifiedPhone(locale, slug, errandPath({ locale, slug, id }));
  let q = '?f=paid';
  try {
    await chargeToBusiness(account.id, id);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}

/** Business invoicing (22): a top-up on an errand charged to the team goes on the same account. */
export async function chargeTopupToBusinessAction(locale: string, slug: string, id: string, topupId: string) {
  const { account } = await requireVerifiedPhone(locale, slug, errandPath({ locale, slug, id }));
  let q = '?f=topup_paid';
  try {
    await chargeTopupToBusiness(account.id, topupId);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}

export async function startAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    const f = await startErrand(defaultDb(), me, id);
    await onFulfilment('started', f, await names(f));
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
  // Handover code (docs/architecture/15): optional; a wrong one stops here so the Runner can ask again.
  const code = String(form.get('handover') ?? '').trim();
  if (code) {
    try {
      const r = await verifyHandover(defaultDb(), account.id, id, code);
      if (r === 'wrong') {
        const left = HANDOVER_MAX_ATTEMPTS - ((await handoverVerified(defaultDb(), id))?.attempts ?? HANDOVER_MAX_ATTEMPTS);
        return { error: left > 0 ? t('safety.handoverWrong', { count: left }) : t('safety.handoverLocked') };
      }
      if (r === 'locked') return { error: t('safety.handoverLocked') };
    } catch (e) {
      if (!(e instanceof SafetyError)) throw e;
      return { error: t('common.error') };
    }
  }
  try {
    const f = await completeErrand(defaultDb(), account.id, id, { proofMediaIds: ids('proof'), receiptMediaIds: ids('receipt'), itemActualMinor: spent });
    await onFulfilment('completed', f, await names(f));
  } catch (e) {
    if (e instanceof ErrandError) return { error: t.has(`fulfil.errors.${e.code}`) ? t(`fulfil.errors.${e.code}` as never) : t('common.error') };
    throw e;
  }
  redirect(errandPath({ locale, slug, id }, '?f=completed'));
}

export async function confirmAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    const f = await confirmErrand(defaultDb(), me, id);
    await sendRefunds(f.refundIds);
    await onFulfilment('confirmed', f, await names(f));
    if (f.byTeamAdmin) await onTeamAdminActed('confirmed', f, await nameOf(me));
    await payRunnerIfAutomated(f.runnerId, f.marketId);
    return 'confirmed';
  });
}

export async function cancelAction(locale: string, slug: string, id: string) {
  await run({ locale, slug, id }, async (me) => {
    const f = await cancelByCustomer(defaultDb(), me, id, null);
    await sendRefunds(f.refundIds);
    if (f.wasAccepted) await onFulfilment('cancelled', f, await names(f));
    if (f.byTeamAdmin) await onTeamAdminActed('cancelled', f, await nameOf(me));
    if (f.feeMinor > 0n) await payRunnerIfAutomated(f.runnerId, f.marketId);
    return 'cancelled';
  });
}

export async function withdrawAction(locale: string, slug: string, id: string) {
  const { account } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  try {
    const f = await withdrawByRunner(defaultDb(), account.id, id);
    await onFulfilment(f.afterPayment ? 'withdrew_paid' : 'withdrew', f, await names(f));
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    redirect(errandPath({ locale, slug, id }, `?ferr=${encodeURIComponent(e.code)}`));
  }
  // The Runner can no longer see the errand: back to their jobs.
  redirect(`/${locale}/${slug}/runner/jobs?withdrawn=1`);
}

export async function disputeAction(locale: string, slug: string, id: string, form: FormData) {
  await run({ locale, slug, id }, async (me) => {
    const f = await raiseDispute(defaultDb(), me, id, { reasonCode: String(form.get('reason') ?? ''), details: String(form.get('details') ?? '') });
    await onDispute(f);
    return 'disputed';
  });
}

/**
 * Rate, and optionally tip in the same step (docs/architecture/20): the rating is saved first, then a
 * chosen tip goes to checkout. The tip service re-checks who, when and how much; if it refuses, the
 * rating still stands and the error shows by the tip panel.
 */
export async function rateAction(locale: string, slug: string, id: string, form: FormData) {
  const c = { locale, slug, id };
  const rate = async (me: string) => {
    const f = await rateErrand(defaultDb(), me, id, { stars: Number(form.get('stars')), comment: String(form.get('comment') ?? '') });
    await onRated(f);
  };
  const choice = String(form.get('tip') ?? '');
  const tipMinor = /^\d{1,15}$/.test(choice) ? BigInt(choice) : 0n;
  if (tipMinor <= 0n) return run(c, async (me) => { await rate(me); return 'rated'; });

  const { account, market } = await requireVerifiedPhone(locale, slug, errandPath(c));
  try {
    await rate(account.id);
  } catch (e) {
    if (!(e instanceof ErrandError)) throw e;
    redirect(errandPath(c, `?ferr=${encodeURIComponent(e.code)}`));
  }
  let url: string;
  try {
    url = await startTipCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164, email: account.email }, id, tipMinor);
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    redirect(errandPath(c, `?f=rated&ferr=${encodeURIComponent(e.code)}#tip`));
  }
  redirect(url);
}

// ── Item top-ups (Q17/Q18) ───────────────────────────────────────────────────
export async function requestTopupAction(locale: string, slug: string, id: string, form: FormData) {
  const { account, market } = await requireAccount(locale, slug, errandPath({ locale, slug, id }));
  const amount = parseAmountToMinor(String(form.get('amount') ?? ''), market.currency.minorUnit, market.formatLocale);
  let q = '?f=topup_requested';
  try {
    if (amount === null) throw new PaymentError('invalid_amount');
    const r = await requestTopup(defaultDb(), account.id, id, { amountMinor: amount, note: String(form.get('note') ?? '') });
    await onTopup('requested', { ...r, amountMinor: amount });
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}

export async function payTopupAction(locale: string, slug: string, id: string, topupId: string) {
  // Only the errand's customer pays a top-up, and posting already required a verified phone.
  const { account, market } = await requireVerifiedPhone(locale, slug, errandPath({ locale, slug, id }));
  let url: string;
  try {
    url = await startTopupCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164, email: account.email }, topupId);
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
    await onTopup('declined', await declineTopup(defaultDb(), account.id, topupId));
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    q = `?ferr=${encodeURIComponent(e.code)}`;
  }
  redirect(errandPath({ locale, slug, id }, q));
}
