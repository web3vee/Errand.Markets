import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import Link from 'next/link';
import { activeAccount, DEFAULT_BATCH_SCHEDULE, earningsFor } from '@/modules/payments/payouts';
import { tipsForRunner } from '@/modules/payments/tips';
import { payoutFor, providerContext } from '@/providers/registry';
import { defaultDb } from '@/server/context';
import { money } from '@/server/format';
import { requireVerifiedRunner } from '@/server/runner-guard';
import { Notice } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { saveBankAction } from './actions';
import { BankForm } from './bank-form';
import { weekdayList } from '@/lib/weekdays';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('earnings.title') };
}

export default async function Earnings({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ saved?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireVerifiedRunner(locale, slug, `/${locale}/${slug}/runner/earnings`);
  const t = await getTranslations('earnings');
  const format = await getFormatter();
  const db = defaultDb();
  const provider = payoutFor(market);
  const [e, bank, banks, tips] = await Promise.all([
    earningsFor(db, account.id, { id: market.id, currency: market.currency.code }),
    activeAccount(db, account.id),
    provider.listBanks(providerContext(market, locale)).catch(() => []),
    tipsForRunner(db, account.id, market.id),
  ]);
  const when = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeZone: market.timezone });
  return (
    <Container className="max-w-[40rem] py-12">
      <h1 className="text-h1">{t('title')}</h1>
      {(await searchParams).saved ? <div className="mt-4"><Notice tone="success">{t('saved')}</Notice></div> : null}
      <dl className="mt-6 grid grid-cols-2 gap-4 border-y border-line py-5">
        <div><dt className="text-small text-ink-3">{t('available')}</dt><dd className="text-h2 tabular-nums" data-testid="earnings-available">{money(market, e.availableMinor)}</dd></div>
        <div><dt className="text-small text-ink-3">{t('inTransit')}</dt><dd className="text-h2 tabular-nums" data-testid="earnings-in-transit">{money(market, e.inTransitMinor)}</dd></div>
      </dl>
      <p className="mt-3 text-small text-ink-3">{provider.mode === 'automated' ? t('howNG') : t('howBatch', { days: weekdayList((market.payoutBatchSchedule ?? DEFAULT_BATCH_SCHEDULE).weekdays, locale) })}</p>

      <section className="mt-10" aria-labelledby="tips-h" data-testid="earnings-tips">
        <h2 id="tips-h" className="text-h3">{t('tipsTitle')}</h2>
        {tips.count === 0 ? <p className="mt-2 text-ink-2">{t('tipsEmpty')}</p> : (
          <>
            <p className="mt-2"><span className="text-h2 tabular-nums" data-testid="tips-total">{money(market, tips.totalMinor)}</span>{' '}
              <span className="text-small text-ink-3">{t('tipsCount', { count: tips.count })}</span></p>
            <p className="mt-1 text-small text-ink-3">{t('tipsLead')}</p>
            <ul className="mt-3 border-t border-line">
              {tips.recent.map((x) => (
                <li key={x.id} className="border-b border-line py-3">
                  <span className="flex items-center justify-between gap-3">
                    <Link href={`/${locale}/${slug}/errands/${x.errandId}`} className="min-w-0 truncate underline">{x.title}</Link>
                    <span className="tabular-nums font-medium">{money(market, x.amountMinor)}</span>
                  </span>
                  {x.note ? <span className="mt-1 block text-small text-ink-2">“{x.note}”</span> : null}
                  {x.paidAt ? <span className="block text-small text-ink-3">{when(x.paidAt)}</span> : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="mt-10" aria-labelledby="bank-h">
        <h2 id="bank-h" className="text-h3">{t('accountTitle')}</h2>
        {bank ? (
          <p className="mt-2" data-testid="bank-account">{t('accountLine', { bank: bank.bankName, name: bank.accountName, last4: bank.last4 })}
            {bank.nameVerified ? <span className="ms-2 text-small text-ink-3">· {t('verified')}</span> : null}</p>
        ) : <p className="mt-2 text-ink-2">{t('noAccount')}</p>}
        <details className="mt-4 rounded-md border border-line p-4" open={!bank}>
          <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium">{bank ? t('change') : t('accountTitle')}</summary>
          <div className="mt-3"><BankForm action={saveBankAction.bind(null, locale, slug)} banks={banks} /></div>
        </details>
      </section>

      <section className="mt-10" aria-labelledby="hist-h">
        <h2 id="hist-h" className="text-h3">{t('history')}</h2>
        {e.payouts.length === 0 ? <p className="mt-2 text-ink-2">{t('empty')}</p> : (
          <ul className="mt-2 border-t border-line" data-testid="payout-history">
            {e.payouts.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 border-b border-line py-3">
                <span className="flex flex-col"><span className="tabular-nums font-medium">{money(market, p.amountMinor)}</span><span className="text-small text-ink-3">{when(p.createdAt)}</span></span>
                <Badge tone={p.status === 'paid' ? 'accent' : 'neutral'}>{t(`statuses.${p.status}`)}</Badge>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Container>
  );
}
