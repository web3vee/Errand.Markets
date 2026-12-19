import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { BILLING_MODES, TERMS_CHOICES } from '@/modules/business/domain/billing';
import { billingDetails, businessesForFinance, invoicesForFinance, markInvoicePaid, saveBillingDetails, setBilling } from '@/modules/business/invoicing';
import { Textarea } from '@/ui/forms/fields';
import { BusinessError } from '@/modules/business/service';
import { minorToInput, parseAmountToMinor } from '@/modules/errands/domain/amount';
import { marketSource } from '@/modules/markets/source';
import { defaultDb, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { Input, Notice, Select } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';
import { InvoicePaymentError, invoicePaymentsToRefund, markInvoicePaymentRefunded } from '@/modules/payments/invoice-payments';
import { retryInvoiceRefundNow } from '@/server/payments';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminBusiness.title') };
}

const back = (locale: string, q: string) => `/${locale}/admin/business?${q}`;
const errorQuery = (e: unknown) => {
  if (!(e instanceof BusinessError) && !(e instanceof InvoicePaymentError)) throw e;
  return `error=${encodeURIComponent(e.code)}`;
};

/** Finance: turn invoice billing on or off for a business, with its credit limit and terms. */
async function saveBilling(locale: string, businessId: string, marketId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  const m = (await marketSource().list()).find((x) => x.id === marketId);
  const billing = String(form.get('billing') ?? '');
  const limitText = String(form.get('creditLimit') ?? '').trim();
  const creditLimitMinor = billing === 'invoice' && m ? parseAmountToMinor(limitText, m.currency.minorUnit, m.formatLocale) : null;
  const termsDays = billing === 'invoice' ? Number(form.get('terms')) || null : null;
  let q = `saved=1#b-${businessId}`;
  try {
    await setBilling(defaultDb(), { adminId: account.id, scope, businessId, billing, creditLimitMinor, termsDays });
  } catch (e) {
    q = `${errorQuery(e)}#b-${businessId}`;
  }
  redirect(back(locale, q));
}

/** Finance: the business's bank transfer arrived. */
async function markPaid(locale: string, businessId: string, invoiceId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = `paid=1#b-${businessId}`;
  try {
    await markInvoicePaid(defaultDb(), { adminId: account.id, scope, invoiceId, reference: String(form.get('reference') ?? '') });
  } catch (e) {
    q = `${errorQuery(e)}#b-${businessId}`;
  }
  redirect(back(locale, q));
}

/** Finance: money paid online that wasn't owed (an invoice paid twice) was refunded outside the app. */
async function markRefunded(locale: string, paymentId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = 'refunded=1#refund-due';
  try {
    await markInvoicePaymentRefunded(defaultDb(), { adminId: account.id, scope, paymentId, reference: String(form.get('reference') ?? '') });
  } catch (e) {
    q = `${errorQuery(e)}#refund-due`;
  }
  redirect(back(locale, q));
}

/** Finance: send a refund the provider refused to it again. */
async function retryRefund(locale: string, paymentId: string) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = 'retried=1#refund-due';
  try {
    await retryInvoiceRefundNow({ adminId: account.id, scope, paymentId });
  } catch (e) {
    q = `${errorQuery(e)}#refund-due`;
  }
  redirect(back(locale, q));
}

/** Where a refund of money not owed stands, for finance. */
const refundState = (p: { status: string; refundFailureReason: string | null; stuck: boolean }) =>
  p.status === 'refund_due' ? (p.refundFailureReason ? 'erroring' : 'sending')
  : p.status === 'refund_pending' ? (p.stuck ? 'stuck' : 'pending')
  : p.refundFailureReason === 'manual_required' ? 'manual' : p.refundFailureReason === 'provider_changed' ? 'provider_changed' : 'failed';

/** Finance: the bank details printed on a market's invoices (27). */
async function saveBank(locale: string, marketId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = `bank=1#bank-${marketId}`;
  try {
    await saveBillingDetails(defaultDb(), { adminId: account.id, scope, marketId, payeeName: String(form.get('payee') ?? ''), bankDetails: String(form.get('details') ?? '') });
  } catch (e) {
    q = `${errorQuery(e)}#bank-${marketId}`;
  }
  redirect(back(locale, q));
}

