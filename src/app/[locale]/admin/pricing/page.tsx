import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { localized } from '@/lib/localized-text';
import { minorToInput, parseAmountToMinor } from '@/modules/errands/domain/amount';
import { GUIDE_LOOKBACK_DAYS, GUIDE_MIN_SAMPLES, NUDGE_AFTER_MINUTES } from '@/modules/pricing/domain/guide';
import { GuideError, guideOverview, setGuidanceEnabled, setStartingPrice } from '@/modules/pricing/guide';
import { defaultDb, listMarkets, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { Input, Notice, Select } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminPricing.title') };
}

const back = (locale: string, slug: string, q: string) => `/${locale}/admin/pricing?market=${encodeURIComponent(slug)}&${q}`;
const errorQuery = (e: unknown) => {
  if (!(e instanceof GuideError)) throw e;
  return `error=${encodeURIComponent(e.code)}`;
};

/** Ops: set or clear the starting range for one kind of errand. */
async function saveStart(locale: string, marketSlug: string, categoryKey: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('ops');
  const m = (await listMarkets()).find((x) => x.slug === marketSlug);
  if (!m) redirect(back(locale, marketSlug, 'error=out_of_scope'));
  const clear = form.get('clear') === '1';
  const low = clear ? null : parseAmountToMinor(String(form.get('low') ?? ''), m.currency.minorUnit, m.formatLocale);
  const high = clear ? null : parseAmountToMinor(String(form.get('high') ?? ''), m.currency.minorUnit, m.formatLocale);
  let q = `saved=1#c-${categoryKey}`;
  try {
    if (!clear && (low === null || high === null)) throw new GuideError('invalid_range');
    await setStartingPrice(defaultDb(), { adminId: account.id, scope, marketId: m.id, categoryKey, lowMinor: low, highMinor: high });
  } catch (e) {
    q = `${errorQuery(e)}#c-${categoryKey}`;
  }
  redirect(back(locale, marketSlug, q));
}

/** Ops: turn price guidance (suggested ranges and nudges) on or off for the market. */
async function saveEnabled(locale: string, marketSlug: string, enabled: boolean) {
  'use server';
  const { account, scope } = await requireAdmin('ops');
  const m = (await listMarkets()).find((x) => x.slug === marketSlug);
  let q = 'saved=1';
  try {
    if (!m) throw new GuideError('out_of_scope');
    await setGuidanceEnabled(defaultDb(), { adminId: account.id, scope, marketId: m.id, enabled });
  } catch (e) {
    q = errorQuery(e);
  }
  redirect(back(locale, marketSlug, q));
}

/**
 * Price guidance (docs/architecture/25): what customers are shown for each kind of errand, how much
 * data is behind it, and the starting ranges ops set until there's enough. Ops only, per market.
 */
