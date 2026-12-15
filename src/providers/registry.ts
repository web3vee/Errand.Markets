import 'server-only';
import { z } from 'zod';
import { DojahKyc } from './kyc/dojah';
import { SandboxKyc } from './kyc/sandbox';
import { SumsubKyc } from './kyc/sumsub';
import { SandboxSms } from './sms/sandbox';
import { SandboxEmail } from './email/sandbox';
import { ResendEmail } from './email/resend';
import { TermiiSms } from './sms/termii';
import { TwilioSms } from './sms/twilio';
import { PaystackPayments } from './payments/paystack';
import { BankBatchPayouts } from './payouts/bank-batch';
import { PaystackTransfers } from './payouts/paystack-transfers';
import { SandboxTransfers } from './payouts/sandbox';
import { SandboxPayments } from './payments/sandbox';
import { SandboxPush, WebPushProvider } from './push/web-push';
import { LocalObjectStore } from './storage/local';
import { FirebaseObjectStore } from './storage/firebase';
import { firebaseAdminConfigured } from './firebase';
import { checkDojah, checkPaystack, checkPaystackTransfers, checkSumsub, checkTermii, checkTwilio, type CheckResult } from './checks';
import type { EmailProvider, KycProvider, ObjectStore, PaymentProvider, PayoutProvider, ProviderContext, ProviderMode, PushProvider, SmsProvider } from './types';

type MarketLike = {
  id: string | null; code: string; slug: string; timezone: string; formatLocale: string;
  currency: { code: string; minorUnit: number };
  providers: { sms: string; kyc: string; payment: string; payout: string };
};
type Deps = {
  writeOutbox: (m: { to: string; body: string; marketCode: string; channel?: 'sms' | 'email' }) => Promise<number>;
  sandboxKycLaunchUrl: (verificationId: string) => string;
  sandboxCheckoutUrl: (intentId: string) => string;
};

const isProductionDeploy = () => process.env.VERCEL_ENV === 'production';

/** PROVIDER_MODE_<MARKET> = sandbox | live (default sandbox). Sandbox is refused on production deploys. */
export function providerMode(code: string): ProviderMode {
  const mode = process.env[`PROVIDER_MODE_${code}`] === 'live' ? 'live' : 'sandbox';
  if (mode === 'sandbox' && isProductionDeploy()) throw new Error(`Market ${code} is in sandbox mode on a production deploy`);
  return mode;
}

/** A provider's settings are missing or malformed. `names` are the variable names (never values). */
export class MissingCredentialsError extends Error {
  constructor(prefix: string, code: string, readonly names: string[]) {
    super(`Missing/invalid credentials for ${prefix} in ${code}: ${names.join(', ')}`);
  }
}

