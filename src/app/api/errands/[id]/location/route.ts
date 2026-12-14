import { NextResponse } from 'next/server';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { parsePoint } from '@/modules/safety/domain/safety';
import { recordLocation, SafetyError, trackingView } from '@/modules/safety/service';
import { defaultDb, getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f-]{36}$/;
const noStore = { 'cache-control': 'private, no-store' };

/** The assigned Runner's device sends a point while the errand is in progress (docs/architecture/15). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!UUID.test(id)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const limit = await hitRateLimit(defaultDb(), `loc:${session.claims.sub}`, 12, 60);
  if (!limit.allowed) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': String(limit.retryAfterSeconds) } });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const point = body ? parsePoint({ lat: body.lat, lng: body.lng, accuracy: body.accuracy }) : null;
  if (!point) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  try {
    const r = await recordLocation(defaultDb(), session.claims.sub, id, point);
    return NextResponse.json(r, { headers: noStore });
  } catch (e) {
    if (!(e instanceof SafetyError)) throw e;
    // `not_tracking`: the errand is no longer in progress; the page stops sharing.
    return NextResponse.json({ error: e.code }, { status: e.code === 'not_found' ? 404 : 409, headers: noStore });
  }
}

/** The customer's page asks where the Runner is (RLS: only while in progress; staff too). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!UUID.test(id)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const limit = await hitRateLimit(defaultDb(), `loc-view:${session.claims.sub}`, 30, 60);
  if (!limit.allowed) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': String(limit.retryAfterSeconds) } });
  return NextResponse.json({ location: await trackingView(defaultDb(), session.claims, id) }, { headers: noStore });
}