export default async function AdminPricing({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ market?: string; saved?: string; error?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('ops');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const markets = (await listMarkets()).filter((m) => scope === 'all' || scope.includes(m.id));
  const m = markets.find((x) => x.slug === sp.market) ?? markets[0];
  if (!m) return <Container className="max-w-[52rem] py-10"><h1 className="text-h1">{t('adminPricing.title')}</h1><p className="mt-6 text-body text-ink-2">{t('adminHealth.noMarkets')}</p></Container>;
  const o = await guideOverview(defaultDb(), { scope, marketId: m.id, minorUnit: m.currency.minorUnit });
  const fmt = (v: bigint) => money(m, v, true);
  const input = (v: bigint) => minorToInput(v, m.currency.minorUnit, m.formatLocale);

  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('adminPricing.title')}</h1>
      <p className="mt-2 text-body text-ink-2">{t('adminPricing.lead', { min: GUIDE_MIN_SAMPLES, days: GUIDE_LOOKBACK_DAYS, hours: NUDGE_AFTER_MINUTES / 60 })}</p>

      {markets.length > 1 ? (
        <form className="mt-6 flex flex-wrap items-end gap-3" method="get">
          <label className="flex flex-col gap-1.5 text-small font-medium">{t('admin.filters.market')}
            <Select name="market" defaultValue={m.slug} className="w-56">
              {markets.map((x) => <option key={x.slug} value={x.slug}>{localized(x.name, locale)}</option>)}
            </Select>
          </label>
          <Button type="submit" variant="secondary">{t('admin.filters.apply')}</Button>
        </form>
      ) : null}

      <div className="mt-4 flex flex-col gap-3">
        {sp.saved ? <Notice tone="success">{t('adminPricing.saved')}</Notice> : null}
        {sp.error ? <Notice tone="danger">{t.has(`adminPricing.errors.${sp.error}`) ? t(`adminPricing.errors.${sp.error}` as never) : t('common.error')}</Notice> : null}
      </div>

      <section className="mt-8 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface p-4" data-testid="guide-switch" data-enabled={o.enabled ? '1' : '0'}>
        <div>
          <p className="font-medium">{o.enabled ? t('adminPricing.on') : t('adminPricing.off')}</p>
          <p className="text-small text-ink-2">{t('adminPricing.switchHelp')}</p>
        </div>
        <form action={saveEnabled.bind(null, locale, m.slug, !o.enabled)}>
          <SubmitButton variant={o.enabled ? 'ghost' : 'secondary'}>{o.enabled ? t('adminPricing.turnOff') : t('adminPricing.turnOn')}</SubmitButton>
        </form>
      </section>

      <ul className="mt-8 border-t border-line" data-testid="guide-categories">
        {o.categories.map((c) => (
          <li key={c.key} id={`c-${c.key}`} className="flex flex-col gap-3 border-b border-line py-5 text-small" data-testid="guide-category" data-key={c.key}>
            <span className="flex flex-wrap items-start justify-between gap-3">
              <span className="min-w-0">
                <span className="block text-body font-medium">{t(c.nameKey as never)}{c.active ? '' : ` · ${t('adminPricing.inactive')}`}</span>
                <span className="block text-ink-3">{t('adminPricing.samples', { count: c.samples, days: GUIDE_LOOKBACK_DAYS })}</span>
              </span>
              <Badge tone={c.shown ? (c.shown.source === 'starting' ? 'outline' : 'accent') : 'neutral'}>
                {c.shown ? t(c.shown.source === 'starting' ? 'adminPricing.fromStarting' : 'adminPricing.fromData') : t('adminPricing.noGuide')}
              </Badge>
            </span>
            {c.shown ? <p className="text-body tabular-nums" data-testid="guide-shown">{t('adminPricing.shown', { low: fmt(c.shown.lowMinor), typical: fmt(c.shown.typicalMinor), high: fmt(c.shown.highMinor) })}</p> : null}
            {c.samples >= GUIDE_MIN_SAMPLES ? <p className="text-ink-3">{t('adminPricing.dataNote')}</p> : null}
            <form action={saveStart.bind(null, locale, m.slug, c.key)} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <label className="flex flex-col gap-1">{t('adminPricing.low', { currency: m.currency.code })}
                <Input name="low" inputMode="decimal" autoComplete="off" defaultValue={c.start ? input(c.start.lowMinor) : ''} />
              </label>
              <label className="flex flex-col gap-1">{t('adminPricing.high', { currency: m.currency.code })}
                <Input name="high" inputMode="decimal" autoComplete="off" defaultValue={c.start ? input(c.start.highMinor) : ''} />
              </label>
              <span className="flex flex-wrap gap-2">
                <SubmitButton variant="secondary">{t('adminPricing.saveStart')}</SubmitButton>
                {c.start ? <SubmitButton variant="ghost" name="clear" value="1">{t('adminPricing.clearStart')}</SubmitButton> : null}
              </span>
              {c.start ? <p className="text-ink-3 sm:col-span-3">{t('adminPricing.startSet', { date: format.dateTime(c.start.updatedAt, { dateStyle: 'medium', timeZone: m.timezone }) })}</p> : null}
            </form>
          </li>
        ))}
      </ul>
    </Container>
  );
}
