import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { createDraftBatch, listBatches, payoutsNeedingAttention } from '@/modules/payments/payouts';
import { marketSource } from '@/modules/markets/source';
import { payoutFor } from '@/providers/registry';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminPayouts.title') };
}

async function createNow(locale: string, marketId: string) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  if (scope !== 'all' && !scope.includes(marketId)) redirect(`/${locale}/admin/payouts`);
  const m = await getMarketById(marketId);
  if (!m?.id) redirect(`/${locale}/admin/payouts`);
  const b = await createDraftBatch(defaultDb(), { id: m.id, currency: m.currency.code }, account.id);
  redirect(b ? `/${locale}/admin/payouts/${b.batchId}?created=1` : `/${locale}/admin/payouts?none=1`);
}

export default async function Payouts({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ none?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('finance');
  const t = await getTranslations();
  const format = await getFormatter();
  const db = defaultDb();
  const [batches, attention, markets] = await Promise.all([listBatches(db, scope), payoutsNeedingAttention(db, scope), marketSource().list()]);
  const batchMarkets = markets.filter((m) => m.id && (scope === 'all' || scope.includes(m.id)) && payoutFor(m).mode === 'batch_file');
  const byId = new Map(markets.map((m) => [m.id, m]));
  return (
    <Container className="max-w-[48rem] py-10">
      <h1 className="text-h1">{t('adminPayouts.title')}</h1>
      {(await searchParams).none ? <div className="mt-4"><Notice>{t('adminPayouts.nothingOwed')}</Notice></div> : null}

      <section className="mt-8" aria-labelledby="b-h">
        <h2 id="b-h" className="text-h3">{t('adminPayouts.batches')}</h2>
        <div className="mt-3 flex flex-wrap gap-3">
          {batchMarkets.map((m) => (
            <form key={m.id} action={createNow.bind(null, locale, m.id!)}><SubmitButton variant="secondary">{t('adminPayouts.createNow')} · {localized(m.name, locale)}</SubmitButton></form>
          ))}
        </div>
        {batches.length === 0 ? <p className="mt-4 text-ink-2">{t('adminPayouts.noBatches')}</p> : (
          <ul className="mt-4 border-t border-line" data-testid="batches">
            {batches.map((b) => {
              const m = byId.get(b.marketId);
              return (
                <li key={b.id} className="border-b border-line">
                  <Link href={`/${locale}/admin/payouts/${b.id}`} className="flex flex-col gap-1 py-4 text-small hover:bg-sunken">
                    <span className="flex items-start justify-between gap-3">
                      <span className="font-medium tabular-nums">{m ? money(m, b.totalMinor) : b.totalMinor.toString()} · {t('adminPayouts.lines', { count: b.itemCount })}</span>
                      <Badge tone={b.status === 'draft' || b.status === 'approved' ? 'accent' : 'neutral'}>{t(`adminPayouts.statuses.${b.status}`)}</Badge>
                    </span>
                    <span className="text-ink-3">{m ? localized(m.name, locale) : ''} · <span className="tabular-nums">{format.dateTime(b.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span></span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mt-10" aria-labelledby="a-h">
        <h2 id="a-h" className="text-h3">{t('adminPayouts.attention')}</h2>
        {attention.length === 0 ? <p className="mt-2 text-ink-2">{t('adminPayouts.noAttention')}</p> : (
          <ul className="mt-2 border-t border-line">
            {attention.map(({ p, name }) => {
              const m = byId.get(p.marketId);
              return (
                <li key={p.id} className="flex items-start justify-between gap-3 border-b border-line py-3 text-small">
                  <span className="flex flex-col"><span className="font-medium">{name ?? '—'} · <span className="tabular-nums">{m ? money(m, p.amountMinor) : ''}</span></span>{p.failureReason ? <span className="text-ink-3">{p.failureReason}</span> : null}</span>
                  <Badge>{t(`earnings.statuses.${p.status}`)}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </Container>
  );
}
