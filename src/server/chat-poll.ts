import 'server-only';

const UUID = /^[0-9a-f-]{36}$/;

/** Query parameters shared by the chat poll endpoints: `after` / `before` cursors and the `typing` heartbeat. */
export function parseChatPoll(id: string, url: string) {
  const sp = new URL(url).searchParams;
  const after = sp.get('after');
  const before = sp.get('before');
  const t = sp.get('typing');
  if (!UUID.test(id) || (after && !UUID.test(after)) || (before && !UUID.test(before)) || (after && before)) return null;
  return { after, before, typing: t === '1' ? true : t === '0' ? false : undefined, side: sp.get('side') === 'staff' ? 'staff' as const : 'user' as const };
}

type Msg = { id: string; senderId: string; body: string; mediaId: string | null; mediaKind: 'photo' | 'audio' | null; durationMs: number | null; createdAt: Date; fromStaff?: boolean; mediaRemoved?: boolean };
export const chatMessageJson = (m: Msg) => ({
  id: m.id, senderId: m.senderId, body: m.body, mediaId: m.mediaId, mediaKind: m.mediaKind, durationMs: m.durationMs,
  createdAt: m.createdAt.toISOString(), ...(m.mediaRemoved ? { mediaRemoved: true } : {}), ...(m.fromStaff !== undefined ? { fromStaff: m.fromStaff } : {}),
});
