import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { areasWithBoundaries } from '@/modules/errands/service';
import { MAX_SAVED_PLACES } from '@/modules/places/domain/places';
import { listSavedPlaces, recentPlaces } from '@/modules/places/service';
import { localized } from '@/lib/localized-text';
import { defaultDb, requireAccount } from '@/server/context';
import { Notice } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { deletePlaceAction, saveRecentPlaceAction } from './actions';
import { RecentPlaceForm } from './recent-form';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('places.title') };
}

/** Saved places (docs/architecture/31): the customer's own reusable stops, private to them. */
export default async function SavedPlaces({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ ok?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/account/places`);
  const t = await getTranslations();
  const db = defaultDb();
  const [places, recent, areas] = await Promise.all([listSavedPlaces(db, session.claims), recentPlaces(db, session.claims), areasWithBoundaries(db, market.id)]);
  const areaName = new Map(areas.map((a) => [a.id, localized(a.name, locale)]));
  const base = `/${locale}/${slug}`;
  const full = places.length >= MAX_SAVED_PLACES;
  const ok = (await searchParams).ok;
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`${base}/account`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('places.title')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('places.lead')}</p>
      {ok === 'saved' ? <div className="mt-4"><Notice tone="success">{t('places.saved')}</Notice></div> : null}
      {ok === 'removed' ? <div className="mt-4"><Notice tone="success">{t('places.removed')}</Notice></div> : null}

      {places.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('places.empty')}</p> : (
        <ul className="mt-8 border-b border-line" data-testid="saved-places">
          {places.map((p) => {
            const served = areaName.has(p.serviceAreaId);
            return (
              <li key={p.id} className="flex flex-col gap-3 border-t border-line py-4">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{p.label}</p>
                  <p className="text-small text-ink-2">{served ? areaName.get(p.serviceAreaId) : t('places.areaClosed')}</p>
                  <p className="text-small text-ink-3 break-words">{p.landmark}</p>
                  {p.contactName || p.contactPhoneE164 ? (
                    <p className="text-small text-ink-3"><span dir="auto">{[p.contactName, p.contactPhoneE164].filter(Boolean).join(' · ')}</span></p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {served ? <Button asChild><Link href={`${base}/errands/new?place=${p.id}`}>{t('places.use')}</Link></Button> : null}
                  <Button asChild variant="secondary"><Link href={`${base}/account/places/${p.id}`} aria-label={t('places.editName', { label: p.label })}>{t('places.edit')}</Link></Button>
                  <form action={deletePlaceAction.bind(null, locale, slug, p.id)}>
                    <Button type="submit" variant="ghost" aria-label={t('places.removeName', { label: p.label })}>{t('places.remove')}</Button>
                  </form>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-6">
        {full ? <p className="text-small text-ink-3">{t('places.full', { max: MAX_SAVED_PLACES })}</p>
          : <Button asChild variant="secondary"><Link href={`${base}/account/places/new`}>{t('places.add')}</Link></Button>}
      </div>

      {recent.length && !full ? (
        <section className="mt-12" data-testid="recent-places">
          <h2 className="text-h3 text-ink">{t('places.recentTitle')}</h2>
          <p className="mt-2 text-small text-ink-2">{t('places.recentLead')}</p>
          <ul className="mt-4 border-b border-line">
            {recent.map((r, i) => (
              <li key={`${r.serviceAreaId}-${i}`} className="flex flex-col gap-3 border-t border-line py-4">
                <div className="min-w-0">
                  <p className="text-small text-ink-2">{areaName.get(r.serviceAreaId)}</p>
                  <p className="text-body text-ink break-words">{r.landmark}</p>
                </div>
                <RecentPlaceForm action={saveRecentPlaceAction.bind(null, locale, slug)} index={i}
                  place={JSON.stringify({ serviceAreaId: r.serviceAreaId, lat: r.lat, lng: r.lng, pinSource: r.pinSource, landmark: r.landmark,
                    contactName: r.contactName ?? '', contactPhone: r.contactPhoneE164 ?? '' })} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Container>
  );
}
