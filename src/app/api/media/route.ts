import { NextResponse } from 'next/server';
import { MediaError, MEDIA_POLICY, storeAudio, storeImage } from '@/modules/media/service';
import { hitRateLimit } from '@/modules/platform/rate-limit';
import { objectStore } from '@/providers/registry';
import { currentAccount, defaultDb, getMarketById } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Proof and receipt photos (Stage 5) are attached only by the assigned Runner when completing an errand. Avatars become a profile photo through setProfilePhoto. */
const UPLOAD_KINDS = ['errand_reference', 'message_photo', 'proof', 'receipt', 'avatar', 'message_audio'] as const;
type ImageKind = Exclude<(typeof UPLOAD_KINDS)[number], 'message_audio'>;

/**
 * Upload one image or voice note (multipart "file", "kind"; voice notes also send "durationMs").
 * Returns the media id to attach to an errand or message.
 */
export async function POST(req: Request) {
  const account = await currentAccount();
  if (!account || account.status !== 'active') return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > MEDIA_POLICY.maxInputBytes + 64 * 1024) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  const limit = await hitRateLimit(defaultDb(), `upload:${account.id}`, 40, 3600);
  if (!limit.allowed) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  const form = await req.formData().catch(() => null);
  const file = form?.get('file');
  const kind = form?.get('kind');
  if (!(file instanceof Blob) || !UPLOAD_KINDS.includes(kind as never)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const market = await getMarketById(account.marketId);
  if (!market?.id) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const base = { ownerId: account.id, marketId: market.id, marketCode: market.code, bytes };
    const r = kind === 'message_audio'
      ? await storeAudio(defaultDb(), objectStore(), { ...base, durationMs: Number(form?.get('durationMs') ?? NaN) })
      : await storeImage(defaultDb(), objectStore(), { ...base, kind: kind as ImageKind });
    return NextResponse.json(r, { status: 201 });
  } catch (e) {
    if (e instanceof MediaError) return NextResponse.json({ error: e.code }, { status: e.code === 'too_large' ? 413 : 415 });
    throw e;
  }
}
