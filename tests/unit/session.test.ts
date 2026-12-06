import { beforeAll, describe, expect, it } from 'vitest';
import { googleIdentityFromClaims } from '@/modules/identity/domain/google';
import { signSession, verifySession } from '@/server/auth/app';

beforeAll(() => { process.env.AUTH_SESSION_SECRET = 'unit-test-session-secret-0123456789abc'; });

describe('session tokens', () => {
  it('phone sign-in: carries the phone in the session and claims', async () => {
    const s = await verifySession(await signSession('11111111-1111-4111-8111-111111111111', '+2348031234567'));
    expect(s).toMatchObject({ phoneE164: '+2348031234567', email: null, claims: { phone: '+2348031234567', role: 'authenticated' } });
  });
  it('Google sign-in: email and name, no phone claim', async () => {
    const s = await verifySession(await signSession('22222222-2222-4222-8222-222222222222', { phone: null, email: 'g@example.com', name: 'Gloria' }));
    expect(s).toMatchObject({ phoneE164: null, email: 'g@example.com', name: 'Gloria' });
    expect(s!.claims).not.toHaveProperty('phone');
  });
  it('rejects a token with neither phone nor email, tampered tokens, and tokens signed with another secret', async () => {
    expect(await verifySession(await signSession('33333333-3333-4333-8333-333333333333', { phone: null, email: null, name: 'x' }))).toBeNull();
    const t = await signSession('44444444-4444-4444-8444-444444444444', '+2348031234567');
    expect(await verifySession(t.slice(0, -2) + (t.endsWith('A') ? 'BB' : 'AA'))).toBeNull();
    process.env.AUTH_SESSION_SECRET = 'a-different-secret-0123456789abcdefghij';
    expect(await verifySession(t)).toBeNull();
    process.env.AUTH_SESSION_SECRET = 'unit-test-session-secret-0123456789abc';
  });
});

describe('Google identities from verified Firebase tokens', () => {
  const google = { uid: 'fb-uid-1', email: 'Gloria@Example.com', email_verified: true, name: ' Gloria G ', firebase: { sign_in_provider: 'google.com' } };
  it('accepts Google with a verified email (lower-cased, trimmed name)', () => {
    expect(googleIdentityFromClaims(google)).toEqual({ ok: true, identity: { googleUid: 'fb-uid-1', email: 'gloria@example.com', name: 'Gloria G' } });
  });
  it('refuses other Firebase providers, unverified or missing emails, and missing uids', () => {
    expect(googleIdentityFromClaims({ ...google, firebase: { sign_in_provider: 'password' } })).toMatchObject({ ok: false, reason: 'not_google' });
    expect(googleIdentityFromClaims({ ...google, firebase: { sign_in_provider: 'anonymous' } })).toMatchObject({ ok: false, reason: 'not_google' });
    expect(googleIdentityFromClaims({ ...google, firebase: null })).toMatchObject({ ok: false, reason: 'not_google' });
    expect(googleIdentityFromClaims({ ...google, email_verified: false })).toMatchObject({ ok: false, reason: 'email_unverified' });
    expect(googleIdentityFromClaims({ ...google, email_verified: 'true' })).toMatchObject({ ok: false, reason: 'email_unverified' });
    expect(googleIdentityFromClaims({ ...google, email: undefined })).toMatchObject({ ok: false, reason: 'no_email' });
    expect(googleIdentityFromClaims({ ...google, uid: '' })).toMatchObject({ ok: false, reason: 'no_uid' });
  });
  it('has no name when Google gives none', () => {
    expect(googleIdentityFromClaims({ ...google, name: undefined })).toMatchObject({ ok: true, identity: { name: null } });
  });
});
