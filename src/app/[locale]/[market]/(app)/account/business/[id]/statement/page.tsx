import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { localMonth, parseMonth, shiftMonth } from '@/modules/business/domain/business';
import { statement } from '@/modules/business/service';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('business.statementTitle') };
}

/** The monthly statement (docs/architecture/18): every team errand published that month, with what was paid and refunded. */
export default async function StatementPage({ params, searchParams }: { params: Promise<{ locale: string; market: string; id: string }>; searchParams: Promise<{ month?: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  const base = `/${locale}/${slug}/account/business/${id}`;
  const { session, market } = await requireAccount(locale, slug, `${base}/statement`);
  const now = new Date();
  const month = parseMonth((await searchParams).month, now, market.timezone);
  const s = await statement(defaultDb(), session.claims, id, month);
  if (!s) notFound();
  const t = await getTranslations();
  const format = await getFormatter();
  const label = (m: string) => format.dateTime(new Date(`${m}-15T12:00:00Z`), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const prev = shiftMonth(month, -1), next = shiftMonth(month, 1);
  const hasNext = next <= localMonth(now, market.timezone);
  const cell = 'border-t border-line px-2 py-3 align-top';
  return (
    <Container className="max-w-[60rem] py-14">
      <p><Link href={base} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <p className="mt-2 text-small text-ink-3">{s.businessName}</p>
      <h1 className="text-h1">{t('business.statementFor', { month: label(month) })}</h1>
      <nav aria-label={t('business.monthNav')} className="mt-4 flex flex-wrap items-center gap-3">
        <Button asChild variant="secondary"><Link href={`${base}/statement?month=${prev}`}>{t('business.prevMonth', { month: label(prev) })}</Link></Button>
        {hasNext ? <Button asChild variant="secondary"><Link href={`${base}/statement?month=${next}`}>{t('business.nextMonth', { month: label(next) })}</Link></Button> : null}
        {/* A file download, not a page: a plain link so the browser saves it. */}
        <Button asChild variant="ghost"><a href={`${base}/statement/csv?month=${month}`} download>{t('business.downloadCsv')}</a></Button>
      </nav>

      <dl className="mt-8 grid gap-4 sm:grid-cols-3" data-testid="statement-totals">
        <div><dt className="text-small text-ink-3">{t('business.totalPaid')}</dt><dd className="text-h3 tabular-nums">{money(market, s.totals.paidMinor)}</dd></div>
        <div><dt className="text-small text-ink-3">{t('business.totalRefunded')}</dt><dd className="text-h3 tabular-nums">{money(market, s.totals.refundedMinor)}</dd></div>
        <div><dt className="text-small text-ink-3">{t('business.totalNet')}</dt><dd className="text-h3 tabular-nums" data-testid="statement-net">{money(market, s.totals.netMinor)}</dd></div>
      </dl>
      <p className="mt-2 text-small text-ink-3">{t('business.statementHelp')}</p>

      {s.rows.length === 0 ? <p className="mt-8 text-body text-ink-2">{t('business.statementEmpty')}</p> : (
        <div className="mt-8 overflow-x-auto">
          <table className="w-full min-w-[40rem] border-b border-line text-start text-small" data-testid="statement-rows">
            <caption className="sr-only">{t('business.statementFor', { month: label(month) })}</caption>
            <thead>
              <tr className="text-ink-3">
                <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.date')}</th>
                <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.errand')}</th>
                <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.postedBy')}</th>
                <th scope="col" className="px-2 py-2 text-start font-medium">{t('business.col.status')}</th>
                <th scope="col" className="px-2 py-2 text-end font-medium">{t('business.col.value')}</th>
                <th scope="col" className="px-2 py-2 text-end font-medium">{t('business.col.paid')}</th>
                <th scope="col" className="px-2 py-2 text-end font-medium">{t('business.col.refunded')}</th>
              </tr>
            </thead>
            <tbody>
              {s.rows.map((r) => (
                <tr key={r.errandId}>
                  <td className={`${cell} whitespace-nowrap`}>{format.dateTime(r.publishedAt, { dateStyle: 'medium', timeZone: market.timezone })}</td>
                  <th scope="row" className={`${cell} text-start font-normal`}><Link href={`/${locale}/${slug}/errands/${r.errandId}`} className="underline">{r.title}</Link></th>
                  <td className={cell}>{r.postedBy || '—'}</td>
                  <td className={cell}>{t(`errandStatus.${r.status}`)}</td>
                  <td className={`${cell} text-end tabular-nums`}>{money(market, r.valueMinor)}</td>
                  <td className={`${cell} text-end tabular-nums`}>{money(market, r.paidMinor)}</td>
                  <td className={`${cell} text-end tabular-nums`}>{r.refundedMinor ? money(market, r.refundedMinor) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Container>
  );
}
