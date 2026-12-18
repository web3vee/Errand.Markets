import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { areasWithBoundaries } from '@/modules/errands/service';
import { MAX_SAVED_PLACES } from '@/modules/places/domain/places';
import { listSavedPlaces } from '@/modules/places/service';
import { localized } from '@/lib/localized-text';
import { defaultDb, requireAccount } from '@/server/context';
import { Container } from '@/ui/primitives/container';
import { savePlaceAction } from '../actions';
import { PlaceForm } from '../place-form';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('places.addTitle') };
}

export default async function NewPlace({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/account/places/new`);
  const t = await getTranslations();
  const db = defaultDb();
  if ((await listSavedPlaces(db, session.claims)).length >= MAX_SAVED_PLACES) redirect(`/${locale}/${slug}/account/places`);
  const areas = await areasWithBoundaries(db, market.id);
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`/${locale}/${slug}/account/places`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('places.addTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('places.formLead')}</p>
      <PlaceForm action={savePlaceAction.bind(null, locale, slug, null)} areas={areas.map((a) => ({ id: a.id, name: localized(a.name, locale), boundary: a.boundary }))} />
    </Container>
  );
}
