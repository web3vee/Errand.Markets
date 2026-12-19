import 'server-only';
import { eq } from 'drizzle-orm';
import { asSystem } from '../../db/client';
import { providerWebhookEvents, refunds, users } from '../../db/schema';
import {
  abandonIntent, applyPaymentFailed, applyVerifiedPayment, attachCheckout, beginFunding, beginTopupFunding, executeRefund, ingestPaymentWebhook, intentForRecheck,
  PaymentError, refundsToSend, reopenRefund, type ApplyResult,
} from '@/modules/payments/service';
import type { MarketRecord } from '@/modules/markets/source';
import { participantNames } from '@/modules/messaging/service';
import { paymentWebhookKey, ProviderUnavailableError } from '@/providers/registry';
import type { PaymentEvent } from '@/providers/types';
import { defaultDb, getMarket, getMarketById, providersFor } from './context';
import { alert, reportError } from './observability';

type Market = MarketRecord & { id: string };
const MAX_BODY = 1_000_000;

/** Start (or resume) checkout for an accepted errand. Returns the provider's checkout URL. */
export async function startCheckout(market: Market, locale: string, customer: Customer, errandId: string, promoCode: string | null = null) {
  return checkout(market, locale, customer, (provider) => beginFunding(defaultDb(), { customerId: customer.id, errandId, provider, promoCode }), `Errand ${errandId}`);
}

/** Customer approved a top-up (Q17): pay it through the same checkout. */
export async function startTopupCheckout(market: Market, locale: string, customer: Customer, topupId: string) {
  return checkout(market, locale, customer, (provider) => beginTopupFunding(defaultDb(), { customerId: customer.id, topupId, provider }), `Item top-up ${topupId}`);
}

/** Customer chose a tip for the Runner (20): pay it through the same checkout. */
export async function startTipCheckout(market: Market, locale: string, customer: Customer, errandId: string, amountMinor: bigint, note: string | null = null) {
  const { beginTipFunding } = await import('@/modules/payments/tips');
  return checkout(market, locale, customer, (provider) => beginTipFunding(defaultDb(), { customerId: customer.id, errandId, amountMinor, note, provider }), `Tip ${errandId}`);
}

/** Business invoicing (22): charge an errand, or a top-up on it, to the business's account. */
export async function chargeToBusiness(customerId: string, errandId: string) {
  const { chargeErrandToBusiness } = await import('@/modules/payments/on-account');
  await afterApply([await chargeErrandToBusiness(defaultDb(), { customerId, errandId })]);
}
export async function chargeTopupToBusiness(customerId: string, topupId: string) {
  const { chargeTopupToBusiness: charge } = await import('@/modules/payments/on-account');
  await afterApply([await charge(defaultDb(), { customerId, topupId })]);
}

/**
 * Business invoicing (22): a team admin pays an open invoice online, by card or bank link, through the
 * market's payment provider. Same checkout, webhook and return page as an errand payment.
 */
export async function startInvoiceCheckout(market: Market, locale: string, payer: Customer, invoiceId: string) {
  const m = await import('@/modules/payments/invoice-payments');
  return checkout(market, locale, payer, async (provider) => {
    const { payment, reuse } = await m.beginInvoicePayment(defaultDb(), { payerId: payer.id, invoiceId, provider });
    return { intent: payment, reuse };
  }, `Invoice ${invoiceId}`, { attach: m.attachInvoiceCheckout, abandon: m.abandonInvoicePayment, methods: ['card', 'bank'] });
}

