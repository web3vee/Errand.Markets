import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { billingDetails, invoiceDetail } from '@/modules/business/invoicing';
import { PrintButton } from '@/ui/print-button';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Notice } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { getBusiness } from '@/modules/business/service';
import { paymentsForInvoice } from '@/modules/payments/invoice-payments';
import { SubmitButton } from '@/ui/forms/submit-button';
import { payInvoiceAction } from '../../../actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('invoicing.invoiceTitle') };
}

/**
 * One monthly invoice (docs/architecture/22): its lines, what's due and how to pay (online by card or bank
 * link, or by bank transfer). Admins and finance only (RLS); only the team's admins can pay.
 */
export default async function InvoicePage({ params, searchParams }: { params: Promise<{ locale: string; market: string; id: string; invoiceId: string }>; searchParams: Promise<{ paid?: string; perr?: string }> }) {
  const { locale, market: slug, id, invoiceId } = await params;
  const sp = await searchParams;
  setRequestLocale(locale);
  const base = `/${locale}/${slug}/account/business/${id}`;
  const { session, market } = await requireAccount(locale, slug, `${base}/invoices/${invoiceId}`);
  const d = await invoiceDetail(defaultDb(), session.claims, invoiceId);
  if (!d || d.invoice.businessId !== id) notFound();
  const { invoice: i } = d;
  const bank = await billingDetails(defaultDb(), market.id);
  const team = await getBusiness(defaultDb(), session.claims, id);
  const canPay = i.status === 'open' && team?.role === 'admin';
  const payments = await paymentsForInvoice(defaultDb(), session.claims, i.id);
  const paidOnline = i.paidVia === 'online' ? payments.find((p) => p.id === i.paymentId) : undefined;
  const t = await getTranslations();
  const format = await getFormatter();
  const day = (x: Date) => format.dateTime(x, { dateStyle: 'medium', timeZone: market.timezone });
  const period = format.dateTime(new Date(`${i.period}-15T12:00:00Z`), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const cell = 'border-t border-line px-2 py-3 align-top';
  return (
    <Container className="max-w-[56rem] py-14 print:py-0">
      <p className="print:hidden"><Link href={base} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <p className="mt-2 text-small text-ink-3">{d.businessName}</p>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h1 className="text-h1" data-testid="invoice-number">{i.number}</h1>
        <PrintButton label={t('invoicing.print')} />
        <Badge tone={i.status === 'paid' ? 'outline' : i.overdue ? 'accent' : 'neutral'} data-testid="invoice-status">
          {t(i.status === 'paid' ? 'invoicing.status.paid' : i.overdue ? 'invoicing.status.overdue' : 'invoicing.status.open')}
        </Badge>
      </div>
      <p className="mt-2 text-body text-ink-2">{t('invoicing.forPeriod', { month: period })}</p>

      <dl className="mt-8 grid gap-4 sm:grid-cols-3">
        <div><dt className="text-small text-ink-3">{t('invoicing.amountDue')}</dt><dd className="text-h2 tabular-nums" data-testid="invoice-amount">{money(market, i.amountMinor)}</dd></div>
        <div><dt className="text-small text-ink-3">{t('invoicing.issued')}</dt><dd className="text-h3">{day(i.issuedAt)}</dd></div>
        <div><dt className="text-small text-ink-3">{i.paidAt ? t('invoicing.paidOn') : t('invoicing.due')}</dt><dd className="text-h3">{day(i.paidAt ?? i.dueAt)}</dd></div>
      </dl>
      {sp.paid && i.status === 'paid' ? <div className="mt-6 print:hidden"><Notice tone="success">{t('invoicing.paidOnlineThanks')}</Notice></div> : null}
      {sp.perr ? (
        <div className="mt-6 print:hidden" data-testid="pay-error">
          <Notice tone="danger">{t.has(`invoicing.payErrors.${sp.perr}`) ? t(`invoicing.payErrors.${sp.perr}` as never) : t('common.error')}</Notice>
        </div>
      ) : null}
      <div className="mt-6">
        {i.status === 'paid'
          ? <Notice tone="success">{paidOnline ? t('invoicing.paidOnlineNotice', { reference: i.paidReference ?? '' }) : t('invoicing.paidNotice', { reference: i.paidReference ?? '' })}</Notice>
          : <Notice tone={i.overdue ? 'danger' : 'neutral'}>{t(i.overdue ? 'invoicing.payOverdue' : 'invoicing.howToPay', { number: i.number })}</Notice>}
      </div>

      {/* Pay online (22): card or bank link at the provider's checkout. Admins only; the invoice is paid when the provider confirms. */}
      {canPay ? (
        <section className="mt-6 rounded-md border border-line p-4 print:hidden" data-testid="pay-online">
          <h2 className="font-medium">{t('invoicing.payOnlineTitle')}</h2>
          <p className="mt-1 text-small text-ink-2">{t('invoicing.payOnlineHelp')}</p>
          <form action={payInvoiceAction.bind(null, locale, slug, id, i.id)} className="mt-3">
            <SubmitButton size="lg">{t('invoicing.payOnline', { amount: money(market, i.amountMinor) })}</SubmitButton>
          </form>
        </section>
      ) : i.status === 'open' && team ? <p className="mt-6 text-small text-ink-3 print:hidden">{t('invoicing.payAdminsOnly')}</p> : null}

      {/* Bank details (27): where to send the transfer, as finance set them for the market. */}
      {i.status !== 'paid' ? (
        <section className="mt-6 rounded-md border border-line p-4 text-small" data-testid="bank-details">
          <h2 className="font-medium">{t(canPay ? 'invoicing.bankTitleOr' : 'invoicing.bankTitle')}</h2>
          {bank ? (
            <>
              <p className="mt-1">{t('invoicing.payee', { name: bank.payeeName })}</p>
              <p className="mt-1 whitespace-pre-line">{bank.bankDetails}</p>
              <p className="mt-2 text-ink-3">{t('invoicing.quote', { number: i.number })}</p>
            </>
          ) : <p className="mt-1 text-ink-2">{t('invoicing.bankMissing')}</p>}
        </section>
      ) : null}

      <div className="mt-8 overflow-x-auto">
        <table className="w-full min-w-[36rem] border-b border-line text-start text-small" data-testid="invoice-lines">
          <caption className="sr-only">{t('invoicing.linesCaption', { number: i.number })}</caption>
          <thead>
            <tr className="text-ink-3">
              <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.date')}</th>
              <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.errand')}</th>
              <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.postedBy')}</th>
              <th scope="col" className="px-2 py-2 text-start font-medium">{t('invoicing.col.what')}</th>
              <th scope="col" className="px-2 py-2 text-end font-medium">{t('invoicing.col.amount')}</th>
            </tr>
          </thead>
          <tbody>
            {d.lines.map((l, n) => (
              <tr key={n}>
                <td className={`${cell} whitespace-nowrap`}>{day(l.at)}</td>
                <td className={cell}><Link href={`/${locale}/${slug}/errands/${l.errandId}`} className="underline">{l.title}</Link></td>
                <td className={cell}>{l.postedBy ?? ''}</td>
                <td className={cell}>{t(`invoicing.kinds.${l.kind as 'escrow_funded' | 'topup_funded' | 'refund_settled'}`)}</td>
                <td className={`${cell} text-end tabular-nums`}>{money(market, l.amountMinor)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-medium"><th scope="row" colSpan={4} className={`${cell} text-start`}>{t('invoicing.total')}</th><td className={`${cell} text-end tabular-nums`}>{money(market, i.amountMinor)}</td></tr>
          </tfoot>
        </table>
      </div>
    </Container>
  );
}
