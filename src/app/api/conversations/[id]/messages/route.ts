import { NextResponse } from 'next/server';
import { contactGuardFor, getThread } from '@/modules/messaging/service';
import { markReadByKey } from '@/modules/notifications/service';
import { chatMessageJson, parseChatPoll } from '@/server/chat-poll';
import { defaultDb, getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Chat transport (polling; used while Supabase Realtime isn't configured). RLS decides access.
 * `?after=<id>` newer messages · `?before=<id>` an older page · `?typing=1|0` the caller's typing heartbeat.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const q = parseChatPoll(id, req.url);
  if (!q) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const thread = await getThread(defaultDb(), session.claims, id, { afterId: q.after, beforeId: q.before, typing: q.before ? undefined : q.typing });
  if (!thread) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (thread.messages.length && !q.before) await markReadByKey(defaultDb(), session.claims, `conversation:${id}`);
  return NextResponse.json({
    status: thread.conversation.status,
    otherReadAt: thread.otherReadAt?.toISOString() ?? null,
    otherTyping: thread.otherTyping,
    contactGuard: (await contactGuardFor(defaultDb(), id, session.claims.sub))?.on ?? false,
    hasOlder: thread.hasOlder,
    messages: thread.messages.map(chatMessageJson),
  }, { headers: { 'cache-control': 'private, no-store' } });
}
