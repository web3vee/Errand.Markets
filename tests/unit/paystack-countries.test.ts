import { afterEach, describe, expect, it } from 'vitest';
import { PaystackPayments } from '@/providers/payments/paystack';
import { PaystackTransfers } from '@/providers/payouts/paystack-transfers';
import { payoutFor, paymentFor } from '@/providers/registry';

/**
 * Paystack serves several countries. Nothing country-specific is hardcoded in the adapters: the
 * currency comes from the market, and the bank-list country and recipient type from config.
 * The non-Nigerian values below are placeholders to prove config is used, not real Paystack values.
 */
const calls: { url: string; body: unknown }[] = [];
const fake = (data: unknown) => (async (url: string | URL, init?: RequestInit) => {
  calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return new Response(JSON.stringify({ status: true, message: 'ok', data }), { status: 200 });
}) as typeof fetch;
const ctx = (code: string, currency: string) => ({ market: { id: 'm', code, currency, minorUnit: 2, timezone: 'UTC', locale: 'en' }, mode: 'live' as const });

describe('Paystack adapters take country and currency from config', () => {
  it('transfers: bank list, recipient type and currency come from config', async () => {
    const t = (d: unknown) => new PaystackTransfers({ secretKey: 'sk_test', currency: 'XXX', bankCountry: 'test-country', recipientType: 'test_type', fetch: fake(d) });
    await t([]).listBanks();
    expect(calls.at(-1)!.url).toBe('https://api.paystack.co/bank?currency=XXX&country=test-country&perPage=100');
    await t({ recipient_code: 'RCP_1' }).registerRecipient(ctx('XT', 'XXX'), { name: 'A', bankCode: '1', accountNumber: '2' });
    expect(calls.at(-1)!.body).toMatchObject({ type: 'test_type', currency: 'XXX' });
  });
  it('transfers and payments refuse an amount in another currency', async () => {
    const t = new PaystackTransfers({ secretKey: 'sk_test', currency: 'NGN', bankCountry: 'nigeria', recipientType: 'nuban', fetch: fake({}) });
    await expect(t.initiate(ctx('NG', 'NGN'), { payoutId: 'p', recipientRef: 'r', amount: { amountMinor: 1n, currency: 'GHS' }, narration: 'x' })).rejects.toThrow(/GHS payout on a NGN account/);
    const p = new PaystackPayments({ secretKey: 'sk_test', customerEmailDomain: 'x', currency: 'NGN', fetch: fake({}) });
    await expect(p.createCheckout(ctx('NG', 'NGN'), { intentId: 'i', amount: { amountMinor: 1n, currency: 'XOF' }, customer: { id: 'u', email: null }, returnUrl: '/', description: '' })).rejects.toThrow(/XOF payment on a NGN account/);
  });
  it('payments work in the market’s own currency, whatever it is', async () => {
    const p = new PaystackPayments({ secretKey: 'sk_test', customerEmailDomain: 'x', currency: 'XXX', fetch: fake({ authorization_url: 'https://c', reference: 'i' }) });
    await p.createCheckout(ctx('XT', 'XXX'), { intentId: 'i', amount: { amountMinor: 500n, currency: 'XXX' }, customer: { id: 'u', email: 'a@b.c' }, returnUrl: '/', description: '' });
    expect(calls.at(-1)!.body).toMatchObject({ currency: 'XXX', amount: '500', email: 'a@b.c' });
  });
});

describe('registry: Paystack in a new market', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const market = (code: string, currency: string) => ({
    id: 'm', code, slug: code.toLowerCase(), timezone: 'UTC', formatLocale: 'en', currency: { code: currency, minorUnit: 2 },
    providers: { sms: 'twilio', kyc: 'sumsub', payment: 'paystack', payout: 'paystack_transfers' },
  });
  it('Nigeria keeps its existing defaults (country "nigeria", type "nuban")', async () => {
    process.env.PROVIDER_MODE_NG = 'live'; process.env.PAYSTACK_SECRET_KEY_NG = 'sk_live_x';
    const p = payoutFor(market('NG', 'NGN')) as PaystackTransfers;
    expect(p).toBeInstanceOf(PaystackTransfers);
    expect((p as unknown as { cfg: Record<string, string> }).cfg).toMatchObject({ currency: 'NGN', bankCountry: 'nigeria', recipientType: 'nuban' });
  });
  it('another Paystack market must state its values; the error names the missing variables', () => {
    process.env.PROVIDER_MODE_XT = 'live'; process.env.PAYSTACK_SECRET_KEY_XT = 'sk_live_x';
    expect(() => payoutFor(market('XT', 'XXX'))).toThrow(/PAYSTACK_BANK_COUNTRY_XT.*PAYSTACK_RECIPIENT_TYPE_XT/);
    process.env.PAYSTACK_BANK_COUNTRY_XT = 'test-country'; process.env.PAYSTACK_RECIPIENT_TYPE_XT = 'test_type';
    expect((payoutFor(market('XT', 'XXX')) as unknown as { cfg: Record<string, string> }).cfg).toMatchObject({ currency: 'XXX', bankCountry: 'test-country', recipientType: 'test_type' });
  });
  it('payments use the market’s currency', () => {
    process.env.PROVIDER_MODE_XT = 'live'; process.env.PAYSTACK_SECRET_KEY_XT = 'sk_live_x'; process.env.PAYSTACK_CUSTOMER_EMAIL_DOMAIN_XT = 'x.example';
    const deps = { writeOutbox: async () => 1, sandboxKycLaunchUrl: () => '', sandboxCheckoutUrl: () => '' };
    expect((paymentFor(market('XT', 'XXX'), deps as never) as unknown as { cfg: Record<string, string> }).cfg.currency).toBe('XXX');
  });
});
