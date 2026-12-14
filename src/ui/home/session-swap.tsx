'use client';

import { useEffect, useState, type ReactNode } from 'react';

let pending: Promise<boolean> | null = null;
/** One request for everything that asks at the same moment; asked again on the next visit (sign-in may have changed). */
function fetchSignedIn() {
  pending ??= fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : { signedIn: false }))
    .then((b: { signedIn?: boolean }) => b.signedIn === true)
    .catch(() => false)
    .finally(() => { pending = null; });
  return pending;
}

/**
 * Public pages are prerendered, so the server can't know who is signed in. This shows `signedOut`
 * (what the prerendered HTML has, and what shows without JavaScript), then `signedIn` once the
 * browser confirms a session.
 */
export function SessionSwap({ signedOut, signedIn }: { signedOut: ReactNode; signedIn: ReactNode }) {
  const [isSignedIn, setSignedIn] = useState(false);
  useEffect(() => {
    let live = true;
    fetchSignedIn().then((v) => { if (live) setSignedIn(v); });
    return () => { live = false; };
  }, []);
  return <>{isSignedIn ? signedIn : signedOut}</>;
}
