import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { localized } from '@/lib/localized-text';
import { listAlerts, type AlertFilter } from '@/modules/safety/service';
import { participantNames } from '@/modules/messaging/service';
import { defaultDb, getMarketById, requireAdminAnyOf } from '@/server/context';
import { Select } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminSafety.title') };
}

const FILTERS = ['active', 'resolved', 'all'] as const;

/** Safety alerts (docs/architecture/15): "Get help" presses and missed check-ins. Ops and support. */
export default async function SafetyQueue({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ status?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { session, scope } = await requireAdminAnyOf(['ops', 'support']);
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const status: AlertFilter = FILTERS.includes(sp.status as never) ? (sp.status as AlertFilter) : 'active';
  const rows = await listAlerts(defaultDb(), session.claims, { status, marketIds: scope }); // RLS: admin's markets only
  const names = await participantNames(defaultDb(), rows.flatMap((r) => (r.a.raisedBy ? [r.a.raisedBy] : [])));
  return (
    <Container className="max-w-[48rem] py-10">
      <h1 className="text-h1">{t('adminSafety.title')}</h1>
      <p className="mt-2 text-body text-ink-2">{t('adminSafety.lead')}</p>
      <form className="mt-6 flex flex-wrap items-end gap-3" method="get">
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminSafety.status')}
          <Select name="status" defaultValue={status} className="w-48">
            {FILTERS.map((s) => <option key={s} value={s}>{t(`adminSafety.filters.${s}`)}</option>)}
          </Select>
        </label>
        <Button type="submit" variant="secondary">{t('admin.filters.apply')}</Button>
      </form>
      {rows.length === 0 ? <p className="mt-10 text-body text-ink-2">{t('adminSafety.empty')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="safety-alerts">
          {await Promise.all(rows.map(async ({ a, title }) => {
            const m = await getMarketById(a.marketId);
            const who = a.raisedBy ? t('adminSafety.raisedBy', { role: t(`adminSafety.roles.${a.raisedRole ?? 'customer'}`), name: names.get(a.raisedBy) ?? '' }) : t('adminSafety.system');
            return (
              <li key={a.id} className="border-b border-line">
                <Link href={`/${locale}/admin/safety/${a.id}`} className="flex flex-col gap-1 py-4 text-small hover:bg-sunken">
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0 font-medium text-ink">{t(`adminSafety.kinds.${a.kind}`)} · {title}</span>
                    <Badge tone={a.status === 'open' ? 'accent' : 'neutral'}>{t(`adminSafety.statuses.${a.status}`)}</Badge>
                  </span>
                  <span className="text-ink-2">{who}</span>
                  <span className="text-ink-3">{m ? localized(m.name, locale) : ''} · <span className="tabular-nums">{format.dateTime(a.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span></span>
                </Link>
              </li>
            );
          }))}
        </ul>
      )}
    </Container>
  );
}
