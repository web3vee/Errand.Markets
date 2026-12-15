import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { feeScheduleFor, openErrandForRunner } from '@/modules/errands/service';
import { quote } from '@/modules/pricing/domain/quote';
import { defaultDb } from '@/server/context';
import { money } from '@/server/format';
import { requireVerifiedRunner } from '@/server/runner-guard';
import { Badge } from '@/ui/primitives/badge';
import { Notice } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { askAction } from '../actions';
import { acceptAction, passAction } from '../actions';
import { minutesLeft } from '@/modules/rehire/domain/rehire';
import { AcceptForm } from '../accept-form';
import { localized } from '@/lib/localized-text';
import { formatLocaleFor } from '@/lib/i18n-direction';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('runnerMarket.title') };
}

export default async function OpenErrand({ params, searchParams }: { params: Promise<{ locale: string; market: string; id: string }>; searchParams: Promise<{ error?: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, market, verified } = await requireVerifiedRunner(locale, slug, `/${locale}/${slug}/runner/errands/${id}`);
  if (!verified) redirect(`/${locale}/${slug}/runner/errands`);
  const t = await getTranslations();
  const e = await openErrandForRunner(defaultDb(), account.id, market.id, id);
  if (!e) {
    return (
      <Container className="max-w-[40rem] py-12">
        <Notice>{t('runnerMarket.errors.not_open')}</Notice>
        <Button asChild variant="secondary" className="mt-6"><Link href={`/${locale}/${slug}/runner/errands`}>{t('common.back')}</Link></Button>
      </Container>
    );
  }
  const err = (await searchParams).error;
  // What the Runner takes home (price − commission; commission is 0 at launch). Items are reimbursed separately.
  const earns = quote({ currency: market.currency.code, minorUnit: market.currency.minorUnit, rounding: market.roundingMode, errandFeeMinor: e.priceMinor,
    itemEstimateMinor: 0n, fees: await feeScheduleFor(defaultDb(), market.id, e.feeScheduleId), taxRules: [], priority: e.priority }).runnerEarningsMinor;
  return (
    <Container className="max-w-[44rem] py-12">
      <Link href={`/${locale}/${slug}/runner/errands`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link>
      <p className="mt-2 text-small text-ink-3">{t(e.categoryNameKey)}</p>
      <h1 className="text-h1 text-balance">{e.title}</h1>
      {e.priority ? (
        <div className="mt-2"><Badge tone="accent" data-testid="urgent-badge">{t('priority.badge')}</Badge></div>
      ) : null}
      {e.offeredToMe && e.offeredUntil ? (
        <div className="mt-4 rounded-lg border border-line bg-accent-soft p-4" data-testid="offered-to-me">
          <p className="font-medium text-ink">{t('rehire.offeredTitle')}</p>
          <p className="mt-1 text-small text-ink-2">{t('rehire.offeredBody', { minutes: minutesLeft(e.offeredUntil, new Date()) })}</p>
        </div>
      ) : null}
      <p className="mt-4 text-small text-ink-3">{t('pricing.youEarn')}</p>
      <p className="text-h2 tabular-nums" data-testid="runner-earns">{money(market, earns)}</p>
      {e.priorityFeeMinor > 0n ? <p className="text-small text-ink-3">{t('priority.includes', { amount: money(market, e.priorityFeeMinor) })}</p> : null}
      {e.requiresPurchase ? <p className="text-small text-ink-3">{t('pricing.itemsReimbursed', { amount: money(market, e.itemEstimateMinor) })}</p> : null}
      {err ? <div className="mt-4"><Notice tone="danger">{t.has(`chat.errors.${err}`) ? t(`chat.errors.${err}` as never) : t('common.error')}</Notice></div> : null}
      <dl className="mt-8 border-b border-line">
        {e.description ? <div className="border-t border-line py-4"><dd className="whitespace-pre-line">{e.description}</dd></div> : null}
        <div className="border-t border-line py-4">
          <dt className="text-small text-ink-3">{t('errands.stops')}</dt>
          <dd><ol className="mt-2 flex flex-col gap-1">{e.stops.map((s, i) => <li key={i}>{t(`stopKinds.${s.kind}`)} · {localized(s.name, locale)}</li>)}</ol></dd>
        </div>
        <div className="border-t border-line py-4">
          <dt className="text-small text-ink-3">{t('errands.when')}</dt>
          <dd>{e.windowKind === 'by_time' && e.windowEnd ? t('errands.by', { time: new Intl.DateTimeFormat(formatLocaleFor(locale, market.formatLocale), { dateStyle: 'medium', timeStyle: 'short', timeZone: market.timezone }).format(e.windowEnd) }) : t('errands.asap')}</dd>
        </div>
        {e.items.length ? (
          <div className="border-t border-line py-4">
            <dt className="text-small text-ink-3">{t('errands.items')}</dt>
            <dd><ul className="mt-2">{e.items.map((i, k) => <li key={k} className="flex justify-between gap-4"><span>{i.qty} × {i.name}</span><span className="tabular-nums">{money(market, i.estUnitPriceMinor * BigInt(i.qty))}</span></li>)}</ul></dd>
          </div>
        ) : null}
        {e.photoIds.length ? (
          <div className="border-t border-line py-4">
            <dt className="text-small text-ink-3">{t('errands.photos')}</dt>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <dd className="mt-2 flex flex-wrap gap-3">{e.photoIds.map((p) => <img key={p} src={`/api/media/${p}`} alt="" loading="lazy" className="size-28 rounded-md border border-line object-cover" />)}</dd>
          </div>
        ) : null}
      </dl>
      <div className="mt-8 flex flex-col gap-4 sm:flex-row sm:items-start">
        <AcceptForm action={acceptAction.bind(null, locale, slug, id)} priceMinor={e.priceMinor.toString()} label={t('runnerMarket.accept', { amount: money(market, e.priceMinor, true) })} />
        <form action={askAction.bind(null, locale, slug, id)}><Button type="submit" size="lg" variant="secondary">{t('runnerMarket.ask')}</Button></form>
        {e.offeredToMe ? <form action={passAction.bind(null, locale, slug, id)}><Button type="submit" size="lg" variant="ghost">{t('rehire.pass')}</Button></form> : null}
      </div>
      <p className="mt-3 text-small text-ink-3">{t('runnerMarket.acceptHelp')}</p>
    </Container>
  );
}
