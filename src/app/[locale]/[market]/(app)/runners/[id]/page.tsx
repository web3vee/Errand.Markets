import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { adminScope } from '@/modules/identity/domain/policy';
import { runnerProfile } from '@/modules/reputation/service';
import { defaultDb, requireAccount } from '@/server/context';
import { Avatar } from '@/ui/primitives/avatar';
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
 * A Runner's profile (docs/architecture/26, 30): photo, rating, finished errands, time on the platform, badges,
 * the errands they like doing and recent comments. Only for customers who've had an errand with them, the Runner, and staff.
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
    <Container className="max-w-[48rem] py-10 sm:py-14" data-testid="runner-profile">
      <p><Link href={`/${locale}/${slug}/account/runners`} className="inline-flex min-h-11 items-center text-small underline">{t('profile.yourRunners')}</Link></p>
      {account.id === id ? <p className="mt-2 rounded-md bg-sunken px-4 py-3 text-small text-ink-2">{t('profile.ownNote')}</p> : null}

      <header className="mt-6 flex flex-col gap-5 sm:flex-row sm:items-center">
        <Avatar mediaId={p.avatarMediaId} name={p.name} size="xl" />
        <div className="min-w-0">
          <h1 className="text-h1 break-words">{p.name}</h1>
          <p className="mt-1 text-small text-ink-2">
            {t(`runnerOnboarding.vehicles.${p.vehicle}`)}
            {p.areas.length ? ` · ${format.list(p.areas.map((a) => localized(a.name, locale)))}` : ''}
          </p>
          {p.badges.length ? (
            <ul className="mt-3 flex flex-wrap gap-2" data-testid="badges">
              {p.badges.map((b) => <li key={b}><Badge tone={b === 'new' ? 'outline' : 'accent'}>{t(`profile.badges.${b}`)}</Badge></li>)}
            </ul>
          ) : null}
        </div>
      </header>

      <dl className="mt-8 grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-line bg-line text-center">
        <div className="bg-surface px-2 py-4"><dt className="text-small text-ink-3">{t('profile.rating')}</dt>
          <dd className="mt-1 text-h3 tabular-nums" data-testid="profile-rating">{s.ratingAvg !== null ? `★ ${one(s.ratingAvg)}` : '—'}</dd>
          <dd className="text-micro text-ink-3">{t('profile.ratings', { count: s.ratingCount })}</dd></div>
        <div className="bg-surface px-2 py-4"><dt className="text-small text-ink-3">{t('profile.completed')}</dt><dd className="mt-1 text-h3 tabular-nums" data-testid="profile-completed">{format.number(s.completed)}</dd></div>
        <div className="bg-surface px-2 py-4"><dt className="text-small text-ink-3">{t('profile.since')}</dt><dd className="mt-1 text-h3">{p.since ? format.dateTime(p.since, { month: 'short', year: 'numeric', timeZone: market.timezone }) : '—'}</dd></div>
      </dl>

      {p.bio ? (
        <section className="mt-10" aria-labelledby="about">
          <h2 id="about" className="text-h3">{t('profile.about')}</h2>
          <p className="mt-2 whitespace-pre-line text-body text-ink-2">{p.bio}</p>
        </section>
      ) : null}

      {p.skills.length ? (
        <section className="mt-8" aria-labelledby="skills">
          <h2 id="skills" className="text-h3">{t('profile.skills')}</h2>
          <ul className="mt-3 flex flex-wrap gap-2" data-testid="skills">
            {p.skills.map((k) => <li key={k.key} className="rounded-full border border-line px-3 py-1 text-small text-ink-2">{t(k.nameKey as never)}</li>)}
          </ul>
        </section>
      ) : null}

      {s.ratingCount > 0 ? (
        <section className="mt-10" aria-labelledby="dist">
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

      <section className="mt-10" aria-labelledby="comments">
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
