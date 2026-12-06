import 'server-only';
import { getAuth } from 'firebase-admin/auth';
import { googleIdentityFromClaims, type GoogleClaimsCheck } from '@/modules/identity/domain/google';
import { firebaseAdmin, firebaseAdminConfigured } from '@/providers/firebase';
import { authMode } from './mode';

/** The browser's Firebase config (public values). null when Firebase isn't set up for the web. */
export function firebaseWebConfig(): { apiKey: string; authDomain: string; projectId: string } | null {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY, projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  if (!apiKey || !projectId) return null;
  return { apiKey, projectId, authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || `${projectId}.firebaseapp.com` };
}

/**
 * "Continue with Google" is offered when it can work: always in local mode (sandbox stand-in page), and in
 * Firebase mode once Google is enabled in Firebase Auth, both web and server config are set, and
 * AUTH_GOOGLE_ENABLED=1.
 */
export function googleSignInEnabled(): boolean {
  if (authMode() === 'local') return true;
  return process.env.AUTH_GOOGLE_ENABLED === '1' && firebaseWebConfig() !== null && firebaseAdminConfigured();
}

/** Verify a Firebase ID token from the browser (signature, audience, expiry, revocation), then our rules. */
export async function verifyGoogleIdToken(idToken: string): Promise<GoogleClaimsCheck | { ok: false; reason: 'invalid_token' }> {
  if (!idToken || idToken.length > 8192) return { ok: false, reason: 'invalid_token' };
  try {
    const decoded = await getAuth(firebaseAdmin()).verifyIdToken(idToken, true);
    return googleIdentityFromClaims(decoded);
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'auth.google_token_rejected', error: (e as { code?: string }).code ?? String(e) }));
    return { ok: false, reason: 'invalid_token' };
  }
}

/** Delete the Firebase Auth user behind a deleted account. A user that's already gone is fine. */
export async function deleteFirebaseUser(uid: string) {
  try {
    await getAuth(firebaseAdmin()).deleteUser(uid);
  } catch (e) {
    if ((e as { code?: string }).code !== 'auth/user-not-found') throw e;
  }
}
