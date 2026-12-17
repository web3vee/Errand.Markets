import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { errandCategories, media, runnerSkills, users } from '../../db/schema';
import { deleteAccount } from '@/modules/identity/deletion';
import { exportAccountData } from '@/modules/identity/export';
import { listSkillOptions, ProfileError, removeProfilePhoto, setProfilePhoto } from '@/modules/identity/profile';
import { getAccount, updateRunnerProfile } from '@/modules/identity/service';
import { mediaDueForRemoval } from '@/modules/media/removal';
import { resolveMediaForViewer, sanitizeImage, storeImage, type MediaKind } from '@/modules/media/service';
import { runnerProfile } from '@/modules/reputation/service';
import { LocalObjectStore } from '@/providers/storage/local';
import { acceptedErrand, approvedRunner } from './errand-helpers';
import { db, expectDbError, makeAdmin, makeUser, market } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'profile-media-'));
const store = new LocalObjectStore(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function upload(ownerId: string, kind: MediaKind = 'avatar', size = { width: 900, height: 600 }) {
  const m = await market('NG');
  const png = await sharp({ create: { ...size, channels: 3, background: '#4a7' } }).png().toBuffer();
  return storeImage(db(), store, { ownerId, marketId: m.id, marketCode: 'NG', kind, bytes: new Uint8Array(png) });
}

describe('profile photos (docs/architecture/30)', () => {
  it('are cropped to a 512px square; a corrupt file is refused as unsupported', async () => {
    const u = await makeUser('NG', 'Ada');
    expect(await upload(u.id)).toMatchObject({ width: 512, height: 512 });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#4a7' } }).png().toBuffer();
    const corrupt = new Uint8Array(png.subarray(0, 60)); // valid header, truncated body
    await expect(sanitizeImage(corrupt)).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('only the owner’s own avatar uploads can be set; replacing or removing one sends the old file to the sweep', async () => {
    const a = await makeUser('NG', 'Ada');
    const b = await makeUser('NG', 'Bola');
    const first = (await upload(a.id)).id;
    const notAvatar = (await upload(a.id, 'message_photo')).id;
    const bolas = (await upload(b.id)).id;
    await expect(setProfilePhoto(db(), a.id, notAvatar)).rejects.toBeInstanceOf(ProfileError);
    await expect(setProfilePhoto(db(), a.id, bolas)).rejects.toBeInstanceOf(ProfileError);

    await setProfilePhoto(db(), a.id, first);
    expect((await getAccount(db(), a.claims))!.avatarMediaId).toBe(first);
    const second = (await upload(a.id)).id;
    await setProfilePhoto(db(), a.id, second);
    const due = async () => (await mediaDueForRemoval(db(), new Date(), 10_000)).map((m) => m.id);
    expect(await due()).toContain(first);
    expect(await due()).not.toContain(second);
    // A photo on its way out can't be set again.
    await expect(setProfilePhoto(db(), a.id, first)).rejects.toBeInstanceOf(ProfileError);

    await removeProfilePhoto(db(), a.id);
    expect((await getAccount(db(), a.claims))!.avatarMediaId).toBeNull();
    expect(await due()).toContain(second);
  });

  it('the database refuses someone else’s upload as a photo, and clients can’t set it themselves', async () => {
    const a = await makeUser('NG', 'Ada');
    const b = await makeUser('NG', 'Bola');
    const bolas = (await upload(b.id)).id;
    await expectDbError(db().update(users).set({ avatarMediaId: bolas }).where(eq(users.id, a.id)), /profile photo must be the user's own/);
    const mine = (await upload(a.id)).id;
    await expectDbError(asUser(db(), a.claims, (tx) => tx.update(users).set({ avatarMediaId: mine }).where(eq(users.id, a.id))), /permission denied/);
  });

  it('are seen by people who have had an errand with the owner (either way round) and their market’s staff only', async () => {
    const r = await approvedRunner('Rita');
    const c = await makeUser('NG', 'Cora');
    const stranger = await makeUser('NG', 'Sam');
    const ops = await makeAdmin('NG', ['support']);
    const vcOps = await makeAdmin('VC', ['ops']);
    const runnerPhoto = (await upload(r.id)).id;
    const customerPhoto = (await upload(c.id)).id;
    await setProfilePhoto(db(), r.id, runnerPhoto);
    await setProfilePhoto(db(), c.id, customerPhoto);
    const sees = async (viewer: { claims: Parameters<typeof resolveMediaForViewer>[1] }, id: string) => !!(await resolveMediaForViewer(db(), viewer.claims, id));

    expect(await sees(c, runnerPhoto)).toBe(false);
    await acceptedErrand(c.id, r.id);
    expect(await sees(c, runnerPhoto)).toBe(true);
    expect(await sees(r, customerPhoto)).toBe(true);
    expect(await sees(r, runnerPhoto)).toBe(true);
    expect(await sees(stranger, runnerPhoto)).toBe(false);
    expect(await sees(ops, runnerPhoto)).toBe(true);
    expect(await sees(vcOps, runnerPhoto)).toBe(false);

    // An old photo stops being visible to others once replaced.
    const newer = (await upload(r.id)).id;
    await setProfilePhoto(db(), r.id, newer);
    expect(await sees(c, runnerPhoto)).toBe(false);
    expect(await sees(c, newer)).toBe(true);
    expect((await runnerProfile(db(), { viewerId: c.id, runnerId: r.id, staff: false }))!.avatarMediaId).toBe(newer);
  });

  it('go with the account when it is deleted, and are listed in the data export', async () => {
    const u = await makeUser('NG', 'Del');
    const photo = (await upload(u.id)).id;
    await setProfilePhoto(db(), u.id, photo);
    expect((await exportAccountData(db(), u.id))!.profile).toMatchObject({ profile_photo_upload_id: photo });
    expect(await deleteAccount(db(), u.id)).toEqual({ ok: true });
    const [row] = await db().select({ a: users.avatarMediaId }).from(users).where(eq(users.id, u.id));
    expect(row!.a).toBeNull();
    const [m] = await db().select({ removeAfter: media.removeAfter }).from(media).where(eq(media.id, photo));
    expect(m!.removeAfter).not.toBeNull();
  });
});

describe('Runner skills (docs/architecture/30)', () => {
  it('are the market’s active kinds of errand, shown on the profile and in the export', async () => {
    const r = await approvedRunner('Sade');
    const c = await makeUser('NG', 'Cora');
    const m = await market('NG');
    const options = await listSkillOptions(db(), m.id);
    const pick = options.filter((o) => ['shopping', 'delivery'].includes(o.key)).map((o) => o.id);
    expect(pick).toHaveLength(2);
    const base = { bio: 'Quick and careful.', vehicle: 'motorbike' as const, emergencyContactName: null, emergencyContactPhone: null,
      serviceAreaIds: (await getAccount(db(), r.claims))!.runner!.serviceAreaIds };
    await updateRunnerProfile(db(), r.claims, { ...base, skillIds: pick });
    expect((await getAccount(db(), r.claims))!.runner!.skillIds.sort()).toEqual([...pick].sort());

    await acceptedErrand(c.id, r.id);
    const p = await runnerProfile(db(), { viewerId: c.id, runnerId: r.id, staff: false });
    expect(p!.skills.map((s) => s.key).sort()).toEqual(['delivery', 'shopping']);
    expect((await exportAccountData(db(), r.id))!.runnerProfile).toMatchObject({ skills: expect.arrayContaining(['delivery', 'shopping']) });

    // Saving without skills (older forms) leaves them; an empty list clears them.
    await updateRunnerProfile(db(), r.claims, base);
    expect((await getAccount(db(), r.claims))!.runner!.skillIds).toHaveLength(2);
    await updateRunnerProfile(db(), r.claims, { ...base, skillIds: [] });
    expect((await getAccount(db(), r.claims))!.runner!.skillIds).toEqual([]);
  });

  it('refuse another market’s kinds of errand, in the service and in the database', async () => {
    const r = await approvedRunner('Tobi');
    const vc = await market('VC');
    const [foreign] = await db().select({ id: errandCategories.id }).from(errandCategories).where(eq(errandCategories.marketId, vc.id)).limit(1);
    const serviceAreaIds = (await getAccount(db(), r.claims))!.runner!.serviceAreaIds;
    await expect(updateRunnerProfile(db(), r.claims, { bio: null, vehicle: 'car', emergencyContactName: null, emergencyContactPhone: null, serviceAreaIds, skillIds: [foreign!.id] }))
      .rejects.toThrow('invalid_skill');
    await expectDbError(asUser(db(), r.claims, (tx) => tx.insert(runnerSkills).values({ userId: r.id, categoryId: foreign!.id })), /one of the market's kinds of errand/);
    // Nobody else can add skills to a Runner.
    const other = await makeUser('NG', 'Other');
    const [ng] = await db().select({ id: errandCategories.id }).from(errandCategories).where(and(eq(errandCategories.marketId, r.marketId), eq(errandCategories.active, true))).limit(1);
    await expectDbError(asUser(db(), other.claims, (tx) => tx.insert(runnerSkills).values({ userId: r.id, categoryId: ng!.id })), /row-level security/);
  });
});
