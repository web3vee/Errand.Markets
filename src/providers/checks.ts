import { randomUUID } from 'node:crypto';
import { sumsubSignature } from './kyc/sumsub';
import type { ObjectStore } from './types';

/**
 * Provider checks (docs/architecture/21): one quick, read-only call per provider, to find out before
 * launch whether its credentials and settings work. Nothing here moves money, sends a message or starts
 * an identity check. The one write is a tiny test file in storage, which is deleted again.
 *
 * Results are a status and a code (plus a few safe values, never a key): the admin page and the script
 * turn codes into text, so a secret can't end up on screen or in a log.
 */
export type CheckStatus = 'ok' | 'info' | 'warn' | 'fail';
export type CheckResult = { status: CheckStatus; code: string; params?: Record<string, string | number> };
type Fetch = typeof fetch;

const TIMEOUT_MS = 10_000;
const r = (status: CheckStatus, code: string, params?: CheckResult['params']): CheckResult => (params ? { status, code, params } : { status, code });

async function getJson(f: Fetch, url: string, headers: Record<string, string> = {}) {
  const res = await f(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = (await res.json().catch(() => null)) as any;
  return { status: res.status, ok: res.ok, json };
}

/** A network failure (DNS, timeout, refused) as a result, without the provider's raw error text. */
const unreachable = (provider: string, e: unknown) =>
  r('fail', 'unreachable', { provider, reason: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network' });

// ── Paystack ─────────────────────────────────────────────────────────────────
/** Collections: the key works, matches the deploy (test vs live), and the account holds the market's currency. */
export async function checkPaystack(cfg: { secretKey: string; currency: string; production: boolean; baseUrl?: string }, f: Fetch = fetch): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const test = cfg.secretKey.startsWith('sk_test_');
  if (test && cfg.production) out.push(r('fail', 'paystack.test_key_in_production'));
  if (!test && !cfg.production) out.push(r('warn', 'paystack.live_key_outside_production'));
  try {
    const { status, ok, json } = await getJson(f, `${cfg.baseUrl ?? 'https://api.paystack.co'}/balance`, { authorization: `Bearer ${cfg.secretKey}` });
    if (status === 401 || status === 403) return [...out, r('fail', 'paystack.key_rejected', { status })];
    if (!ok || !json?.status) return [...out, r('fail', 'provider_error', { provider: 'Paystack', status })];
    const currencies: string[] = Array.isArray(json.data) ? json.data.map((b: { currency?: string }) => String(b.currency ?? '')) : [];
    if (!currencies.includes(cfg.currency)) return [...out, r('fail', 'paystack.currency_missing', { currency: cfg.currency, found: currencies.join(', ') || '—' })];
    out.push(r('ok', 'paystack.ok', { mode: test ? 'test' : 'live', currency: cfg.currency }));
  } catch (e) {
    out.push(unreachable('Paystack', e));
  }
  return out;
}

/** Transfers (Runner payouts): Paystack lists banks for the market's country and currency. */
export async function checkPaystackTransfers(cfg: { secretKey: string; currency: string; bankCountry: string; baseUrl?: string }, f: Fetch = fetch): Promise<CheckResult[]> {
  const q = new URLSearchParams({ country: cfg.bankCountry, currency: cfg.currency, perPage: '1' });
  try {
    const { status, ok, json } = await getJson(f, `${cfg.baseUrl ?? 'https://api.paystack.co'}/bank?${q}`, { authorization: `Bearer ${cfg.secretKey}` });
    if (status === 401 || status === 403) return [r('fail', 'paystack.key_rejected', { status })];
    if (!ok || !json?.status) return [r('fail', 'provider_error', { provider: 'Paystack', status })];
    if (!Array.isArray(json.data) || json.data.length === 0) return [r('fail', 'paystackTransfers.no_banks', { country: cfg.bankCountry, currency: cfg.currency })];
    // Transfers fail while the account asks for an OTP on each one; there is no read-only way to see that setting.
    return [r('ok', 'paystackTransfers.ok', { country: cfg.bankCountry }), r('info', 'paystackTransfers.otp_reminder')];
  } catch (e) {
    return [unreachable('Paystack', e)];
  }
}

// ── SMS ──────────────────────────────────────────────────────────────────────
/**
 * Termii: the key works, there is credit, and the sender ID is approved.
 * UNVERIFIED response shapes (as for the Termii adapter): get-balance → { balance, currency };
 * sender-id → { data: [{ sender_id, status }] }. An unexpected shape is a warning, not a failure.
 */
export async function checkTermii(cfg: { apiKey: string; senderId: string; baseUrl: string }, f: Fetch = fetch): Promise<CheckResult[]> {
  const key = encodeURIComponent(cfg.apiKey);
  const out: CheckResult[] = [];
  try {
    const { status, ok, json } = await getJson(f, `${cfg.baseUrl}/api/get-balance?api_key=${key}`);
    if (status === 401 || status === 403 || (!ok && status < 500)) return [r('fail', 'termii.key_rejected', { status })];
    if (!ok) return [r('fail', 'provider_error', { provider: 'Termii', status })];
    const balance = Number(json?.balance);
    if (!Number.isFinite(balance)) out.push(r('warn', 'termii.balance_unknown'));
    else if (balance <= 0) out.push(r('fail', 'termii.no_balance', { currency: String(json?.currency ?? '') }));
    else out.push(r('ok', 'termii.balance', { balance, currency: String(json?.currency ?? '') }));
  } catch (e) {
    return [unreachable('Termii', e)];
  }
  try {
    const { ok, json } = await getJson(f, `${cfg.baseUrl}/api/sender-id?api_key=${key}`);
    const list: { sender_id?: string; status?: string }[] | null = Array.isArray(json?.data) ? json.data : Array.isArray(json?.content) ? json.content : null;
    if (!ok || !list) out.push(r('warn', 'termii.sender_unchecked', { sender: cfg.senderId }));
    else {
      const s = list.find((x) => String(x.sender_id ?? '').toLowerCase() === cfg.senderId.toLowerCase());
      const st = String(s?.status ?? '').toLowerCase();
      if (!s) out.push(r('fail', 'termii.sender_unknown', { sender: cfg.senderId }));
      else if (st === 'active' || st === 'approved') out.push(r('ok', 'termii.sender_ok', { sender: cfg.senderId }));
      else out.push(r('fail', 'termii.sender_not_approved', { sender: cfg.senderId, status: st || '—' }));
    }
  } catch {
    out.push(r('warn', 'termii.sender_unchecked', { sender: cfg.senderId }));
  }
  return out;
}

/** Twilio: the account is active (and not a trial, which only texts verified numbers), and the Messaging Service exists. */
export async function checkTwilio(cfg: { accountSid: string; authToken: string; messagingServiceSid: string }, f: Fetch = fetch): Promise<CheckResult[]> {
  const auth = { authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64')}` };
  const out: CheckResult[] = [];
  try {
    const { status, ok, json } = await getJson(f, `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}.json`, auth);
    if (status === 401 || status === 403 || status === 404) return [r('fail', 'twilio.credentials_rejected', { status })];
    if (!ok) return [r('fail', 'provider_error', { provider: 'Twilio', status })];
    if (json?.status !== 'active') return [r('fail', 'twilio.account_inactive', { status: String(json?.status ?? '—') })];
    out.push(json?.type === 'Trial' ? r('warn', 'twilio.trial') : r('ok', 'twilio.ok'));
  } catch (e) {
    return [unreachable('Twilio', e)];
  }
  try {
    const { status, ok } = await getJson(f, `https://messaging.twilio.com/v1/Services/${encodeURIComponent(cfg.messagingServiceSid)}`, auth);
    out.push(ok ? r('ok', 'twilio.service_ok') : status === 404 ? r('fail', 'twilio.service_missing') : r('fail', 'provider_error', { provider: 'Twilio', status }));
  } catch (e) {
    out.push(unreachable('Twilio', e));
  }
  return out;
}

// ── Identity checks ──────────────────────────────────────────────────────────
/**
 * Dojah: the app id and secret key are accepted (wallet balance). UNVERIFIED path and headers
 * (GET /api/v1/balance with AppId + Authorization), like the rest of the Dojah adapter.
 */
export async function checkDojah(cfg: { appId: string; secretKey: string; baseUrl: string }, f: Fetch = fetch): Promise<CheckResult[]> {
  try {
    const { status, ok } = await getJson(f, `${cfg.baseUrl}/api/v1/balance`, { AppId: cfg.appId, Authorization: cfg.secretKey });
    if (status === 401 || status === 403) return [r('fail', 'dojah.key_rejected', { status })];
    if (!ok) return [r('warn', 'dojah.unexpected', { status })];
    return [r('ok', 'dojah.ok'), r('info', 'dojah.webhook_reminder')];
  } catch (e) {
    return [unreachable('Dojah', e)];
  }
}

/** Sumsub: the signed request is accepted and the verification level the market uses exists. */
export async function checkSumsub(cfg: { appToken: string; secretKey: string; levelName: string; baseUrl: string }, f: Fetch = fetch, now = () => Date.now()): Promise<CheckResult[]> {
  const path = '/resources/applicants/-/levels';
  const ts = Math.floor(now() / 1000).toString();
  try {
    const { status, ok, json } = await getJson(f, cfg.baseUrl + path, {
      'X-App-Token': cfg.appToken, 'X-App-Access-Ts': ts, 'X-App-Access-Sig': sumsubSignature(cfg.secretKey, ts, 'GET', path, ''),
    });
    if (status === 401 || status === 403) return [r('fail', 'sumsub.key_rejected', { status })];
    if (!ok) return [r('fail', 'provider_error', { provider: 'Sumsub', status })];
    const items: { name?: string }[] = Array.isArray(json?.items) ? json.items : Array.isArray(json?.list?.items) ? json.list.items : Array.isArray(json) ? json : [];
    if (!items.length) return [r('warn', 'sumsub.levels_unknown', { level: cfg.levelName })];
    if (!items.some((l) => l.name === cfg.levelName)) return [r('fail', 'sumsub.level_missing', { level: cfg.levelName })];
    return [r('ok', 'sumsub.ok', { level: cfg.levelName })];
  } catch (e) {
    return [unreachable('Sumsub', e)];
  }
}

// ── Platform ─────────────────────────────────────────────────────────────────
/** Storage: write, read back, link and delete a tiny test file. */
export async function checkStorage(store: ObjectStore, production: boolean): Promise<CheckResult[]> {
  const path = `_checks/${randomUUID()}.txt`;
  const body = new TextEncoder().encode('provider check');
  const out: CheckResult[] = [];
  if (store.sandbox) out.push(r(production ? 'fail' : 'warn', 'storage.local'));
  try {
    await store.put(path, body, 'text/plain');
  } catch {
    return [...out, r('fail', 'storage.write_failed', { backend: store.key })];
  }
  try {
    const got = await store.get(path);
    if (!got || new TextDecoder().decode(got.bytes) !== 'provider check') out.push(r('fail', 'storage.read_failed', { backend: store.key }));
    else if (store.signedUrl && !(await store.signedUrl(path, 60))) out.push(r('fail', 'storage.signed_url_failed', { backend: store.key }));
    else out.push(r('ok', 'storage.ok', { backend: store.key }));
  } catch {
    out.push(r('fail', 'storage.read_failed', { backend: store.key }));
  } finally {
    await store.delete(path).catch(() => out.push(r('warn', 'storage.delete_failed', { backend: store.key })));
  }
  return out;
}

/** Firebase Auth (Google sign-in): the service account may read users. A made-up uid must come back "not found". */
export async function checkFirebaseAuth(getUser: (uid: string) => Promise<unknown>): Promise<CheckResult[]> {
  try {
    await getUser(`provider-check-${randomUUID()}`);
    return [r('warn', 'firebaseAuth.unexpected')];
  } catch (e) {
    const code = String((e as { code?: string; errorInfo?: { code?: string } }).code ?? (e as { errorInfo?: { code?: string } }).errorInfo?.code ?? '');
    return code === 'auth/user-not-found' ? [r('ok', 'firebaseAuth.ok')] : [r('fail', 'firebaseAuth.failed', { code: code || 'unknown' })];
  }
}

/** A 32-byte base64 key (FIELD_ENCRYPTION_KEY), without printing it. */
export function checkEncryptionKey(raw: string | undefined): CheckResult[] {
  if (!raw) return [r('fail', 'config.missing', { names: 'FIELD_ENCRYPTION_KEY' })];
  const bytes = Buffer.from(raw, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === raw.replace(/\s/g, '') ? [r('ok', 'encryption.ok')] : [r('fail', 'encryption.bad_key', { bytes: bytes.length })];
}

/** Settings that must be present (names only in the result). */
export function checkPresent(env: Record<string, string | undefined>, names: string[], status: 'fail' | 'warn' = 'fail', okCode = 'config.present'): CheckResult[] {
  const missing = names.filter((n) => !env[n]?.trim());
  return missing.length ? [r(status, 'config.missing', { names: missing.join(', ') })] : [r('ok', okCode, { names: names.join(', ') })];
}

/** The worst status in a list (for the summary line). */
export function worst(results: CheckResult[]): CheckStatus {
  const order: CheckStatus[] = ['fail', 'warn', 'info', 'ok'];
  return order.find((s) => results.some((x) => x.status === s)) ?? 'ok';
}
