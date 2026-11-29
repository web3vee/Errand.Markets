import { redirect } from 'next/navigation';
import { requireAnyAdmin } from '@/server/context';

/** Land on the first admin page this admin may use. */
export default async function AdminIndex({ params }: { params: Promise<{ locale: string }> }) {
  const { perms } = await requireAnyAdmin();
  const locale = (await params).locale;
  redirect(`/${locale}/admin/${perms.includes('ops') ? 'runners' : perms.includes('finance') ? 'payouts' : 'runners'}`);
}

// Per-request: depends on the signed-in admin (never prerender).
export const dynamic = 'force-dynamic';
