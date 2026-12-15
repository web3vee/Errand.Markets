import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { REHIRE_FIRST_MINUTES } from '@/modules/rehire/domain/rehire';
import { listSavedRunners } from '@/modules/rehire/service';
import { runnerBadges } from '@/modules/reputation/service';
import { Badge } from '@/ui/primitives/badge';
import { defaultDb, requireAccount } from '@/server/context';
import { Notice } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { removeSavedRunnerAction } from './actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('rehire.listTitle') };
}

/** "Your Runners" (docs/architecture/17): saved Runners, private to the customer. */
export default async function YourRunners({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ removed?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { session } = await requireAccount(locale, slug, `/${locale}/${slug}/account/runners`);
  const t = await getTranslations();
  const format = await getFormatter();
  const rows = await listSavedRunners(defaultDb(), session.claims);
  const badges = await runnerBadges(defaultDb(), rows.map((r) => r.runnerId));
  const base = `/${locale}/${slug}`;
  return (
    <Container className="max-w-[40rem] py-14">
      <p><Link href={`${base}/account`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('rehire.listTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('rehire.listLead', { minutes: REHIRE_FIRST_MINUTES })}</p>
      {(await searchParams).removed ? <div className="mt-4"><Notice tone="success">{t('rehire.removed')}</Notice></div> : null}
      {rows.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('rehire.listEmpty')}</p> : (
        <ul className="mt-8 border-b border-line" data-testid="saved-runners">
          {rows.map((r) => (
            <li key={r.runnerId} className="flex flex-col gap-3 border-t border-line py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-medium text-ink"><Link href={`${base}/runners/${r.runnerId}`} className="underline">{r.name}</Link></p>
                {badges.get(r.runnerId)?.length ? <p className="mt-1 flex flex-wrap gap-1.5">{badges.get(r.runnerId)!.map((b) => <Badge key={b} tone={b === 'new' ? 'outline' : 'accent'}>{t(`profile.badges.${b}`)}</Badge>)}</p> : null}
                <p className="text-small text-ink-3">
                  {t('rehire.together', { count: r.together })}
                  {' · '}
                  {r.rating === null ? t('fulfil.noRatings') : t('fulfil.ratingSummary', { avg: format.number(r.rating, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), count: r.ratings })}
                </p>
                {!r.available ? <p className="text-small text-ink-3">{t('rehire.unavailable')}</p> : null}
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {r.available ? <Button asChild><Link href={`${base}/errands/new?for=${r.runnerId}`}>{t('rehire.postForShort')}</Link></Button> : null}
                <form action={removeSavedRunnerAction.bind(null, locale, slug, r.runnerId)}>
                  <Button type="submit" variant="ghost" aria-label={t('rehire.removeName', { name: r.name })}>{t('rehire.remove')}</Button>
                </form>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Container>
  );
}
