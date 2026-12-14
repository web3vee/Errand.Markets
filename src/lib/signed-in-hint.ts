/**
 * A readable (non-httpOnly) companion to the session cookie. It carries no identity — only "someone
 * is signed in on this browser" — so static marketing pages can adjust their chrome without going dynamic.
 */
export const SIGNED_IN_HINT_COOKIE = 'em_signed_in';

/** Runs in <head> before first paint so signed-in-only styling applies without a flash. */
export const signedInHintScript = `try{document.documentElement.toggleAttribute('data-signed-in',/(?:^|; )${SIGNED_IN_HINT_COOKIE}=1/.test(document.cookie))}catch(e){}`;

export function readSignedInHint(cookie: string): boolean {
  return new RegExp(`(?:^|; )${SIGNED_IN_HINT_COOKIE}=1`).test(cookie);
}
