import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { areasWithBoundaries } from '@/modules/errands/service';
import { listSavedPlaces } from '@/modules/places/service';
import { localized } from '@/lib/localized-text';
import { defaultDb, requireAccount } from '@/server/context';
import { Container } from '@/ui/primitives/container';
import { savePlaceAction } from '../actions';
import { PlaceForm } from '../place-form';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('places.editTitle') };
}

/** Change a saved place. Errands already posted from it keep their own copy. */
export default async function EditPlace({ params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  const { session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/account/places/${id}`);
  const t = await getTranslations();
  const db = defaultDb();
  const place = (await listSavedPlaces(db, session.claims)).find((p) => p.id === id);
  if (!place) notFound();
  const areas = await areasWithBoundaries(db, market.id);
  const served = areas.some((a) => a.id === place.serviceAreaId);
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`/${locale}/${slug}/account/places`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('places.editTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('places.editLead')}</p>
      <PlaceForm action={savePlaceAction.bind(null, locale, slug, place.id)} areas={areas.map((a) => ({ id: a.id, name: localized(a.name, locale), boundary: a.boundary }))}
        initial={{ label: place.label, value: {
          serviceAreaId: served ? place.serviceAreaId : '', lat: served ? place.lat : null, lng: served ? place.lng : null, pinSource: served ? place.pinSource : 'area_center',
          landmark: place.landmark, contactName: place.contactName ?? '', contactPhone: place.contactPhoneE164 ?? '', instructions: '',
        } }} />
    </Container>
  );
}