/** Who pays. Email (Google accounts have one) goes to the provider; Paystack needs one per payment. */
type Customer = { id: string; phoneE164: string; email?: string | null };
type Begin = (provider: string) => Promise<{ intent: { id: string; amountMinor: bigint; currency: string; checkoutUrl: string | null }; reuse: boolean }>;
type CheckoutOptions = {
  attach: (db: ReturnType<typeof defaultDb>, id: string, r: { providerRef: string; checkoutUrl: string }) => Promise<void>;
  abandon: (db: ReturnType<typeof defaultDb>, id: string, reason: string) => Promise<void>;
  methods?: ('card' | 'bank')[];
};
async function checkout(market: Market, locale: string, customer: Customer, begin: Begin, description: string, opts: CheckoutOptions = { attach: attachCheckout, abandon: abandonIntent }) {
  const db = defaultDb();
  const { ctx, payment } = providersFor(market, locale);
  let provider;
  try {
    provider = payment();
  } catch (e) {
    if (e instanceof ProviderUnavailableError) throw new PaymentError('payments_unavailable');
    throw e;
  }
  const { intent, reuse } = await begin(provider.key);
  if (reuse && intent.checkoutUrl) return intent.checkoutUrl;
  const base = process.env.NEXT_PUBLIC_APP_URL ?? '';
  try {
    const out = await provider.createCheckout(ctx, {
      intentId: intent.id, amount: { amountMinor: intent.amountMinor, currency: intent.currency }, customer: { id: customer.id, phoneE164: customer.phoneE164, email: customer.email ?? null },
      returnUrl: `${base}/${locale}/${market.slug}/pay/return?i=${intent.id}`, description, ...(opts.methods ? { methods: opts.methods } : {}),
    });
    await opts.attach(db, intent.id, out);
    return out.checkoutUrl;
  } catch (e) {
    await opts.abandon(db, intent.id, String(e));
    reportError('checkout.failed', e, { market: market.code, provider: provider.key, intentId: intent.id });
    throw new PaymentError('checkout_failed');
  }
}

/** After any money change: tell the Runner it's paid, and send refunds to the provider. */
async function afterApply(results: ApplyResult[]) {
  for (const r of results) {
    if (r.funded) {
      const { onFulfilment } = await import('./workflows'); // lazy: workflows imports this module
      const n = await participantNames(defaultDb(), [r.funded.customerId, ...(r.funded.runnerId ? [r.funded.runnerId] : [])]);
      await onFulfilment('paid', r.funded, { customer: n.get(r.funded.customerId) ?? '', runner: r.funded.runnerId ? n.get(r.funded.runnerId) ?? '' : '' });
    }
    await sendRefunds(r.refundIds);
    if (r.topup?.runnerId) {
      const { onTopup } = await import('./workflows');
      await onTopup('paid', { ...r.topup, runnerId: r.topup.runnerId });
    }
    if (r.tip) {
      const { onTip } = await import('./workflows');
      await onTip(r.tip);
    }
    if (r.invoice?.paid) {
      const { onInvoicePaid } = await import('./workflows');
      await onInvoicePaid(r.invoice.paid);
    }
    // Money for an invoice that wasn't owed goes straight back through the provider.
    if (r.invoice?.refundDue) await sendInvoiceRefunds([r.invoice.refundDue.paymentId]);
    if (r.invoice?.refunded) {
      const { onInvoicePaymentRefunded } = await import('./workflows');
      await onInvoicePaymentRefunded(r.invoice.refunded);
    }
    if (r.payout && r.payout.outcome !== 'reversed') {
      const { notifyPayout } = await import('./payouts');
      const market = await getMarketById(r.payout.marketId);
      if (market) await notifyPayout(r.payout.id, r.payout.runnerId, market, r.payout.outcome);
    }
  }
}

/**
 * /api/webhooks/{provider}/{market} for payment providers: verify signature → re-query provider truth
 * (where supported) → dedupe + apply in one transaction → notify and send refunds.
 */
