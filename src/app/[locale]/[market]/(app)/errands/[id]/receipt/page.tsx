import Link from 'next/link';
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { adminScope } from '@/modules/identity/domain/policy';
import { errandReceipt } from '@/modules/payments/receipts';
import { defaultDb, requireAccount } from '@/server/context';
import { money } from '@/server/format';
import { Container } from '@/ui/primitives/container';
import { PrintButton } from '@/ui/print-button';
import { localized } from '@/lib/localized-text';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('receipt.title') };
}

/** An errand's receipt (docs/architecture/25): every payment, discount and refund. Print or save as PDF. */
export default async function ReceiptPage({ params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  setRequestLocale(locale);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/errands/${id}/receipt`);
  const staff = (['ops', 'support', 'finance'] as const).some((p) => { const s = adminScope(account.roles, account.adminGrants, p); return s === 'all' || s.length > 0; });
  const r = await errandReceipt(defaultDb(), { viewerId: account.id, errandId: id, staff });
  if (!r) notFound();
  const t = await getTranslations();
  const format = await getFormatter();
  const when = (d: Date) => format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short', timeZone: market.timezone });
  const m = (v: bigint) => (v < 0n ? `−${money(market, -v)}` : money(market, v));
  return (
    <Container className="max-w-[40rem] py-14 print:py-0" data-testid="receipt">
      <p className="print:hidden"><Link href={`/${locale}/${slug}/errands/${id}`} className="inline-flex min-h-11 items-center text-small underline">{t('common.back')}</Link></p>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-small text-ink-3">{t('brand.name')} · {localized(market.name, locale)}</p>
          <h1 className="text-h1">{t('receipt.title')}</h1>
        </div>
        <PrintButton label={t('receipt.print')} />
      </div>
      <dl className="mt-6 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-small">
        <dt className="text-ink-3">{t('receipt.errand')}</dt><dd>{r.errand.title}</dd>
        <dt className="text-ink-3">{t('receipt.customer')}</dt><dd>{r.customer}</dd>
        {r.runner ? <><dt className="text-ink-3">{t('receipt.runner')}</dt><dd>{r.runner}</dd></> : null}
        <dt className="text-ink-3">{t('receipt.status')}</dt><dd>{t(`errandStatus.${r.errand.status}` as never)}</dd>
      </dl>

      {r.payments.map((p) => (
        <section key={p.id} className="mt-8 border-t border-line pt-4" data-testid="receipt-payment">
          <h2 className="flex flex-wrap items-baseline justify-between gap-2 text-h3">
            <span>{t(`receipt.purpose.${p.purpose}` as never)}</span>
            <span className="text-small font-normal text-ink-3">{p.number} · {when(p.at)}</span>
          </h2>
          <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-small">
            {p.lines.map((l) => <Fragment key={l.key}><dt className="text-ink-2">{t(`receipt.lines.${l.key}`)}</dt><dd className="text-right tabular-nums">{m(l.amountMinor)}</dd></Fragment>)}
            <dt className="border-t border-line pt-1 font-medium">{p.onAccount ? t('receipt.charged') : t('receipt.paid')}</dt>
            <dd className="border-t border-line pt-1 text-right font-medium tabular-nums">{m(p.paidMinor)}</dd>
          </dl>
        </section>
      ))}

      {r.refunds.length ? (
        <section className="mt-8 border-t border-line pt-4" data-testid="receipt-refunds">
          <h2 className="text-h3">{t('receipt.refunds')}</h2>
          <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-small">
            {r.refunds.map((x) => (
              <Fragment key={x.id}><dt className="text-ink-2">{t.has(`adminRefunds.reasons.${x.reason}`) ? t(`adminRefunds.reasons.${x.reason}` as never) : x.reason} · {x.number} · {when(x.at)}</dt>
                <dd className="text-right tabular-nums">−{money(market, x.amountMinor)}</dd></Fragment>
            ))}
          </dl>
        </section>
      ) : null}

      <dl className="mt-8 grid grid-cols-[1fr_auto] gap-x-4 border-y border-ink py-3 text-body font-medium">
        <dt>{t('receipt.net')}</dt><dd className="text-right tabular-nums" data-testid="receipt-net">{money(market, r.netMinor)}</dd>
      </dl>
      <p className="mt-4 text-small text-ink-3">{t('receipt.note')}</p>
    </Container>
  );
}
