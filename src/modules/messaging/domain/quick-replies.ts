/**
 * One-tap replies shown above the composer. Keys map to `chat.quick.*` in the message catalogs,
 * so the text is sent in the sender's language. Pure; safe to import client-side.
 *
 * - `question`: a Runner asking about an open errand before acceptance.
 * - `assigned`: the thread between the customer and the Runner doing the errand.
 */
export type ChatRole = 'customer' | 'runner';
export type ChatPhase = 'question' | 'assigned';

export const QUICK_REPLIES: Record<ChatRole, Record<ChatPhase, readonly string[]>> = {
  runner: {
    question: ['canDoToday', 'moreDetails', 'whenNeeded'],
    assigned: ['onMyWay', 'arrived', 'runningLate', 'pickedUp', 'allDone'],
  },
  customer: {
    question: ['yesStillNeeded', 'letMeCheck', 'thanks'],
    assigned: ['thanks', 'whereAreYou', 'ready', 'leaveAtDoor'],
  },
};

export function chatPhase(conversationRunnerId: string, errandRunnerId: string | null): ChatPhase {
  return errandRunnerId && errandRunnerId === conversationRunnerId ? 'assigned' : 'question';
}
