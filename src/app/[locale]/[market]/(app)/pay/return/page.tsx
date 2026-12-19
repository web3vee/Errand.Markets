import { setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { requireAccount } from '@/server/context';
import { recheckInvoicePaymentOnReturn, recheckOnReturn } from '@/server/payments';

export const dynamic = 'force-dynamic';

/**
 * Where the provider sends the customer after checkout (?i=<intent id>; Paystack also adds ?reference=).
 * The redirect proves nothing by itself: we re-query the provider, then show the errand (or the invoice, 22).
 */
export default async function PaymentReturn({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ i?: string; reference?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const sp = await searchParams;
  const i = sp.i ?? sp.reference ?? '';
  const { account } = await requireAccount(locale, slug, `/${locale}/${slug}/pay/return?i=${i}`);
  if (!/^[0-9a-f-]{36}$/.test(i)) notFound();
  const intent = await recheckOnReturn(i);
  if (!intent) {
    // Paying a business invoice (22): back to the invoice.
    const p = await recheckInvoicePaymentOnReturn(i);
    if (!p || p.payerId !== account.id) notFound();
    const q = p.status === 'succeeded' ? 'paid=1' : p.status.startsWith('refund') ? 'perr=refund_due' : p.status === 'failed' || p.status === 'expired' ? 'perr=payment_failed' : 'perr=payment_pending';
    redirect(`/${locale}/${slug}/account/business/${p.businessId}/invoices/${p.invoiceId}?${q}`);
  }
  if (intent.customerId !== account.id) notFound();
  const q = intent.status === 'succeeded' ? (intent.purpose === 'tip' ? 'f=tipped' : 'f=paid') : intent.status === 'failed' || intent.status === 'expired' ? 'ferr=payment_failed' : 'ferr=payment_pending';
  redirect(`/${locale}/${slug}/errands/${intent.errandId}?${q}`);
}