export async function handlePaymentWebhook(providerKey: string, marketSlug: string, rawBody: string, headers: Headers): Promise<{ status: number; body: Record<string, unknown> }> {
  if (rawBody.length > MAX_BODY) return { status: 413, body: { error: 'too_large' } };
  const market = await getMarket(marketSlug);
  if (!market?.id || paymentWebhookKey(market) !== providerKey) return { status: 404, body: { error: 'unknown_endpoint' } };
  const { ctx, payment } = providersFor(market, market.uiLanguages[0] ?? 'en');
  const provider = payment();
  let verified;
  try {
    verified = await provider.verifyWebhook({ rawBody, headers });
  } catch {
    return { status: 400, body: { error: 'unparseable' } };
  }
  if (!verified.valid) {
    // Bad signatures: a misconfigured secret, or someone probing. One issue per provider and reason.
    alert('webhook.rejected', { provider: providerKey, market: market.code, reason: verified.reason }, { level: 'warning', fingerprint: ['webhook.rejected', providerKey, verified.reason] });
    return { status: 401, body: { error: 'invalid_signature' } };
  }
  try {
    // Never trust the webhook body alone for money in: ask the provider when we can.
    const events: PaymentEvent[] = [];
    for (const ev of verified.events) {
      if (ev.type === 'payment.succeeded' && provider.capabilities.statusQuery) {
        const truth = await provider.getPayment(ctx, ev.intentId);
        events.push(truth.status === 'succeeded' ? { type: 'payment.succeeded', intentId: truth.intentId, providerRef: truth.providerRef, amount: truth.amount, fee: truth.fee } : { type: 'ignored', raw: `status_${truth.status}` });
      } else events.push(ev);
    }
    const r = await ingestPaymentWebhook(defaultDb(), { providerKey, marketId: market.id, verified: { ...verified, events }, rawPayload: JSON.parse(rawBody) });
    await afterApply(r.results);
    return { status: 200, body: { ok: true, outcome: r.outcome } };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    reportError('webhook.failed', e, { provider: providerKey, market: market.code, eventId: verified.eventId });
    await asSystem(defaultDb(), 'record failed webhook', (tx) => tx.insert(providerWebhookEvents).values({
      provider: providerKey, marketId: market.id, eventId: verified.eventId, eventType: verified.eventType, signatureValid: true, payload: {}, status: 'failed', attempts: 1, error: message.slice(0, 500),
    }).onConflictDoUpdate({ target: [providerWebhookEvents.provider, providerWebhookEvents.eventId], set: { status: 'failed', error: message.slice(0, 500) } })).catch(() => {});
    return { status: 500, body: { error: 'processing_failed' } };
  }
}

/**
 * The customer came back from checkout. The redirect proves nothing: re-query the provider (where it
 * can be queried). Sandbox payments are confirmed by their signed webhook before the redirect happens.
 */
export async function recheckOnReturn(intentId: string) {
  const db = defaultDb();
  const intent = await intentForRecheck(db, intentId);
  if (!intent) return null;
  if (intent.status !== 'pending' && intent.status !== 'created') return intent;
  const market = await getMarketById(intent.marketId);
  if (!market?.id) return intent;
  const { ctx, payment } = providersFor(market, market.uiLanguages[0] ?? 'en');
  const provider = payment();
  if (!provider.capabilities.statusQuery) return intent;
  const truth = await provider.getPayment(ctx, intent.id).catch(() => null);
  if (truth?.status === 'succeeded') await afterApply([await applyVerifiedPayment(db, { intentId: intent.id, providerRef: truth.providerRef, amount: truth.amount, fee: truth.fee })]);
  else if (truth?.status === 'failed') await asSystem(db, 'payments.recheck failed', (tx) => applyPaymentFailed(tx, { intentId: intent.id, reason: truth.reason }));
  return intentForRecheck(db, intentId);
}

/**
 * A team admin came back from paying an invoice (22). As for errands, the redirect proves nothing: we ask
 * the provider where we can. Returns the payment as it stands, or null if it isn't one.
 */
