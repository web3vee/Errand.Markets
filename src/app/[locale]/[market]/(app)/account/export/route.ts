import { NextResponse } from 'next/server';
import { exportAccountData } from '@/modules/identity/export';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { currentAccount, defaultDb, getSession } from '@/server/context';

export const dynamic = 'force-dynamic';

/** "Download my data": a JSON file of everything held about the signed-in person (modules/identity/export.ts). */
export async function GET(_req: Request, { params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market } = await params;
  const session = await getSession();
  const account = session ? await currentAccount() : null;
  if (!session || !account || account.status !== 'active') {
    return NextResponse.redirect(new URL(`/${locale}/${market}/sign-in?next=${encodeURIComponent(`/${locale}/${market}/account`)}`, _req.url));
  }
  const limit = await hitRateLimit(defaultDb(), `account_export:${account.id}`, 5, 3600);
  if (!limit.allowed) return new NextResponse('Too many downloads. Try again later.', { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } });
  const data = await exportAccountData(defaultDb(), account.id);
  if (!data) return new NextResponse(null, { status: 404 });
  const day = data.exportedAt.slice(0, 10);
  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="errand-markets-data-${day}.json"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
