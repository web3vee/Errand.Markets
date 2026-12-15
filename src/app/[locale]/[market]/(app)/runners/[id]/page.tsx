import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { adminScope } from '@/modules/identity/domain/policy';
import { runnerProfile } from '@/modules/reputation/service';
import { defaultDb, requireAccount } from '@/server/context';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';
import { stars } from '../../errands/[id]/fulfilment-panel';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('profile.title') };
}

/**
 * A Runner's profile (docs/architecture/24): rating, finished errands, time on the platform, badges and
 * recent comments. Only for customers who've had an errand with them, the Runner, and staff.
 */
export default async function RunnerProfilePage({ params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/runners/${id}`);
  const staff = (['ops', 'support'] as const).some((p) => { const s = adminScope(account.roles, account.adminGrants, p); return s === 'all' || s.length > 0; });
  const p = await runnerProfile(defaultDb(), { viewerId: account.id, runnerId: id, staff });
  if (!p) notFound();
  const t = await getTranslations();
  const format = await getFormatter();
  const one = (n: number) => format.number(n, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const s = p.stats;
  return (
    <Container className="max-w-[40rem] py-14" data-testid="runner-profile">
      <p><Link href={`/${locale}/${slug}/account/runners`} className="inline-flex min-h-11 items-center text-small underline">{t('profile.yourRunners')}</Link></p>
      <h1 className="mt-2 text-h1">{p.name}</h1>
      {account.id === id ? <p className="mt-2 text-small text-ink-3">{t('profile.ownNote')}</p> : null}
      {p.badges.length ? (
        <ul className="mt-4 flex flex-wrap gap-2" data-testid="badges">
          {p.badges.map((b) => <li key={b}><Badge tone={b === 'new' ? 'outline' : 'accent'}>{t(`profile.badges.${b}`)}</Badge></li>)}
        </ul>
      ) : null}

      <dl className="mt-6 grid grid-cols-3 gap-4 border-y border-line py-4 text-center">
        <div><dt className="text-small text-ink-3">{t('profile.rating')}</dt>
          <dd className="text-h3 tabular-nums" data-testid="profile-rating">{s.ratingAvg !== null ? `★ ${one(s.ratingAvg)}` : '—'}</dd>
          <dd className="text-micro text-ink-3">{t('profile.ratings', { count: s.ratingCount })}</dd></div>
        <div><dt className="text-small text-ink-3">{t('profile.completed')}</dt><dd className="text-h3 tabular-nums" data-testid="profile-completed">{format.number(s.completed)}</dd></div>
        <div><dt className="text-small text-ink-3">{t('profile.since')}</dt><dd className="text-h3">{p.since ? format.dateTime(p.since, { month: 'short', year: 'numeric', timeZone: market.timezone }) : '—'}</dd></div>
      </dl>

      {p.bio ? <p className="mt-6 whitespace-pre-line text-body text-ink-2">{p.bio}</p> : null}
      <p className="mt-4 text-small text-ink-2">
        {t(`runnerOnboarding.vehicles.${p.vehicle}`)}
        {p.areas.length ? ` · ${format.list(p.areas.map((a) => localized(a.name, locale)))}` : ''}
      </p>

      {s.ratingCount > 0 ? (
        <section className="mt-8" aria-labelledby="dist">
          <h2 id="dist" className="text-h3">{t('profile.distribution')}</h2>
          <ul className="mt-3 flex flex-col gap-1.5 text-small">
            {p.distribution.map((d) => (
              <li key={d.stars} className="grid grid-cols-[3rem_1fr_2.5rem] items-center gap-3">
                <span className="tabular-nums">{d.stars} ★</span>
                <span className="h-2 rounded-full bg-sunken" aria-hidden="true"><span className="block h-2 rounded-full bg-ink" style={{ width: `${Math.round(d.share * 100)}%` }} /></span>
                <span className="text-right tabular-nums text-ink-3">{d.count}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mt-8" aria-labelledby="comments">
        <h2 id="comments" className="text-h3">{t('profile.comments')}</h2>
        {p.comments.length === 0 ? <p className="mt-2 text-small text-ink-2">{t('profile.noComments')}</p> : (
          <ul className="mt-3 border-b border-line" data-testid="comments">
            {p.comments.map((c, i) => (
              <li key={i} className="border-t border-line py-3">
                <p className="text-small"><span aria-label={t('profile.starsLabel', { count: c.stars })}>{stars(c.stars)}</span>
                  <span className="text-ink-3"> · {format.dateTime(c.at, { dateStyle: 'medium', timeZone: market.timezone })}</span></p>
                <p className="mt-1 text-body">“{c.comment}”</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Container>
  );
}
