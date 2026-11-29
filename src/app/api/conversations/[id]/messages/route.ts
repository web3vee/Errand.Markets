import { NextResponse } from 'next/server';
import { getThread } from '@/modules/messaging/service';
import { markReadByKey } from '@/modules/notifications/service';
import { defaultDb, getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f-]{36}$/;

/**
 * Chat transport (polling; used while Supabase Realtime isn't configured). RLS decides access.
 * `?after=<id>` returns newer messages; `?before=<id>` returns an older page of history.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const after = sp.get('after');
  const before = sp.get('before');
  if (!UUID.test(id) || (after && !UUID.test(after)) || (before && !UUID.test(before)) || (after && before)) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }
  const thread = await getThread(defaultDb(), session.claims, id, { afterId: after, beforeId: before });
  if (!thread) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (thread.messages.length && !before) await markReadByKey(defaultDb(), session.claims, `conversation:${id}`);
  return NextResponse.json({
    status: thread.conversation.status,
    otherReadAt: thread.otherReadAt?.toISOString() ?? null,
    hasOlder: thread.hasOlder,
    messages: thread.messages.map((m) => ({ id: m.id, senderId: m.senderId, body: m.body, mediaId: m.mediaId, createdAt: m.createdAt.toISOString() })),
  }, { headers: { 'cache-control': 'private, no-store' } });
}
