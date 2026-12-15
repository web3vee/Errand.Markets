/**
 * Removes personal data and secrets from text before it leaves our servers (error reports, alerts).
 * Errand.markets runs on phone numbers, so they are the main thing to catch: E.164 numbers, local
 * formats and long digit runs (which also covers bank account numbers). Ids (UUIDs) and dates are kept:
 * they're what makes an error report useful, and they identify nobody outside our database.
 */
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const RULES: [RegExp, string][] = [
  [/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '[token]'], // JWTs (sessions, Firebase ID tokens)
  [/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [token]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_\w+/g, '[key]'], // Paystack-style API keys
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, '[email]'],
  [/\+\d[\d\s().-]{6,}\d/g, '[phone]'], // E.164 and international formats
  [/(?<![\w.-])0\d{2,4}[\s.-]?\d{3}[\s.-]?\d{3,4}(?![\w-])/g, '[phone]'], // local formats, e.g. 0803 123 4567
  [/(?<![\w.:-])\d{9,}(?![\w-])/g, '[number]'], // phone numbers without +, bank account numbers, ID numbers
];

export function scrubText(s: string): string {
  const ids: string[] = [];
  let out = s.replace(UUID, (m) => `\u0000${ids.push(m) - 1}\u0000`);
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => ids[Number(i)]!);
}

/** Every string inside a JSON-like value, scrubbed (depth-limited; non-plain objects are left alone). */
export function scrubDeep<T>(v: T, depth = 0): T {
  if (typeof v === 'string') return scrubText(v) as T;
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, depth + 1)) as T;
  if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? '[redacted]' : scrubDeep(x, depth + 1)])) as T;
}
const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|otp|code_hash|account_number|phone|email/i;

type Req = { url?: string; headers?: Record<string, string>; cookies?: unknown; data?: unknown; query_string?: unknown; env?: unknown };
/** A Sentry-style event, scrubbed: no user, no cookies, body, query string or headers beyond a safe few. */
export function scrubEvent<E extends { user?: unknown; request?: Req; message?: string; exception?: { values?: { value?: string }[] };
  breadcrumbs?: unknown[]; extra?: unknown; contexts?: unknown; tags?: unknown; transaction?: string }>(e: E): E {
  delete e.user;
  if (e.request) {
    const h = e.request.headers ?? {};
    e.request = {
      url: e.request.url ? scrubText(e.request.url.split('?')[0]!) : undefined,
      headers: Object.fromEntries(Object.entries(h).filter(([k]) => /^(user-agent|content-type|accept-language)$/i.test(k))),
    };
  }
  if (e.message) e.message = scrubText(e.message);
  if (e.transaction) e.transaction = scrubText(e.transaction);
  for (const x of e.exception?.values ?? []) if (x.value) x.value = scrubText(x.value);
  if (e.breadcrumbs) e.breadcrumbs = scrubDeep(e.breadcrumbs);
  if (e.extra) e.extra = scrubDeep(e.extra);
  if (e.contexts) e.contexts = scrubDeep(e.contexts);
  if (e.tags) e.tags = scrubDeep(e.tags);
  return e;
}
