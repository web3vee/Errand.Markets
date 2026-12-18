'use server';

import { redirect } from 'next/navigation';
import { parseMarketPhone } from '@/lib/phone';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import {
  BusinessError, changeRole, closeBusiness, createBusiness, inviteMember, removeMember, renameBusiness, respondToInvite, revokeInvite, setLimits,
} from '@/modules/business/service';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { defaultDb, requireAccount } from '@/server/context';
import { onBusinessInvite, onBusinessJoined } from '@/server/workflows';
import { startInvoiceCheckout } from '@/server/payments';
import { PaymentError } from '@/modules/payments/service';
import { InvoicePaymentError } from '@/modules/payments/invoice-payments';

/** Business accounts (docs/architecture/18): every action re-checks the session and the caller's role. */

const listPath = (locale: string, slug: string) => `/${locale}/${slug}/account/business`;
const bizPath = (locale: string, slug: string, id: string) => `${listPath(locale, slug)}/${id}`;

async function run(to: string, fn: () => Promise<unknown>, ok: string): Promise<never> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof BusinessError) redirect(`${to}?err=${e.code}`);
    throw e;
  }
  redirect(`${to}?ok=${ok}`);
}

export async function createBusinessAction(locale: string, slug: string, form: FormData) {
  const { account, market } = await requireAccount(locale, slug, listPath(locale, slug));
  const limit = await hitRateLimit(defaultDb(), `business_create:${account.id}`, 5, 86_400);
  if (!limit.allowed) redirect(`${listPath(locale, slug)}?err=rate_limited`);
  let id: string;
  try {
    ({ businessId: id } = await createBusiness(defaultDb(), account.id, market.id, form.get('name')));
  } catch (e) {
    if (e instanceof BusinessError) redirect(`${listPath(locale, slug)}?err=${e.code}`);
    throw e;
  }
  redirect(`${bizPath(locale, slug, id)}?ok=created`);
}

export async function respondInviteAction(locale: string, slug: string, inviteId: string, accept: boolean) {
  const { account } = await requireAccount(locale, slug, listPath(locale, slug));
  let r: Awaited<ReturnType<typeof respondToInvite>>;
  try {
    r = await respondToInvite(defaultDb(), account.id, inviteId, accept);
  } catch (e) {
    if (e instanceof BusinessError) redirect(`${listPath(locale, slug)}?err=${e.code}`);
    throw e;
  }
  if (!accept) redirect(`${listPath(locale, slug)}?ok=declined`);
  await onBusinessJoined({ ...r, memberName: account.displayName ?? '' }).catch(() => {});
  redirect(`${bizPath(locale, slug, r.businessId)}?ok=joined`);
}

export async function inviteAction(locale: string, slug: string, businessId: string, form: FormData) {
  const { account, market } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  const to = bizPath(locale, slug, businessId);
  const limit = await hitRateLimit(defaultDb(), `business_invite:${account.id}`, 30, 3600);
  if (!limit.allowed) redirect(`${to}?err=rate_limited`);
  const phone = parseMarketPhone(String(form.get('phone') ?? ''), market.phoneRegions);
  if (!phone.ok) redirect(`${to}?err=phone_invalid`);
  let r: Awaited<ReturnType<typeof inviteMember>>;
  try {
    r = await inviteMember(defaultDb(), account.id, businessId, phone.e164, form.get('role'));
  } catch (e) {
    if (e instanceof BusinessError) redirect(`${to}?err=${e.code}`);
    throw e;
  }
  if (r.inviteeId) await onBusinessInvite({ ...r, inviteeId: r.inviteeId, invitedBy: account.displayName ?? '' }).catch(() => {});
  redirect(`${to}?ok=invited`);
}

export async function revokeInviteAction(locale: string, slug: string, businessId: string, inviteId: string) {
  const { account } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  await run(bizPath(locale, slug, businessId), () => revokeInvite(defaultDb(), account.id, businessId, inviteId), 'revoked');
}

export async function changeRoleAction(locale: string, slug: string, businessId: string, userId: string, form: FormData) {
  const { account } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  await run(bizPath(locale, slug, businessId), () => changeRole(defaultDb(), account.id, businessId, userId, form.get('role')), 'role');
}

export async function removeMemberAction(locale: string, slug: string, businessId: string, userId: string) {
  const { account } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  const leaving = userId === account.id;
  try {
    await removeMember(defaultDb(), account.id, businessId, userId);
  } catch (e) {
    if (e instanceof BusinessError) redirect(`${bizPath(locale, slug, businessId)}?err=${e.code}`);
    throw e;
  }
  redirect(leaving ? `${listPath(locale, slug)}?ok=left` : `${bizPath(locale, slug, businessId)}?ok=removed`);
}

export async function saveSettingsAction(locale: string, slug: string, businessId: string, form: FormData) {
  const { account, market } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  const amount = (k: string): bigint | null | 'bad' => {
    const v = String(form.get(k) ?? '').trim();
    if (!v) return null;
    const m = parseAmountToMinor(v, market.currency.minorUnit, market.formatLocale);
    return m === null || m <= 0n ? 'bad' : m;
  };
  const budget = amount('budget'), cap = amount('cap');
  const to = bizPath(locale, slug, businessId);
  if (budget === 'bad' || cap === 'bad') redirect(`${to}?err=amount_invalid#settings`);
  await run(to, async () => {
    await renameBusiness(defaultDb(), account.id, businessId, form.get('name'));
    await setLimits(defaultDb(), account.id, businessId, { monthlyBudgetMinor: budget, errandCapMinor: cap });
  }, 'saved');
}

export async function closeBusinessAction(locale: string, slug: string, businessId: string, form: FormData) {
  const { account } = await requireAccount(locale, slug, bizPath(locale, slug, businessId));
  if (form.get('confirm') !== 'on') redirect(`${bizPath(locale, slug, businessId)}?err=confirm_close#close`);
  await run(bizPath(locale, slug, businessId), () => closeBusiness(defaultDb(), account.id, businessId), 'closed');
}

/** Business invoicing (22): a team admin pays an open invoice online (card or bank link) at the provider's checkout. */
export async function payInvoiceAction(locale: string, slug: string, businessId: string, invoiceId: string) {
  const to = `${bizPath(locale, slug, businessId)}/invoices/${invoiceId}`;
  const { account, market } = await requireAccount(locale, slug, to);
  const limit = await hitRateLimit(defaultDb(), `invoice_pay:${account.id}`, 20, 3600);
  if (!limit.allowed) redirect(`${to}?perr=rate_limited`);
  let url: string;
  try {
    url = await startInvoiceCheckout(market, locale, { id: account.id, phoneE164: account.phoneE164 ?? '', email: account.email }, invoiceId);
  } catch (e) {
    if (!(e instanceof PaymentError) && !(e instanceof InvoicePaymentError)) throw e;
    redirect(`${to}?perr=${encodeURIComponent(e.code)}`);
  }
  redirect(url);
}
