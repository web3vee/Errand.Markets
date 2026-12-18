import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { createDraftBatch, listBatches, payoutsNeedingAttention } from '@/modules/payments/payouts';
import { listChargebacks, listIssues, OversightError, resolveChargeback, resolveIssue } from '@/modules/payments/oversight';
import { marketSource } from '@/modules/markets/source';
import { payoutFor } from '@/providers/registry';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { Checkbox, Notice, Textarea } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminPayouts.title') };
}

async function createNow(locale: string, marketId: string) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  if (scope !== 'all' && !scope.includes(marketId)) redirect(`/${locale}/admin/payouts`);
  const m = await getMarketById(marketId);
  if (!m?.id) redirect(`/${locale}/admin/payouts`);
  const b = await createDraftBatch(defaultDb(), { id: m.id, currency: m.currency.code }, account.id);
  redirect(b ? `/${locale}/admin/payouts/${b.batchId}?created=1` : `/${locale}/admin/payouts?none=1`);
}

async function settleChargeback(locale: string, chargebackId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  let q = 'done=1';
  try {
    await resolveChargeback(defaultDb(), { adminId: account.id, scope, chargebackId, outcome: form.get('outcome') === 'lost' ? 'lost' : 'won',
      againstRunner: form.get('againstRunner') === 'on', note: String(form.get('note') ?? '') });
  } catch (e) {
    if (!(e instanceof OversightError)) throw e;
    q = `error=${encodeURIComponent(e.code)}`;
  }
  redirect(`/${locale}/admin/payouts?${q}#cb-h`);
}

async function markIssue(locale: string, issueId: string) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  await resolveIssue(defaultDb(), { adminId: account.id, scope, issueId }).catch(() => {});
  redirect(`/${locale}/admin/payouts#issues-h`);
}

