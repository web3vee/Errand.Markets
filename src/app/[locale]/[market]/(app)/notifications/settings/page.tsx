import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getPreferences, mutedErrands } from '@/modules/notifications/service';
import { EMAIL_CATEGORIES, LOCKED, SUMMARY_CATEGORIES, type Category } from '@/modules/notifications/domain/preferences';
import { defaultDb, requireAccount } from '@/server/context';
import { Checkbox, Field, Input, Notice, Radio } from '@/ui/forms/fields';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';
import { savePreferencesAction, unmuteFromSettingsAction } from './actions';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('notifySettings.title') };
}

/** What can be switched, and on which channels (SMS only where some of the category goes by SMS). */
const SWITCHABLE: { c: Category; sms: boolean }[] = [
  { c: 'errands', sms: true }, { c: 'messages', sms: false }, { c: 'scheduled', sms: false }, { c: 'team', sms: false },
];

/** Notification settings (docs/architecture/21). */
export default async function NotificationSettings({ params, searchParams }: {
  params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ ok?: string; err?: string }>;
}) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, session, market } = await requireAccount(locale, slug, `/${locale}/${slug}/notifications/settings`);
  const t = await getTranslations('notifySettings');
  const [p, muted] = await Promise.all([getPreferences(defaultDb(), session.claims), mutedErrands(defaultDb(), session.claims)]);
  const emailOn = p.emailOn ?? [];
  const summaryOn = p.summaryOn ?? [];
  const sp = await searchParams;
  const isRunner = !!account.runner;
  const shown = SWITCHABLE.map((s) => s.c);
  const tz = new Intl.DateTimeFormat('en', { timeZone: market.timezone, timeZoneName: 'short' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value ?? '';
  return (
    <Container className="max-w-[40rem] py-12">
      <Link href={`/${locale}/${slug}/notifications`} className="inline-flex min-h-11 items-center text-small underline">{t('back')}</Link>
      <h1 className="mt-2 text-h1">{t('title')}</h1>
      <p className="mt-2 text-body text-ink-2">{t('lead')}</p>
      <div className="mt-4">
        {sp.ok ? <Notice tone="success">{t('saved')}</Notice> : null}
        {sp.err ? <Notice tone="danger">{t.has(`errors.${sp.err}`) ? t(`errors.${sp.err}` as never) : t('errors.generic')}</Notice> : null}
      </div>
      <form action={savePreferencesAction.bind(null, locale, slug)} className="mt-6 flex flex-col gap-8" data-testid="notify-settings">
        <input type="hidden" name="shown" value={shown.join(',')} />
        <section aria-labelledby="cat-h">
          <h2 id="cat-h" className="text-h3">{t('whatTitle')}</h2>
          <ul className="mt-3 divide-y divide-line border-y border-line">
            {SWITCHABLE.map(({ c, sms }) => (
              <li key={c} className="py-4" data-testid={`cat-${c}`}>
                <p className="font-medium">{t(`cat.${c}.title`)}</p>
                <p className="text-small text-ink-3">{t(`cat.${c}.body`)}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <input type="hidden" name={`push_${c}_shown`} value="1" />
                  <Checkbox name={`push_${c}`} defaultChecked={!p.pushOff.includes(c)} label={t('push')} />
                  {sms ? (<><input type="hidden" name={`sms_${c}_shown`} value="1" /><Checkbox name={`sms_${c}`} defaultChecked={!p.smsOff.includes(c)} label={t('sms')} /></>) : null}
                  {account.email && EMAIL_CATEGORIES.includes(c) ? <Checkbox name={`email_${c}`} defaultChecked={emailOn.includes(c)} label={t('email')} /> : null}
                </div>
                {SUMMARY_CATEGORIES.includes(c) ? (
                  <Checkbox name={`summary_${c}`} defaultChecked={summaryOn.includes(c)} label={t('summaryOn')} className="mt-2" />
                ) : null}
              </li>
            ))}
            <li className="py-4" data-testid="cat-locked">
              <p className="font-medium">{t('lockedTitle')}</p>
              <p className="text-small text-ink-3">{t('lockedBody', { list: LOCKED.map((c) => t(`cat.${c}.title`)).join(', ') })}</p>
            </li>
          </ul>
          <p className="mt-2 text-small text-ink-3">{t('inApp')}</p>
          <p className="mt-1 text-small text-ink-3">{t('summaryHint')}</p>
        </section>

        <section aria-labelledby="email-h" data-testid="email-settings">
          <h2 id="email-h" className="text-h3">{t('emailTitle')}</h2>
          {account.email ? (
            <>
              <p className="mt-1 text-small text-ink-3">{t('emailHint', { email: account.email })}</p>
              <input type="hidden" name="email_shown" value="1" />
              <Checkbox name="email_money" defaultChecked={!(p.emailOff ?? []).includes('money')} label={t('emailMoney')} className="mt-3" />
              <p className="mt-2 text-small text-ink-3">{t('emailOthers')}</p>
            </>
          ) : <p className="mt-1 text-small text-ink-3">{t('emailNone')}</p>}
        </section>

        {isRunner ? (
          <fieldset aria-describedby="jobs-hint">
            <legend className="text-h3">{t('jobsTitle')}</legend>
            <p id="jobs-hint" className="mt-1 text-small text-ink-3">{t('jobsHint')}</p>
            <div className="mt-3 flex flex-col gap-2">
              {(['instant', 'digest', 'off'] as const).map((m) => <Radio key={m} name="jobsMode" value={m} defaultChecked={p.jobsMode === m} label={t(`jobs.${m}`)} />)}
            </div>
          </fieldset>
        ) : <input type="hidden" name="jobsMode" value={p.jobsMode} />}

        <section aria-labelledby="quiet-h">
          <h2 id="quiet-h" className="text-h3">{t('quietTitle')}</h2>
          <p className="mt-1 text-small text-ink-3">{t('quietHint')}</p>
          <Checkbox name="quiet" defaultChecked={!!p.quietStart} label={t('quietOn')} className="mt-3" />
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field id="quiet-start" label={t('quietFrom', { tz })}><Input id="quiet-start" name="quietStart" type="time" defaultValue={p.quietStart ?? '22:00'} /></Field>
            <Field id="quiet-end" label={t('quietTo', { tz })}><Input id="quiet-end" name="quietEnd" type="time" defaultValue={p.quietEnd ?? '07:00'} /></Field>
          </div>
        </section>

        <div><Button type="submit">{t('save')}</Button></div>
      </form>

      <section aria-labelledby="muted-h" className="mt-12" data-testid="muted-errands">
        <h2 id="muted-h" className="text-h3">{t('mutedTitle')}</h2>
        <p className="mt-1 text-small text-ink-3">{t('mutedHint')}</p>
        {muted.length ? (
          <ul className="mt-3 divide-y divide-line border-y border-line">
            {muted.map((m) => (
              <li key={m.errandId} className="flex items-center justify-between gap-3 py-3">
                <Link href={`/${locale}/${slug}/errands/${m.errandId}`} className="min-w-0 truncate underline">{m.title}</Link>
                <form action={unmuteFromSettingsAction.bind(null, locale, slug, m.errandId)}>
                  <Button type="submit" variant="secondary">{t('unmute')}</Button>
                </form>
              </li>
            ))}
          </ul>
        ) : <p className="mt-3 text-small text-ink-3">{t('mutedNone')}</p>}
      </section>
    </Container>
  );
}
