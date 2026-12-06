import type { JwtClaims } from '../../../db/client';
import type { GoogleIdentity } from '@/modules/identity/domain/google';

/** A signed-in user. `phoneE164` is null for Google accounts that haven't verified a phone yet. */
export type Session = { userId: string; phoneE164: string | null; email: string | null; name: string | null; claims: JwtClaims };

export type StartResult = { ok: true } | { ok: false; error: 'send_failed' | 'phone_taken' };
export type VerifyResult = { ok: true; session: Session } | { ok: false; error: 'invalid_code' | 'expired' | 'too_many_attempts' | 'phone_taken' };

/**
 * Sign-in by phone code or Google, and adding a verified phone to an account that has none.
 * One implementation (AppAuth) in every environment. `mode` only decides where Google sign-ins come
 * from: Firebase ('firebase'), or a labelled sandbox stand-in page ('local', refused on production).
 */
export interface AuthGateway {
  readonly mode: 'firebase' | 'local';
  startOtp(phoneE164: string, send: (code: string) => Promise<void>): Promise<StartResult>;
  verifyOtp(phoneE164: string, code: string): Promise<VerifyResult>;
  /** Signed-in user adds a phone: send a code to it (refused if another account already has it). */
  startPhoneLink(phoneE164: string, send: (code: string) => Promise<void>): Promise<StartResult>;
  verifyPhoneLink(phoneE164: string, code: string): Promise<VerifyResult>;
  /** Sign in (or create) the account for a Google identity the caller has already verified. */
  signInWithGoogle(identity: GoogleIdentity): Promise<Session>;
  getSession(): Promise<Session | null>;
  signOut(): Promise<void>;
  /**
   * After the app account is deleted: clear the identity's phone, email and Google link (and delete the
   * Firebase user), so the number or address can sign up afresh and nothing points back to the person.
   * Keeps the identity's id (app records reference it). Safe to repeat. Needs no session.
   */
  eraseIdentity(userId: string): Promise<void>;
}