/** Reads <PREFIX>_<NAME>_<MARKET> variables, failing fast with the exact missing names. */
function creds<T extends z.ZodRawShape>(prefix: string, code: string, shape: T): z.infer<z.ZodObject<T>> {
  const raw = Object.fromEntries(Object.keys(shape).map((k) => [k, process.env[`${prefix}_${k}_${code}`]]));
  const parsed = z.object(shape).safeParse(raw);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${prefix}_${String(i.path[0])}_${code}`);
    throw new MissingCredentialsError(prefix, code, missing);
  }
  return parsed.data;
}

export function providerContext(m: MarketLike, locale: string): ProviderContext {
  return {
    market: { id: m.id, code: m.code, currency: m.currency.code, minorUnit: m.currency.minorUnit, timezone: m.timezone, locale },
    mode: providerMode(m.code),
  };
}

export function smsFor(m: MarketLike, deps: Deps): SmsProvider {
  if (providerMode(m.code) === 'sandbox') return new SandboxSms(deps.writeOutbox);
  switch (m.providers.sms) {
    case 'termii': {
      const c = creds('TERMII', m.code, { API_KEY: z.string().min(1), SENDER_ID: z.string().min(1).max(11), BASE_URL: z.string().url().default('https://api.ng.termii.com') });
      return new TermiiSms({ apiKey: c.API_KEY, senderId: c.SENDER_ID, baseUrl: c.BASE_URL });
    }
    case 'twilio': {
      const c = creds('TWILIO', m.code, { ACCOUNT_SID: z.string().startsWith('AC'), AUTH_TOKEN: z.string().min(1), MESSAGING_SERVICE_SID: z.string().startsWith('MG') });
      return new TwilioSms({ accountSid: c.ACCOUNT_SID, authToken: c.AUTH_TOKEN, messagingServiceSid: c.MESSAGING_SERVICE_SID });
    }
    default:
      throw new Error(`Unknown SMS provider "${m.providers.sms}" for ${m.code}`);
  }
}

export function kycFor(m: MarketLike, deps: Deps): KycProvider {
  if (providerMode(m.code) === 'sandbox') {
    const secret = process.env.SANDBOX_WEBHOOK_SECRET;
    if (!secret) throw new Error('SANDBOX_WEBHOOK_SECRET is required in sandbox mode');
    return new SandboxKyc({ secret, launchUrl: deps.sandboxKycLaunchUrl });
  }
  switch (m.providers.kyc) {
    case 'dojah': {
      const c = creds('DOJAH', m.code, {
        APP_ID: z.string().min(1), PUBLIC_KEY: z.string().min(1), SECRET_KEY: z.string().min(1), WIDGET_ID: z.string().min(1),
        WEBHOOK_ALG: z.enum(['sha256', 'sha512']).default('sha256'),
      });
      return new DojahKyc({ appId: c.APP_ID, publicKey: c.PUBLIC_KEY, secretKey: c.SECRET_KEY, widgetId: c.WIDGET_ID, webhookAlg: c.WEBHOOK_ALG });
    }
    case 'sumsub': {
      const c = creds('SUMSUB', m.code, {
        APP_TOKEN: z.string().min(1), SECRET_KEY: z.string().min(1), WEBHOOK_SECRET: z.string().min(1),
        LEVEL_NAME: z.string().min(1), BASE_URL: z.string().url().default('https://api.sumsub.com'),
      });
      return new SumsubKyc({ appToken: c.APP_TOKEN, secretKey: c.SECRET_KEY, webhookSecret: c.WEBHOOK_SECRET, levelName: c.LEVEL_NAME, baseUrl: c.BASE_URL });
    }
    default:
      throw new Error(`Unknown KYC provider "${m.providers.kyc}" for ${m.code}`);
  }
}

export class ProviderUnavailableError extends Error {}

/** Payments: sandbox simulator in sandbox mode; otherwise the market's provider (Scotiabank ECom+ isn't built yet). */
export function paymentFor(m: MarketLike, deps: Deps): PaymentProvider {
  if (providerMode(m.code) === 'sandbox') {
    const secret = process.env.SANDBOX_WEBHOOK_SECRET;
    if (!secret) throw new Error('SANDBOX_WEBHOOK_SECRET is required in sandbox mode');
    return new SandboxPayments({ secret, checkoutUrl: deps.sandboxCheckoutUrl });
  }
  switch (m.providers.payment) {
    case 'paystack': {
      const c = creds('PAYSTACK', m.code, { SECRET_KEY: z.string().startsWith('sk_'), CUSTOMER_EMAIL_DOMAIN: z.string().min(3) });
      return new PaystackPayments({ secretKey: c.SECRET_KEY, customerEmailDomain: c.CUSTOMER_EMAIL_DOMAIN, currency: m.currency.code });
    }
    default:
      throw new ProviderUnavailableError(`Payment provider "${m.providers.payment}" for ${m.code} isn't available yet`);
  }
}

/** Payouts: bank batch files need no credentials (same in sandbox); automated transfers use the sandbox simulator in sandbox mode. */
export function payoutFor(m: MarketLike): PayoutProvider {
  const sandbox = providerMode(m.code) === 'sandbox';
  if (m.providers.payout === 'bank_batch') return new BankBatchPayouts(sandbox);
  if (sandbox) return new SandboxTransfers();
  switch (m.providers.payout) {
    case 'paystack_transfers': {
      const c = creds('PAYSTACK', m.code, { SECRET_KEY: z.string().startsWith('sk_'), ...paystackCountryShape(m) });
      return new PaystackTransfers({ secretKey: c.SECRET_KEY, currency: m.currency.code, bankCountry: c.BANK_COUNTRY, recipientType: c.RECIPIENT_TYPE });
    }
    default:
      throw new ProviderUnavailableError(`Payout provider "${m.providers.payout}" for ${m.code} isn't available yet`);
  }
}

