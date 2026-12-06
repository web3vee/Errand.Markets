/**
 * Which verified Firebase ID tokens count as a Google sign-in (docs/architecture/10).
 * The token's signature, audience, issuer and expiry are checked by the Firebase Admin SDK first;
 * this decides whether the identity inside is one we accept.
 */
export type GoogleIdentity = { googleUid: string; email: string; name: string | null };

export type FirebaseClaims = {
  uid?: unknown; email?: unknown; email_verified?: unknown; name?: unknown;
  firebase?: { sign_in_provider?: unknown } | null;
};

export type GoogleClaimsCheck = { ok: true; identity: GoogleIdentity } | { ok: false; reason: 'not_google' | 'no_email' | 'email_unverified' | 'no_uid' };

export function googleIdentityFromClaims(c: FirebaseClaims): GoogleClaimsCheck {
  // Only Google: Firebase may have other providers switched on (email link, anonymous…) that we don't offer.
  if (c.firebase?.sign_in_provider !== 'google.com') return { ok: false, reason: 'not_google' };
  if (typeof c.uid !== 'string' || !c.uid) return { ok: false, reason: 'no_uid' };
  if (typeof c.email !== 'string' || !c.email.includes('@')) return { ok: false, reason: 'no_email' };
  if (c.email_verified !== true) return { ok: false, reason: 'email_unverified' };
  const name = typeof c.name === 'string' ? c.name.trim().slice(0, 60) || null : null;
  return { ok: true, identity: { googleUid: c.uid, email: c.email.trim().toLowerCase(), name } };
}
