import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { WATCH_RULES } from '@/modules/reputation/domain/reputation';
import { watchlist } from '@/modules/reputation/service';
import { marketSource } from '@/modules/markets/source';
import { defaultDb, requireAdmin } from '@/server/context';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('watchlist.title') };
}

/** Ops: Runners whose recent ratings or back-outs need a look (docs/architecture/26). Nothing is automatic. */
export default async function Watchlist({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('ops');
  const t = await getTranslations();
  const format = await getFormatter();
  const [rows, markets] = await Promise.all([watchlist(defaultDb(), scope), marketSource().list()]);
  const byId = new Map(markets.map((m) => [m.id, m]));
  const one = (n: number | null) => (n === null ? '—' : format.number(n, { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  return (
    <Container className="max-w-[52rem] py-10">
      <h1 className="text-h1">{t('watchlist.title')}</h1>
      <p className="mt-2 text-ink-2">{t('watchlist.intro', { avg: format.number(WATCH_RULES.recentAvgBelow), min: WATCH_RULES.recentMin, ones: WATCH_RULES.oneStars30d, withdrawals: WATCH_RULES.withdrawals30d })}</p>
      {rows.length === 0 ? <p className="mt-8 text-ink-2">{t('watchlist.none')}</p> : (
        <ul className="mt-8 border-t border-line" data-testid="watchlist">
          {rows.map((r) => {
            const m = byId.get(r.marketId);
            return (
              <li key={r.id} className="flex flex-col gap-2 border-b border-line py-4 text-small" data-testid="watch-row">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/${locale}/admin/runners/${r.id}`} className="font-medium text-body underline">{r.name || t('watchlist.unnamed')}</Link>
                  <span className="text-ink-3">{m ? localized(m.name, locale) : ''}</span>
                </span>
                <span className="flex flex-wrap gap-1.5">{r.reasons.map((x) => <Badge key={x} tone="accent">{t(`watchlist.reasons.${x}`)}</Badge>)}</span>
                <span className="text-ink-2 tabular-nums">
                  {t('watchlist.line', { recent: one(r.stats.recentAvg), recentCount: r.stats.recentCount, all: one(r.stats.ratingAvg), count: r.stats.ratingCount,
                    ones: r.stats.oneStars30d, withdrawals: r.stats.withdrawals30d, completed: r.stats.completed, strikes: r.strikes })}
                </span>
                {m?.slug ? <Link href={`/${locale}/${m.slug}/runners/${r.id}`} className="text-ink-2 underline">{t('watchlist.profile')}</Link> : null}
              </li>
            );
          })}
        </ul>
      )}
    </Container>
  );
}