/**
 * Paystack's per-country values (PAYSTACK_BANK_COUNTRY_<MARKET>, PAYSTACK_RECIPIENT_TYPE_<MARKET>).
 * Nigeria's (country "nigeria", recipient type "nuban") are the defaults for NGN markets; any other
 * Paystack country must set both, from Paystack's docs, or payouts fail fast naming the variables.
 */
export function paystackCountryShape(m: Pick<MarketLike, 'currency'>) {
  const ngn = m.currency.code === 'NGN';
  return {
    BANK_COUNTRY: ngn ? z.string().min(2).default('nigeria') : z.string().min(2),
    RECIPIENT_TYPE: ngn ? z.string().min(2).default('nuban') : z.string().min(2),
  };
}

/** Identity documents each KYC provider integration can verify (market kycDocuments must be a subset). */
export const KYC_PROVIDER_DOCUMENTS: Record<string, readonly string[]> = {
  dojah: DojahKyc.DOCUMENTS,
  sumsub: SumsubKyc.DOCUMENTS,
};

/** The provider key that payment webhooks for this market arrive under (route segment). */
export function paymentWebhookKey(m: MarketLike): string {
  return providerMode(m.code) === 'sandbox' ? 'sandbox-pay' : m.providers.payment;
}

/** The provider key that webhooks for this market's KYC arrive under (route segment). */
export function kycWebhookKey(m: MarketLike): string {
  return providerMode(m.code) === 'sandbox' ? 'sandbox-kyc' : m.providers.kyc;
}

/** Object storage is platform-wide (paths are prefixed by market so a market can move region later). */
let store: ObjectStore | null = null;
export function objectStore(): ObjectStore {
  if (store) return store;
  if (firebaseAdminConfigured() && process.env.STORAGE_MODE !== 'local') {
    store = new FirebaseObjectStore(process.env.FIREBASE_STORAGE_BUCKET || undefined);
  } else {
    if (isProductionDeploy()) throw new Error('Local object storage is not allowed on production deploys');
    store = new LocalObjectStore(process.env.LOCAL_STORAGE_DIR ?? `${process.cwd()}/.data/uploads`);
  }
  return store;
}

/** Web Push when VAPID keys are configured; otherwise the sandbox recorder. */
export function pushProvider(writeOutbox: (m: { to: string; body: string; marketCode: string }) => Promise<unknown>): PushProvider {
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY, privateKey = process.env.VAPID_PRIVATE_KEY;
  if (publicKey && privateKey) return new WebPushProvider({ subject: process.env.VAPID_SUBJECT ?? 'mailto:ops@errand.markets', publicKey, privateKey });
  if (isProductionDeploy()) throw new Error('VAPID keys are required on production deploys');
  return new SandboxPush((m) => writeOutbox({ ...m, marketCode: 'push' }));
}

/**
 * Email (docs/architecture/27): one sender for the whole platform. Sandbox markets write to the outbox.
 * Live: EMAIL_PROVIDER=resend with RESEND_API_KEY and EMAIL_FROM; null (email skipped) when not set up.
 */
export function emailFor(m: MarketLike, deps: Deps): EmailProvider | null {
  if (providerMode(m.code) === 'sandbox') return new SandboxEmail((x) => deps.writeOutbox({ ...x, marketCode: m.code }));
  if (process.env.EMAIL_PROVIDER !== 'resend') return null;
  const key = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!key || !from) throw new Error('Missing email credentials: RESEND_API_KEY, EMAIL_FROM');
  return new ResendEmail({ apiKey: key, from, replyTo: process.env.EMAIL_REPLY_TO ?? null });
}

// ── Provider checks (docs/architecture/24) ───────────────────────────────────
export type CheckGroup = { key: 'mode' | 'sms' | 'kyc' | 'payment' | 'payout'; provider: string; results: CheckResult[] };

/** Run one provider's check, turning missing settings into a result that names them. */
async function guarded(run: () => Promise<CheckResult[]>): Promise<CheckResult[]> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof MissingCredentialsError) return [{ status: 'fail', code: 'config.missing', params: { names: e.names.join(', ') } }];
    return [{ status: 'fail', code: 'check_crashed' }];
  }
}