export async function recheckInvoicePaymentOnReturn(paymentId: string) {
  const db = defaultDb();
  const m = await import('@/modules/payments/invoice-payments');
  const p = await m.invoicePaymentById(db, paymentId);
  if (!p || (p.status !== 'pending' && p.status !== 'created')) return p;
  const market = await getMarketById(p.marketId);
  if (!market?.id) return p;
  const { ctx, payment } = providersFor(market, market.uiLanguages[0] ?? 'en');
  const provider = payment();
  if (!provider.capabilities.statusQuery) return p;
  const truth = await provider.getPayment(ctx, p.id).catch(() => null);
  if (truth?.status === 'succeeded') await afterApply([{ funded: null, refundIds: [], invoice: await m.applyVerifiedInvoicePayment(db, { paymentId: p.id, providerRef: truth.providerRef, amount: truth.amount, fee: truth.fee }) }]);
  else if (truth?.status === 'failed') await asSystem(db, 'payments.invoice recheck failed', (tx) => m.applyInvoicePaymentFailed(tx, { paymentId: p.id, reason: truth.reason }));
  return m.invoicePaymentById(db, paymentId);
}

/** Send requested refunds to the provider (after the transaction that created them has committed). */
export async function sendRefunds(refundIds: string[]) {
  const db = defaultDb();
  for (const id of refundIds) {
    const [r] = await db.select({ marketId: refunds.marketId }).from(refunds).where(eq(refunds.id, id));
    const market = r ? await getMarketById(r.marketId) : null;
    if (!market?.id) continue;
    const { ctx, payment } = providersFor(market, market.uiLanguages[0] ?? 'en');
    await executeRefund(db, id, payment(), ctx).catch((e) => reportError('refund.failed', e, { market: market.code, refundId: id }));
  }
}

/** Sweeper: retry refunds that are still waiting to be sent. */
export async function retryRefunds() {
  const due = await refundsToSend(defaultDb());
  await sendRefunds(due.map((d) => d.id));
  return due.length;
}

/**
 * Send invoice payments' refunds (22) to the provider that took them, after the transaction that held the
 * money has committed. Tells the payer when one goes through; alerts when finance has to step in.
 */
export async function sendInvoiceRefunds(paymentIds: string[]) {
  const db = defaultDb();
  const m = await import('@/modules/payments/invoice-payments');
  let sent = 0;
  for (const id of paymentIds) {
    const p = await m.invoicePaymentById(db, id);
    const market = p ? await getMarketById(p.marketId) : null;
    if (!p || !market?.id) continue;
    const { ctx, payment } = providersFor(market, market.uiLanguages[0] ?? 'en');
    try {
      const out = await m.executeInvoiceRefund(db, id, payment(), ctx);
      if (out.status !== 'skipped') sent++;
      if (out.refunded) {
        const { onInvoicePaymentRefunded } = await import('./workflows');
        await onInvoicePaymentRefunded(out.refunded);
      }
      if (out.status === 'failed') alert('invoice_payment.refund_failed', { paymentId: id, reason: out.reason }, { level: 'warning', fingerprint: ['invoice_payment.refund_failed'] });
    } catch (e) {
      reportError('invoice_refund.failed', e, { market: market.code, paymentId: id });
    }
  }
  return sent;
}

/** Sweeper: send invoice refunds that are still waiting (new, or the last send errored). */
export async function retryInvoiceRefunds() {
  const m = await import('@/modules/payments/invoice-payments');
  const due = await m.invoiceRefundsToSend(defaultDb());
  return sendInvoiceRefunds(due.map((d) => d.id));
}

/** Finance: send an invoice refund the provider refused to it again, now. */
export async function retryInvoiceRefundNow(input: { adminId: string; scope: 'all' | string[]; paymentId: string }) {
  const m = await import('@/modules/payments/invoice-payments');
  await m.reopenInvoiceRefund(defaultDb(), input);
  await sendInvoiceRefunds([input.paymentId]);
}

/** Finance: send a failed or waiting refund to the provider again, now. */
export async function retryRefundNow(input: { adminId: string; adminScope: 'all' | string[]; refundId: string }) {
  await reopenRefund(defaultDb(), input);
  await sendRefunds([input.refundId]);
}

export async function customerPhone(userId: string) {
  const [u] = await defaultDb().select({ phone: users.phoneE164 }).from(users).where(eq(users.id, userId));
  return u?.phone ?? '';
}