export default async function Payouts({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ none?: string; done?: string; error?: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { scope } = await requireAdmin('finance');
  const t = await getTranslations();
  const format = await getFormatter();
  const db = defaultDb();
  const [batches, attention, markets, cbs, issues] = await Promise.all([listBatches(db, scope), payoutsNeedingAttention(db, scope), marketSource().list(), listChargebacks(db, scope), listIssues(db, scope)]);
  const batchMarkets = markets.filter((m) => m.id && (scope === 'all' || scope.includes(m.id)) && payoutFor(m).mode === 'batch_file');
  const byId = new Map(markets.map((m) => [m.id, m]));
  return (
    <Container className="max-w-[48rem] py-10">
      <h1 className="text-h1">{t('adminPayouts.title')}</h1>
      {(await searchParams).none ? <div className="mt-4"><Notice>{t('adminPayouts.nothingOwed')}</Notice></div> : null}
      {(await searchParams).done ? <div className="mt-4"><Notice tone="success">{t('adminPayouts.done')}</Notice></div> : null}
      {(await searchParams).error ? <div className="mt-4"><Notice tone="danger">{t.has(`adminPayouts.errors.${(await searchParams).error}`) ? t(`adminPayouts.errors.${(await searchParams).error}` as never) : t('common.error')}</Notice></div> : null}

      <section className="mt-8" aria-labelledby="b-h">
        <h2 id="b-h" className="text-h3">{t('adminPayouts.batches')}</h2>
        <div className="mt-3 flex flex-wrap gap-3">
          {batchMarkets.map((m) => (
            <form key={m.id} action={createNow.bind(null, locale, m.id!)}><SubmitButton variant="secondary">{t('adminPayouts.createNow')} · {localized(m.name, locale)}</SubmitButton></form>
          ))}
        </div>
        {batches.length === 0 ? <p className="mt-4 text-ink-2">{t('adminPayouts.noBatches')}</p> : (
          <ul className="mt-4 border-t border-line" data-testid="batches">
            {batches.map((b) => {
              const m = byId.get(b.marketId);
              return (
                <li key={b.id} className="border-b border-line">
                  <Link href={`/${locale}/admin/payouts/${b.id}`} className="flex flex-col gap-1 py-4 text-small hover:bg-sunken">
                    <span className="flex items-start justify-between gap-3">
                      <span className="font-medium tabular-nums">{m ? money(m, b.totalMinor) : b.totalMinor.toString()} · {t('adminPayouts.lines', { count: b.itemCount })}</span>
                      <Badge tone={b.status === 'draft' || b.status === 'approved' ? 'accent' : 'neutral'}>{t(`adminPayouts.statuses.${b.status}`)}</Badge>
                    </span>
                    <span className="text-ink-3">{m ? localized(m.name, locale) : ''} · <span className="tabular-nums">{format.dateTime(b.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone })}</span></span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mt-10" aria-labelledby="a-h">
        <h2 id="a-h" className="text-h3">{t('adminPayouts.attention')}</h2>
        {attention.length === 0 ? <p className="mt-2 text-ink-2">{t('adminPayouts.noAttention')}</p> : (
          <ul className="mt-2 border-t border-line">
            {attention.map(({ p, name }) => {
              const m = byId.get(p.marketId);
              return (
                <li key={p.id} className="flex items-start justify-between gap-3 border-b border-line py-3 text-small">
                  <span className="flex flex-col"><span className="font-medium">{name ?? '—'} · <span className="tabular-nums">{m ? money(m, p.amountMinor) : ''}</span></span>{p.failureReason ? <span className="text-ink-3">{p.failureReason}</span> : null}</span>
                  <Badge>{t(`earnings.statuses.${p.status}`)}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section className="mt-10" aria-labelledby="cb-h">
        <h2 id="cb-h" className="text-h3">{t('adminPayouts.chargebacks')}</h2>
        <p className="mt-1 text-small text-ink-3">{t('adminPayouts.cbHelp')}</p>
        {cbs.length === 0 ? <p className="mt-2 text-ink-2">{t('adminPayouts.noChargebacks')}</p> : (
          <ul className="mt-2 border-t border-line" data-testid="chargebacks">
            {cbs.map((c) => {
              const m = byId.get(c.marketId);
              return (
                <li key={c.id} className="flex flex-col gap-2 border-b border-line py-4 text-small">
                  <span className="flex items-start justify-between gap-3">
                    <span className="font-medium tabular-nums">{m ? money(m, c.amountMinor) : ''} · <Link className="underline" href={`/${locale}/${m?.slug}/errands/${c.errandId}`}>{c.errandId.slice(0, 8)}</Link></span>
                    <Badge tone={c.status === 'open' ? 'accent' : 'neutral'}>{t(`adminPayouts.cbStatuses.${c.status}`)}</Badge>
                  </span>
                  {c.recoveredMinor && c.recoveredMinor > 0n && m ? <span className="text-ink-3">{t('adminPayouts.cbRecovered', { amount: money(m, c.recoveredMinor) })}</span> : null}
                  {c.status === 'open' ? (
                    <form action={settleChargeback.bind(null, locale, c.id)} className="flex flex-col gap-2">
                      <Checkbox name="againstRunner" label={t('adminPayouts.cbAgainstRunner')} />
                      <label className="flex flex-col gap-1 text-small">{t('adminPayouts.reason')}<Textarea name="note" maxLength={500} rows={2} /></label>
                      <span className="flex flex-wrap gap-2">
                        <SubmitButton variant="secondary" name="outcome" value="won">{t('adminPayouts.cbWon')}</SubmitButton>
                        <SubmitButton variant="secondary" name="outcome" value="lost">{t('adminPayouts.cbLost')}</SubmitButton>
                      </span>
                    </form>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mt-10" aria-labelledby="issues-h">
        <h2 id="issues-h" className="text-h3">{t('adminPayouts.issues')}</h2>
        {issues.length === 0 ? <p className="mt-2 text-ink-2" data-testid="no-issues">{t('adminPayouts.noIssues')}</p> : (
          <ul className="mt-2 border-t border-line" data-testid="issues">
            {issues.map((i) => {
              const m = byId.get(i.marketId);
              const f = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short', timeZone: m?.timezone });
              return (
                <li key={i.id} className="flex items-start justify-between gap-3 border-b border-line py-3 text-small">
                  <span className="flex min-w-0 flex-col">
                    <span className="font-medium">{t.has(`adminPayouts.issueKinds.${i.kind}`) ? t(`adminPayouts.issueKinds.${i.kind}` as never) : i.kind}</span>
                    <span className="break-all text-ink-3">{m ? localized(m.name, locale) : ''} · {i.subjectKey} · {JSON.stringify(i.detail)}</span>
                    <span className="text-ink-3">{t('adminPayouts.issueSeen', { first: f(i.firstSeenAt), last: f(i.lastSeenAt) })}</span>
                    {i.kind === 'refund_stuck' ? <Link className="underline" href={`/${locale}/admin/refunds`}>{t('adminRefunds.title')}</Link> : null}
                    {i.kind === 'invoice_payment_refund_due' ? <Link className="underline" href={`/${locale}/admin/business#refund-due`}>{t('adminBusiness.refundDueTitle')}</Link> : null}
                  </span>
                  <form action={markIssue.bind(null, locale, i.id)}><SubmitButton variant="secondary">{t('adminPayouts.issueResolve')}</SubmitButton></form>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </Container>
  );
}
