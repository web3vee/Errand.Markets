import { localized } from '@/lib/localized-text';
import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { participantNames } from '@/modules/messaging/service';
import { listReports } from '@/modules/messaging/reports';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { Select } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminReports.title') };
}

const STATUSES = ['open', 'actioned', 'dismissed', 'all'] as const;

export default async function Reports({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ status?: string; mine?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { session, scope } = await requireAdmin('support');
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const status = STATUSES.includes(sp.status as never) ? (sp.status as (typeof STATUSES)[number]) : 'open';
  const mine = sp.mine === '1';
  const rows = await listReports(defaultDb(), session.claims, { status, mine, marketIds: scope }); // RLS: admin's markets only
  const names = await participantNames(defaultDb(), [...new Set(rows.flatMap((r) => [r.subjectId, ...(r.reporterId ? [r.reporterId] : [])]))]);
  const open = rows.filter((r) => r.status === 'open').length;
  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('adminReports.title')}</h1>
      {status === 'open' && open ? <p className="mt-1 text-small text-ink-2">{t('adminReports.openCount', { count: open })}</p> : null}
      <form className="mt-6 flex flex-wrap items-end gap-3" method="get">
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminReports.status')}
          <Select name="status" defaultValue={status} className="w-44">
            {STATUSES.map((s) => <option key={s} value={s}>{t(`adminReports.statuses.${s}`)}</option>)}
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
      {rows.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('adminReports.empty')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="reports">
          {await Promise.all(rows.map(async (r) => {
            const m = await getMarketById(r.marketId);
            return (
              <li key={r.id} className="border-b border-line">
                <Link href={`/${locale}/admin/reports/${r.id}`} className="flex flex-col gap-1 py-4 text-small hover:bg-sunken">
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0 font-medium text-ink">{names.get(r.subjectId)} · {t(`chat.reasons.${r.reasonCode}` as never)}</span>
                    <Badge tone={r.status === 'open' ? 'accent' : 'neutral'}>{t(`adminReports.statuses.${r.status}`)}</Badge>
                  </span>
                  <span className="text-ink-2">
                    {r.source === 'system' ? t('adminReports.automatic') : t('adminReports.reportedBy', { name: names.get(r.reporterId!) ?? '—' })}
                    {r.openOnSubject > 1 ? <> · <span className="font-medium text-danger">{t('adminReports.openOnPerson', { count: r.openOnSubject })}</span></> : null}
                  </span>
                  <span className="text-ink-3">{m ? localized(m.name, locale) : ''} · <span className="tabular-nums">{format.dateTime(r.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span></span>
                </Link>
              </li>
            );
          }))}
        </ul>
      )}
    </Container>
  );
}
