import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKET_SEED } from '../../db/seed/markets';
import {
  checkDojah, checkEncryptionKey, checkFirebaseAuth, checkPaystack, checkPaystackTransfers, checkPresent, checkStorage, checkSumsub, checkTermii, checkTwilio, worst,
} from '@/providers/checks';
import { marketProviderChecks } from '@/providers/registry';
import { LocalObjectStore } from '@/providers/storage/local';
import type { ObjectStore } from '@/providers/types';
import en from '../../messages/en.json';

type Route = { status?: number; body?: unknown } | Error;
/** A fake fetch: the first route whose key is in the URL answers. Records every request. */
function fake(routes: Record<string, Route>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? routes[key]! : { status: 404, body: {} };
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const codes = (rs: { code: string }[]) => rs.map((r) => r.code);
const SECRET = 'sk_test_0123456789abcdef';

describe('Paystack checks', () => {
  it('passes with a test key outside production when the account holds the currency', async () => {
    const { f, calls } = fake({ '/balance': { body: { status: true, data: [{ currency: 'NGN', balance: 0 }] } } });
    expect(await checkPaystack({ secretKey: SECRET, currency: 'NGN', production: false }, f)).toEqual([{ status: 'ok', code: 'paystack.ok', params: { mode: 'test', currency: 'NGN' } }]);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
  });
  it('flags a test key on production, a live key elsewhere, a refused key and a missing currency', async () => {
    const ok = fake({ '/balance': { body: { status: true, data: [{ currency: 'NGN' }] } } }).f;
    expect(codes(await checkPaystack({ secretKey: SECRET, currency: 'NGN', production: true }, ok))).toEqual(['paystack.test_key_in_production', 'paystack.ok']);
    expect((await checkPaystack({ secretKey: 'sk_live_x', currency: 'NGN', production: false }, ok))[0]).toMatchObject({ status: 'warn', code: 'paystack.live_key_outside_production' });
    const refused = fake({ '/balance': { status: 401, body: { status: false, message: 'Invalid key' } } }).f;
    expect(await checkPaystack({ secretKey: SECRET, currency: 'NGN', production: false }, refused)).toEqual([{ status: 'fail', code: 'paystack.key_rejected', params: { status: 401 } }]);
    const usd = fake({ '/balance': { body: { status: true, data: [{ currency: 'USD' }] } } }).f;
    expect(await checkPaystack({ secretKey: SECRET, currency: 'NGN', production: false }, usd)).toEqual([{ status: 'fail', code: 'paystack.currency_missing', params: { currency: 'NGN', found: 'USD' } }]);
  });
  it('reports an unreachable provider without its error text', async () => {
    const down = fake({ '/balance': Object.assign(new Error('getaddrinfo ENOTFOUND api.paystack.co sk_test_leak'), { name: 'TypeError' }) }).f;
    const [r] = await checkPaystack({ secretKey: SECRET, currency: 'NGN', production: false }, down);
    expect(r).toEqual({ status: 'fail', code: 'unreachable', params: { provider: 'Paystack', reason: 'network' } });
  });
  it('transfers: banks listed for the country, plus the OTP reminder', async () => {
    const { f, calls } = fake({ '/bank?': { body: { status: true, data: [{ name: 'Access Bank' }] } } });
    expect(codes(await checkPaystackTransfers({ secretKey: SECRET, currency: 'NGN', bankCountry: 'nigeria' }, f))).toEqual(['paystackTransfers.ok', 'paystackTransfers.otp_reminder']);
    expect(calls[0]!.url).toContain('country=nigeria&currency=NGN');
    const none = fake({ '/bank?': { body: { status: true, data: [] } } }).f;
    expect(codes(await checkPaystackTransfers({ secretKey: SECRET, currency: 'NGN', bankCountry: 'nigeria' }, none))).toEqual(['paystackTransfers.no_banks']);
  });
});

describe('SMS checks', () => {
  const termii = { apiKey: 'tk', senderId: 'Errand', baseUrl: 'https://api.ng.termii.com' };
  it('Termii: balance and an approved sender ID', async () => {
    const { f } = fake({ 'get-balance': { body: { balance: 1200.5, currency: 'NGN' } }, 'sender-id': { body: { data: [{ sender_id: 'Errand', status: 'active' }] } } });
    expect(await checkTermii(termii, f)).toEqual([
      { status: 'ok', code: 'termii.balance', params: { balance: 1200.5, currency: 'NGN' } },
      { status: 'ok', code: 'termii.sender_ok', params: { sender: 'Errand' } },
    ]);
  });
  it('Termii: empty balance, unknown or pending sender, refused key', async () => {
    let f = fake({ 'get-balance': { body: { balance: 0, currency: 'NGN' } }, 'sender-id': { body: { data: [{ sender_id: 'Other', status: 'active' }] } } }).f;
    expect(codes(await checkTermii(termii, f))).toEqual(['termii.no_balance', 'termii.sender_unknown']);
    f = fake({ 'get-balance': { body: { balance: 5 } }, 'sender-id': { body: { data: [{ sender_id: 'errand', status: 'pending' }] } } }).f;
    expect((await checkTermii(termii, f))[1]).toEqual({ status: 'fail', code: 'termii.sender_not_approved', params: { sender: 'Errand', status: 'pending' } });
    f = fake({ 'get-balance': { status: 401, body: { message: 'bad key' } } }).f;
    expect(codes(await checkTermii(termii, f))).toEqual(['termii.key_rejected']);
    f = fake({ 'get-balance': { body: { balance: 5 } }, 'sender-id': { body: { unexpected: true } } }).f;
    expect((await checkTermii(termii, f))[1]!.status).toBe('warn');
  });
  it('Twilio: active paid account and its Messaging Service; trial and missing service flagged', async () => {
    const cfg = { accountSid: 'AC123', authToken: 'tok', messagingServiceSid: 'MG456' };
    const { f, calls } = fake({ 'Accounts/AC123.json': { body: { status: 'active', type: 'Full' } }, 'Services/MG456': { body: { sid: 'MG456' } } });
    expect(codes(await checkTwilio(cfg, f))).toEqual(['twilio.ok', 'twilio.service_ok']);
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from('AC123:tok').toString('base64')}`);
    const trial = fake({ 'Accounts/AC123.json': { body: { status: 'active', type: 'Trial' } }, 'Services/MG456': { status: 404 } }).f;
    expect(await checkTwilio(cfg, trial)).toEqual([{ status: 'warn', code: 'twilio.trial' }, { status: 'fail', code: 'twilio.service_missing' }]);
    const suspended = fake({ 'Accounts/AC123.json': { body: { status: 'suspended' } } }).f;
    expect(codes(await checkTwilio(cfg, suspended))).toEqual(['twilio.account_inactive']);
  });
});

describe('identity check providers', () => {
  it('Dojah: keys accepted or refused', async () => {
    const cfg = { appId: 'app', secretKey: 'sec', baseUrl: 'https://api.dojah.io' };
    const { f, calls } = fake({ '/api/v1/balance': { body: { entity: { wallet_balance: '100' } } } });
    expect(codes(await checkDojah(cfg, f))).toEqual(['dojah.ok', 'dojah.webhook_reminder']);
    expect(calls[0]!.headers).toMatchObject({ AppId: 'app', Authorization: 'sec' });
    expect(codes(await checkDojah(cfg, fake({ '/api/v1/balance': { status: 401 } }).f))).toEqual(['dojah.key_rejected']);
  });
  it('Sumsub: signed request, and the level must exist', async () => {
    const cfg = { appToken: 'tok', secretKey: 'sec', levelName: 'basic-kyc', baseUrl: 'https://api.sumsub.com' };
    const { f, calls } = fake({ '/levels': { body: { items: [{ name: 'basic-kyc' }] } } });
    expect(codes(await checkSumsub(cfg, f, () => 1_700_000_000_000))).toEqual(['sumsub.ok']);
    expect(calls[0]!.headers).toMatchObject({ 'X-App-Token': 'tok', 'X-App-Access-Ts': '1700000000' });
    expect(calls[0]!.headers['X-App-Access-Sig']).toMatch(/^[0-9a-f]{64}$/);
    expect(codes(await checkSumsub(cfg, fake({ '/levels': { body: { list: { items: [{ name: 'other' }] } } } }).f))).toEqual(['sumsub.level_missing']);
    expect(codes(await checkSumsub(cfg, fake({ '/levels': { status: 401 } }).f))).toEqual(['sumsub.key_rejected']);
  });
});

describe('platform checks', () => {
  it('storage: round trip on disk passes (a warning: it is the sandbox store, a failure on production)', async () => {
    const store = new LocalObjectStore(`/tmp/em-test-checks-${process.pid}`);
    expect(await checkStorage(store, false)).toEqual([{ status: 'warn', code: 'storage.local' }, { status: 'ok', code: 'storage.ok', params: { backend: 'local' } }]);
    expect((await checkStorage(store, true))[0]).toMatchObject({ status: 'fail', code: 'storage.local' });
  });
  it('storage: a failed write, and a store that cannot sign links', async () => {
    const base: ObjectStore = { key: 'firebase', sandbox: false, put: async () => {}, get: async () => ({ bytes: new TextEncoder().encode('provider check'), contentType: 'text/plain' }), delete: async () => {} };
    expect(codes(await checkStorage({ ...base, put: async () => { throw new Error('403'); } }, true))).toEqual(['storage.write_failed']);
    expect(codes(await checkStorage({ ...base, signedUrl: async () => null }, true))).toEqual(['storage.signed_url_failed']);
    expect(codes(await checkStorage({ ...base, delete: async () => { throw new Error('403'); } }, true))).toEqual(['storage.ok', 'storage.delete_failed']);
  });
  it('Firebase Auth: "user not found" means the credentials work', async () => {
    expect(codes(await checkFirebaseAuth(async () => { throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' }); }))).toEqual(['firebaseAuth.ok']);
    expect(await checkFirebaseAuth(async () => { throw Object.assign(new Error('x'), { code: 'app/invalid-credential' }); })).toEqual([{ status: 'fail', code: 'firebaseAuth.failed', params: { code: 'app/invalid-credential' } }]);
  });
  it('encryption key and required settings, without echoing values', () => {
    expect(codes(checkEncryptionKey(Buffer.alloc(32, 7).toString('base64')))).toEqual(['encryption.ok']);
    expect(checkEncryptionKey(Buffer.alloc(16).toString('base64'))).toEqual([{ status: 'fail', code: 'encryption.bad_key', params: { bytes: 16 } }]);
    expect(checkPresent({ A: 'secret-value', B: ' ' }, ['A', 'B'], 'warn')).toEqual([{ status: 'warn', code: 'config.missing', params: { names: 'B' } }]);
    expect(worst([{ status: 'ok', code: 'a' }, { status: 'warn', code: 'b' }])).toBe('warn');
  });
});

describe('market checks (registry)', () => {
  const ng = { ...MARKET_SEED.find((m) => m.code === 'NG')!, id: '00000000-0000-0000-0000-000000000001' } as never;
  const vc = { ...MARKET_SEED.find((m) => m.code === 'VC')!, id: '00000000-0000-0000-0000-000000000002' } as never;
  afterEach(() => vi.unstubAllEnvs());

  it('sandbox mode calls nobody (and fails on a production deploy)', async () => {
    const { f, calls } = fake({});
    vi.stubEnv('PROVIDER_MODE_NG', 'sandbox');
    expect(await marketProviderChecks(ng, f)).toEqual([{ key: 'mode', provider: 'sandbox', results: [{ status: 'info', code: 'mode.sandbox', params: { code: 'NG' } }] }]);
    vi.stubEnv('VERCEL_ENV', 'production');
    expect((await marketProviderChecks(ng, f))[0]!.results[0]!.status).toBe('fail');
    expect(calls).toEqual([]);
  });
  it('live mode: names missing settings per provider and checks the ones that are set', async () => {
    vi.stubEnv('PROVIDER_MODE_NG', 'live');
    vi.stubEnv('PAYSTACK_SECRET_KEY_NG', SECRET);
    vi.stubEnv('PAYSTACK_CUSTOMER_EMAIL_DOMAIN_NG', 'void.example');
    for (const k of ['TERMII_API_KEY_NG', 'TERMII_SENDER_ID_NG', 'DOJAH_APP_ID_NG', 'DOJAH_PUBLIC_KEY_NG', 'DOJAH_SECRET_KEY_NG', 'DOJAH_WIDGET_ID_NG']) vi.stubEnv(k, '');
    const { f } = fake({ '/balance': { body: { status: true, data: [{ currency: 'NGN' }] } }, '/bank?': { body: { status: true, data: [{}] } } });
    const groups = await marketProviderChecks(ng, f);
    expect(groups.map((g) => [g.key, g.provider, codes(g.results)])).toEqual([
      ['mode', 'live', ['mode.live']],
      ['sms', 'termii', ['config.missing']],
      ['kyc', 'dojah', ['config.missing']],
      ['payment', 'paystack', ['paystack.ok']],
      ['payout', 'paystack_transfers', ['paystackTransfers.ok', 'paystackTransfers.otp_reminder']],
    ]);
    expect(groups[1]!.results[0]!.params).toEqual({ names: 'TERMII_API_KEY_NG, TERMII_SENDER_ID_NG' });
  });
  it('Saint Vincent: card payments not built yet; bank batch payouts need no online check', async () => {
    vi.stubEnv('PROVIDER_MODE_VC', 'live');
    const groups = await marketProviderChecks(vc, fake({}).f);
    expect(groups.find((g) => g.key === 'payment')!.results).toEqual([{ status: 'fail', code: 'payment.not_built', params: { provider: 'scotia_ecom' } }]);
    expect(codes(groups.find((g) => g.key === 'payout')!.results)).toEqual(['payout.bank_batch']);
  });
});

describe('result text', () => {
  it('every code a check can return has English text', async () => {
    const used = [
      'unreachable', 'provider_error', 'check_crashed', 'config.missing', 'config.present', 'encryption.ok', 'encryption.bad_key',
      'paystack.ok', 'paystack.test_key_in_production', 'paystack.live_key_outside_production', 'paystack.key_rejected', 'paystack.currency_missing',
      'paystackTransfers.ok', 'paystackTransfers.no_banks', 'paystackTransfers.otp_reminder',
      'termii.balance', 'termii.balance_unknown', 'termii.no_balance', 'termii.key_rejected', 'termii.sender_ok', 'termii.sender_unknown', 'termii.sender_not_approved', 'termii.sender_unchecked',
      'twilio.ok', 'twilio.trial', 'twilio.credentials_rejected', 'twilio.account_inactive', 'twilio.service_ok', 'twilio.service_missing',
      'dojah.ok', 'dojah.key_rejected', 'dojah.unexpected', 'dojah.webhook_reminder', 'sumsub.ok', 'sumsub.key_rejected', 'sumsub.level_missing', 'sumsub.levels_unknown',
      'storage.ok', 'storage.local', 'storage.write_failed', 'storage.read_failed', 'storage.signed_url_failed', 'storage.delete_failed', 'storage.not_configured',
      'firebaseAuth.ok', 'firebaseAuth.failed', 'firebaseAuth.unexpected', 'firebase.google_off', 'firebase.admin_missing', 'firebase.off',
      'mode.live', 'mode.sandbox', 'mode.sandbox_in_production', 'provider.unknown', 'payment.not_built', 'payout.bank_batch',
    ];
    const results = en.adminSetup.results as Record<string, unknown>;
    const at = (code: string) => code.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], results);
    expect(used.filter((c) => typeof at(c) !== 'string')).toEqual([]);
  });
});
