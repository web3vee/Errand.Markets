import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { ALERT_KINDS, KINDS, SNOOZE_HOURS, type AlertKind } from '@/modules/alerts/domain/alerts';
import { alertSettings, canSeeKind, listAlerts, mySubscriptions, type AlertView, type StaffScopes } from '@/modules/alerts/service';
import { adminScope } from '@/modules/identity/domain/policy';
import { defaultDb, listMarkets, requireAdminAnyOf } from '@/server/context';
import { Checkbox, Input, Notice, Select } from '@/ui/forms/fields';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { acknowledgeAction, saveSettingsAction, saveSubscriptionsAction, snoozeAction } from './actions';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminAlerts.title') };
}

const PERMS = ['ops', 'support', 'finance', 'config'] as const;

/**
 * Staff alerts (docs/architecture/32): problems staff should act on, opened and cleared by the sweep.
 * Each admin sees the kinds their permissions cover, sets how they hear about them, and (for those
 * kinds) the market's thresholds.
 */
export default async function StaffAlerts({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ market?: string; ok?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { account } = await requireAdminAnyOf([...PERMS]);
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const scopes = Object.fromEntries(PERMS.map((p) => [p, adminScope(account.roles, account.adminGrants, p)])) as StaffScopes;
  const db = defaultDb();
  const markets = (await listMarkets()).filter((m) => KINDS.some((k) => canSeeKind(scopes, k, m.id)));
  const m = markets.find((x) => x.slug === sp.market) ?? markets[0];
  const { open, recent } = await listAlerts(db, scopes);
  const myKinds = KINDS.filter((k) => markets.some((mk) => canSeeKind(scopes, k, mk.id)));
  const subs = await mySubscriptions(db, account.id);
  const settings = m ? await alertSettings(db, m.id) : null;
  const marketSlug = m?.slug ?? '';
  const when = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short' });
  const ago = (d: Date) => format.relativeTime(d, new Date());
  const ok = sp.ok;

  const row = (a: AlertView) => (
    <li key={a.id} className="flex flex-col gap-3 border-t border-line py-4" data-testid={`alert-${a.kind}`}>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-ink">{t(`adminAlerts.kinds.${a.kind}`)}</span>
          <Badge tone="outline">{a.marketCode}</Badge>
          {a.status === 'open' && ALERT_KINDS[a.kind].urgent ? <Badge tone="accent">{t('adminAlerts.urgent')}</Badge> : null}
        </p>
        <p className="text-small text-ink-2">
          {t('adminAlerts.count', { count: a.count })}
          {a.oldestAt ? ` · ${t('adminAlerts.oldest', { ago: ago(a.oldestAt) })}` : ''}
        </p>
        <p className="text-small text-ink-3">
          {a.status === 'open' ? t('adminAlerts.openedAt', { when: when(a.openedAt) }) : t('adminAlerts.resolvedAt', { when: when(a.resolvedAt!) })}
          {a.acknowledgedAt ? ` · ${t('adminAlerts.ackBy', { name: a.acknowledgedBy || t('adminAlerts.someone') })}` : ''}
          {a.status === 'open' && a.snoozedUntil && a.snoozedUntil > new Date() ? ` · ${t('adminAlerts.snoozedUntil', { when: when(a.snoozedUntil) })}` : ''}
        </p>
      </div>
      {a.status === 'open' ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild><Link href={`/${locale}${ALERT_KINDS[a.kind].path}`}>{t('adminAlerts.openPage')}</Link></Button>
          {!a.acknowledgedAt ? (
            <form action={acknowledgeAction.bind(null, locale, marketSlug, a.id)}>
              <Button type="submit" variant="secondary">{t('adminAlerts.ack')}</Button>
            </form>
          ) : null}
          <form action={snoozeAction.bind(null, locale, marketSlug, a.id)} className="flex items-center gap-2">
            <label htmlFor={`snooze-${a.id}`} className="sr-only">{t('adminAlerts.snoozeFor')}</label>
            <Select id={`snooze-${a.id}`} name="hours" defaultValue="4" className="w-auto">
              {SNOOZE_HOURS.map((h) => <option key={h} value={h}>{t('adminAlerts.hours', { count: h })}</option>)}
            </Select>
            <Button type="submit" variant="ghost">{t('adminAlerts.snooze')}</Button>
          </form>
        </div>
      ) : null}
    </li>
  );

  return (
    <Container className="max-w-[56rem] py-10">
      <h1 className="text-h1">{t('adminAlerts.title')}</h1>
      <p className="mt-3 max-w-[44rem] text-body text-ink-2">{t('adminAlerts.lead')}</p>
      {ok && !ok.startsWith('error_') ? <div className="mt-4"><Notice tone="success">{t(`adminAlerts.ok.${ok}` as never)}</Notice></div> : null}
      {ok?.startsWith('error_') ? <div className="mt-4"><Notice tone="danger">{t(`adminAlerts.errors.${ok.slice(6)}` as never)}</Notice></div> : null}

      <section className="mt-10" aria-labelledby="open-h">
        <h2 id="open-h" className="text-h3 text-ink">{t('adminAlerts.open')}</h2>
        {open.length ? <ul className="mt-2 border-b border-line" data-testid="open-alerts-list">{open.map(row)}</ul>
          : <p className="mt-3 text-body text-ink-2" data-testid="no-open-alerts">{t('adminAlerts.openEmpty')}</p>}
      </section>

      <section className="mt-10" aria-labelledby="recent-h">
        <h2 id="recent-h" className="text-h3 text-ink">{t('adminAlerts.recent')}</h2>
        {recent.length ? <ul className="mt-2 border-b border-line" data-testid="recent-alerts-list">{recent.map(row)}</ul>
          : <p className="mt-3 text-body text-ink-2">{t('adminAlerts.recentEmpty')}</p>}
      </section>

      {myKinds.length ? (
        <section className="mt-12" aria-labelledby="subs-h">
          <h2 id="subs-h" className="text-h3 text-ink">{t('adminAlerts.subs')}</h2>
          <p className="mt-1 text-small text-ink-2">{t('adminAlerts.subsLead')}</p>
          <form action={saveSubscriptionsAction.bind(null, locale, marketSlug)} className="mt-4 flex flex-col gap-4" data-testid="alert-subscriptions">
            <input type="hidden" name="kinds" value={myKinds.join(',')} />
            {myKinds.map((k) => (
              <fieldset key={k} className="flex flex-col gap-2 border-t border-line pt-3">
                <legend className="text-small font-medium text-ink">{t(`adminAlerts.kinds.${k}`)}</legend>
                <div className="flex flex-wrap gap-2">
                  <Checkbox name={`${k}:push`} defaultChecked={subs[k].push} label={t('adminAlerts.push')} aria-label={t('adminAlerts.channelFor', { channel: t('adminAlerts.push'), kind: t(`adminAlerts.kinds.${k}`) })} />
                  <Checkbox name={`${k}:sms`} defaultChecked={subs[k].sms} label={t('adminAlerts.sms')} aria-label={t('adminAlerts.channelFor', { channel: t('adminAlerts.sms'), kind: t(`adminAlerts.kinds.${k}`) })} />
                  <Checkbox name={`${k}:email`} defaultChecked={subs[k].email} label={t('adminAlerts.email')} aria-label={t('adminAlerts.channelFor', { channel: t('adminAlerts.email'), kind: t(`adminAlerts.kinds.${k}`) })} />
                </div>
              </fieldset>
            ))}
            <div><Button type="submit">{t('adminAlerts.saveSubs')}</Button></div>
          </form>
        </section>
      ) : null}

      {m && settings ? (
        <section className="mt-12" aria-labelledby="settings-h">
          <h2 id="settings-h" className="text-h3 text-ink">{t('adminAlerts.settings', { market: m.code })}</h2>
          <p className="mt-1 text-small text-ink-2">{t('adminAlerts.settingsLead')}</p>
          {markets.length > 1 ? (
            <form method="get" className="mt-4 flex items-end gap-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="alerts-market" className="text-small font-medium text-ink">{t('adminAlerts.market')}</label>
                <Select id="alerts-market" name="market" defaultValue={m.slug} className="w-auto">
                  {markets.map((x) => <option key={x.id} value={x.slug}>{x.code}</option>)}
                </Select>
              </div>
              <Button type="submit" variant="secondary">{t('adminAlerts.show')}</Button>
            </form>
          ) : null}
          <ul className="mt-4 border-b border-line" data-testid="alert-settings">
            {KINDS.filter((k) => canSeeKind(scopes, k, m.id)).map((k: AlertKind) => {
              const s = settings[k];
              const spec = ALERT_KINDS[k];
              return (
                <li key={k} className="border-t border-line py-4">
                  <form action={saveSettingsAction.bind(null, locale, m.slug, m.id, k)} className="flex flex-col gap-3" data-testid={`settings-${k}`}>
                    <div>
                      <p className="font-medium text-ink">{t(`adminAlerts.kinds.${k}`)}</p>
                      <p className="text-small text-ink-2">{t(`adminAlerts.help.${k}`)}</p>
                    </div>
                    <div className="flex flex-wrap items-end gap-3">
                      <Checkbox name="enabled" defaultChecked={s.enabled} label={t('adminAlerts.enabled')} />
                      {spec.minutesMatter ? (
                        <div className="flex flex-col gap-1.5">
                          <label htmlFor={`${k}-minutes`} className="text-small font-medium text-ink">{t('adminAlerts.minutes')}</label>
                          <Input id={`${k}-minutes`} name="minutes" type="number" min={0} max={43200} defaultValue={s.minutes} className="w-32" inputMode="numeric" />
                        </div>
                      ) : null}
                      <div className="flex flex-col gap-1.5">
                        <label htmlFor={`${k}-count`} className="text-small font-medium text-ink">{t('adminAlerts.minCount')}</label>
                        <Input id={`${k}-count`} name="minCount" type="number" min={1} max={1000} defaultValue={s.minCount} className="w-32" inputMode="numeric" />
                      </div>
                      <Button type="submit" variant="secondary" aria-label={t('adminAlerts.saveFor', { kind: t(`adminAlerts.kinds.${k}`) })}>{t('adminAlerts.save')}</Button>
                    </div>
                  </form>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </Container>
  );
}
