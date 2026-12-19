import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { balanced, cancellationSettled, escrowFunded, escrowReleased, PostingError, refundSettled, type FrozenQuote, type Leg } from '@/modules/payments/domain/postings';
import { PaystackPayments } from '@/providers/payments/paystack';
import type { ProviderContext } from '@/providers/types';

const sum = (legs: Leg[], side: 'debit' | 'credit') => legs.filter((l) => l.side === side).reduce((s, l) => s + l.amountMinor, 0n);
const q = (over: Partial<FrozenQuote> = {}): FrozenQuote => ({ customerTotalMinor: 10500n, runnerEarningsMinor: 10000n, commissionMinor: 0n, taxTotalMinor: 0n, itemEstimateMinor: 0n, ...over });

describe('posting rules', () => {
  it('every builder balances and drops zero legs', () => {
    for (const legs of [
      escrowFunded({ errandId: 'e', provider: 'paystack', amountMinor: 10500n }),
      escrowReleased({ errandId: 'e', runnerId: 'r', quote: q(), itemActualMinor: null }).legs,
      cancellationSettled({ errandId: 'e', runnerId: 'r', totalMinor: 10500n, feeMinor: 500n }).legs,
      refundSettled({ provider: 'paystack', amountMinor: 1n }),
    ]) {
      expect(sum(legs, 'debit')).toBe(sum(legs, 'credit'));
      expect(legs.every((l) => l.amountMinor > 0n)).toBe(true);
    }
  });
  it('release: Runner gets price + receipt (capped at the estimate); surplus refunded; shortfall reported', () => {
    const shop = q({ customerTotalMinor: 14500n, itemEstimateMinor: 4000n });
    const cheaper = escrowReleased({ errandId: 'e', runnerId: 'r', quote: shop, itemActualMinor: 3500n });
    expect([cheaper.runnerMinor, cheaper.refundMinor, cheaper.shortfallMinor]).toEqual([13500n, 500n, 0n]);
    const dearer = escrowReleased({ errandId: 'e', runnerId: 'r', quote: shop, itemActualMinor: 4200n });
    expect([dearer.runnerMinor, dearer.refundMinor, dearer.shortfallMinor]).toEqual([14000n, 0n, 200n]);
    const svc = cheaper.legs.find((l) => l.purpose === 'service_fee_revenue')!;
    expect(svc.amountMinor).toBe(500n);
  });
  it('cancellation fee is clamped to what is held', () => {
    expect(cancellationSettled({ errandId: 'e', runnerId: 'r', totalMinor: 300n, feeMinor: 500n }).runnerMinor).toBe(300n);
    expect(cancellationSettled({ errandId: 'e', runnerId: 'r', totalMinor: 10500n, feeMinor: 0n }).refundMinor).toBe(10500n);
  });
  it('refuses unbalanced or negative postings', () => {
    expect(() => balanced([{ purpose: 'bank_operating', owner: { type: 'platform' }, side: 'debit', amountMinor: 2n }, { purpose: 'tax_payable', owner: { type: 'platform' }, side: 'credit', amountMinor: 1n }])).toThrow(PostingError);
    expect(() => balanced([{ purpose: 'bank_operating', owner: { type: 'platform' }, side: 'debit', amountMinor: -1n }])).toThrow(/negative/);
    expect(() => escrowReleased({ errandId: 'e', runnerId: 'r', quote: q({ customerTotalMinor: 100n }), itemActualMinor: null })).toThrow(/add up/);
  });
});

