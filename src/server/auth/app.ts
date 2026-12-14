import 'server-only';
import { randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { cookies } from 'next/headers';
import { sql } from 'drizzle-orm';
import { defaultDb, type Tx } from '../../../db/client';
import { uuidv7 } from '@/lib/ids';
import type { GoogleIdentity } from '@/modules/identity/domain/google';
import { challengeUsable, generateOtp, hashOtp, OTP_POLICY, otpMatches } from '@/modules/identity/domain/otp';
import { deleteFirebaseUser } from './google';
import type { AuthGateway, Session, VerifyResult } from './types';
import { SIGNED_IN_HINT_COOKIE } from '@/lib/signed-in-hint';
import { reportError } from '../observability';

/**
 * Sign-in for every environment (docs/architecture/10).
 * - Phone: our own 6-digit codes (only a keyed hash is stored; 5-minute expiry, 5 attempts), sent
 *   through the market's SMS provider (Termii in NG, Twilio in VC; the sandbox outbox in sandbox mode).
 * - Google: the caller passes an identity it has verified (a Firebase ID token, or the sandbox stand-in).
 * - Identities live in public.auth_identities; the session is an HS256 JWT { sub, role: 'authenticated',
 *   phone?, email? } in an httpOnly cookie, which RLS reads through auth.uid() / auth.jwt().
 */
export const SESSION_COOKIE = 'em_session';
const SESSION_HOURS = 12;
/** Google identities from the sandbox stand-in page (never real Firebase users). */
const SANDBOX_GOOGLE_PREFIX = 'sandbox:';

function secret() {
  // LOCAL_AUTH_SECRET is the old name (from when this was sandbox-only); still read so existing setups work.
  const s = process.env.AUTH_SESSION_SECRET ?? process.env.LOCAL_AUTH_SECRET;
  if (!s || s.length < 32) throw new Error('AUTH_SESSION_SECRET (≥32 chars) is required');
  return s;
}
const jwtKey = () => new TextEncoder().encode(`jwt:${secret()}`);

type Identity = { phone: string | null; email: string | null; name: string | null };

export async function signSession(userId: string, id: Identity | string) {
  const who = typeof id === 'string' ? { phone: id, email: null, name: null } : id;
  return new SignJWT({ role: 'authenticated', ...(who.phone ? { phone: who.phone } : {}), ...(who.email ? { email: who.email } : {}), ...(who.name ? { name: who.name } : {}) })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setAudience('authenticated').setIssuer('errand-markets')
    .setIssuedAt().setExpirationTime(`${SESSION_HOURS}h`).setJti(randomUUID()).sign(jwtKey());
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export async function verifySession(token: string): Promise<Session | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey(), { audience: 'authenticated', issuer: ['errand-markets', 'errand-local'], algorithms: ['HS256'] });
    const phone = str(payload.phone); const email = str(payload.email);
    if (!payload.sub || (!phone && !email)) return null;
    return { userId: payload.sub, phoneE164: phone, email, name: str(payload.name), claims: { sub: payload.sub, role: 'authenticated', ...(phone ? { phone } : {}), ...(email ? { email } : {}) } };
  } catch {
    return null;
  }
}

async function setSessionCookie(userId: string, who: Identity): Promise<Session> {
  const token = await signSession(userId, who);
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: SESSION_HOURS * 3600,
  });
  (await cookies()).set(SIGNED_IN_HINT_COOKIE, '1', {
    httpOnly: false, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: SESSION_HOURS * 3600,
  });
  return (await verifySession(token))!;
}

type Row = { id: string; phone: string | null; email: string | null; name: string | null };
const rows = async (tx: Tx | ReturnType<typeof defaultDb>, q: ReturnType<typeof sql>) => (await tx.execute(q)) as unknown as Row[];
const RETURNING = sql`returning id, phone_e164 as phone, email, name`;

/** Check (and consume) the newest code sent to a phone. */
async function consumeCode(tx: Tx, phone: string, code: string): Promise<'ok' | 'invalid_code' | 'expired' | 'too_many_attempts'> {
  const found = (await tx.execute(sql`select id, code_hash, attempts, expires_at, consumed_at from otp_challenges
    where phone = ${phone} and consumed_at is null order by created_at desc limit 1 for update`)) as unknown as
    { id: string; code_hash: string; attempts: number; expires_at: Date; consumed_at: Date | null }[];
  const c = found[0];
  if (!c) return 'expired';
  const state = challengeUsable({ attempts: c.attempts, expiresAt: new Date(c.expires_at), consumedAt: c.consumed_at }, new Date());
  if (state !== 'ok') return state;
  if (!otpMatches(secret(), phone, code, c.code_hash)) {
    await tx.execute(sql`update otp_challenges set attempts = attempts + 1 where id = ${c.id}`);
    return c.attempts + 1 >= OTP_POLICY.maxAttemptsPerCode ? 'too_many_attempts' : 'invalid_code';
  }
  await tx.execute(sql`update otp_challenges set consumed_at = now() where id = ${c.id}`);
  return 'ok';
}

