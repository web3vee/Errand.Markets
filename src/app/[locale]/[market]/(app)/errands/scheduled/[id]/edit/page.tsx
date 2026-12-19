import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { currencySymbol } from '@/lib/money';
import { localized } from '@/lib/localized-text';
import { utcToZonedLocal } from '@/lib/time';
import { minorToInput } from '@/modules/errands/domain/amount';
import { areasWithBoundaries } from '@/modules/errands/service';
import { listSavedPlaces } from '@/modules/places/service';
import { REHIRE_FIRST_MINUTES } from '@/modules/rehire/domain/rehire';
import { listSavedRunners } from '@/modules/rehire/service';
import { WINDOW_CHOICES } from '@/modules/schedules/domain/schedule';
import { scheduleForEdit } from '@/modules/schedules/service';
import { defaultDb, requireAccount } from '@/server/context';
import { tzLabel } from '@/server/format';
import type { LocationValue } from '@/ui/forms/location-fields';
import type { SavedPlaceOption } from '@/ui/forms/saved-place';
import { Container } from '@/ui/primitives/container';
import { editScheduleAction } from '../../actions';
import { ScheduleEditForm, type ScheduleFormValues } from './form';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('scheduled.editTitle') };
}

/**
 * Edit a schedule in place (docs/architecture/19): title, details, price, items, places, saved Runner,
 * time window, and when it runs. Its kind, category and team stay as they are.
 */
export default async function EditSchedule({ params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  const list = `/${locale}/${slug}/errands/scheduled`;
  const { session, market } = await requireAccount(locale, slug, `${list}/${id}/edit`);
  const db = defaultDb();
  const s = await scheduleForEdit(db, session.claims, id);
  if (!s) notFound();
  const t = await getTranslations();
  const areas = await areasWithBoundaries(db, market.id);
  const category = market.categories.find((c) => c.key === s.template.categoryKey);
  const input = (m: bigint) => minorToInput(m, market.currency.minorUnit, market.formatLocale);
  // A stop in an area that's no longer served starts empty, so the poster picks another.
  const loc = (st: ScheduleFormValuesStop): LocationValue => ({
    serviceAreaId: areas.some((a) => a.id === st.serviceAreaId) ? st.serviceAreaId : '', lat: st.lat, lng: st.lng, pinSource: st.pinSource,
    landmark: st.landmark, contactName: st.contactName ?? '', contactPhone: st.contactPhoneE164 ?? '', instructions: st.instructions ?? '',
  });
  const first = s.template.stops.find((st) => st.kind !== 'dropoff');
  const last = s.template.stops.find((st) => st.kind === 'dropoff') ?? s.template.stops[s.template.stops.length - 1]!;
  const initial: ScheduleFormValues = {
    kind: s.kind === 'once' ? 'once' : 'weekly', title: s.template.title, description: s.template.description, price: input(BigInt(s.template.priceMinor)), windowMinutes: s.template.windowMinutes,
    liveAt: utcToZonedLocal(s.nextRunAt ?? s.firstRunAt, market.timezone), weekdays: s.weekdays ?? [], localTime: s.localTime ?? '', untilDate: s.untilDate ?? '',
    requiresPurchase: s.template.requiresPurchase, items: s.template.items.map((i) => ({ name: i.name, qty: i.qty, price: input(BigInt(i.estUnitPriceMinor)) })),
    pickup: first ? { kind: first.kind as 'pickup' | 'purchase' | 'collect', value: loc(first) } : null, dropoff: loc(last),
    offerFirstTo: s.template.offerFirstTo,
  };
  const savedPlaces: SavedPlaceOption[] = (await listSavedPlaces(db, session.claims)).map((sp) => ({ id: sp.id, label: sp.label, serviceAreaId: sp.serviceAreaId, lat: sp.lat, lng: sp.lng,
    pinSource: sp.pinSource, landmark: sp.landmark, contactName: sp.contactName ?? '', contactPhone: sp.contactPhoneE164 ?? '' }));
  const savedRunners = (await listSavedRunners(db, session.claims)).map((r) => ({ id: r.runnerId, name: r.name, available: r.available }));
  return (
    <Container className="max-w-[44rem] py-14">
      <p><Link href={list} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('scheduled.editTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('scheduled.editLead')}</p>
      <ScheduleEditForm
        action={editScheduleAction.bind(null, locale, slug, s.id)}
        initial={initial}
        purchaseAllowed={!!category?.purchaseAllowed}
        areas={areas.map((a) => ({ id: a.id, name: localized(a.name, locale), boundary: a.boundary }))}
        savedPlaces={savedPlaces}
        savedRunners={savedRunners}
        offerMinutes={REHIRE_FIRST_MINUTES}
        windowChoices={[...WINDOW_CHOICES]}
        timezoneLabel={tzLabel(market.timezone, market.formatLocale)}
        currencySymbol={currencySymbol(market.currency, market.formatLocale)}
        copy={{ save: t('scheduled.save'), help: t('scheduled.editHelp'),
          unavailable: Object.fromEntries(savedRunners.filter((r) => !r.available).map((r) => [r.id, t('scheduled.runnerUnavailable', { name: r.name })])) }}
      />
    </Container>
  );
}

type ScheduleFormValuesStop = NonNullable<Awaited<ReturnType<typeof scheduleForEdit>>>['template']['stops'][number];
