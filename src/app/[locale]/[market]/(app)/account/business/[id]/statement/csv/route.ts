import { NextResponse } from 'next/server';
import { getTranslations } from 'next-intl/server';
import { minorToDecimalString } from '@/lib/money';
import { localDate } from '@/modules/insights/domain/health';
import { parseMonth, toCsv } from '@/modules/business/domain/business';
import { statement } from '@/modules/business/service';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { currentAccount, defaultDb, getMarket, getSession } from '@/server/context';

export const dynamic = 'force-dynamic';

/** The monthly statement as CSV (docs/architecture/18). Members of the business only. */
export async function GET(req: Request, { params }: { params: Promise<{ locale: string; market: string; id: string }> }) {
  const { locale, market: slug, id } = await params;
  const session = await getSession();
  const account = session ? await currentAccount() : null;
  const market = await getMarket(slug);
  if (!session || !account || account.status !== 'active' || !market?.id) {
    return NextResponse.redirect(new URL(`/${locale}/${slug}/sign-in?next=${encodeURIComponent(`/${locale}/${slug}/account/business/${id}/statement`)}`, req.url));
  }
  const limit = await hitRateLimit(defaultDb(), `business_csv:${account.id}`, 30, 3600);
  if (!limit.allowed) return new NextResponse('Too many downloads. Try again later.', { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } });
  const month = parseMonth(new URL(req.url).searchParams.get('month'), new Date(), market.timezone);
  const s = await statement(defaultDb(), session.claims, id, month);
  if (!s) return new NextResponse(null, { status: 404 });
  const t = await getTranslations({ locale });
  const amt = (m: bigint) => minorToDecimalString(m, s.minorUnit);
  const rows: (string | null)[][] = [
    [t('business.col.date'), t('business.col.errandId'), t('business.col.errand'), t('business.col.postedBy'), t('business.col.status'),
      t('business.col.currency'), t('business.col.value'), t('business.col.paid'), t('business.col.refunded')],
    ...s.rows.map((r) => [localDate(r.publishedAt, market.timezone), r.errandId, r.title, r.postedBy, t(`errandStatus.${r.status}`), s.currency, amt(r.valueMinor), amt(r.paidMinor), amt(r.refundedMinor)]),
    [t('business.col.total'), null, null, null, null, s.currency, null, amt(s.totals.paidMinor), amt(s.totals.refundedMinor)],
  ];
  const file = `${s.businessName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'business'}-${month}.csv`;
  return new NextResponse(toCsv(rows), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${file}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
