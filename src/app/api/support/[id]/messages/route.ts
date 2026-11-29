import { NextResponse } from 'next/server';
import { participantNames } from '@/modules/messaging/service';
import { getSupportThread } from '@/modules/messaging/support';
import { markReadByKey } from '@/modules/notifications/service';
import { chatMessageJson, parseChatPoll } from '@/server/chat-poll';
import { defaultDb, getSession } from '@/server/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Support chat polling. `?side=staff` for the admin view; RLS limits staff to their markets' threads. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const q = parseChatPoll(id, req.url);
  if (!q) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const t = await getSupportThread(defaultDb(), session.claims, id, q.side, { afterId: q.after, beforeId: q.before, typing: q.before ? undefined : q.typing });
  if (!t) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const names = await participantNames(defaultDb(), [...new Set(t.messages.map((m) => m.senderId))]);
  if (t.messages.length && !q.before) await markReadByKey(defaultDb(), session.claims, t.side === 'user' ? `support:${id}` : `support-staff:${id}`);
  return NextResponse.json({
    status: 'open', // support threads never close for writing: a user's reply reopens a resolved one
    otherReadAt: t.otherReadAt?.toISOString() ?? null,
    otherTyping: t.otherTyping,
    hasOlder: t.hasOlder,
    messages: t.messages.map((m) => ({ ...chatMessageJson(m), senderName: names.get(m.senderId) ?? '' })),
  }, { headers: { 'cache-control': 'private, no-store' } });
}