/**
 * A market's provider checks, using the same settings (and the same parsing) as the providers themselves.
 * Sandbox mode calls no provider: it reports the mode only (refused on a production deploy).
 */
export async function marketProviderChecks(m: MarketLike, f: typeof fetch = fetch): Promise<CheckGroup[]> {
  const production = isProductionDeploy();
  const live = process.env[`PROVIDER_MODE_${m.code}`] === 'live';
  if (!live) return [{ key: 'mode', provider: 'sandbox', results: [{ status: production ? 'fail' : 'info', code: production ? 'mode.sandbox_in_production' : 'mode.sandbox', params: { code: m.code } }] }];

  const groups: CheckGroup[] = [{ key: 'mode', provider: 'live', results: [{ status: 'ok', code: 'mode.live' }] }];
  const sms = m.providers.sms;
  groups.push({ key: 'sms', provider: sms, results: await guarded(async () => {
    if (sms === 'termii') {
      const c = creds('TERMII', m.code, { API_KEY: z.string().min(1), SENDER_ID: z.string().min(1).max(11), BASE_URL: z.string().url().default('https://api.ng.termii.com') });
      return checkTermii({ apiKey: c.API_KEY, senderId: c.SENDER_ID, baseUrl: c.BASE_URL }, f);
    }
    if (sms === 'twilio') {
      const c = creds('TWILIO', m.code, { ACCOUNT_SID: z.string().startsWith('AC'), AUTH_TOKEN: z.string().min(1), MESSAGING_SERVICE_SID: z.string().startsWith('MG') });
      return checkTwilio({ accountSid: c.ACCOUNT_SID, authToken: c.AUTH_TOKEN, messagingServiceSid: c.MESSAGING_SERVICE_SID }, f);
    }
    return [{ status: 'fail', code: 'provider.unknown', params: { provider: sms } }];
  }) });

  const kyc = m.providers.kyc;
  groups.push({ key: 'kyc', provider: kyc, results: await guarded(async () => {
    if (kyc === 'dojah') {
      const c = creds('DOJAH', m.code, {
        APP_ID: z.string().min(1), PUBLIC_KEY: z.string().min(1), SECRET_KEY: z.string().min(1), WIDGET_ID: z.string().min(1),
        BASE_URL: z.string().url().default('https://api.dojah.io'),
      });
      return checkDojah({ appId: c.APP_ID, secretKey: c.SECRET_KEY, baseUrl: c.BASE_URL }, f);
    }
    if (kyc === 'sumsub') {
      const c = creds('SUMSUB', m.code, {
        APP_TOKEN: z.string().min(1), SECRET_KEY: z.string().min(1), WEBHOOK_SECRET: z.string().min(1),
        LEVEL_NAME: z.string().min(1), BASE_URL: z.string().url().default('https://api.sumsub.com'),
      });
      return checkSumsub({ appToken: c.APP_TOKEN, secretKey: c.SECRET_KEY, levelName: c.LEVEL_NAME, baseUrl: c.BASE_URL }, f);
    }
    return [{ status: 'fail', code: 'provider.unknown', params: { provider: kyc } }];
  }) });

  const pay = m.providers.payment;
  groups.push({ key: 'payment', provider: pay, results: await guarded(async () => {
    if (pay === 'paystack') {
      const c = creds('PAYSTACK', m.code, { SECRET_KEY: z.string().startsWith('sk_'), CUSTOMER_EMAIL_DOMAIN: z.string().min(3) });
      return checkPaystack({ secretKey: c.SECRET_KEY, currency: m.currency.code, production }, f);
    }
    return [{ status: 'fail', code: 'payment.not_built', params: { provider: pay } }];
  }) });

  const payout = m.providers.payout;
  groups.push({ key: 'payout', provider: payout, results: await guarded(async () => {
    if (payout === 'bank_batch') return [{ status: 'info', code: 'payout.bank_batch' }];
    if (payout === 'paystack_transfers') {
      const c = creds('PAYSTACK', m.code, { SECRET_KEY: z.string().startsWith('sk_'), ...paystackCountryShape(m) });
      return checkPaystackTransfers({ secretKey: c.SECRET_KEY, currency: m.currency.code, bankCountry: c.BANK_COUNTRY }, f);
    }
    return [{ status: 'fail', code: 'provider.unknown', params: { provider: payout } }];
  }) });
  return groups;
}
