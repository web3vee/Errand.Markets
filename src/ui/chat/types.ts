/** Wire shapes shared by the chat UI, the poll endpoints and the send actions. */
export type ChatMessage = {
  id: string; senderId: string; body: string; mediaId: string | null;
  mediaKind: 'photo' | 'audio' | null; durationMs: number | null; createdAt: string;
  /** Support threads only: whether the support team sent it. */
  fromStaff?: boolean;
  /** Support threads only: the sender's display name (a new agent can join mid-thread). */
  senderName?: string;
};
export type SendState = { error?: string; sentAt?: number; message?: ChatMessage } | null;
