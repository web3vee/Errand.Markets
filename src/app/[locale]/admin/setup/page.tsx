import { Fragment } from 'react';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { worst, type CheckResult, type CheckStatus } from '@/providers/checks';
import { listMarkets, requireAdmin } from '@/server/context';
import { providerReport } from '@/server/provider-check';
import { Badge } from '@/ui/primitives/badge';
import { Button } from '@/ui/primitives/button';
import { Container } from '@/ui/primitives/container';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminSetup.title') };
}

type T = Awaited<ReturnType<typeof getTranslations>>;

const STATUS_CLASS: Record<CheckStatus, string> = { ok: 'text-ink-2', info: 'text-ink-2', warn: 'text-ink', fail: 'text-danger font-medium' };
const STATUS_MARK: Record<CheckStatus, string> = { ok: '✓', info: 'i', warn: '!', fail: '✕' };

function Results({ t, results }: { t: T; results: CheckResult[] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {results.map((r, i) => (
        <li key={i} className={`flex gap-2 text-small ${STATUS_CLASS[r.status]}`} data-testid="check-result" data-status={r.status} data-code={r.code}>
          <span aria-hidden className="w-4 shrink-0 text-center">{STATUS_MARK[r.status]}</span>
          <span><span className="sr-only">{t(`adminSetup.status.${r.status}`)}: </span>
            {t.has(`adminSetup.results.${r.code}`) ? t(`adminSetup.results.${r.code}` as never, (r.params ?? {}) as never) : r.code}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Group({ t, title, results, testId }: { t: T; title: string; results: CheckResult[]; testId: string }) {
  const s = worst(results);
  return (
    <div className="flex flex-col gap-2 border-b border-line py-4" data-testid={testId}>
      <h3 className="flex items-center justify-between gap-3 text-body font-medium">
        {title}
        <Badge tone={s === 'fail' ? 'accent' : s === 'warn' ? 'outline' : 'neutral'}>{t(`adminSetup.status.${s}`)}</Badge>
      </h3>
      <Results t={t} results={results} />
    </div>
  );
}

/** Setup check (docs/architecture/24): runs only when asked (it calls each provider), for the markets the admin configures. */
export default async function Setup({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ run?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('config');
  const t = await getTranslations();
  const format = await getFormatter();
  const run = (await searchParams).run === '1';
  const codes = scope === 'all' ? null : (await listMarkets()).filter((m) => scope.includes(m.id)).map((m) => m.code);
  const report = run ? await providerReport(codes, { platform: scope === 'all' }) : null;

  return (
    <Container className="max-w-[48rem] py-10">
      <h1 className="text-h1">{t('adminSetup.title')}</h1>
      <p className="mt-2 text-ink-2">{t('adminSetup.intro')}</p>
      <form method="get" className="mt-6">
        <input type="hidden" name="run" value="1" />
        <Button type="submit">{t(report ? 'adminSetup.runAgain' : 'adminSetup.run')}</Button>
      </form>

      {!report ? <p className="mt-8 text-ink-2" data-testid="not-run">{t('adminSetup.notRun')}</p> : (
        <div className="mt-8" data-testid="report" data-overall={report.overall}>
          <p className="text-body font-medium" role="status">{t(`adminSetup.overall.${report.overall}`)}</p>
          <p className="mt-1 text-small text-ink-3">
            {t('adminSetup.ranAt', { at: format.dateTime(report.at, { dateStyle: 'medium', timeStyle: 'medium' }) })} · {t('adminSetup.deploy', { env: t(report.production ? 'adminSetup.deployProduction' : 'adminSetup.deployOther') })}
          </p>

          {report.platform.length ? (
            <section className="mt-8">
              <h2 className="text-h3">{t('adminSetup.platform')}</h2>
              {report.platform.map((g) => <Group key={g.key} t={t} title={t(`adminSetup.groups.${g.key}`)} results={g.results} testId={`group-${g.key}`} />)}
            </section>
          ) : <p className="mt-8 text-small text-ink-3">{t('adminSetup.platformHidden')}</p>}

          {report.markets.map((m) => (
            <section key={m.code} className="mt-10" data-testid={`market-${m.code}`}>
              <h2 className="text-h3">{t('adminSetup.market', { code: m.code })}</h2>
              {m.groups.map((g) => (
                <Group key={g.key} t={t} title={t(`adminSetup.groups.${g.key}`, { provider: g.provider })} results={g.results} testId={`group-${m.code}-${g.key}`} />
              ))}
              {m.webhooks.length ? (
                <div className="mt-4 text-small">
                  <h3 className="font-medium">{t('adminSetup.webhooks')}</h3>
                  <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                    {m.webhooks.map((w) => (
                      <Fragment key={w.kind}><dt className="text-ink-2">{t(`adminSetup.webhookKinds.${w.kind}`)}</dt><dd className="break-all font-mono">{w.url}</dd></Fragment>
                    ))}
                  </dl>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      )}
    </Container>
  );
}
