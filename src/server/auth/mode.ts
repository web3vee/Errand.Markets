import 'server-only';

/**
 * 'firebase': Google sign-in through Firebase Auth (production). 'local': a labelled sandbox stand-in for
 * Google, refused on production deploys. Phone sign-in is the same in both (our own codes, sent through
 * the market's SMS provider). Default: 'firebase' when the Firebase web config is set.
 */
export function authMode(): 'local' | 'firebase' {
  const mode = process.env.AUTH_MODE ?? (process.env.NEXT_PUBLIC_FIREBASE_API_KEY ? 'firebase' : 'local');
  if (mode !== 'local' && mode !== 'firebase') throw new Error(`AUTH_MODE=${mode} is not supported (use firebase or local; Supabase Auth was removed)`);
  if (mode === 'local' && process.env.VERCEL_ENV === 'production') throw new Error('AUTH_MODE=local is not allowed on production deploys');
  return mode;
}
