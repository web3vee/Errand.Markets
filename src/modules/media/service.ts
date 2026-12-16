import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { errands, media, runnerProfiles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import type { ObjectStore } from '@/providers/types';
import { acceptDuration, AUDIO_POLICY, audioExtension, sniffAudio } from './domain/audio';

export const MEDIA_POLICY = { maxInputBytes: 8 * 1024 * 1024, maxEdge: 1600, quality: 72, maxPixels: 50_000_000, avatarEdge: 512 } as const;
export type MediaKind = 'errand_reference' | 'message_photo' | 'proof' | 'receipt' | 'avatar' | 'message_audio';
export class MediaError extends Error {
  constructor(public readonly code: 'too_large' | 'unsupported' | 'not_found') { super(code); }
}

/**
 * Normalise an uploaded image: verify it really is JPEG/PNG/WebP (by decoding, not by name),
 * apply EXIF rotation, drop ALL metadata (incl. GPS), cap the long edge, re-encode as WebP.
 * Small files matter on slow, expensive data.
 */
export async function sanitizeImage(input: Uint8Array, opts: { square?: boolean } = {}) {
  if (input.byteLength > MEDIA_POLICY.maxInputBytes) throw new MediaError('too_large');
  let meta;
  try {
    meta = await sharp(input, { limitInputPixels: MEDIA_POLICY.maxPixels }).metadata();
  } catch {
    throw new MediaError('unsupported');
  }
  if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) throw new MediaError('unsupported');
  // A file can have a valid header and a corrupt body: that's an unsupported file, not a server error.
  const { data, info } = await sharp(input, { limitInputPixels: MEDIA_POLICY.maxPixels })
    .rotate()
    // Profile photos: a square cropped around the most interesting area (usually the face), small enough for every screen.
    .resize(opts.square
      ? { width: MEDIA_POLICY.avatarEdge, height: MEDIA_POLICY.avatarEdge, fit: 'cover', position: 'attention' }
      : { width: MEDIA_POLICY.maxEdge, height: MEDIA_POLICY.maxEdge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: MEDIA_POLICY.quality })
    .toBuffer({ resolveWithObject: true })
    .catch(() => { throw new MediaError('unsupported'); });
  return { bytes: new Uint8Array(data), width: info.width, height: info.height, contentType: 'image/webp', sha256: createHash('sha256').update(data).digest('hex') };
}

export async function storeImage(db: Db, store: ObjectStore, input: {
  ownerId: string; marketId: string; marketCode: string; kind: MediaKind; bytes: Uint8Array; conversationId?: string | null;
}) {
  const img = await sanitizeImage(input.bytes, { square: input.kind === 'avatar' });
  const id = uuidv7();
  const storageKey = `${input.marketCode.toLowerCase()}/${input.kind}/${id}.webp`;
  await store.put(storageKey, img.bytes, img.contentType);
  await asSystem(db, 'media.store (owner verified by caller)', (tx) => tx.insert(media).values({
    id, marketId: input.marketId, ownerId: input.ownerId, kind: input.kind, storageKey, contentType: img.contentType,
    bytes: img.bytes.byteLength, width: img.width, height: img.height, sha256: img.sha256, conversationId: input.conversationId ?? null,
  }));
  return { id, width: img.width, height: img.height, bytes: img.bytes.byteLength };
}

/**
 * Store a voice note as recorded (no transcoding: the container was verified by its magic bytes).
 * MediaRecorder output carries no location or device metadata.
 */
export async function storeAudio(db: Db, store: ObjectStore, input: { ownerId: string; marketId: string; marketCode: string; bytes: Uint8Array; durationMs: number }) {
  if (input.bytes.byteLength > AUDIO_POLICY.maxBytes) throw new MediaError('too_large');
  const type = sniffAudio(input.bytes);
  const durationMs = acceptDuration(input.durationMs);
  if (!type || durationMs === null) throw new MediaError('unsupported');
  const id = uuidv7();
  const storageKey = `${input.marketCode.toLowerCase()}/message_audio/${id}.${audioExtension(type)}`;
  await store.put(storageKey, input.bytes, type);
  await asSystem(db, 'media.storeAudio (owner verified by caller)', (tx) => tx.insert(media).values({
    id, marketId: input.marketId, ownerId: input.ownerId, kind: 'message_audio', storageKey, contentType: type,
    bytes: input.bytes.byteLength, width: 0, height: 0, durationMs, sha256: createHash('sha256').update(input.bytes).digest('hex'),
  }));
  return { id, durationMs, bytes: input.bytes.byteLength };
}

