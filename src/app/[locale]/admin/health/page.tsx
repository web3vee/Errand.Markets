import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { localized } from '@/lib/localized-text';
import { formatMoney } from '@/lib/money';
import {
  AREA_LOW_FILL, AREA_MIN_POSTED, countDelta, minutesDelta, needsRunners, parsePeriod, PERIOD_DAYS, periodWindow, rate, rateDelta, splitMinutes, type Delta,
} from '@/modules/insights/domain/health';
import { marketHealth } from '@/modules/insights/service';
import { defaultDb, listMarkets, requireAdminAnyOf } from '@/server/context';
import { Select } from '@/ui/forms/fields';
import { FillChart } from '@/ui/insights/fill-chart';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminHealth.title') };
}

type T = Awaited<ReturnType<typeof getTranslations>>;
type F = Awaited<ReturnType<typeof getFormatter>>;

function Tile({ label, value, note, delta, testId }: { label: string; value: string; note?: string; delta?: string; testId?: string }) {
  return (
    <div className="flex flex-col gap-1 bg-surface p-4" data-testid={testId}>
      <dt className="text-small text-ink-2">{label}</dt>
      <dd className="text-h2 text-ink">{value}</dd>
      {note && <dd className="text-small text-ink-2">{note}</dd>}
      {delta && <dd className="text-micro text-ink-3">{delta}</dd>}
    </div>
  );
}

function Section({ title, lead, cols = 4, children }: { title: string; lead?: string; cols?: 3 | 4; children: React.ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-h3 text-ink">{title}</h2>
      {lead && <p className="mt-1 text-small text-ink-2">{lead}</p>}
      <dl className={`mt-4 grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-line bg-line ${cols === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2 lg:grid-cols-4'}`}>{children}</dl>
    </section>
  );
}

/**
 * Marketplace health (docs/architecture/16): is each market working? Matching, what happens after
 * payment, Runner supply per area, and the money moving through. Ops and finance, per market.
 */
