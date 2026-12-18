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
import { PostErrandForm, type FormCopy } from './form';
import { errandCopy, type ErrandCopy } from '@/modules/errands/copy';
import { minorToInput } from '@/modules/errands/domain/amount';
import type { LocationValue } from '@/ui/forms/location-fields';
import { listSavedPlaces } from '@/modules/places/service';
import { MAX_SAVED_PLACES } from '@/modules/places/domain/places';
import { fromSavedPlace, type SavedPlaceOption } from '@/ui/forms/saved-place';
import { localized } from '@/lib/localized-text';
import { guideData } from '@/modules/pricing/guide';
import { serializeGuideData } from '@/modules/pricing/domain/guide';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('post.title') };
}

export default async function NewErrand({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ category?: string; for?: string; business?: string; from?: string; repeat?: string; place?: string }> }) {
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
  // "Post this again" (19): start from one of the caller's finished errands (theirs only, via RLS).
  const source = sp.from ? await errandCopy(db, session.claims, sp.from) : null;
  const input = (m: bigint) => minorToInput(m, market.currency.minorUnit, market.formatLocale);
  const loc = (s: ErrandCopy['stops'][number]): LocationValue => ({ serviceAreaId: areas.some((a) => a.id === s.serviceAreaId) ? s.serviceAreaId : '', lat: s.lat, lng: s.lng, pinSource: s.pinSource,
    landmark: s.landmark, contactName: s.contactName ?? '', contactPhone: s.contactPhoneE164 ?? '', instructions: s.instructions ?? '' });
  const first = source?.stops.find((s) => s.kind !== 'dropoff');
  const last = source?.stops.find((s) => s.kind === 'dropoff');
  const copy: FormCopy | null = source && last ? {
    categoryKey: cats.some((c) => c.key === source.categoryKey) ? source.categoryKey : '', title: source.title, description: source.description, price: input(source.priceMinor),
    buying: source.requiresPurchase, items: source.items.map((i) => ({ name: i.name, qty: i.qty, price: input(i.estUnitPriceMinor) })),
    pickup: first ? { kind: first.kind as 'pickup' | 'purchase' | 'collect', value: loc(first) } : null, dropoff: loc(last), weekly: sp.repeat === 'weekly',
  } : null;
  const saved = (await listSavedRunners(db, session.claims)).filter((r) => r.available);
  const businesses = (await postingBusinesses(db, account.id)).map((b) => ({
    id: b.id, name: b.name, capMinor: b.limits.errandCapMinor?.toString() ?? null, leftMinor: budgetLeft(b.limits, b.spentMinor)?.toString() ?? null,
  }));
  // Price guidance (29): prices Runners took for errands like this, or ops' starting prices; null when off.
  const guide = await guideData(db, market.id);
  // Saved places (31): the poster's own, to fill a stop from; "Use for an errand" starts the drop-off from one.
  const places = await listSavedPlaces(db, session.claims);
  const savedPlaces: SavedPlaceOption[] = places.map((sp) => ({ id: sp.id, label: sp.label, serviceAreaId: sp.serviceAreaId, lat: sp.lat, lng: sp.lng,
    pinSource: sp.pinSource, landmark: sp.landmark, contactName: sp.contactName ?? '', contactPhone: sp.contactPhoneE164 ?? '' }));
  const start = !copy && sp.place ? savedPlaces.find((x) => x.id === sp.place && areas.some((a) => a.id === x.serviceAreaId)) : undefined;
  return (
    <Container className="max-w-[44rem] py-12">
      <h1 className="text-h1">{t('post.title')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('post.lead')}</p>
      {copy ? <div className="mt-4"><Notice>{t(copy.weekly ? 'post.copiedWeekly' : 'post.copied', { title: copy.title })}</Notice></div> : null}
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
        initialBusiness={(() => { const b = sp.business ?? source?.businessAccountId; return b && businesses.some((x) => x.id === b) ? b : null; })()}
        copy={copy}
        guide={guide ? serializeGuideData(guide.stats, guide.starting, market.currency.minorUnit) : null}
        areaCenters={Object.fromEntries(areas.map((a) => [a.id, a.center]))}
        savedPlaces={savedPlaces}
        maxSavedReached={savedPlaces.length >= MAX_SAVED_PLACES}
        initialDropoff={start ? fromSavedPlace(start) : null}
      />
    </Container>
  );
}
