import { sql } from 'drizzle-orm';
import { media, type messages, type supportMessages } from '../../../db/schema';

/**
 * Columns for a message's attachment (joined `media` row). A file deleted from storage (its owner deleted
 * their account, docs/architecture/14) comes back with no id and `mediaRemoved`, so screens say so
 * instead of showing a broken image.
 */
export const attachmentCols = (messageMediaId: typeof messages.mediaId | typeof supportMessages.mediaId) => ({
  mediaId: sql<string | null>`case when ${media.removedAt} is null then ${messageMediaId} end`,
  mediaRemoved: sql<boolean>`(${media.removedAt} is not null)`,
  mediaKind: media.kind, durationMs: media.durationMs,
});