export default async function Health({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ market?: string; days?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdminAnyOf(['ops', 'finance']);
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const markets = (await listMarkets()).filter((m) => scope === 'all' || scope.includes(m.id));
  const m = markets.find((x) => x.slug === sp.market) ?? markets[0];
  const days = parsePeriod(sp.days);
  if (!m) return <Container className="max-w-[64rem] py-10"><h1 className="text-h1">{t('adminHealth.title')}</h1><p className="mt-6 text-body text-ink-2">{t('adminHealth.noMarkets')}</p></Container>;

  const window = periodWindow(new Date(), days, m.timezone);
  const h = await marketHealth(defaultDb(), { marketId: m.id, timezone: m.timezone, scope, window });
  const c = h.current;
  const p = h.previous;

  const pct = (v: number | null) => (v === null ? '—' : format.number(v, { style: 'percent', maximumFractionDigits: 0 }));
  const n = (v: number) => format.number(v);
  const money = (v: bigint) => formatMoney(v, m.currency, locale, { trimZeroFraction: true });
  const dur = (min: number | null) => {
    if (min === null) return '—';
    const { h: hh, m: mm } = splitMinutes(min);
    return hh ? t('adminHealth.hoursMinutes', { h: hh, m: mm }) : t('adminHealth.minutes', { m: mm });
  };
  // Tiles say nothing when there is nothing to compare with; the hero says it once.
  const vs = (d: Delta) => (d.kind === 'none' ? undefined : deltaText(t, format, d, days));

  const fill = rate(c.filled, c.posted);
  const fillPrev = rate(p.filled, p.posted);

  return (
    <Container className="max-w-[64rem] py-10">
      <h1 className="text-h1">{t('adminHealth.title')}</h1>
      <p className="mt-2 text-body text-ink-2">{t('adminHealth.lead')}</p>

      <form className="mt-6 flex flex-wrap items-end gap-3" method="get" data-testid="health-filters">
        <label className="flex flex-col gap-1.5 text-small font-medium">{t('adminHealth.period')}
          <Select name="days" defaultValue={String(days)} className="w-44">
            {PERIOD_DAYS.map((d) => <option key={d} value={d}>{t('adminHealth.lastDays', { days: d })}</option>)}
          </Select>
        </label>
        {markets.length > 1 && (
          <label className="flex flex-col gap-1.5 text-small font-medium">{t('admin.filters.market')}
            <Select name="market" defaultValue={m.slug} className="w-56">
              {markets.map((x) => <option key={x.slug} value={x.slug}>{localized(x.name, locale)}</option>)}
            </Select>
          </label>
        )}
        <Button type="submit" variant="secondary">{t('admin.filters.apply')}</Button>
      </form>

      <section className="mt-10 border-b border-line pb-8" data-testid="health-hero">
        <p className="text-small font-medium text-ink-2">{t('adminHealth.fillRate')} · {localized(m.name, locale)}</p>
        <p className="mt-1 text-display tabular-nums text-ink">{pct(fill)}</p>
        <p className="mt-2 max-w-[40rem] text-body text-ink-2">{t('adminHealth.fillRateLead', { filled: c.filled, posted: c.posted, days })}</p>
        <p className="mt-1 text-small text-ink-3">{deltaText(t, format, rateDelta(fill, fillPrev), days)}</p>
      </section>

      <Section title={t('adminHealth.matching')} lead={t('adminHealth.matchingLead')}>
        <Tile testId="tile-posted" label={t('adminHealth.posted')} value={n(c.posted)} delta={vs(countDelta(c.posted, p.posted))} />
        <Tile testId="tile-accept" label={t('adminHealth.timeToAccept')} value={dur(c.medianAcceptMin)} note={c.p90AcceptMin === null ? undefined : t('adminHealth.p90', { time: dur(c.p90AcceptMin) })} delta={vs(minutesDelta(c.medianAcceptMin, p.medianAcceptMin))} />
        <Tile testId="tile-expired" label={t('adminHealth.expiredUnfilled')} value={n(c.expiredUnfilled)} note={t('adminHealth.ofPosted', { share: pct(rate(c.expiredUnfilled, c.posted)) })} delta={vs(countDelta(c.expiredUnfilled, p.expiredUnfilled))} />
        <Tile testId="tile-runners" label={t('adminHealth.activeRunners')} value={n(c.activeRunners)} note={t('adminHealth.verifiedRunners', { count: h.verifiedRunners })} delta={vs(countDelta(c.activeRunners, p.activeRunners))} />
      </Section>

      <section className="mt-8 rounded-lg border border-line bg-surface p-4 sm:p-6">
        <FillChart
          data={h.daily}
          locale={locale}
          labels={{
            title: t('adminHealth.chartTitle'), posted: t('adminHealth.series.posted'), filled: t('adminHealth.series.filled'),
            fillRate: t('adminHealth.fillRate'), day: t('adminHealth.day'), showTable: t('adminHealth.showTable'), empty: t('adminHealth.chartEmpty'),
          }}
        />
      </section>

      <Section title={t('adminHealth.guidance')} lead={t('adminHealth.guidanceLead', { guided: h.guidance.guided, posted: c.posted })}>
        <Tile testId="tile-guide-in" label={t('adminHealth.fillInRange')} value={pct(rate(h.guidance.inRangeFilled, h.guidance.inRange))} note={t('adminHealth.countOf', { count: h.guidance.inRangeFilled, total: h.guidance.inRange })} />
        <Tile testId="tile-guide-below" label={t('adminHealth.fillBelow')} value={pct(rate(h.guidance.belowFilled, h.guidance.below))} note={t('adminHealth.countOf', { count: h.guidance.belowFilled, total: h.guidance.below })} />
        <Tile testId="tile-nudged" label={t('adminHealth.nudged')} value={n(h.guidance.nudged)} note={t('adminHealth.raisedAfterNudge', { share: pct(rate(h.guidance.raisedAfterNudge, h.guidance.nudged)) })} />
        <Tile testId="tile-nudge-filled" label={t('adminHealth.filledAfterNudge')} value={pct(rate(h.guidance.filledAfterNudge, h.guidance.nudged))} note={t('adminHealth.countOf', { count: h.guidance.filledAfterNudge, total: h.guidance.nudged })} />
      </Section>

      <Section title={t('adminHealth.afterPayment')} lead={t('adminHealth.afterPaymentLead')}>
        <Tile testId="tile-paid" label={t('adminHealth.paid')} value={n(c.paid)} delta={vs(countDelta(c.paid, p.paid))} />
        <Tile testId="tile-completed" label={t('adminHealth.completed')} value={pct(rate(c.completed, c.paid))} note={t('adminHealth.countOf', { count: c.completed, total: c.paid })} delta={vs(rateDelta(rate(c.completed, c.paid), rate(p.completed, p.paid)))} />
        <Tile testId="tile-cancelled" label={t('adminHealth.paidThenCancelled')} value={pct(rate(c.paidThenCancelled, c.paid))} note={t('adminHealth.countOf', { count: c.paidThenCancelled, total: c.paid })} delta={vs(rateDelta(rate(c.paidThenCancelled, c.paid), rate(p.paidThenCancelled, p.paid)))} />
        <Tile testId="tile-disputes" label={t('adminHealth.disputeRate')} value={pct(rate(c.disputed, c.paid))} note={t('adminHealth.countOf', { count: c.disputed, total: c.paid })} delta={vs(rateDelta(rate(c.disputed, c.paid), rate(p.disputed, p.paid)))} />
      </Section>

      <Section title={t('adminHealth.people')} cols={3}>
        <Tile testId="tile-customers" label={t('adminHealth.customers')} value={n(c.customers)} note={t('adminHealth.returning', { share: pct(rate(c.returningCustomers, c.customers)) })} delta={vs(countDelta(c.customers, p.customers))} />
        <Tile testId="tile-rehired" label={t('adminHealth.rehired')} value={pct(rate(c.rehiredAccepts, c.accepts))} note={t('adminHealth.countOf', { count: c.rehiredAccepts, total: c.accepts })} delta={vs(rateDelta(rate(c.rehiredAccepts, c.accepts), rate(p.rehiredAccepts, p.accepts)))} />
        <Tile testId="tile-new-runners" label={t('adminHealth.newRunners')} value={n(c.newRunners)} delta={vs(countDelta(c.newRunners, p.newRunners))} />
        <Tile testId="tile-withdrawals" label={t('adminHealth.runnerWithdrawals')} value={n(c.runnerWithdrawals)} delta={vs(countDelta(c.runnerWithdrawals, p.runnerWithdrawals))} />
        <Tile testId="tile-safety" label={t('adminHealth.safetyAlerts')} value={n(c.safetyAlerts)} delta={vs(countDelta(c.safetyAlerts, p.safetyAlerts))} />
        <Tile testId="tile-tips" label={t('adminHealth.tips')} value={n(c.tips)} note={t('adminHealth.tipsTotal', { amount: money(c.tipsMinor) })} delta={vs(countDelta(c.tips, p.tips))} />
      </Section>

      <Section title={t('adminHealth.money', { currency: m.currency.code })} lead={t('adminHealth.moneyLead')} cols={3}>
        <Tile testId="tile-paid-in" label={t('adminHealth.paidIn')} value={money(c.paidIn)} delta={vs(countDelta(Number(c.paidIn), Number(p.paidIn)))} />
        <Tile testId="tile-refunded" label={t('adminHealth.refunded')} value={money(c.refunded)} delta={vs(countDelta(Number(c.refunded), Number(p.refunded)))} />
        <Tile testId="tile-paid-out" label={t('adminHealth.paidOut')} value={money(c.paidOut)} delta={vs(countDelta(Number(c.paidOut), Number(p.paidOut)))} />
      </Section>

      <section className="mt-10" data-testid="health-areas">
        <h2 className="text-h3 text-ink">{t('adminHealth.areas')}</h2>
        <p className="mt-1 text-small text-ink-2">{t('adminHealth.areasLead', { share: pct(AREA_LOW_FILL), min: AREA_MIN_POSTED })}</p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-left text-small">
            <thead className="text-ink-3">
              <tr className="border-b border-line">
                <th scope="col" className="py-2 pr-3 font-medium">{t('adminHealth.area')}</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">{t('adminHealth.series.posted')}</th>
                <th scope="col" className="w-48 py-2 pr-3 font-medium">{t('adminHealth.fillRate')}</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">{t('adminHealth.timeToAccept')}</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">{t('adminHealth.expiredShort')}</th>
                <th scope="col" className="py-2 text-right font-medium">{t('adminHealth.runnersServing')}</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-ink">
              {h.areas.map((a) => {
                const r = rate(a.filled, a.posted);
                const short = needsRunners(a.posted, a.filled);
                return (
                  <tr key={a.areaId} className="border-b border-line" data-testid="area-row">
                    <th scope="row" className="py-2.5 pr-3 font-normal">
                      <span className="flex flex-wrap items-center gap-2">{localized(a.name, locale)}{short && <Badge tone="outline">{t('adminHealth.needsRunners')}</Badge>}</span>
                    </th>
                    <td className="py-2.5 pr-3 text-right">{n(a.posted)}</td>
                    <td className="py-2.5 pr-3">
                      <span className="flex items-center gap-2">
                        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-sunken" aria-hidden="true">
                          {r !== null && <span className="block h-full rounded-full" style={{ width: `${Math.round(r * 100)}%`, background: 'var(--chart-emphasis)' }} />}
                        </span>
                        <span className="w-10 text-right">{pct(r)}</span>
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-right">{dur(a.medianAcceptMin)}</td>
                    <td className="py-2.5 pr-3 text-right">{n(a.expiredUnfilled)}</td>
                    <td className="py-2.5 text-right">{n(a.runners)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <p className="mt-8 text-small text-ink-3">{t('adminHealth.footnote', { timezone: m.timezone })}</p>
    </Container>
  );
}

function deltaText(t: T, format: F, d: Delta, days: number): string {
  if (d.kind === 'none') return t('adminHealth.delta.none', { days });
  if (d.value === 0) return t('adminHealth.delta.same', { days });
  const sign = (v: number) => format.number(v, { signDisplay: 'exceptZero', maximumFractionDigits: 1 });
  if (d.kind === 'pct') return t('adminHealth.delta.change', { change: format.number(d.value, { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 }), days });
  if (d.kind === 'pts') return t('adminHealth.delta.points', { change: sign(d.value), days });
  return t('adminHealth.delta.minutes', { change: sign(d.value), days });
}
