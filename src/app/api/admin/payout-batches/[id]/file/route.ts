import { NextResponse } from 'next/server';
import { batchDetail } from '@/modules/payments/payouts';
import { adminScope } from '@/modules/identity/domain/policy';
import { objectStore } from '@/providers/registry';
import { currentAccount, defaultDb } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Bank file for a payout batch: finance admins of that market only. Never cached. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new NextResponse(null, { status: 404 });
  const account = await currentAccount();
  if (!account) return new NextResponse(null, { status: 404 });
  const scope = adminScope(account.roles, account.adminGrants, 'finance');
  if (scope !== 'all' && scope.length === 0) return new NextResponse(null, { status: 404 });
  const d = await batchDetail(defaultDb(), scope, id);
  if (!d?.batch.exportPath) return new NextResponse(null, { status: 404 });
  const obj = await objectStore().get(d.batch.exportPath);
  if (!obj) return new NextResponse(null, { status: 404 });
  const filename = d.batch.exportPath.split('/').pop()!;
  return new NextResponse(Buffer.from(obj.bytes), {
    headers: { 'content-type': obj.contentType, 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  });
}
