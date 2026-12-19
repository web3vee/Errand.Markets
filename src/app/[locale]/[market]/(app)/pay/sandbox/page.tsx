import { randomUUID } from 'node:crypto';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { intentForRecheck } from '@/modules/payments/service';
import { invoicePaymentById } from '@/modules/payments/invoice-payments';
import { SANDBOX_PAYMENT_SIGNATURE_HEADER, signSandboxPayment } from '@/providers/payments/sandbox';
import { providerMode } from '@/providers/registry';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { handlePaymentWebhook } from '@/server/payments';
import { Checkbox, Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';

/** An errand payment, or a business invoice payment (22): who pays, how much, and where to go back to. */
async function checkoutFor(locale: string, slug: string, id: string) {
  const intent = await intentForRecheck(defaultDb(), id);
  if (intent) return { id: intent.id, payerId: intent.customerId, amountMinor: intent.amountMinor, currency: intent.currency, status: intent.status, invoice: false, back: `/${locale}/${slug}/errands/${intent.errandId}` };
  const p = await invoicePaymentById(defaultDb(), id);
  if (p) return { id: p.id, payerId: p.payerId, amountMinor: p.amountMinor, currency: p.currency, status: p.status, invoice: true, back: `/${locale}/${slug}/account/business/${p.businessId}/invoices/${p.invoiceId}` };
  return null;
}

/**
 * SANDBOX ONLY: stands in for the provider's hosted checkout. The tester's choice is sent as a webhook
 * signed with SANDBOX_WEBHOOK_SECRET through the normal webhook handler, so verify → dedupe → ledger
 * runs exactly as it would for a real provider.
 */
async function decide(locale: string, slug: string, intentId: string, form: FormData) {
  'use server';
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/pay/sandbox?i=${intentId}`);
  if (providerMode(market.code) !== 'sandbox' || process.env.VERCEL_ENV === 'production') notFound();
  const intent = await checkoutFor(locale, slug, intentId);
  if (!intent || intent.payerId !== account.id) notFound();
  const secret = process.env.SANDBOX_WEBHOOK_SECRET;
  if (!secret) throw new Error('SANDBOX_WEBHOOK_SECRET is required in sandbox mode');
  const body = form.get('outcome') === 'pay'
    ? { type: 'payment.succeeded', eventId: `sbx-${randomUUID()}`, intentId, amountMinor: intent.amountMinor.toString(), currency: intent.currency,
        ...(form.get('manualRefunds') === 'on' ? { refunds: 'manual' } : {}) }
    : { type: 'payment.failed', eventId: `sbx-${randomUUID()}`, intentId, reason: 'declined_in_sandbox' };
  const raw = JSON.stringify(body);
  await handlePaymentWebhook('sandbox-pay', slug, raw, new Headers({ [SANDBOX_PAYMENT_SIGNATURE_HEADER]: signSandboxPayment(secret, raw) }));
  redirect(`/${locale}/${slug}/pay/return?i=${intentId}`);
}

export default async function SandboxCheckout({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ i?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const i = (await searchParams).i ?? '';
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/pay/sandbox?i=${i}`);
  if (providerMode(market.code) !== 'sandbox' || !/^[0-9a-f-]{36}$/.test(i)) notFound();
  const intent = await checkoutFor(locale, slug, i);
  if (!intent || intent.payerId !== account.id) notFound();
  const t = await getTranslations('payPage');
  const amount = money(market, intent.amountMinor);
  const open = intent.status === 'created' || intent.status === 'pending';
  return (
    <Container className="max-w-[32rem] py-12">
      <h1 className="text-h1">{t('title')}</h1>
      <div className="mt-6"><Notice tone="sandbox">{t('sandboxLead')}</Notice></div>
      <dl className="mt-6 border-y border-line py-4">
        <dt className="text-small text-ink-3">{t('amount')}</dt>
        <dd className="text-h2 tabular-nums" data-testid="checkout-amount">{amount}</dd>
      </dl>
      {open ? (
        <form action={decide.bind(null, locale, slug, intent.id)} className="mt-6 flex flex-col gap-3">
          {intent.invoice ? <p className="text-small text-ink-2">{t('sandboxInvoiceMethods')}</p> : null}
          <Checkbox name="manualRefunds" label={t('sandboxManualRefunds')} />
          <SubmitButton size="lg" name="outcome" value="pay">{t('pay', { amount })}</SubmitButton>
          <SubmitButton size="lg" variant="secondary" name="outcome" value="decline">{t('decline')}</SubmitButton>
        </form>
      ) : <p className="mt-6"><a className="underline" href={intent.back}>{t(intent.invoice ? 'backToInvoice' : 'back')}</a></p>}
    </Container>
  );
}
