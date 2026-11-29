import { z } from 'zod';
import { hmacHex, safeEqual } from '../hmac';
import type { Money, PaymentEvent, PaymentProvider, ProviderContext, WebhookResult } from '../types';

/**
 * SANDBOX PAYMENTS — no real money. createCheckout sends the customer to a local test checkout page
 * where a tester picks "pay" or "decline". That page posts a webhook signed with SANDBOX_WEBHOOK_SECRET
 * to the normal webhook route, so the full verify → dedupe → ledger path runs exactly as in live mode.
 * There's no provider to ask for status, so the signed event is the source of truth.
 */
export const SandboxPaymentPayload = z.discriminatedUnion('type', [
  z.object({ type: z.literal('payment.succeeded'), eventId: z.string().min(8), intentId: z.string().uuid(), amountMinor: z.string().regex(/^\d+$/), currency: z.string().length(3) }),
  z.object({ type: z.literal('payment.failed'), eventId: z.string().min(8), intentId: z.string().uuid(), reason: z.string().max(80) }),
]);
export type SandboxPaymentPayload = z.infer<typeof SandboxPaymentPayload>;
export const SANDBOX_PAYMENT_SIGNATURE_HEADER = 'x-sandbox-signature';
export const signSandboxPayment = (secret: string, rawBody: string) => hmacHex('sha256', secret, rawBody);

export class SandboxPayments implements PaymentProvider {
  readonly key = 'sandbox-pay';
  readonly sandbox = true;
  readonly capabilities = { checkout: 'redirect' as const, statusQuery: false, partialRefunds: true, refundsViaApi: true };
  constructor(private readonly cfg: { secret: string; checkoutUrl: (intentId: string) => string }) {}

  async createCheckout(_ctx: ProviderContext, input: { intentId: string }) {
    return { providerRef: `sandbox-${input.intentId}`, checkoutUrl: this.cfg.checkoutUrl(input.intentId) };
  }
  async getPayment(): Promise<never> {
    throw new Error('sandbox payments have no status query');
  }
  /** Sandbox refunds settle immediately. */
  async refund(_ctx: ProviderContext, input: { refundId: string; amount: Money }) {
    return { status: 'succeeded' as const, providerRef: `sandbox-refund-${input.refundId}` };
  }
  async verifyWebhook(req: { rawBody: string; headers: Headers }): Promise<WebhookResult<PaymentEvent>> {
    const sig = req.headers.get(SANDBOX_PAYMENT_SIGNATURE_HEADER);
    if (!sig || !safeEqual(sig, signSandboxPayment(this.cfg.secret, req.rawBody))) return { valid: false, reason: 'bad_signature' };
    const parsed = SandboxPaymentPayload.safeParse(JSON.parse(req.rawBody));
    if (!parsed.success) return { valid: false, reason: 'bad_payload' };
    const p = parsed.data;
    const providerRef = `sandbox-${p.intentId}`;
    const event: PaymentEvent = p.type === 'payment.succeeded'
      ? { type: 'payment.succeeded', intentId: p.intentId, providerRef, amount: { amountMinor: BigInt(p.amountMinor), currency: p.currency } }
      : { type: 'payment.failed', intentId: p.intentId, providerRef, reason: p.reason };
    return { valid: true, eventId: p.eventId, eventType: p.type, events: [event] };
  }
}
