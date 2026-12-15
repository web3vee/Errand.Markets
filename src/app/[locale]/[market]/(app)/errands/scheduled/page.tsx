import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { listSchedules } from '@/modules/schedules/service';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Notice } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { scheduleAction } from './actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('scheduled.title') };
}

/** Scheduled errands (docs/architecture/19): what's coming up, what happened last time, and the controls. */
export default async function Scheduled({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ ok?: string; err?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const base = `/${locale}/${slug}`;
  const { session, market } = await requireAccount(locale, slug, `${base}/errands/scheduled`);
  const t = await getTranslations();
  const format = await getFormatter();
  const rows = await listSchedules(defaultDb(), session.claims);
  const sp = await searchParams;
  const when = (d: Date) => format.dateTime(d, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: market.timezone });
  const dayName = (iso: number) => format.dateTime(new Date(Date.UTC(2024, 0, iso)), { weekday: 'short', timeZone: 'UTC' });
  const time = (hhmm: string) => format.dateTime(new Date(`2024-01-01T${hhmm}:00Z`), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  const act = (id: string, op: 'pause' | 'resume' | 'skip' | 'stop') => scheduleAction.bind(null, locale, slug, id, op);
  return (
    <Container className="max-w-[44rem] py-14">
      <p><Link href={`${base}/errands`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <h1 className="mt-2 text-h1">{t('scheduled.title')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('scheduled.lead')}</p>
      <div className="mt-4 flex flex-col gap-3">
        {sp.ok && t.has(`scheduled.ok.${sp.ok}`) ? <Notice tone="success">{t(`scheduled.ok.${sp.ok}` as never)}</Notice> : null}
        {sp.err ? <Notice tone="danger">{t.has(`scheduled.errors.${sp.err}`) ? t(`scheduled.errors.${sp.err}` as never) : t('common.error')}</Notice> : null}
      </div>
      <p className="mt-6"><Button asChild><Link href={`${base}/errands/new`}>{t('scheduled.new')}</Link></Button></p>

      {rows.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('scheduled.empty')}</p> : (
        <ul className="mt-8 border-b border-line" data-testid="schedules">
          {rows.map((s) => (
            <li key={s.id} className="flex flex-col gap-3 border-t border-line py-5" data-testid="schedule">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{s.title}</p>
                  <p className="text-small text-ink-2" data-testid="schedule-rule">
                    {s.kind === 'weekly'
                      ? t('scheduled.weekly', { days: (s.weekdays ?? []).map(dayName).join(', '), time: time(s.localTime ?? '00:00') })
                      : t('scheduled.once', { when: when(s.firstRunAt) })}
                    {s.untilDate ? ` · ${t('scheduled.until', { date: format.dateTime(new Date(`${s.untilDate}T12:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' }) })}` : ''}
                    {s.priceMinor > 0n ? ` · ${money(market, s.priceMinor)}` : ''}
                  </p>
                </div>
                <Badge tone={s.status === 'active' ? 'accent' : s.status === 'paused' ? 'neutral' : 'outline'} data-testid="schedule-status" data-status={s.status}>{t(`scheduled.status.${s.status}`)}</Badge>
              </div>
              <div className="text-small text-ink-3">
                {s.status === 'active' && s.nextRunAt ? <p data-testid="schedule-next">{t('scheduled.next', { when: when(s.nextRunAt) })}</p> : null}
                {s.status === 'paused' ? <p>{t('scheduled.pausedHelp')}</p> : null}
                {s.lastRunAt ? (
                  <p>
                    {s.lastErrandId
                      ? <>{t('scheduled.lastPosted', { when: when(s.lastRunAt) })} · <Link href={`${base}/errands/${s.lastErrandId}`} className="underline">{t('scheduled.viewErrand')}</Link></>
                      : t('scheduled.lastSkipped', { when: when(s.lastRunAt), reason: t.has(`scheduled.skip.${s.lastSkipReason}`) ? t(`scheduled.skip.${s.lastSkipReason}` as never) : t('scheduled.skip.other') })}
                  </p>
                ) : null}
              </div>
              {s.status !== 'ended' ? (
                <div className="flex flex-wrap gap-2">
                  <Button asChild variant="secondary"><Link href={`${base}/errands/scheduled/${s.id}/edit`} aria-label={t('scheduled.editName', { title: s.title })}>{t('scheduled.edit')}</Link></Button>
                  {s.status === 'active' ? <form action={act(s.id, 'pause')}><Button type="submit" variant="secondary">{t('scheduled.pause')}</Button></form> : null}
                  {s.status === 'paused' ? <form action={act(s.id, 'resume')}><Button type="submit" variant="secondary">{t('scheduled.resume')}</Button></form> : null}
                  {s.status === 'active' && s.kind === 'weekly' ? <form action={act(s.id, 'skip')}><Button type="submit" variant="ghost">{t('scheduled.skipNext')}</Button></form> : null}
                  <form action={act(s.id, 'stop')}><Button type="submit" variant="ghost" aria-label={t('scheduled.stopName', { title: s.title })}>{t('scheduled.stop')}</Button></form>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Container>
  );
}