describe('Paystack adapter', () => {
  const secretKey = 'sk_test_abc';
  const ctx: ProviderContext = { market: { id: 'm', code: 'NG', currency: 'NGN', minorUnit: 2, timezone: 'Africa/Lagos', locale: 'en' }, mode: 'live' };
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (reply: unknown, status = 200) => (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const sign = (body: string) => createHmac('sha512', secretKey).update(body).digest('hex');

  it('initialize: kobo amount as string, our intent id as reference, placeholder email, bearer auth', async () => {
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'customers.example', currency: 'NGN', fetch: fakeFetch({ status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/x', reference: 'i-1' } }) });
    const out = await p.createCheckout(ctx, { intentId: 'i-1', amount: { amountMinor: 262500n, currency: 'NGN' }, customer: { id: 'u-1', email: null }, returnUrl: 'https://app/r', description: 'd' });
    expect(out).toEqual({ providerRef: 'i-1', checkoutUrl: 'https://checkout.paystack.com/x' });
    const c = calls.at(-1)!;
    expect(c.url).toBe('https://api.paystack.co/transaction/initialize');
    expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${secretKey}`);
    expect(JSON.parse(String(c.init.body))).toMatchObject({ amount: '262500', currency: 'NGN', reference: 'i-1', email: 'u-1@customers.example', callback_url: 'https://app/r' });
    expect(JSON.parse(String(c.init.body)).channels).toBeUndefined(); // Paystack's own default for errands
  });
  it('initialize for an invoice offers card and bank (pay-with-bank and bank transfer)', async () => {
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'customers.example', currency: 'NGN', fetch: fakeFetch({ status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/y', reference: 'p-1' } }) });
    await p.createCheckout(ctx, { intentId: 'p-1', amount: { amountMinor: 500000n, currency: 'NGN' }, customer: { id: 'u-1', email: null }, returnUrl: 'https://app/r', description: 'Invoice', methods: ['card', 'bank'] });
    expect(JSON.parse(String(calls.at(-1)!.init.body)).channels).toEqual(['card', 'bank', 'bank_transfer']);
  });
  it('verify maps status, amount and fees', async () => {
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'x', currency: 'NGN', fetch: fakeFetch({ status: true, message: 'ok', data: { status: 'success', reference: 'i-1', amount: 262500, currency: 'NGN', fees: 4038 } }) });
    expect(await p.getPayment(ctx, 'i-1')).toEqual({ intentId: 'i-1', providerRef: 'i-1', status: 'succeeded', amount: { amountMinor: 262500n, currency: 'NGN' }, fee: { amountMinor: 4038n, currency: 'NGN' }, reason: undefined });
  });
  it('surfaces API errors instead of guessing', async () => {
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'x', currency: 'NGN', fetch: fakeFetch({ status: false, message: 'Invalid key' }, 401) });
    await expect(p.getPayment(ctx, 'i-1')).rejects.toThrow(/401 Invalid key/);
  });
  it('webhooks: HMAC-SHA512 over the raw body; charge.success and refunds mapped; others ignored', async () => {
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'x', currency: 'NGN' });
    const charge = JSON.stringify({ event: 'charge.success', data: { id: 987, reference: 'i-1', amount: 262500, currency: 'NGN', fees: 4038, customer: { email: 'a@b' } } });
    const ok = await p.verifyWebhook({ rawBody: charge, headers: new Headers({ 'x-paystack-signature': sign(charge) }) });
    expect(ok).toMatchObject({ valid: true, eventId: 'charge.success:987', events: [{ type: 'payment.succeeded', intentId: 'i-1', amount: { amountMinor: 262500n } }] });
    expect(await p.verifyWebhook({ rawBody: charge, headers: new Headers({ 'x-paystack-signature': sign(charge + ' ') }) })).toEqual({ valid: false, reason: 'bad_signature' });
    expect(await p.verifyWebhook({ rawBody: charge, headers: new Headers() })).toEqual({ valid: false, reason: 'bad_signature' });
    const refund = JSON.stringify({ event: 'refund.processed', data: { id: 55, transaction_reference: 'i-1', amount: 500, currency: 'NGN', status: 'processed' } });
    expect(await p.verifyWebhook({ rawBody: refund, headers: new Headers({ 'x-paystack-signature': sign(refund) }) }))
      .toMatchObject({ valid: true, events: [{ type: 'refund.succeeded', paymentRef: 'i-1', providerRef: '55', amount: { amountMinor: 500n } }] });
    const other = JSON.stringify({ event: 'subscription.create', data: { id: 1 } });
    expect(await p.verifyWebhook({ rawBody: other, headers: new Headers({ 'x-paystack-signature': sign(other) }) })).toMatchObject({ valid: true, events: [{ type: 'ignored' }] });
  });
});

describe('payout postings', () => {
  it('initiate → settle, fail or reverse all balance', async () => {
    const { payoutInitiated, payoutSettled, payoutFailed, payoutReversed } = await import('@/modules/payments/domain/postings');
    for (const legs of [
      payoutInitiated({ runnerId: 'r', amountMinor: 100n }),
      payoutSettled({ amountMinor: 100n, source: { type: 'provider', key: 'paystack_transfers' } }),
      payoutSettled({ amountMinor: 100n, source: { type: 'bank' } }),
      payoutFailed({ runnerId: 'r', amountMinor: 100n }),
      payoutReversed({ runnerId: 'r', amountMinor: 100n, source: { type: 'bank' } }),
    ]) expect(sum(legs, 'debit')).toBe(sum(legs, 'credit'));
  });
});

describe('Paystack Transfers adapter', () => {
  const ctx: ProviderContext = { market: { id: 'm', code: 'NG', currency: 'NGN', minorUnit: 2, timezone: 'Africa/Lagos', locale: 'en' }, mode: 'live' };
  const reply = (data: unknown) => (async () => new Response(JSON.stringify({ status: true, message: 'ok', data }), { status: 200 })) as unknown as typeof fetch;
  it('maps transfer statuses; OTP-enabled accounts fail clearly', async () => {
    const { PaystackTransfers } = await import('@/providers/payouts/paystack-transfers');
    const p = (d: unknown) => new PaystackTransfers({ secretKey: 'sk_test', currency: 'NGN', bankCountry: 'nigeria', recipientType: 'nuban', fetch: reply(d) });
    const args = { payoutId: 'po-1', recipientRef: 'RCP_1', amount: { amountMinor: 250000n, currency: 'NGN' }, narration: 'x' };
    expect(await p({ status: 'success', transfer_code: 'TRF_1' }).initiate(ctx, args)).toEqual({ providerRef: 'TRF_1', status: 'paid', reason: undefined });
    expect((await p({ status: 'pending', transfer_code: 'TRF_2' }).initiate(ctx, args)).status).toBe('processing');
    expect(await p({ status: 'otp', transfer_code: 'TRF_3' }).initiate(ctx, args)).toMatchObject({ status: 'failed', reason: 'paystack_otp_enabled' });
    expect(await p({ account_name: 'ADA OBI' }).resolveAccount(ctx, { bankCode: '058', accountNumber: '0123456789' })).toEqual({ accountName: 'ADA OBI' });
  });
  it('transfer webhooks map to payout events by our reference', async () => {
    const secretKey = 'sk_test_abc';
    const p = new PaystackPayments({ secretKey, customerEmailDomain: 'x', currency: 'NGN' });
    const body = JSON.stringify({ event: 'transfer.failed', data: { id: 7, reference: 'po-1', transfer_code: 'TRF_1', reason: 'Account closed' } });
    const r = await p.verifyWebhook({ rawBody: body, headers: new Headers({ 'x-paystack-signature': createHmac('sha512', secretKey).update(body).digest('hex') }) });
    expect(r).toMatchObject({ valid: true, events: [{ type: 'payout.failed', payoutId: 'po-1', providerRef: 'TRF_1', reason: 'Account closed' }] });
  });
});

describe('bank batch file', () => {
  it('CSV with decimal amounts; cells that could run as spreadsheet formulas are neutralised', async () => {
    const { BankBatchPayouts } = await import('@/providers/payouts/bank-batch');
    const ctx: ProviderContext = { market: { id: 'm', code: 'VC', currency: 'XCD', minorUnit: 2, timezone: 'America/St_Vincent', locale: 'en' }, mode: 'sandbox' };
    const f = await new BankBatchPayouts(true).buildBatchFile(ctx, { batchId: 'b1', items: [
      { payoutId: 'p1', beneficiaryName: '=HYPERLINK("x")', bankName: 'Bank, Ltd', bankCode: null, branchCode: '01', accountNumber: '123', amount: { amountMinor: 4005n, currency: 'XCD' } },
    ] });
    const lines = new TextDecoder().decode(f.bytes).split('\r\n');
    expect(lines[1]).toBe(`p1,"'=HYPERLINK(""x"")","Bank, Ltd",,01,123,40.05,XCD`);
    expect(f.filename).toBe('payouts-vc-b1.csv');
  });
});

describe('field encryption', () => {
  it('round-trips, uses a fresh IV each time, and detects tampering', async () => {
    process.env.FIELD_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
    const { encryptField, decryptField } = await import('@/lib/field-crypto');
    const a = encryptField('0123456789'); const b = encryptField('0123456789');
    expect(a).not.toBe(b);
    expect(decryptField(a)).toBe('0123456789');
    const [v, iv, tag, ct] = a.split('.');
    const flipped = Buffer.from(ct!, 'base64url'); flipped[0] = flipped[0]! ^ 1;
    expect(() => decryptField([v, iv, tag, flipped.toString('base64url')].join('.'))).toThrow();
  });
});
