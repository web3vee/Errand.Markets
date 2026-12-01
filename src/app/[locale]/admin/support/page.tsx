import { localized } from '@/lib/localized-text';
import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { participantNames } from '@/modules/messaging/service';
import { listSupportQueue } from '@/modules/messaging/support';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { Select } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminSupport.title') };
}

const STATUSES = ['open', 'resolved', 'all'] as const;

export default async function SupportQueue({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ status?: string; mine?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { session, scope, account } = await requireAdmin('support');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const status = STATUSES.includes(sp.status as never) ? (sp.status as (typeof STATUSES)[number]) : 'open';
  const mine = sp.mine === '1';
  const rows = await listSupportQueue(defaultDb(), session.claims, { status, mine, marketIds: scope }); // RLS: admin's markets only
  const names = await participantNames(defaultDb(), [...new Set(rows.flatMap((r) => [r.userId, ...(r.assignedTo ? [r.assignedTo] : [])]))]);
  const waiting = rows.filter((r) => r.unread).length;
  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('adminSupport.title')}</h1>
      {waiting ? <p className="mt-1 text-small text-ink-2">{t('adminSupport.waiting', { count: waiting })}</p> : null}
      <form className="mt-6 flex flex-wrap items-end gap-3" method="get">
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminSupport.status')}
          <Select name="status" defaultValue={status} className="w-44">
            {STATUSES.map((s) => <option key={s} value={s}>{t(`adminSupport.statuses.${s}`)}</option>)}
          </Select>
        </label>
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminSupport.show')}
          <Select name="mine" defaultValue={mine ? '1' : ''} className="w-44">
            <option value="">{t('adminSupport.everyone')}</option>
            <option value="1">{t('adminSupport.assignedToMe')}</option>
          </Select>
        </label>
        <Button type="submit" variant="secondary">{t('admin.filters.apply')}</Button>
      </form>
      {rows.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('adminSupport.empty')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="support-queue">
          {await Promise.all(rows.map(async (r) => {
            const m = await getMarketById(r.marketId);
            const preview = r.last ? `${r.last.fromStaff ? `${t('support.team')}: ` : ''}${r.last.body || (r.last.media === 'audio' ? t('chat.voiceNote') : t('chat.photo'))}` : '';
            return (
              <li key={r.id} className="border-b border-line">
                <Link href={`/${locale}/admin/support/${r.id}`} className="flex flex-col gap-1 py-4 text-small hover:bg-sunken">
                  <span className="flex items-start justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2">
                      <span aria-hidden className={`size-2 shrink-0 rounded-full ${r.unread ? 'bg-accent' : 'bg-transparent'}`} />
                      <span className={`min-w-0 truncate ${r.unread ? 'font-semibold' : 'font-medium'} text-ink`}>{names.get(r.userId)} · {t(`support.topics.${r.topic}`)}</span>
                    </span>
                    {r.unread ? <Badge tone="accent">{t('adminSupport.needsReply')}</Badge> : <Badge tone="neutral">{t(`adminSupport.statuses.${r.status}`)}</Badge>}
                  </span>
                  <span className="truncate text-ink-2">{preview}</span>
                  <span className="text-ink-3">
                    {m ? localized(m.name, locale) : ''}
                    {' · '}{r.assignedTo ? (r.assignedTo === account.id ? t('adminSupport.you') : names.get(r.assignedTo)) : t('adminSupport.unassigned')}
                    {r.lastMessageAt ? <> · <span className="tabular-nums">{format.dateTime(r.lastMessageAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span></> : null}
                  </span>
                </Link>
              </li>
            );
          }))}
        </ul>
      )}
    </Container>
  );
}
