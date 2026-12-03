import Link from 'next/link';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { approveBatch, batchDetail, cancelBatch, exportBatch, markBatchLine, markBatchSubmitted, PayoutError } from '@/modules/payments/payouts';
import { objectStore, payoutFor, providerContext } from '@/providers/registry';
import { defaultDb, getMarketById, requireAdmin } from '@/server/context';
import { money } from '@/server/format';
import { notifyPayout } from '@/server/payouts';
import { Notice } from '@/ui/forms/fields';
import { SubmitButton } from '@/ui/forms/submit-button';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { localized } from '@/lib/localized-text';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('adminPayouts.batchTitle') };
}

async function act(locale: string, batchId: string, form: FormData) {
  'use server';
  const { account, scope } = await requireAdmin('finance');
  const db = defaultDb();
  const what = String(form.get('do') ?? '');
  let q = 'done=1';
  try {
    if (what === 'approve') await approveBatch(db, { adminId: account.id, scope, batchId });
    else if (what === 'export') {
      const d = await batchDetail(db, scope, batchId);
      const m = d ? await getMarketById(d.batch.marketId) : null;
      if (!m?.id) throw new PayoutError('not_found');
      await exportBatch(db, { adminId: account.id, scope, batchId }, payoutFor(m), providerContext(m, locale), objectStore());
    } else if (what === 'submitted') await markBatchSubmitted(db, { adminId: account.id, scope, batchId });
    else if (what === 'cancel') await cancelBatch(db, { adminId: account.id, scope, batchId });
    else if (what === 'paid' || what === 'failed') {
      const r = await markBatchLine(db, { adminId: account.id, scope, payoutId: String(form.get('payoutId')), outcome: what, reason: String(form.get('reason') ?? '') || null });
      const m = await getMarketById(r.payout.marketId);
      if (m && r.changed) await notifyPayout(r.payout.id, r.runnerId, m, what);
    }
  } catch (e) {
    if (!(e instanceof PayoutError)) throw e;
    q = `error=${encodeURIComponent(e.code)}`;
  }
  redirect(`/${locale}/admin/payouts/${batchId}?${q}`);
}

export default async function BatchPage({ params, searchParams }: { params: Promise<{ locale: string; id: string }>; searchParams: Promise<{ done?: string; created?: string; error?: string }> }) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, scope } = await requireAdmin('finance');
  const d = await batchDetail(defaultDb(), scope, id);
  if (!d) notFound();
  const { batch: b, lines } = d;
  const m = (await getMarketById(b.marketId))!;
  const t = await getTranslations();
  const format = await getFormatter();
  const sp = await searchParams;
  const approvals = (b.approvedBy ? 1 : 0) + (b.secondApprovedBy ? 1 : 0);
  const form = (what: string, label: string, variant: 'primary' | 'secondary' = 'primary', extra?: React.ReactNode) => (
    <form action={act.bind(null, locale, b.id)} className="flex flex-wrap items-end gap-2">
      <input type="hidden" name="do" value={what} />{extra}
      <SubmitButton variant={variant}>{label}</SubmitButton>
    </form>
  );
  return (
    <Container className="max-w-[48rem] py-10">
      <Link href={`/${locale}/admin/payouts`} className="inline-flex min-h-11 items-center text-small underline">{t('adminPayouts.back')}</Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <h1 className="text-h1">{t('adminPayouts.batchTitle')}</h1>
        <Badge tone="accent" data-testid="batch-status" data-status={b.status}>{t(`adminPayouts.statuses.${b.status}`)}</Badge>
      </div>
      <p className="mt-2 text-body tabular-nums">{money(m, b.totalMinor)} · {t('adminPayouts.lines', { count: b.itemCount })} · {localized(m.name, locale)} · {format.dateTime(b.createdAt, { dateStyle: 'medium', timeStyle: 'short', timeZone: m.timezone })}</p>
      <div className="mt-4 flex flex-col gap-3">
        {sp.created ? <Notice tone="success">{t('adminPayouts.created')}</Notice> : null}
        {sp.done ? <Notice tone="success">{t('adminPayouts.done')}</Notice> : null}
        {sp.error ? <Notice tone="danger">{t.has(`adminPayouts.errors.${sp.error}`) ? t(`adminPayouts.errors.${sp.error}` as never) : t('common.error')}</Notice> : null}
      </div>

      <section className="mt-6 flex flex-col gap-3 rounded-md border border-line p-4">
        {b.status === 'draft' ? (
          <>
            <p className="text-small text-ink-2">{t('adminPayouts.fourEyes')}</p>
            <p className="text-small" data-testid="approvals">{t('adminPayouts.approvals', { count: approvals })}</p>
            {b.approvedBy === account.id ? <p className="text-small text-ink-3">{t('adminPayouts.approvedByYou')}</p> : form('approve', t('adminPayouts.approve'))}
          </>
        ) : null}
        {b.status === 'approved' ? form('export', t('adminPayouts.export')) : null}
        {b.status === 'exported' || b.status === 'submitted' || b.status === 'settled' || b.status === 'partially_settled' ? (
          <>
            <a className="underline" href={`/api/admin/payout-batches/${b.id}/file`} data-testid="download">{t('adminPayouts.download')}</a>
            <p className="break-all text-micro text-ink-3">{t('adminPayouts.sha', { sha: b.exportSha256 ?? '' })}</p>
            <p className="text-micro text-ink-3">{t('adminPayouts.placeholderFormat')}</p>
          </>
        ) : null}
        {b.status === 'exported' ? form('submitted', t('adminPayouts.submitted')) : null}
        {['draft', 'approved', 'exported'].includes(b.status) ? form('cancel', t('adminPayouts.cancel'), 'secondary') : null}
      </section>

      <ul className="mt-8 border-t border-line" data-testid="batch-lines">
        {lines.map((l) => (
          <li key={l.id} className="flex flex-col gap-2 border-b border-line py-4 text-small">
            <span className="flex items-start justify-between gap-3">
              <span className="flex flex-col"><span className="font-medium">{l.runnerName ?? '—'} · <span className="tabular-nums">{money(m, l.amountMinor)}</span></span>
                <span className="text-ink-3">{l.bankName} · {l.accountName} · ••••{l.last4}</span></span>
              <Badge>{t(`earnings.statuses.${l.status}`)}</Badge>
            </span>
            {(b.status === 'submitted' || b.status === 'partially_settled') && l.status === 'in_batch' ? (
              <span className="flex flex-wrap gap-2">
                {form('paid', t('adminPayouts.markPaid'), 'secondary', <input type="hidden" name="payoutId" value={l.id} />)}
                {form('failed', t('adminPayouts.markFailed'), 'secondary', <>
                  <input type="hidden" name="payoutId" value={l.id} />
                  <input name="reason" aria-label={t('adminPayouts.reason')} placeholder={t('adminPayouts.reason')} maxLength={120} className="min-h-11 rounded-md border border-line-strong bg-surface px-3" />
                </>)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </Container>
  );
}