async function sendCode(phone: string, send: (code: string) => Promise<void>) {
  const code = generateOtp();
  const db = defaultDb();
  await db.execute(sql`update otp_challenges set consumed_at = now() where phone = ${phone} and consumed_at is null`);
  await db.execute(sql`insert into otp_challenges (id, phone, code_hash, expires_at)
    values (${uuidv7()}, ${phone}, ${hashOtp(secret(), phone, code)}, now() + make_interval(secs => ${OTP_POLICY.ttlSeconds}))`);
  try {
    await send(code);
    return { ok: true as const };
  } catch (e) {
    reportError('otp.send_failed', e);
    return { ok: false as const, error: 'send_failed' as const };
  }
}

/**
 * The identity for a verified Google account: the one already linked to it; else the one with the same
 * (Google-verified) email, which gets linked; else a new one (email + name, no phone). Erased identities
 * (deleted accounts) never match, so a deleted person signing in again gets a new account.
 */
export async function googleAccountFor(db: ReturnType<typeof defaultDb>, g: GoogleIdentity): Promise<Row> {
  return db.transaction(async (tx) => {
    const [linked] = await rows(tx, sql`update auth_identities set last_sign_in_at = now()
      where google_uid = ${g.googleUid} and erased_at is null ${RETURNING}`);
    if (linked) return linked;
    const [byEmail] = await rows(tx, sql`update auth_identities set last_sign_in_at = now(), google_uid = ${g.googleUid}
      where email = ${g.email} and erased_at is null ${RETURNING}`);
    if (byEmail) return byEmail;
    const [created] = await rows(tx, sql`insert into auth_identities (email, google_uid, name, last_sign_in_at)
      values (${g.email}, ${g.googleUid}, ${g.name}, now()) ${RETURNING}`);
    return created!;
  });
}

export class AppAuth implements AuthGateway {
  constructor(readonly mode: 'firebase' | 'local') {}

  startOtp(phone: string, send: (code: string) => Promise<void>) {
    return sendCode(phone, send);
  }

  async verifyOtp(phone: string, code: string): Promise<VerifyResult> {
    return defaultDb().transaction(async (tx) => {
      const state = await consumeCode(tx, phone, code);
      if (state !== 'ok') return { ok: false as const, error: state };
      const [u] = await rows(tx, sql`insert into auth_identities (phone_e164, last_sign_in_at) values (${phone}, now())
        on conflict (phone_e164) do update set last_sign_in_at = now() ${RETURNING}`);
      return { ok: true as const, session: await setSessionCookie(u!.id, { phone, email: u!.email, name: u!.name }) };
    });
  }

  async startPhoneLink(phone: string, send: (code: string) => Promise<void>) {
    const me = await this.getSession();
    if (!me) return { ok: false as const, error: 'send_failed' as const };
    const taken = await rows(defaultDb(), sql`select id from auth_identities where phone_e164 = ${phone} and id <> ${me.userId}`);
    if (taken.length) return { ok: false as const, error: 'phone_taken' as const };
    return sendCode(phone, send);
  }

  async verifyPhoneLink(phone: string, code: string): Promise<VerifyResult> {
    const me = await this.getSession();
    if (!me) return { ok: false as const, error: 'expired' as const };
    return defaultDb().transaction(async (tx) => {
      const state = await consumeCode(tx, phone, code);
      if (state !== 'ok') return { ok: false as const, error: state };
      const taken = await rows(tx, sql`select id from auth_identities where phone_e164 = ${phone} and id <> ${me.userId}`);
      if (taken.length) return { ok: false as const, error: 'phone_taken' as const };
      await tx.execute(sql`update auth_identities set phone_e164 = ${phone} where id = ${me.userId} and erased_at is null`);
      return { ok: true as const, session: await setSessionCookie(me.userId, { phone, email: me.email, name: me.name }) };
    });
  }

  async signInWithGoogle(g: GoogleIdentity): Promise<Session> {
    const u = await googleAccountFor(defaultDb(), g);
    return setSessionCookie(u.id, { phone: u.phone, email: g.email, name: u.name ?? g.name });
  }

  /** SANDBOX ONLY — the "Continue with Google" stand-in: any email, no Google account involved. */
  async sandboxGoogleSignIn(email: string, name: string | null): Promise<Session> {
    if (this.mode !== 'local') throw new Error('sandbox Google sign-in is only available in local mode');
    return this.signInWithGoogle({ googleUid: `${SANDBOX_GOOGLE_PREFIX}${email}`, email, name });
  }

  async getSession() {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    return token ? verifySession(token) : null;
  }

  async signOut() {
    (await cookies()).delete(SESSION_COOKIE);
    (await cookies()).delete(SIGNED_IN_HINT_COOKIE);
  }

  async eraseIdentity(userId: string) {
    const [row] = (await defaultDb().execute(sql`select google_uid from auth_identities where id = ${userId}`)) as unknown as { google_uid: string | null }[];
    // Firebase first: if that fails, the uid is still here for the sweep to retry with.
    if (row?.google_uid && !row.google_uid.startsWith(SANDBOX_GOOGLE_PREFIX)) await deleteFirebaseUser(row.google_uid);
    await defaultDb().execute(sql`update auth_identities set phone_e164 = null, email = null, google_uid = null, name = null,
      erased_at = coalesce(erased_at, now()) where id = ${userId}`);
  }
}
