import { NextResponse } from 'next/server';
import { getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Whether the visitor is signed in. Public pages are prerendered (the same HTML for everyone), so
 * their header asks here in the browser to swap "Sign in" for the signed-in links.
 */
export async function GET() {
  const session = await getSession();
  return NextResponse.json({ signedIn: !!session }, { headers: { 'Cache-Control': 'private, no-store' } });
}
