import { hmacHex, safeEqual } from '../hmac';
import type { Money, NormalizedPayment, PaymentEvent, PaymentProvider, ProviderContext, WebhookResult } from '../types';

/**
 * Paystack — collection into the platform balance (decision Q2), refunds via the Refund API.
 * Works for any market whose currency the Paystack account accepts (NGN in Nigeria). Amounts are in
 * the currency's minor unit (kobo for NGN), which is also ours. Our payment intent id is the Paystack `reference`.
 *
 * Paystack docs: https://paystack.com/docs/api/transaction/ , /refund/ , /payments/webhooks/
 * Not yet exercised against a live Paystack account (no keys yet) — the request/response shapes follow
 * the public docs and are covered by tests with recorded payloads. Fields marked UNVERIFIED need a
 * check against a real test-mode account before go-live.
 */
type Fetch = typeof fetch;
type PaystackEnvelope<T> = { status: boolean; message: string; data: T };

export class PaystackPayments implements PaymentProvider {
  readonly key = 'paystack';
  readonly sandbox = false;
  readonly capabilities = { checkout: 'redirect' as const, statusQuery: true, partialRefunds: true, refundsViaApi: true };
  private readonly base: string;
  private readonly fetch: Fetch;

  constructor(private readonly cfg: { secretKey: string; customerEmailDomain: string; /** The market's currency. */ currency: string; baseUrl?: string; fetch?: Fetch }) {
    this.base = cfg.baseUrl ?? 'https://api.paystack.co';
    this.fetch = cfg.fetch ?? fetch;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.cfg.secretKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as PaystackEnvelope<T> | null;
    if (!res.ok || !json?.status) throw new Error(`paystack ${method} ${path} failed: ${res.status} ${json?.message ?? ''}`.trim());
    return json.data;
  }

  /**
   * Paystack requires an email for every transaction, but we sign people in by phone. We send a
   * per-customer address on a domain we control that discards mail (PAYSTACK_CUSTOMER_EMAIL_DOMAIN_NG).
   */
  async createCheckout(ctx: ProviderContext, input: { intentId: string; amount: Money; customer: { id: string; email: string | null }; returnUrl: string; description: string; methods?: ('card' | 'bank')[] }) {
    if (input.amount.currency !== this.cfg.currency) throw new Error(`paystack: ${input.amount.currency} payment on a ${this.cfg.currency} account`);
    const data = await this.call<{ authorization_url: string; reference: string }>('POST', '/transaction/initialize', {
      email: input.customer.email ?? `${input.customer.id}@${this.cfg.customerEmailDomain}`,
      amount: input.amount.amountMinor.toString(),
      currency: input.amount.currency,
      reference: input.intentId,
      callback_url: input.returnUrl,
      metadata: { intent_id: input.intentId, market: ctx.market.code, description: input.description },
      // Paystack channels: `bank` is pay-with-bank (bank link), `bank_transfer` a one-off account to transfer to.
      ...(input.methods ? { channels: input.methods.flatMap((m) => (m === 'card' ? ['card'] : ['bank', 'bank_transfer'])) } : {}),
    });
    return { providerRef: data.reference, checkoutUrl: data.authorization_url };
  }

  async getPayment(_ctx: ProviderContext, intentId: string): Promise<NormalizedPayment> {
    const d = await this.call<{ status: string; reference: string; amount: number; currency: string; fees: number | null; gateway_response?: string }>(
      'GET', `/transaction/verify/${encodeURIComponent(intentId)}`);
    return {
      intentId: d.reference, providerRef: d.reference,
      status: d.status === 'success' ? 'succeeded' : d.status === 'failed' || d.status === 'reversed' ? 'failed' : 'pending',
      amount: { amountMinor: BigInt(d.amount), currency: d.currency },
      fee: d.fees != null ? { amountMinor: BigInt(d.fees), currency: d.currency } : undefined,
      reason: d.gateway_response,
    };
  }

  async refund(_ctx: ProviderContext, input: { paymentRef: string; refundId: string; amount: Money; reason: string }) {
    const d = await this.call<{ id?: number; status?: string }>('POST', '/refund', {
      transaction: input.paymentRef,
      amount: input.amount.amountMinor.toString(),
      merchant_note: `refund ${input.refundId}: ${input.reason}`,
    });
    return { status: d.status === 'processed' ? ('succeeded' as const) : ('pending' as const), providerRef: d.id != null ? String(d.id) : null };
  }

