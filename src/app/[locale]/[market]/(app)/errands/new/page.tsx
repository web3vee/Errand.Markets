import { getTranslations, setRequestLocale } from 'next-intl/server';
import { areasWithBoundaries, feeScheduleFor, marketplaceConfig } from '@/modules/errands/service';
import { serializeFees } from '@/ui/pricing/price-summary';
import { currencySymbol } from '@/lib/money';
import { defaultDb, requireVerifiedPhone } from '@/server/context';
import { REHIRE_FIRST_MINUTES } from '@/modules/rehire/domain/rehire';
import { listSavedRunners } from '@/modules/rehire/service';
import { budgetLeft } from '@/modules/business/domain/business';
import { postingBusinesses } from '@/modules/business/service';
import { money, tzLabel } from '@/server/format';
import { Notice } from '@/ui/forms/fields';
import { Container } from '@/ui/primitives/container';
import { postErrandAction } from './actions';
import { PostErrandForm } from './form';
import { localized } from '@/lib/localized-text';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('post.title') };
}

export default async function NewErrand({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ category?: string; for?: string; business?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { market, session, account } = await requireVerifiedPhone(locale, slug, `/${locale}/${slug}/errands/new`);
  const t = await getTranslations();
  const db = defaultDb();
  const { fees } = await marketplaceConfig(db, market.id);
  const areas = await areasWithBoundaries(db, market.id);
  const cats = market.categories.filter((c) => c.active).sort((a, b) => a.sort - b.sort);
  const sp = await searchParams;
  const initial = sp.category;
  const saved = (await listSavedRunners(db, session.claims)).filter((r) => r.available);
  const businesses = (await postingBusinesses(db, account.id)).map((b) => ({
    id: b.id, name: b.name, capMinor: b.limits.errandCapMinor?.toString() ?? null, leftMinor: budgetLeft(b.limits, b.spentMinor)?.toString() ?? null,
  }));
  return (
    <Container className="max-w-[44rem] py-12">
      <h1 className="text-h1">{t('post.title')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('post.lead')}</p>
      {areas.some((a) => a.boundaryStatus === 'approximate') ? <div className="mt-4"><Notice>{t('market2.approxAreas')}</Notice></div> : null}
      <PostErrandForm
        action={postErrandAction.bind(null, locale, slug)}
        categories={cats.map((c) => ({ key: c.key, name: t(c.nameKey), description: t(c.descriptionKey), purchaseAllowed: c.purchaseAllowed }))}
        areas={areas.map((a) => ({ id: a.id, name: localized(a.name, locale), boundary: a.boundary }))}
        currencyCode={market.currency.code}
        currencySymbol={currencySymbol(market.currency, market.formatLocale)}
        minPriceLabel={fees.minErrandPriceMinor !== null ? money(market, fees.minErrandPriceMinor, true) : null}
        timezoneLabel={tzLabel(market.timezone, market.formatLocale)}
        initialCategory={cats.some((c) => c.key === initial) ? initial! : null}
        formatLocale={market.formatLocale}
        minorUnit={market.currency.minorUnit}
        fees={serializeFees(await feeScheduleFor(db, market.id, null))}
        rounding={market.roundingMode}
        displaySymbol={market.currency.displaySymbol}
        savedRunners={saved.map((r) => ({ id: r.runnerId, name: r.name }))}
        initialOfferTo={saved.some((r) => r.runnerId === sp.for) ? sp.for! : null}
        offerMinutes={REHIRE_FIRST_MINUTES}
        businesses={businesses}
        initialBusiness={businesses.some((b) => b.id === sp.business) ? sp.business! : null}
      />
    </Container>
  );
}
