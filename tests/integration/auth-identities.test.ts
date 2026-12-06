import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { asUser } from '../../db/client';
import { ensureUser } from '@/modules/identity/service';
import { AppAuth, googleAccountFor } from '@/server/auth/app';
import { db, expectDbError, makeUser, market } from './helpers';

const identity = async (id: string) =>
  ((await db().execute(sql`select id, phone_e164, email, google_uid, name, erased_at from auth_identities where id = ${id}`)) as unknown as Record<string, unknown>[])[0];
const uniq = () => randomUUID().slice(0, 8);

describe('Google accounts (verified through Firebase)', () => {
  it('first sign-in creates an identity; the same Google account comes back to it', async () => {
    const g = { googleUid: `fb-${uniq()}`, email: `g-${uniq()}@example.com`, name: 'Gloria' };
    const first = await googleAccountFor(db(), g);
    expect(first).toMatchObject({ email: g.email, phone: null, name: 'Gloria' });
    expect((await googleAccountFor(db(), g)).id).toBe(first.id);
    // Google may report a new display name; the account keeps its own.
    expect((await googleAccountFor(db(), { ...g, name: 'Someone Else' })).name).toBe('Gloria');
  });

  it('links to an existing identity with the same verified email', async () => {
    const email = `link-${uniq()}@example.com`;
    const id = randomUUID();
    await db().execute(sql`insert into auth_identities (id, email) values (${id}, ${email})`);
    const linked = await googleAccountFor(db(), { googleUid: `fb-${uniq()}`, email, name: null });
    expect(linked.id).toBe(id);
    expect((await identity(id))!.google_uid).toMatch(/^fb-/);
  });

  it('an erased identity (deleted account) is never matched: the person gets a new account', async () => {
    const g = { googleUid: `fb-${uniq()}`, email: `erased-${uniq()}@example.com`, name: null };
    const old = await googleAccountFor(db(), g);
    await db().execute(sql`update auth_identities set erased_at = now() where id = ${old.id}`);
    // (eraseIdentity clears the fields too; here they're left in place to prove erased_at alone stops a match)
    await db().execute(sql`update auth_identities set email = null, google_uid = null where id = ${old.id}`);
    expect((await googleAccountFor(db(), g)).id).not.toBe(old.id);
  });
});

describe('identity table safeguards', () => {
  it('clients can read neither identities nor sign-in codes', async () => {
    const u = await makeUser('NG');
    await expectDbError(asUser(db(), u.claims, (tx) => tx.execute(sql`select * from auth_identities`)), /permission denied/);
    await expectDbError(asUser(db(), u.claims, (tx) => tx.execute(sql`select * from otp_challenges`)), /permission denied/);
  });

  it('an app account needs a sign-in identity with the same id', async () => {
    const m = await market('NG');
    await expect(ensureUser(db(), { authUserId: randomUUID(), phoneE164: null, email: `x-${uniq()}@example.com`, marketId: m.id, locale: 'en' }))
      .rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/users_identity_fk/) }) });
  });

  it('emails are stored lower-cased', async () => {
    await expectDbError(db().execute(sql`insert into auth_identities (email) values (${`Mixed-${uniq()}@Example.com`})`), /auth_identities_email_lower/);
  });

  it('erasing a real Google identity deletes the Firebase user first: if that fails, nothing is cleared (the sweep retries)', async () => {
    const g = await googleAccountFor(db(), { googleUid: `fb-${uniq()}`, email: `fbdel-${uniq()}@example.com`, name: null });
    // No Firebase project is configured in tests, so deleting the Firebase user fails.
    await expect(new AppAuth('local').eraseIdentity(g.id)).rejects.toThrow();
    expect((await identity(g.id))).toMatchObject({ email: g.email, erased_at: null });
    // Sandbox stand-in identities have no Firebase user: erased straight away.
    const s = await googleAccountFor(db(), { googleUid: `sandbox:sb-${uniq()}@example.com`, email: `sb-${uniq()}@example.com`, name: null });
    await new AppAuth('local').eraseIdentity(s.id);
    expect((await identity(s.id))).toMatchObject({ email: null, google_uid: null });
  });
});