  /** Daily reconciliation: GET /transaction?status=success over the range, all pages. */
  async listSettled(_ctx: ProviderContext, range: { from: Date; to: Date }) {
    const out: { intentId: string; amount: Money }[] = [];
    for (let page = 1; page <= 50; page++) {
      const res = await this.fetch(`${this.base}/transaction?status=success&perPage=100&page=${page}&from=${range.from.toISOString()}&to=${range.to.toISOString()}`, {
        headers: { authorization: `Bearer ${this.cfg.secretKey}` }, signal: AbortSignal.timeout(15_000),
      });
      const json = (await res.json().catch(() => null)) as { status: boolean; message?: string; data: { reference: string; amount: number; currency: string }[]; meta?: { pageCount?: number } } | null;
      if (!res.ok || !json?.status) throw new Error(`paystack list failed: ${res.status} ${json?.message ?? ''}`.trim());
      out.push(...json.data.map((t) => ({ intentId: t.reference, amount: { amountMinor: BigInt(t.amount), currency: t.currency } })));
      if (page >= (json.meta?.pageCount ?? 1)) break;
    }
    return out;
  }

  /** x-paystack-signature = HMAC-SHA512(raw body, secret key). Paystack has no event id, so we derive one. */
  async verifyWebhook(req: { rawBody: string; headers: Headers }): Promise<WebhookResult<PaymentEvent>> {
    const sig = req.headers.get('x-paystack-signature');
    if (!sig || !safeEqual(sig, hmacHex('sha512', this.cfg.secretKey, req.rawBody))) return { valid: false, reason: 'bad_signature' };
    const body = JSON.parse(req.rawBody) as { event?: string; data?: Record<string, unknown> };
    const ev = body.event ?? 'unknown';
    const d = body.data ?? {};
    const money = (amount: unknown, currency: unknown): Money => ({ amountMinor: BigInt(String(amount ?? 0)), currency: String(currency ?? '') });
    let event: PaymentEvent;
    let id: string;
    if (ev === 'charge.success') {
      id = `charge.success:${String(d.id ?? d.reference)}`;
      event = { type: 'payment.succeeded', intentId: String(d.reference), providerRef: String(d.reference), amount: money(d.amount, d.currency),
        fee: d.fees != null ? money(d.fees, d.currency) : undefined };
    } else if (ev === 'refund.processed' || ev === 'refund.failed') {
      // UNVERIFIED field names: Paystack refund webhooks carry the original transaction reference and the refund id.
      const paymentRef = String(d.transaction_reference ?? (d.transaction as { reference?: string } | undefined)?.reference ?? '');
      id = `${ev}:${String(d.id ?? d.refund_reference ?? paymentRef)}`;
      event = { type: ev === 'refund.processed' ? 'refund.succeeded' : 'refund.failed', refundId: null, paymentRef,
        providerRef: String(d.id ?? d.refund_reference ?? ''), amount: money(d.amount, d.currency), reason: d.status ? String(d.status) : undefined };
    } else if (ev === 'charge.dispute.create') {
      // UNVERIFIED field names: Paystack dispute payloads carry the disputed transaction and the amount.
      const tr = (d.transaction ?? {}) as { reference?: string; amount?: number; currency?: string };
      id = `${ev}:${String(d.id)}`;
      event = { type: 'chargeback.opened', chargebackRef: `paystack-dispute-${String(d.id)}`, paymentRef: String(tr.reference ?? d.reference ?? ''),
        amount: money(d.refund_amount ?? tr.amount ?? d.amount, d.currency ?? tr.currency) };
    } else if (ev === 'transfer.success' || ev === 'transfer.failed' || ev === 'transfer.reversed') {
      // Transfers (Runner payouts) share this webhook; our payout id is the transfer reference.
      id = `${ev}:${String(d.id ?? d.transfer_code ?? d.reference)}`;
      event = { type: ev === 'transfer.success' ? 'payout.paid' : ev === 'transfer.failed' ? 'payout.failed' : 'payout.reversed',
        payoutId: String(d.reference), providerRef: String(d.transfer_code ?? d.id ?? ''), reason: d.reason ? String(d.reason) : undefined };
    } else {
      id = `${ev}:${String(d.id ?? d.reference ?? 'none')}`;
      event = { type: 'ignored', raw: ev };
    }
    return { valid: true, eventId: id, eventType: ev, events: [event] };
  }
}