/**
 * Can this user view this image? RLS covers owners, errand participants, conversation participants
 * and admins. Extra cases:
 * - reference photos of an OPEN errand are visible to verified Runners of the same market (so they
 *   can decide whether to accept);
 * - a profile photo is visible to people who have had an errand with its owner, either way round,
 *   and to ops and support staff of the owner's market (docs/architecture/30). Only while it is the
 *   owner's current photo.
 */
export async function resolveMediaForViewer(db: Db, claims: JwtClaims, mediaId: string) {
  const [viaRls] = await asUser(db, claims, (tx) => tx.select().from(media).where(eq(media.id, mediaId)));
  if (viaRls) return viaRls.removedAt ? null : viaRls;
  const [avatar] = await asSystem(db, 'media.view profile photo (access checked below)', (tx) => tx.select({ m: media, ownerStatus: users.status, ownerMarket: users.marketId })
    .from(media).innerJoin(users, and(eq(users.id, media.ownerId), eq(users.avatarMediaId, media.id)))
    .where(and(eq(media.id, mediaId), eq(media.kind, 'avatar'), isNull(media.removedAt))));
  if (avatar) {
    if (avatar.ownerStatus !== 'active') return null;
    return (await canSeeProfileOf(db, claims, avatar.m.ownerId, avatar.ownerMarket)) ? avatar.m : null;
  }
  return asSystem(db, 'media.view open-errand reference for verified runner', async (tx) => {
    const [m] = await tx.select().from(media).where(and(eq(media.id, mediaId), eq(media.kind, 'errand_reference'), isNull(media.removedAt)));
    if (!m?.errandId) return null;
    const [e] = await tx.select({ status: errands.status, marketId: errands.marketId }).from(errands).where(eq(errands.id, m.errandId));
    const [rp] = await tx.select({ kyc: runnerProfiles.kycStatus, marketId: runnerProfiles.marketId }).from(runnerProfiles).where(eq(runnerProfiles.userId, claims.sub));
    const [u] = await tx.select({ status: users.status }).from(users).where(eq(users.id, claims.sub));
    return e?.status === 'open' && rp?.kyc === 'approved' && rp.marketId === e.marketId && u?.status === 'active' ? m : null;
  });
}

/** Has the viewer had an errand with this person (either way round), or are they ops/support staff for their market? */
async function canSeeProfileOf(db: Db, claims: JwtClaims, ownerId: string, ownerMarket: string) {
  if (claims.sub === ownerId) return true;
  const shared = await asSystem(db, 'media.profile photo: shared errand', (tx) => tx.select({ id: errands.id }).from(errands).where(or(
    and(eq(errands.customerId, claims.sub), eq(errands.runnerId, ownerId)),
    and(eq(errands.customerId, ownerId), eq(errands.runnerId, claims.sub)),
  )).limit(1));
  if (shared.length) return true;
  const [staff] = await asUser(db, claims, (tx) => tx.execute(sql`select app.is_admin_for(${ownerMarket}::uuid, 'ops') or app.is_admin_for(${ownerMarket}::uuid, 'support') as ok`)) as unknown as { ok: boolean }[];
  return !!staff?.ok;
}

/** Attach the owner's unattached uploads to an errand (inside the caller's transaction). */
export async function attachErrandMedia(tx: Parameters<Parameters<Db['transaction']>[0]>[0], ownerId: string, errandId: string, mediaIds: string[]) {
  if (!mediaIds.length) return 0;
  const rows = await tx.update(media).set({ errandId })
    .where(and(inArray(media.id, mediaIds), eq(media.ownerId, ownerId), eq(media.kind, 'errand_reference'), isNull(media.errandId)))
    .returning({ id: media.id });
  return rows.length;
}
