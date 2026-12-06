import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getAuth } from 'firebase-admin/auth';
import { describe, expect, it } from 'vitest';
import { firebaseAdmin } from '@/providers/firebase';
import { AppAuth, googleAccountFor } from '@/server/auth/app';
import { verifyGoogleIdToken } from '@/server/auth/google';
import { db } from './helpers';

/**
 * Google sign-in against the Firebase Auth emulator: real Firebase ID tokens, verified by the Admin SDK.
 * Optional (needs the emulator): FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_PROJECT_ID=demo-errand
 * with `firebase emulators:start --only auth --project demo-errand` running. Skipped otherwise.
 * The emulator's tokens are unsigned, so token signatures (checked against Google's keys in production)
 * aren't covered here; everything after the signature check is.
 */
const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const api = (path: string, body: unknown) =>
  fetch(`http://${host}/identitytoolkit.googleapis.com/v1/${path}?key=emulator`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j as { idToken: string; localId: string }; });
const googleToken = (claims: Record<string, unknown>) =>
  api('accounts:signInWithIdp', { postBody: `id_token=${encodeURIComponent(JSON.stringify(claims))}&providerId=google.com`, requestUri: 'http://localhost', returnSecureToken: true });

describe.skipIf(!host)('Firebase Auth emulator: Google sign-in', () => {
  it('accepts a real Google ID token, maps it to an identity, and erasing deletes the Firebase user', async () => {
    const email = `emu-${randomUUID().slice(0, 8)}@example.com`;
    const { idToken, localId } = await googleToken({ sub: `g-${randomUUID()}`, email, email_verified: true, name: 'Emu User' });
    const check = await verifyGoogleIdToken(idToken);
    expect(check).toEqual({ ok: true, identity: { googleUid: localId, email, name: 'Emu User' } });
    if (!check.ok) return;
    const acct = await googleAccountFor(db(), check.identity);
    expect((await googleAccountFor(db(), check.identity)).id).toBe(acct.id);

    await new AppAuth('firebase').eraseIdentity(acct.id);
    await expect(getAuth(firebaseAdmin()).getUser(localId)).rejects.toMatchObject({ code: 'auth/user-not-found' });
    const [row] = (await db().execute(sql`select email, google_uid, erased_at from auth_identities where id = ${acct.id}`)) as unknown as Record<string, unknown>[];
    expect(row).toMatchObject({ email: null, google_uid: null });
    // Erasing again (sweep retry) is fine even though the Firebase user is already gone.
    await new AppAuth('firebase').eraseIdentity(acct.id);
  });

  it('refuses unverified Google emails, non-Google sign-ins, garbage and revoked tokens', async () => {
    const unverified = await googleToken({ sub: `g-${randomUUID()}`, email: `u-${randomUUID().slice(0, 8)}@example.com`, email_verified: false });
    expect(await verifyGoogleIdToken(unverified.idToken)).toMatchObject({ ok: false, reason: 'email_unverified' });

    const password = await api('accounts:signUp', { email: `p-${randomUUID().slice(0, 8)}@example.com`, password: 'not-google-123', returnSecureToken: true });
    expect(await verifyGoogleIdToken(password.idToken)).toMatchObject({ ok: false, reason: 'not_google' });

    const good = await googleToken({ sub: `g-${randomUUID()}`, email: `f-${randomUUID().slice(0, 8)}@example.com`, email_verified: true });
    expect(await verifyGoogleIdToken('not-a-token')).toMatchObject({ ok: false, reason: 'invalid_token' });
    expect(await verifyGoogleIdToken('')).toMatchObject({ ok: false, reason: 'invalid_token' });

    // A revoked session is refused (verifyIdToken checks revocation).
    // (Revocation has 1-second resolution: revoke in a later second than the token was issued.)
    await new Promise((r) => setTimeout(r, 1100));
    await getAuth(firebaseAdmin()).revokeRefreshTokens(good.localId);
    expect(await verifyGoogleIdToken(good.idToken)).toMatchObject({ ok: false, reason: 'invalid_token' });
  });
});
