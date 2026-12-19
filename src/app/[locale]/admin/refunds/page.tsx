import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { markManualRefundDone, PaymentError, refundsNeedingAttention } from '@/modules/payments/service';
import { marketSource } from '@/modules/markets/source';
import { defaultDb, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { retryRefundNow } from '@/server/payments';
import { Input, Notice, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';
import { invoicePaymentsToRefund } from '@/modules/payments/invoice-payments';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminRefunds.title') };
}

const back = (locale: string, q: string) => `/${locale}/admin/refunds?${q}`;
const errorQuery = (e: unknown) => {
  if (!(e instanceof PaymentError)) throw e;
  return `error=${encodeURIComponent(e.code)}`;
};

async function retry(locale: string, refundId: string) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = 'retried=1';
  try {
    await retryRefundNow({ adminId: account.id, adminScope: scope, refundId });
  } catch (e) {
    q = errorQuery(e);
  }
  redirect(back(locale, q));
}

async function markDone(locale: string, refundId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = 'done=1';
  try {
    await markManualRefundDone(defaultDb(), { adminId: account.id, adminScope: scope, refundId,
      reference: String(form.get('reference') ?? ''), note: String(form.get('note') ?? '') });
  } catch (e) {
    q = errorQuery(e);
  }
  redirect(back(locale, q));
}

export default async function Refunds({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ done?: string; retried?: string; error?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('finance');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const [list, markets, invoiceRefunds] = await Promise.all([refundsNeedingAttention(defaultDb(), scope), marketSource().list(), invoicePaymentsToRefund(defaultDb(), scope)]);
  // Invoice payments that weren't owed (22) are handled on the business page; point there when finance must act.
  const invoiceAttention = invoiceRefunds.filter((p) => p.stuck || p.status === 'refund_failed' || (p.status === 'refund_due' && !!p.refundFailureReason)).length;
  const byId = new Map(markets.map((m) => [m.id, m]));
  const now = Date.now();
  return (
    <Container className="max-w-[48rem] py-10">
      <h1 className="text-h1">{t('adminRefunds.title')}</h1>
      <p className="mt-2 text-ink-2">{t('adminRefunds.intro')}</p>
      {sp.done ? <div className="mt-4"><Notice tone="success">{t('adminRefunds.done')}</Notice></div> : null}
      {sp.retried ? <div className="mt-4"><Notice tone="success">{t('adminRefunds.retried')}</Notice></div> : null}
      {sp.error ? <div className="mt-4"><Notice tone="danger">{t.has(`adminRefunds.errors.${sp.error}`) ? t(`adminRefunds.errors.${sp.error}` as never) : t('common.error')}</Notice></div> : null}

      {invoiceAttention > 0 ? (
        <div className="mt-4" data-testid="invoice-refunds"><Notice>
          {t('adminRefunds.invoiceRefunds', { count: invoiceAttention })} <Link className="underline" href={`/${locale}/admin/business#refund-due`}>{t('adminRefunds.invoiceRefundsLink')}</Link>
        </Notice></div>
      ) : null}
      {list.length === 0 ? <p className="mt-8 text-ink-2" data-testid="no-refunds">{t('adminRefunds.none')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="refunds">
          {list.map((r) => {
            const m = byId.get(r.marketId);
            const days = Math.floor((now - r.createdAt.getTime()) / 86_400_000);
            return (
              <li key={r.id} className="flex flex-col gap-2 border-b border-line py-5 text-small" data-testid="refund">
                <span className="flex items-start justify-between gap-3">
                  <span className="font-medium tabular-nums">{m ? money(m, r.amountMinor) : `${r.amountMinor} ${r.currency}`} · {r.customerName ?? '—'}</span>
                  <Badge tone={r.attention === 'stuck' ? 'neutral' : 'accent'}>{t(`adminRefunds.attention.${r.attention}`)}</Badge>
                </span>
                <span className="text-ink-2">{t(`adminRefunds.help.${r.attention}`)}</span>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink-3">
                  <dt>{t('adminRefunds.errand')}</dt>
                  <dd><Link className="underline" href={`/${locale}/${m?.slug}/errands/${r.errandId}`}>{r.errandTitle}</Link></dd>
                  <dt>{t('adminRefunds.why')}</dt>
                  <dd>{t.has(`adminRefunds.reasons.${r.reasonCode}`) ? t(`adminRefunds.reasons.${r.reasonCode}` as never) : r.reasonCode}</dd>
                  <dt>{t('adminRefunds.market')}</dt>
                  <dd>{m ? localized(m.name, locale) : ''}</dd>
                  <dt>{t('adminRefunds.provider')}</dt>
                  <dd className="break-all">{r.provider}{r.paymentRef ? ` · ${t('adminRefunds.paymentRef', { ref: r.paymentRef })}` : ''}{r.providerRef ? ` · ${t('adminRefunds.refundRef', { ref: r.providerRef })}` : ''}</dd>
                  <dt>{t('adminRefunds.waiting')}</dt>
                  <dd><span className="tabular-nums">{format.dateTime(r.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span> · {t('adminRefunds.days', { count: days })}</dd>
                  {r.failureReason ? <><dt>{t('adminRefunds.lastError')}</dt><dd className="break-all">{r.failureReason}</dd></> : null}
                </dl>
                {r.canRetry ? (
                  <form action={retry.bind(null, locale, r.id)}><SubmitButton variant="secondary">{t('adminRefunds.retry')}</SubmitButton></form>
                ) : null}
                {r.canMarkDone ? (
                  <details className="rounded-md border border-line p-3">
                    <summary className="cursor-pointer font-medium">{t('adminRefunds.markDone')}</summary>
                    <form action={markDone.bind(null, locale, r.id)} className="mt-3 flex flex-col gap-3">
                      <p className="text-ink-3">{t(r.status === 'pending' ? 'adminRefunds.markDoneHelpPending' : 'adminRefunds.markDoneHelp')}</p>
                      <label className="flex flex-col gap-1">{t('adminRefunds.reference')}<Input name="reference" required minLength={3} maxLength={100} autoComplete="off" /></label>
                      <label className="flex flex-col gap-1">{t('adminRefunds.note')}<Textarea name="note" maxLength={500} rows={2} /></label>
                      <span><SubmitButton>{t('adminRefunds.confirmDone')}</SubmitButton></span>
                    </form>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Container>
  );
}
