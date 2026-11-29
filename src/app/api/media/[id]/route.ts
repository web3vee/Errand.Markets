import { NextResponse } from 'next/server';
import { resolveMediaForViewer } from '@/modules/media/service';
import { objectStore } from '@/providers/registry';
import { defaultDb, getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Serve an image or voice note only to someone allowed to see it (RLS + open-errand rule). Never public. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new NextResponse(null, { status: 404 });
  const session = await getSession();
  if (!session) return new NextResponse(null, { status: 401 });
  const m = await resolveMediaForViewer(defaultDb(), session.claims, id);
  if (!m) return new NextResponse(null, { status: 404 });
  const store = objectStore();
  const signed = store.signedUrl ? await store.signedUrl(m.storageKey, 300) : null;
  if (signed) return NextResponse.redirect(signed, { status: 302, headers: { 'cache-control': 'private, no-store' } });
  const obj = await store.get(m.storageKey);
  if (!obj) return new NextResponse(null, { status: 404 });
  const headers = { 'content-type': obj.contentType, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'", 'accept-ranges': 'bytes' };
  // Byte ranges: Safari won't play <audio> (voice notes) without them.
  const range = parseRange(req.headers.get('range'), obj.bytes.byteLength);
  if (range === 'invalid') return new NextResponse(null, { status: 416, headers: { 'content-range': `bytes */${obj.bytes.byteLength}` } });
  if (range) {
    return new NextResponse(Buffer.from(obj.bytes.subarray(range.start, range.end + 1)), {
      status: 206, headers: { ...headers, 'content-range': `bytes ${range.start}-${range.end}/${obj.bytes.byteLength}` },
    });
  }
  return new NextResponse(Buffer.from(obj.bytes), { headers });
}

/** A single `bytes=` range (the only form media elements send). */
function parseRange(h: string | null, size: number): { start: number; end: number } | 'invalid' | null {
  const m = h?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null;
  let start: number, end: number;
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; } // suffix: last N bytes
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  return start > end || start >= size ? 'invalid' : { start, end };
}