/** Business accounts and their invoices (docs/architecture/22). Finance only, within their markets. */
export default async function AdminBusiness({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ saved?: string; paid?: string; bank?: string; refunded?: string; retried?: string; error?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('finance');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const db = defaultDb();
  const [list, markets, toRefund] = await Promise.all([businessesForFinance(db, scope), marketSource().list(), invoicePaymentsToRefund(db, scope)]);
  const byId = new Map(markets.map((m) => [m.id, m]));
  const mine = markets.filter((m) => m.id && (scope === 'all' || scope.includes(m.id)));
  const banks = new Map(await Promise.all(mine.map(async (m) => [m.id!, await billingDetails(db, m.id!)] as const)));
  // Invoices only for businesses that have ever been on account (most never are).
  const invoices = new Map(await Promise.all(list.filter((b) => b.billing === 'invoice' || b.owedMinor !== 0n || b.overdue)
    .map(async (b) => [b.id, await invoicesForFinance(db, scope, b.id)] as const)));
  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('adminBusiness.title')}</h1>
      <p className="mt-2 text-ink-2">{t('adminBusiness.intro')}</p>
      {sp.saved ? <div className="mt-4"><Notice tone="success">{t('adminBusiness.saved')}</Notice></div> : null}
      {sp.paid ? <div className="mt-4"><Notice tone="success">{t('adminBusiness.paid')}</Notice></div> : null}
      {sp.bank ? <div className="mt-4"><Notice tone="success">{t('adminBusiness.bankSaved')}</Notice></div> : null}
      {sp.refunded ? <div className="mt-4"><Notice tone="success">{t('adminBusiness.refunded')}</Notice></div> : null}
      {sp.retried ? <div className="mt-4"><Notice tone="success">{t('adminBusiness.retried')}</Notice></div> : null}

      {toRefund.length > 0 ? (
        <section id="refund-due" className="mt-8" aria-labelledby="refund-due-h" data-testid="refund-due">
          <h2 id="refund-due-h" className="text-h3">{t('adminBusiness.refundDueTitle')}</h2>
          <p className="mt-1 text-small text-ink-2">{t('adminBusiness.refundDueHelp')}</p>
          <ul className="mt-3 border-t border-line">
            {toRefund.map((p) => {
              const m = byId.get(p.marketId);
              if (!m) return null;
              const state = refundState(p);
              const needsYou = p.canRetry || state === 'erroring' || state === 'stuck' || state === 'manual' || state === 'provider_changed';
              return (
                <li key={p.id} className="flex flex-col gap-2 border-b border-line py-4 text-small" data-testid="refund-due-item" data-state={state}>
                  <span className="flex items-start justify-between gap-3">
                    <span className="font-medium">{p.businessName} · {p.number} · <span className="tabular-nums">{money(m, p.receivedMinor ?? p.amountMinor)}</span></span>
                    <Badge tone={needsYou ? 'accent' : 'neutral'}>{t(`adminBusiness.refundDueReason.${p.failureReason === 'amount_mismatch' ? 'amount_mismatch' : 'already_paid'}`)}</Badge>
                  </span>
                  <span className={needsYou ? 'text-ink' : 'text-ink-2'}>{t(`adminBusiness.refundState.${state}`)}</span>
                  <span className="break-all text-ink-3">
                    {p.provider} · {p.providerRef ?? p.id}{p.refundProviderRef ? ` · ${t('adminBusiness.refundProviderRef', { ref: p.refundProviderRef })}` : ''}
                    {p.succeededAt ? ` · ${format.dateTime(p.succeededAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m.timezone })}` : ''}
                  </span>
                  {p.refundFailureReason && state !== 'manual' && state !== 'provider_changed' ? <span className="break-all text-ink-3">{t('adminBusiness.refundLastError', { error: p.refundFailureReason })}</span> : null}
                  {p.canRetry ? (
                    <form action={retryRefund.bind(null, locale, p.id)}><SubmitButton variant="secondary">{t('adminBusiness.retryRefund')}</SubmitButton></form>
                  ) : null}
                  {p.canMarkDone ? (
                    <form action={markRefunded.bind(null, locale, p.id)} className="flex flex-wrap items-end gap-3">
                      <label className="flex grow flex-col gap-1">{t('adminBusiness.refundReference')}<Input name="reference" required minLength={3} maxLength={100} autoComplete="off" /></label>
                      <SubmitButton variant="secondary">{t('adminBusiness.markRefunded')}</SubmitButton>
                    </form>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className="mt-8" aria-labelledby="bank-h">
        <h2 id="bank-h" className="text-h3">{t('adminBusiness.bankTitle')}</h2>
        <p className="mt-1 text-small text-ink-2">{t('adminBusiness.bankHelp')}</p>
        <ul className="mt-3 border-t border-line">
          {mine.map((m) => {
            const b = banks.get(m.id!);
            return (
              <li key={m.id} id={`bank-${m.id}`} className="border-b border-line py-4 text-small" data-testid="bank-form">
                <form action={saveBank.bind(null, locale, m.id!)} className="grid gap-3">
                  <span className="font-medium">{localized(m.name, locale)}</span>
                  <label className="flex flex-col gap-1">{t('adminBusiness.payee')}<Input name="payee" required minLength={2} maxLength={100} defaultValue={b?.payeeName ?? ''} autoComplete="off" /></label>
                  <label className="flex flex-col gap-1">{t('adminBusiness.bankDetails')}<Textarea name="details" required minLength={5} maxLength={500} rows={4} defaultValue={b?.bankDetails ?? ''} /></label>
                  <span><SubmitButton variant="secondary">{t('adminBusiness.saveBank')}</SubmitButton></span>
                </form>
              </li>
            );
          })}
        </ul>
      </section>
      {sp.error ? <div className="mt-4"><Notice tone="danger">{t.has(`adminBusiness.errors.${sp.error}`) ? t(`adminBusiness.errors.${sp.error}` as never) : t('common.error')}</Notice></div> : null}

      {list.length === 0 ? <p className="mt-8 text-ink-2">{t('adminBusiness.none')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="admin-businesses">
          {list.map((b) => {
            const m = byId.get(b.marketId);
            if (!m) return null;
            const own = invoices.get(b.id) ?? [];
            return (
              <li key={b.id} id={`b-${b.id}`} className="flex flex-col gap-3 border-b border-line py-5 text-small" data-testid="admin-business">
                <span className="flex flex-wrap items-start justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block font-medium text-body">{b.name}</span>
                    <span className="block text-ink-3">{localized(m.name, locale)}{b.status === 'closed' ? ` · ${t('adminBusiness.closed')}` : ''}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    {b.overdue ? <Badge tone="accent">{t('invoicing.status.overdue')}</Badge> : null}
                    <Badge tone={b.billing === 'invoice' ? 'accent' : 'neutral'}>{t(`adminBusiness.billing.${b.billing as 'card' | 'invoice'}`)}</Badge>
                  </span>
                </span>
                {b.billing === 'invoice' || b.owedMinor !== 0n ? (
                  <p className="text-ink-2 tabular-nums">{t('adminBusiness.position', { owed: money(m, b.owedMinor), limit: b.creditLimitMinor !== null ? money(m, b.creditLimitMinor) : '—', days: b.termsDays ?? 0 })}</p>
                ) : null}

                <details className="rounded-md border border-line p-3">
                  <summary className="cursor-pointer font-medium">{t('adminBusiness.edit')}</summary>
                  <form action={saveBilling.bind(null, locale, b.id, b.marketId)} className="mt-3 grid gap-3 sm:grid-cols-3">
                    <label className="flex flex-col gap-1">{t('adminBusiness.billingLabel')}
                      <Select name="billing" defaultValue={b.billing}>
                        {BILLING_MODES.map((x) => <option key={x} value={x}>{t(`adminBusiness.billing.${x}`)}</option>)}
                      </Select>
                    </label>
                    <label className="flex flex-col gap-1">{t('adminBusiness.limitLabel', { currency: m.currency.code })}
                      <Input name="creditLimit" inputMode="decimal" autoComplete="off" defaultValue={b.creditLimitMinor !== null ? minorToInput(b.creditLimitMinor, m.currency.minorUnit, m.formatLocale) : ''} />
                    </label>
                    <label className="flex flex-col gap-1">{t('adminBusiness.termsLabel')}
                      <Select name="terms" defaultValue={String(b.termsDays ?? 14)}>
                        {TERMS_CHOICES.map((d) => <option key={d} value={d}>{t('adminBusiness.termsDays', { days: d })}</option>)}
                      </Select>
                    </label>
                    <p className="text-ink-3 sm:col-span-3">{t('adminBusiness.editHelp')}</p>
                    <span className="sm:col-span-3"><SubmitButton>{t('adminBusiness.save')}</SubmitButton></span>
                  </form>
                </details>

                {own.length > 0 ? (
                  <ul className="flex flex-col gap-2" data-testid="admin-invoices">
                    {own.map((i) => (
                      <li key={i.id} className="flex flex-col gap-2 rounded-md border border-line p-3">
                        <span className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">{i.number} · <span className="tabular-nums">{money(m, i.amountMinor)}</span></span>
                          <Badge tone={i.status === 'paid' ? 'outline' : i.overdue ? 'accent' : 'neutral'}>{t(i.status === 'paid' ? 'invoicing.status.paid' : i.overdue ? 'invoicing.status.overdue' : 'invoicing.status.open')}</Badge>
                        </span>
                        <span className="text-ink-3">
                          {i.status === 'paid' && i.paidAt
                            ? t(i.paidVia === 'online' ? 'adminBusiness.paidOnlineLine' : 'adminBusiness.paidLine', { date: format.dateTime(i.paidAt, { dateStyle: 'medium', timeZone: m.timezone }), reference: i.paidReference ?? '' })
                            : t('invoicing.dueOn', { date: format.dateTime(i.dueAt, { dateStyle: 'medium', timeZone: m.timezone }) })}
                        </span>
                        {i.status === 'open' ? (
                          <form action={markPaid.bind(null, locale, b.id, i.id)} className="flex flex-wrap items-end gap-3">
                            <label className="flex grow flex-col gap-1">{t('adminBusiness.reference')}<Input name="reference" required minLength={3} maxLength={100} autoComplete="off" /></label>
                            <SubmitButton variant="secondary">{t('adminBusiness.markPaid')}</SubmitButton>
                          </form>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Container>
  );
}
