/**
 * Stage 6: payments, escrow and refunds (docs/architecture/04, 13-payments).
 *
 * Rules:
 * - Provider calls (checkout, status, refund) never happen inside a database transaction.
 * - Money state changes only on a verified webhook or a server-side status query, never on a browser redirect.
 * - Every ledger posting has a deterministic idempotency key, so replays are no-ops.
 * Provider adapters are passed in by the server layer (modules never import concrete providers).
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { errands, marketFeeSchedules, markets, paymentIntents, promoRedemptions, providerWebhookEvents, refunds, errandTips, topupRequests } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import type { Money, PaymentEvent, PaymentProvider, ProviderContext, WebhookResult } from '@/providers/types';
import { quote, type RoundingMode } from '../pricing/domain/quote';
import { recordEvent } from '../errands/service';
import { cancellationSettled, discountApplied, discountReturned, escrowFunded, escrowReleased, freezeQuote, fullRefundInitiated, providerFee, refundSettled, splitRefund, thawQuote, tipReleased } from './domain/postings';
import { balanceOf, post } from './ledger';
import { applyPayoutOutcome } from './payouts';
import { openChargeback } from './oversight';
import { isAccountProvider } from '../business/domain/billing';
import { creditAvailable, discountsFor, PromoError } from '../growth/promos';
import { applyInvoicePaymentFailed, applyInvoicePaymentSucceeded, applyInvoiceRefundOutcome, invoicePaymentById, type InvoicePaymentResult } from './invoice-payments';

export class PaymentError extends Error {
  constructor(public readonly code: string, public readonly detail?: Record<string, unknown>) { super(code); }
}
type ErrandRow = typeof errands.$inferSelect;
type IntentRow = typeof paymentIntents.$inferSelect;

// ── Checkout ─────────────────────────────────────────────────────────────────
/**
 * Customer starts paying for an accepted errand. Reuses an unfinished attempt (same checkout page);
 * otherwise freezes the quote and creates a new intent. The caller then asks the provider for a checkout.
 */
export async function beginFunding(db: Db, input: { customerId: string; errandId: string; provider: string; promoCode?: string | null; now?: Date }) {
  return asSystem(db, 'payments.beginFunding (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
    if (!e || e.customerId !== input.customerId) throw new PaymentError('not_found');
    if (e.status !== 'offer_accepted') throw new PaymentError(e.status === 'funded' ? 'already_paid' : 'wrong_status', { status: e.status });
    const live = await tx.select().from(paymentIntents)
      .where(and(eq(paymentIntents.errandId, e.id), eq(paymentIntents.purpose, 'escrow_funding'), inArray(paymentIntents.status, ['created', 'pending', 'succeeded'])));
    const current = live[0];
    if (current?.status === 'succeeded') throw new PaymentError('already_paid');
    const q = await errandQuote(tx, e);
    // Promo code and credit (25): worked out afresh; the card pays the rest.
    const [m] = await tx.select({ minorUnit: markets.currencyMinorUnit }).from(markets).where(eq(markets.id, e.marketId));
    let d;
    try {
      d = await discountsFor(tx, { marketId: e.marketId, currency: e.currency, minorUnit: m!.minorUnit, customerId: e.customerId, errandId: e.id,
        code: input.promoCode?.trim() || null, totalMinor: q.customerTotalMinor, itemEstimateMinor: q.itemEstimateMinor, now: input.now ?? new Date() });
    } catch (err) {
      if (err instanceof PromoError) throw new PaymentError(err.code);
      throw err;
    }
    const same = current && current.provider === input.provider && current.checkoutUrl && current.promoCodeId === d.promoId
      && current.promoMinor === d.promoMinor && current.creditMinor === d.creditMinor && current.amountMinor === d.payMinor;
    if (same) return { intent: current, reuse: true };
    if (current) await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'superseded' }).where(eq(paymentIntents.id, current.id));
    const [intent] = await tx.insert(paymentIntents).values({
      id: uuidv7(), marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'escrow_funding', provider: input.provider,
      amountMinor: d.payMinor, currency: e.currency, quote: freezeQuote(q), promoCodeId: d.promoId, promoMinor: d.promoMinor, creditMinor: d.creditMinor,
    }).returning();
    return { intent: intent!, reuse: false };
  });
}

/** What the customer pays for an accepted errand, from the fee schedule frozen at publication. */
export async function errandQuote(tx: Tx, e: ErrandRow) {
  const [m] = await tx.select({ minorUnit: markets.currencyMinorUnit, rounding: markets.roundingMode }).from(markets).where(eq(markets.id, e.marketId));
  const [f] = await tx.select().from(marketFeeSchedules).where(eq(marketFeeSchedules.id, e.feeScheduleId!));
  return quote({
    currency: e.currency, minorUnit: m!.minorUnit, rounding: m!.rounding as RoundingMode, errandFeeMinor: e.priceMinor, itemEstimateMinor: e.itemEstimateMinor,
    fees: { id: f!.id, commissionBps: f!.commissionBps, serviceFeeBps: f!.serviceFeeBps, serviceFeeFixedMinor: f!.serviceFeeFixedMinor, serviceFeeMinMinor: f!.serviceFeeMinMinor, serviceFeeMaxMinor: f!.serviceFeeMaxMinor, priorityFeeBps: f!.priorityFeeBps },
    taxRules: [], priority: e.priority === 'priority',
  });
}

export async function attachCheckout(db: Db, intentId: string, r: { providerRef: string; checkoutUrl: string }) {
  await asSystem(db, 'payments.attachCheckout', (tx) => tx.update(paymentIntents)
    .set({ providerRef: r.providerRef, checkoutUrl: r.checkoutUrl, status: 'pending' }).where(and(eq(paymentIntents.id, intentId), eq(paymentIntents.status, 'created'))));
}

export async function abandonIntent(db: Db, intentId: string, reason: string) {
  await asSystem(db, 'payments.abandonIntent', (tx) => tx.update(paymentIntents)
    .set({ status: 'failed', failureReason: reason.slice(0, 200) }).where(and(eq(paymentIntents.id, intentId), inArray(paymentIntents.status, ['created', 'pending']))));
}

// ── Applying provider truth ──────────────────────────────────────────────────
export type TipPaid = { tipId: string; errandId: string; marketId: string; customerId: string; runnerId: string; title: string; amountMinor: bigint };
export type Funded = { errandId: string; marketId: string; customerId: string; runnerId: string | null; title: string };
export type ApplyResult = { funded: Funded | null; refundIds: string[]; invoice?: InvoicePaymentResult; topup?: { errandId: string; marketId: string; runnerId: string | null; title: string; amountMinor: bigint }; tip?: TipPaid; payout?: { id: string; runnerId: string; marketId: string; outcome: 'paid' | 'failed' | 'reversed' } };

/**
 * A payment succeeded (verified). Posts escrow_funded and moves the errand to `funded`. If the errand
 * moved on meanwhile (cancelled, Runner backed out) or the amount doesn't match, the money is held and
 * refunded in full instead — never silently kept.
 */
export async function applyPaymentSucceeded(tx: Tx, ev: { intentId: string; providerRef: string; amount: Money; fee?: Money }, now = new Date()): Promise<ApplyResult> {
  const [intent] = await tx.select().from(paymentIntents).where(eq(paymentIntents.id, ev.intentId)).for('update');
  if (!intent) throw new PaymentError('unknown_intent', { intentId: ev.intentId });
  if (intent.status === 'succeeded') return { funded: null, refundIds: [] }; // replay
  const [e] = await tx.select().from(errands).where(eq(errands.id, intent.errandId)).for('update');
  const received = ev.amount.amountMinor;
  const matches = ev.amount.currency === intent.currency && received === intent.amountMinor;
  if (ev.amount.currency !== intent.currency) throw new PaymentError('currency_mismatch'); // no FX: can't even post it

  await tx.update(paymentIntents).set({ status: 'succeeded', providerRef: ev.providerRef, succeededAt: now, providerFeeMinor: ev.fee?.amountMinor ?? null, failureReason: null })
    .where(eq(paymentIntents.id, intent.id));
  if (intent.purpose === 'topup') return applyTopupPaid(tx, intent, e, received, matches, ev.fee, now);
  if (intent.purpose === 'tip') return applyTipPaid(tx, intent, e, received, matches, ev.fee, now);
  await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'escrow_funded', idempotencyKey: `escrow_funded:${intent.id}`,
    errandId: intent.errandId, paymentIntentId: intent.id, legs: escrowFunded({ errandId: intent.errandId, provider: intent.provider, amountMinor: received }) });
  if (ev.fee && ev.fee.amountMinor > 0n) {
    await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'provider_fee', idempotencyKey: `provider_fee:${intent.id}`,
      errandId: intent.errandId, paymentIntentId: intent.id, legs: providerFee({ provider: intent.provider, amountMinor: ev.fee.amountMinor }) });
  }
  const discounted = intent.promoMinor > 0n || intent.creditMinor > 0n;
  const discountOk = !discounted || !(e && e.status === 'offer_accepted' && matches) || await applyDiscounts(tx, intent, now);
  if (e && e.status === 'offer_accepted' && matches && discountOk) {
    await tx.update(errands).set({ status: 'funded', fundedAt: now, version: e.version + 1 }).where(eq(errands.id, e.id));
    await recordEvent(tx, e.id, 'offer_accepted', 'funded', 'payment_confirmed', 'provider', null, { provider: intent.provider, intentId: intent.id });
    return { funded: { errandId: e.id, marketId: e.marketId, customerId: e.customerId, runnerId: e.runnerId, title: e.title }, refundIds: [] };
  }
  // Late or wrong payment: give it all back.
  const reason = !matches ? 'amount_mismatch' : discountOk ? 'late_payment' : 'discount_unavailable';
  const refundId = await refundAll(tx, intent, received, reason);
  if (e) await recordEvent(tx, e.id, e.status, e.status, 'payment_refunded_unused', 'system', null, { intentId: intent.id, reason });
  return { funded: null, refundIds: ids(refundId) };
}

export async function applyPaymentFailed(tx: Tx, ev: { intentId: string; reason?: string }) {
  await tx.update(paymentIntents).set({ status: 'failed', failureReason: (ev.reason ?? 'failed').slice(0, 200) })
    .where(and(eq(paymentIntents.id, ev.intentId), inArray(paymentIntents.status, ['created', 'pending'])));
}

/**
 * Store a verified payment webhook (deduplicated by provider + event id) and apply it. Succeeded events
 * must already carry provider truth (the server layer re-queries the provider where it can).
 */
export async function ingestPaymentWebhook(db: Db, input: {
  providerKey: string; marketId: string; verified: Extract<WebhookResult<PaymentEvent>, { valid: true }>; rawPayload: unknown; now?: Date;
}): Promise<{ outcome: 'processed' | 'duplicate'; results: ApplyResult[] }> {
  const now = input.now ?? new Date();
  return asSystem(db, `payments.webhook ${input.providerKey}`, async (tx) => {
    const inserted = await tx.insert(providerWebhookEvents).values({
      provider: input.providerKey, marketId: input.marketId, eventId: input.verified.eventId, eventType: input.verified.eventType,
      signatureValid: true, payload: redactPayment(input.rawPayload),
    }).onConflictDoNothing().returning({ id: providerWebhookEvents.id });
    let rowId = inserted[0]?.id;
    if (!rowId) {
      const [existing] = await tx.select().from(providerWebhookEvents)
        .where(and(eq(providerWebhookEvents.provider, input.providerKey), eq(providerWebhookEvents.eventId, input.verified.eventId))).for('update');
      if (!existing || existing.status === 'processed' || existing.status === 'ignored') return { outcome: 'duplicate' as const, results: [] };
      rowId = existing.id;
    }
    const results: ApplyResult[] = [];
    let applied = false;
    for (const ev of input.verified.events) {
      // Invoice payments (22) share the provider and webhook; their reference is a business_invoice_payments id.
      const invoicePayment = ev.type === 'payment.succeeded' || ev.type === 'payment.failed' ? await invoicePaymentById(tx, ev.intentId) : null;
      if (invoicePayment && ev.type === 'payment.succeeded') {
        results.push({ funded: null, refundIds: [], invoice: await applyInvoicePaymentSucceeded(tx, { paymentId: invoicePayment.id, providerRef: ev.providerRef, amount: ev.amount, fee: ev.fee }, now) });
        applied = true;
      } else if (invoicePayment && ev.type === 'payment.failed') { await applyInvoicePaymentFailed(tx, { paymentId: invoicePayment.id, reason: ev.reason }); applied = true; }
      else if (ev.type === 'payment.succeeded') { results.push(await applyPaymentSucceeded(tx, ev, now)); applied = true; }
      else if (ev.type === 'payment.failed') { await applyPaymentFailed(tx, ev); applied = true; }
      else if (ev.type === 'refund.succeeded' || ev.type === 'refund.failed') {
        // An invoice payment's refund (22), else an errand's.
        const inv = await applyInvoiceRefundOutcome(tx, ev, now);
        if (!inv.matched) await applyRefundOutcome(tx, ev, now);
        else if (inv.refunded) results.push({ funded: null, refundIds: [], invoice: { paid: null, refundDue: null, refunded: inv.refunded } });
        applied = true;
      }
      else if (ev.type === 'chargeback.opened') { await openChargeback(tx, ev); applied = true; }
      else if (ev.type === 'payout.paid' || ev.type === 'payout.failed' || ev.type === 'payout.reversed') {
        const outcome = ev.type === 'payout.paid' ? 'paid' as const : ev.type === 'payout.failed' ? 'failed' as const : 'reversed' as const;
        const r = await applyPayoutOutcome(tx, { payoutId: ev.payoutId, outcome, providerRef: ev.providerRef, reason: ev.reason }, now);
        if (r.changed) results.push({ funded: null, refundIds: [], payout: { id: r.payout.id, runnerId: r.payout.runnerId, marketId: r.payout.marketId, outcome } });
        applied = true;
      }
    }
    await tx.update(providerWebhookEvents).set({ status: applied ? 'processed' : 'ignored', processedAt: now, attempts: sql`${providerWebhookEvents.attempts} + 1` })
      .where(eq(providerWebhookEvents.id, rowId));
    return { outcome: 'processed' as const, results };
  });
}

/** Keep what's needed to investigate; drop personal fields providers include (email, card, customer). */
function redactPayment(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return {};
  const o = raw as Record<string, unknown>;
  const d = (o.data && typeof o.data === 'object' ? o.data : o) as Record<string, unknown>;
  const keep = ['event', 'type', 'id', 'reference', 'amount', 'currency', 'status', 'fees', 'intentId', 'transaction_reference', 'gateway_response'];
  return { event: o.event ?? o.type ?? null, data: Object.fromEntries(Object.entries(d).filter(([k]) => keep.includes(k))) };
}

// ── Escrow outcomes (called inside fulfilment transactions) ──────────────────
async function fundingIntent(tx: Tx, errandId: string) {
  const [i] = await tx.select().from(paymentIntents)
    .where(and(eq(paymentIntents.errandId, errandId), eq(paymentIntents.purpose, 'escrow_funding'), eq(paymentIntents.status, 'succeeded')));
  return i ?? null;
}
const escrowHeld = (tx: Tx, e: { id: string; marketId: string; currency: string }) =>
  balanceOf(tx, { marketId: e.marketId, currency: e.currency, purpose: 'customer_escrow', owner: { type: 'errand', id: e.id } });

/** Confirmation (by customer, auto-release or dispute): pay the Runner, refund any unspent item money. */
export async function releaseEscrow(tx: Tx, e: ErrandRow, actorId: string | null) {
  const intent = await fundingIntent(tx, e.id);
  if (!intent) throw new PaymentError('not_funded');
  // Paid top-ups (Q17) add to the item money held, and so to what the Runner can be reimbursed.
  const q = thawQuote(intent.quote);
  const extra = await paidTopups(tx, e.id);
  const quote = { ...q, customerTotalMinor: q.customerTotalMinor + extra, itemEstimateMinor: q.itemEstimateMinor + extra };
  const r = escrowReleased({ errandId: e.id, runnerId: e.runnerId!, quote, itemActualMinor: e.requiresPurchase ? e.itemActualMinor : null });
  await post(tx, { marketId: e.marketId, currency: e.currency, kind: 'escrow_released', idempotencyKey: `escrow_released:${e.id}`, errandId: e.id,
    paymentIntentId: intent.id, createdBy: actorId, legs: r.legs, memo: { shortfallMinor: r.shortfallMinor.toString() } });
  const refundIds = r.refundMinor > 0n ? ids(await createRefund(tx, intent, r.refundMinor, 'unspent_items')) : [];
  return { refundIds, runnerMinor: r.runnerMinor, shortfallMinor: r.shortfallMinor };
}

// ── Item top-ups (Q17/Q18) ───────────────────────────────────────────────────
async function paidTopups(tx: Tx, errandId: string) {
  const rows = await tx.select({ amount: topupRequests.amountMinor }).from(topupRequests).where(and(eq(topupRequests.errandId, errandId), eq(topupRequests.status, 'paid')));
  return rows.reduce((s, r) => s + r.amount, 0n);
}

async function applyTopupPaid(tx: Tx, intent: IntentRow, e: ErrandRow | undefined, received: bigint, matches: boolean, fee: Money | undefined, now: Date): Promise<ApplyResult> {
  await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'topup_funded', idempotencyKey: `topup_funded:${intent.id}`,
    errandId: intent.errandId, paymentIntentId: intent.id, legs: escrowFunded({ errandId: intent.errandId, provider: intent.provider, amountMinor: received }) });
  if (fee && fee.amountMinor > 0n) {
    await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'provider_fee', idempotencyKey: `provider_fee:${intent.id}`,
      errandId: intent.errandId, paymentIntentId: intent.id, legs: providerFee({ provider: intent.provider, amountMinor: fee.amountMinor }) });
  }
  const [t] = await tx.select().from(topupRequests).where(eq(topupRequests.paymentIntentId, intent.id)).for('update');
  if (t && t.status === 'approved' && matches && e?.status === 'in_progress') {
    await tx.update(topupRequests).set({ status: 'paid', decidedAt: now }).where(eq(topupRequests.id, t.id));
    await recordEvent(tx, e.id, e.status, e.status, 'topup_paid', 'provider', null, { topupId: t.id, amountMinor: received.toString() });
    return { funded: null, refundIds: [], topup: { errandId: e.id, marketId: e.marketId, runnerId: e.runnerId, title: e.title, amountMinor: received } };
  }
  // The errand moved on, the request was withdrawn, or the amount is wrong: give it back.
  if (t && (t.status === 'approved' || t.status === 'requested')) await tx.update(topupRequests).set({ status: 'cancelled', decidedAt: now }).where(eq(topupRequests.id, t.id));
  return { funded: null, refundIds: ids(await refundAll(tx, intent, received, matches ? 'late_topup' : 'amount_mismatch')) };
}

// ── Tips (20) ────────────────────────────────────────────────────────────────
/**
 * A tip payment arrived. Held for the errand, then straight to the Runner (no commission). If the tip
 * was replaced or the amount is wrong, it all goes back.
 */
async function applyTipPaid(tx: Tx, intent: IntentRow, e: ErrandRow | undefined, received: bigint, matches: boolean, fee: Money | undefined, now: Date): Promise<ApplyResult> {
  await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'tip_funded', idempotencyKey: `tip_funded:${intent.id}`,
    errandId: intent.errandId, paymentIntentId: intent.id, legs: escrowFunded({ errandId: intent.errandId, provider: intent.provider, amountMinor: received }) });
  if (fee && fee.amountMinor > 0n) {
    await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'provider_fee', idempotencyKey: `provider_fee:${intent.id}`,
      errandId: intent.errandId, paymentIntentId: intent.id, legs: providerFee({ provider: intent.provider, amountMinor: fee.amountMinor }) });
  }
  const [t] = await tx.select().from(errandTips).where(eq(errandTips.paymentIntentId, intent.id)).for('update');
  if (t && t.status === 'pending' && matches && e) {
    await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'tip_released', idempotencyKey: `tip_released:${t.id}`,
      errandId: e.id, paymentIntentId: intent.id, legs: tipReleased({ errandId: e.id, runnerId: t.runnerId, amountMinor: received }) });
    await tx.update(errandTips).set({ status: 'paid', paidAt: now }).where(eq(errandTips.id, t.id));
    await recordEvent(tx, e.id, e.status, e.status, 'tip_paid', 'provider', null, { tipId: t.id, amountMinor: received.toString() });
    return { funded: null, refundIds: [], tip: { tipId: t.id, errandId: e.id, marketId: e.marketId, customerId: t.customerId, runnerId: t.runnerId, title: e.title, amountMinor: received } };
  }
  if (t && t.status === 'pending') await tx.update(errandTips).set({ status: 'cancelled' }).where(eq(errandTips.id, t.id));
  return { funded: null, refundIds: ids(await refundAll(tx, intent, received, matches ? 'replaced_tip' : 'amount_mismatch')) };
}

/** Runner, before buying: "the items will cost more than the estimate; please add X". */
export async function requestTopup(db: Db, runnerId: string, errandId: string, input: { amountMinor: bigint; note: string | null }) {
  if (input.amountMinor <= 0n) throw new PaymentError('invalid_amount');
  return asSystem(db, 'payments.requestTopup (assigned runner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
    if (!e || e.runnerId !== runnerId) throw new PaymentError('not_found');
    if (e.status !== 'in_progress' || !e.requiresPurchase) throw new PaymentError('wrong_status', { status: e.status });
    const [open] = await tx.select({ id: topupRequests.id }).from(topupRequests).where(and(eq(topupRequests.errandId, e.id), inArray(topupRequests.status, ['requested', 'approved'])));
    if (open) throw new PaymentError('topup_pending');
    const id = uuidv7();
    await tx.insert(topupRequests).values({ id, marketId: e.marketId, errandId: e.id, runnerId, amountMinor: input.amountMinor, currency: e.currency, note: input.note?.trim().slice(0, 300) || null });
    await recordEvent(tx, e.id, e.status, e.status, 'topup_requested', 'runner', runnerId, { topupId: id, amountMinor: input.amountMinor.toString() });
    return { topupId: id, errandId: e.id, marketId: e.marketId, customerId: e.customerId, runnerId, title: e.title };
  });
}

/** Customer says no (Q18): the Runner buys what fits the budget after agreeing in chat, or the customer cancels. */
export async function declineTopup(db: Db, customerId: string, topupId: string, now = new Date()) {
  return asSystem(db, 'payments.declineTopup (owner checked)', async (tx) => {
    const [t] = await tx.select().from(topupRequests).where(eq(topupRequests.id, topupId)).for('update');
    const [e] = t ? await tx.select().from(errands).where(eq(errands.id, t.errandId)) : [];
    if (!t || !e || e.customerId !== customerId) throw new PaymentError('not_found');
    if (t.status !== 'requested' && t.status !== 'approved') throw new PaymentError('wrong_status');
    await tx.update(topupRequests).set({ status: 'declined', decidedAt: now }).where(eq(topupRequests.id, t.id));
    await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'topup_declined' })
      .where(and(eq(paymentIntents.errandId, e.id), eq(paymentIntents.purpose, 'topup'), inArray(paymentIntents.status, ['created', 'pending'])));
    await recordEvent(tx, e.id, e.status, e.status, 'topup_declined', 'customer', customerId, { topupId: t.id });
    return { errandId: e.id, marketId: e.marketId, customerId, runnerId: e.runnerId, title: e.title };
  });
}

/** Customer approves: create (or resume) the top-up payment. The caller then opens checkout. */
export async function beginTopupFunding(db: Db, input: { customerId: string; topupId: string; provider: string }) {
  return asSystem(db, 'payments.beginTopup (owner checked)', async (tx) => {
    const [t] = await tx.select().from(topupRequests).where(eq(topupRequests.id, input.topupId)).for('update');
    const [e] = t ? await tx.select().from(errands).where(eq(errands.id, t.errandId)) : [];
    if (!t || !e || e.customerId !== input.customerId) throw new PaymentError('not_found');
    if (e.status !== 'in_progress' || (t.status !== 'requested' && t.status !== 'approved')) throw new PaymentError('wrong_status');
    if (t.paymentIntentId) {
      const [i] = await tx.select().from(paymentIntents).where(eq(paymentIntents.id, t.paymentIntentId));
      if (i && (i.status === 'pending' || i.status === 'created') && i.checkoutUrl && i.provider === input.provider) return { intent: i, reuse: true };
    }
    const [intent] = await tx.insert(paymentIntents).values({
      id: uuidv7(), marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'topup', provider: input.provider,
      amountMinor: t.amountMinor, currency: t.currency, quote: { topupId: t.id },
    }).returning();
    await tx.update(topupRequests).set({ status: 'approved', paymentIntentId: intent!.id }).where(eq(topupRequests.id, t.id));
    return { intent: intent!, reuse: false };
  });
}

/** Top-up requests on one errand (RLS: participants and admins). */
export async function topupsForErrand(db: Db, claims: JwtClaims, errandId: string) {
  return asUser(db, claims, (tx) => tx.select().from(topupRequests).where(eq(topupRequests.errandId, errandId)).orderBy(desc(topupRequests.createdAt)));
}

/** Customer cancels after paying (Q5): the fixed fee (if configured) to the Runner, the rest refunded. */
export async function settleCancellation(tx: Tx, e: ErrandRow, actorId: string) {
  const intent = await fundingIntent(tx, e.id);
  if (!intent) throw new PaymentError('not_funded');
  const held = await escrowHeld(tx, e);
  const [f] = await tx.select({ fee: marketFeeSchedules.cancellationFeeMinor }).from(marketFeeSchedules).where(eq(marketFeeSchedules.id, e.feeScheduleId!));
  const r = cancellationSettled({ errandId: e.id, runnerId: e.runnerId!, totalMinor: held, feeMinor: f?.fee ?? 0n });
  await post(tx, { marketId: e.marketId, currency: e.currency, kind: 'cancellation_settled', idempotencyKey: `cancellation_settled:${e.id}`, errandId: e.id,
    paymentIntentId: intent.id, createdBy: actorId, legs: r.legs });
  const refundIds = r.refundMinor > 0n ? ids(await createRefund(tx, intent, r.refundMinor, 'customer_cancelled')) : [];
  return { refundIds, feeMinor: r.runnerMinor };
}

/** An errand expired while still holding the customer's money (reopened after its Runner backed out): refund it all. */
export async function refundHeldOnExpiry(db: Db, errandIds: string[]) {
  const out: string[] = [];
  for (const id of errandIds) {
    out.push(...await asSystem(db, 'payments.refundOnExpiry', async (tx) => {
      const [e] = await tx.select().from(errands).where(eq(errands.id, id)).for('update');
      if (!e || e.status !== 'expired') return [];
      return (await escrowHeld(tx, e)) > 0n ? refundEscrow(tx, e, 'expired_unpaid_runner') : [];
    }));
  }
  return out;
}

/** Everything held goes back (dispute refund). */
export async function refundEscrow(tx: Tx, e: ErrandRow, reason: string) {
  const intent = await fundingIntent(tx, e.id);
  if (!intent) throw new PaymentError('not_funded');
  const held = await escrowHeld(tx, e);
  return held > 0n ? ids(await refundAll(tx, intent, held, reason)) : [];
}

async function refundAll(tx: Tx, intent: IntentRow, amountMinor: bigint, reason: string) {
  await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'refund_initiated', idempotencyKey: `refund_initiated:${intent.id}:${reason}`,
    errandId: intent.errandId, paymentIntentId: intent.id, legs: fullRefundInitiated({ errandId: intent.errandId, amountMinor }) });
  return createRefund(tx, intent, amountMinor, reason);
}

/**
 * Money in refunds_payable goes back to the customer. On a discounted payment (25) only what the card
 * paid goes back to the card; the rest returns to their credit, then to marketing. Returns the card
 * refund's id, or null when nothing goes back to the card.
 */
async function createRefund(tx: Tx, intent: IntentRow, amountMinor: bigint, reason: string): Promise<string | null> {
  const id = uuidv7();
  let cardMinor = amountMinor;
  if (intent.promoMinor > 0n || intent.creditMinor > 0n) {
    const [r] = await tx.select({ s: sql<string>`coalesce(sum(${refunds.amountMinor}), 0)::text` }).from(refunds).where(eq(refunds.paymentIntentId, intent.id));
    const back = (await tx.execute(sql`select coalesce(sum(e.amount_minor), 0)::text as s from ledger_entries e
      join ledger_transactions t on t.id = e.transaction_id join ledger_accounts a on a.id = e.account_id
      where t.kind = 'discount_returned' and t.payment_intent_id = ${intent.id} and a.purpose = 'customer_credit' and e.side = 'credit'`)) as unknown as [{ s: string }];
    const promoBack = (await tx.execute(sql`select coalesce(sum(e.amount_minor), 0)::text as s from ledger_entries e
      join ledger_transactions t on t.id = e.transaction_id join ledger_accounts a on a.id = e.account_id
      where t.kind = 'discount_returned' and t.payment_intent_id = ${intent.id} and a.purpose = 'marketing_expense' and e.side = 'credit'`)) as unknown as [{ s: string }];
    const split = splitRefund({ amountMinor, cardPaidMinor: intent.amountMinor, cardRefundedMinor: BigInt(r?.s ?? '0'),
      creditUsedMinor: intent.creditMinor, creditReturnedMinor: BigInt(back[0].s) });
    cardMinor = split.cardMinor;
    if (split.creditMinor + split.promoMinor > 0n) {
      await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'discount_returned', idempotencyKey: `discount_returned:${id}`,
        errandId: intent.errandId, paymentIntentId: intent.id, memo: { reason },
        legs: discountReturned({ customerId: intent.customerId, creditMinor: split.creditMinor, promoMinor: split.promoMinor }) });
    }
    // The whole promo discount came back: the customer may use the code again.
    if (intent.promoMinor > 0n && BigInt(promoBack[0].s) + split.promoMinor >= intent.promoMinor) {
      await tx.update(promoRedemptions).set({ releasedAt: new Date() }).where(and(eq(promoRedemptions.paymentIntentId, intent.id), isNull(promoRedemptions.releasedAt)));
    }
  }
  if (cardMinor <= 0n) return null;
  await tx.insert(refunds).values({ id, marketId: intent.marketId, errandId: intent.errandId, paymentIntentId: intent.id, amountMinor: cardMinor, currency: intent.currency,
    reasonCode: reason, provider: intent.provider });
  return id;
}

/**
 * At payment success, post the promo and credit parts of a discounted payment so escrow holds the full
 * price. False (nothing posted) when the credit was spent meanwhile or the code was already used on
 * another errand: the card payment is then refunded and the customer pays again.
 */
async function applyDiscounts(tx: Tx, intent: IntentRow, now: Date) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'credit:' + intent.customerId}))`);
  if (intent.creditMinor > 0n) {
    const free = await creditAvailable(tx, { marketId: intent.marketId, currency: intent.currency, customerId: intent.customerId, exceptErrandId: intent.errandId });
    if (free < intent.creditMinor) return false;
  }
  if (intent.promoCodeId) {
    const inserted = await tx.insert(promoRedemptions).values({ id: uuidv7(), promoId: intent.promoCodeId, customerId: intent.customerId, errandId: intent.errandId,
      paymentIntentId: intent.id, amountMinor: intent.promoMinor, createdAt: now }).onConflictDoNothing().returning({ id: promoRedemptions.id });
    if (!inserted.length) return false;
  }
  await post(tx, { marketId: intent.marketId, currency: intent.currency, kind: 'discount_applied', idempotencyKey: `discount_applied:${intent.id}`,
    errandId: intent.errandId, paymentIntentId: intent.id,
    legs: discountApplied({ errandId: intent.errandId, customerId: intent.customerId, promoMinor: intent.promoMinor, creditMinor: intent.creditMinor }) });
  return true;
}

const ids = (...xs: (string | null)[]) => xs.filter((x): x is string => !!x);

// ── Refund execution ─────────────────────────────────────────────────────────
/**
 * Send a requested refund to the provider (outside any transaction), then record the outcome.
 * Safe to call repeatedly: only `requested` refunds are sent, and the row is claimed first.
 */
export async function executeRefund(db: Db, refundId: string, provider: PaymentProvider, ctx: ProviderContext, now = new Date()) {
  const claimed = await asSystem(db, 'payments.refund claim', async (tx) => {
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for('update');
    if (!r || r.status !== 'requested') return null;
    const [i] = await tx.select().from(paymentIntents).where(eq(paymentIntents.id, r.paymentIntentId));
    await tx.update(refunds).set({ status: 'pending', updatedAt: now }).where(eq(refunds.id, r.id));
    return { r, paymentRef: i!.providerRef ?? i!.id };
  });
  if (!claimed) return null;
  const { r } = claimed;
  if (isAccountProvider(r.provider)) {
    // Charged to a business's account (22): nothing to send back; the refund is a credit on its next invoice.
    await asSystem(db, 'payments.refund on account', (tx) => settleRefund(tx, r.id, now));
    return 'succeeded' as const;
  }
  if (!provider.capabilities.refundsViaApi) {
    await asSystem(db, 'payments.refund manual', (tx) => tx.update(refunds).set({ status: 'manual_required', updatedAt: now }).where(eq(refunds.id, r.id)));
    return 'manual_required' as const;
  }
  try {
    const out = await provider.refund(ctx, { paymentRef: claimed.paymentRef, refundId: r.id, amount: { amountMinor: r.amountMinor, currency: r.currency }, reason: r.reasonCode });
    return asSystem(db, 'payments.refund result', async (tx) => {
      await tx.update(refunds).set({ providerRef: out.providerRef, status: out.status === 'manual_required' ? 'manual_required' : 'pending', updatedAt: now }).where(eq(refunds.id, r.id));
      if (out.status === 'succeeded') await settleRefund(tx, r.id, now);
      return out.status;
    });
  } catch (err) {
    // Back to `requested` so the sweeper retries; keep the reason for admins.
    await asSystem(db, 'payments.refund error', (tx) => tx.update(refunds).set({ status: 'requested', failureReason: String(err).slice(0, 300), updatedAt: now }).where(eq(refunds.id, r.id)));
    return 'error' as const;
  }
}

/** Provider says a refund finished. Matches by our refund id, the provider's refund ref, or the payment + amount. */
async function applyRefundOutcome(tx: Tx, ev: Extract<PaymentEvent, { type: 'refund.succeeded' | 'refund.failed' }>, now: Date) {
  let [r] = ev.refundId ? await tx.select().from(refunds).where(eq(refunds.id, ev.refundId)).for('update') : [];
  if (!r && ev.providerRef) [r] = await tx.select().from(refunds).where(eq(refunds.providerRef, ev.providerRef)).for('update');
  if (!r && ev.paymentRef) {
    [r] = await tx.select({ refunds }).from(refunds).innerJoin(paymentIntents, eq(paymentIntents.id, refunds.paymentIntentId))
      .where(and(eq(paymentIntents.providerRef, ev.paymentRef), eq(refunds.amountMinor, ev.amount.amountMinor), eq(refunds.status, 'pending')))
      .orderBy(asc(refunds.createdAt)).limit(1).for('update').then((rows) => rows.map((x) => x.refunds));
  }
  if (!r) throw new PaymentError('unknown_refund', { providerRef: ev.providerRef });
  if (ev.type === 'refund.succeeded') await settleRefund(tx, r.id, now);
  else if (r.status !== 'succeeded') await tx.update(refunds).set({ status: 'failed', failureReason: ev.reason ?? 'failed', updatedAt: now }).where(eq(refunds.id, r.id));
}

async function settleRefund(tx: Tx, refundId: string, now: Date) {
  const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for('update');
  if (!r || r.status === 'succeeded') return;
  await tx.update(refunds).set({ status: 'succeeded', settledAt: now, updatedAt: now }).where(eq(refunds.id, r.id));
  await post(tx, { marketId: r.marketId, currency: r.currency, kind: 'refund_settled', idempotencyKey: `refund_settled:${r.id}`, errandId: r.errandId,
    refundId: r.id, legs: refundSettled({ provider: r.provider, amountMinor: r.amountMinor }) });
  // A cancelled (or expired) errand becomes `refunded` once nothing is left to give back.
  const [e] = await tx.select().from(errands).where(eq(errands.id, r.errandId)).for('update');
  if (e?.status === 'cancelled' || e?.status === 'expired') {
    const open = await tx.select({ id: refunds.id }).from(refunds).where(and(eq(refunds.errandId, e.id), inArray(refunds.status, ['requested', 'pending', 'manual_required', 'failed'])));
    if (!open.length) {
      await tx.update(errands).set({ status: 'refunded', version: e.version + 1 }).where(eq(errands.id, e.id));
      await recordEvent(tx, e.id, e.status, 'refunded', 'refund_settled', 'provider', null, { refundId: r.id });
    }
  }
}

/** A `pending` refund this old with no word from the provider can be confirmed by hand (after checking its dashboard). */
export const REFUND_STUCK_MS = 24 * 3600_000;

/**
 * Finance confirms a refund they completed (or checked) outside the app: a back-office refund
 * (`manual_required`), one the provider reported failed and was then paid by bank transfer (`failed`), or
 * one stuck `pending` for 24 hours that the provider's dashboard shows as done. The reference is required
 * and kept on the refund (the customer sees it); who did it goes to the audit log.
 */
export async function markManualRefundDone(db: Db, input: { adminId: string; adminScope: 'all' | string[]; refundId: string; reference: string; note?: string | null }, now = new Date()) {
  const reference = input.reference.trim();
  if (reference.length < 3 || reference.length > 100) throw new PaymentError('reference_required');
  const note = input.note?.trim().slice(0, 500) || null;
  return asSystem(db, 'payments.manualRefund (admin, scope checked)', async (tx) => {
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, input.refundId)).for('update');
    if (!r) throw new PaymentError('not_found');
    if (input.adminScope !== 'all' && !input.adminScope.includes(r.marketId)) throw new PaymentError('out_of_scope');
    const stuckPending = r.status === 'pending' && now.getTime() - r.updatedAt.getTime() >= REFUND_STUCK_MS;
    if (r.status !== 'manual_required' && r.status !== 'failed' && !stuckPending) throw new PaymentError('wrong_status');
    await settleRefund(tx, r.id, now);
    await tx.update(refunds).set({ manualReference: reference }).where(eq(refunds.id, r.id));
    await tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
      values (${input.adminId}, ${r.marketId}, 'refund.marked_done', 'refund', ${r.id},
        ${JSON.stringify({ from: r.status, reference, note })}::jsonb)`);
  });
}

/**
 * Finance sends a refund to the provider again: one the provider reported `failed`, or one still
 * `requested` (its last attempt errored, or it was never sent). It goes back to `requested`; the caller
 * then sends it straight away (the sweeper would retry it too). Never for `pending` (the provider may still pay it: sending
 * again could refund twice) or `manual_required` (the provider can't refund through its API).
 */
export async function reopenRefund(db: Db, input: { adminId: string; adminScope: 'all' | string[]; refundId: string }, now = new Date()) {
  return asSystem(db, 'payments.reopenRefund (admin, scope checked)', async (tx) => {
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, input.refundId)).for('update');
    if (!r) throw new PaymentError('not_found');
    if (input.adminScope !== 'all' && !input.adminScope.includes(r.marketId)) throw new PaymentError('out_of_scope');
    if (r.status !== 'failed' && r.status !== 'requested') throw new PaymentError('wrong_status');
    await tx.update(refunds).set({ status: 'requested', failureReason: null, updatedAt: now }).where(eq(refunds.id, r.id));
    await tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
      values (${input.adminId}, ${r.marketId}, 'refund.retried', 'refund', ${r.id}, ${JSON.stringify({ from: r.status, lastFailure: r.failureReason })}::jsonb)`);
  });
}

export type RefundAttention = 'manual' | 'failed' | 'erroring' | 'stuck';

/**
 * Refunds finance needs to look at, oldest first: back-office refunds to do (`manual`), refunds the
 * provider refused (`failed`), ones whose sending keeps erroring (`erroring`), and ones sent but not
 * confirmed after 24 hours (`stuck`). Includes what's needed to find the payment at the provider.
 */
export async function refundsNeedingAttention(db: Db, scope: 'all' | string[], now = new Date()) {
  if (scope !== 'all' && scope.length === 0) return [];
  const stuckBefore = new Date(now.getTime() - REFUND_STUCK_MS);
  const rows = await asSystem(db, 'payments.refundsNeedingAttention (admin, scope filtered)', (tx) => tx.execute(sql`
    select r.id, r.market_id, r.errand_id, e.title as errand_title, u.display_name as customer_name, r.amount_minor::text as amount_minor,
      r.currency, r.reason_code, r.provider, r.provider_ref, i.provider_ref as payment_ref, r.status, r.failure_reason, r.created_at, r.updated_at
    from refunds r
      join errands e on e.id = r.errand_id
      join payment_intents i on i.id = r.payment_intent_id
      left join users u on u.id = e.customer_id
    where (r.status in ('manual_required', 'failed')
        or (r.status = 'requested' and r.failure_reason is not null)
        or (r.status in ('requested', 'pending') and r.updated_at < ${stuckBefore.toISOString()}::timestamptz))
      ${scope === 'all' ? sql`` : sql`and r.market_id in (${sql.join(scope.map((id) => sql`${id}::uuid`), sql`, `)})`}
    order by r.created_at asc
    limit 200`)) as unknown as {
      id: string; market_id: string; errand_id: string; errand_title: string; customer_name: string | null; amount_minor: string; currency: string;
      reason_code: string; provider: string; provider_ref: string | null; payment_ref: string | null; status: 'requested' | 'pending' | 'failed' | 'manual_required';
      failure_reason: string | null; created_at: Date | string; updated_at: Date | string;
    }[];
  return rows.map((r) => {
    const updatedAt = new Date(r.updated_at);
    const attention: RefundAttention = r.status === 'manual_required' ? 'manual' : r.status === 'failed' ? 'failed'
      : r.status === 'requested' && r.failure_reason ? 'erroring' : 'stuck';
    return {
      id: r.id, marketId: r.market_id, errandId: r.errand_id, errandTitle: r.errand_title, customerName: r.customer_name,
      amountMinor: BigInt(r.amount_minor), currency: r.currency, reasonCode: r.reason_code, provider: r.provider, providerRef: r.provider_ref,
      paymentRef: r.payment_ref, status: r.status, failureReason: r.failure_reason, createdAt: new Date(r.created_at), updatedAt, attention,
      canRetry: r.status === 'failed' || r.status === 'requested',
      canMarkDone: r.status === 'manual_required' || r.status === 'failed' || (r.status === 'pending' && now.getTime() - updatedAt.getTime() >= REFUND_STUCK_MS),
    };
  });
}
export type RefundNeedingAttention = Awaited<ReturnType<typeof refundsNeedingAttention>>[number];

/** Refunds waiting to be sent (sweeper retries). */
export async function refundsToSend(db: Db, limit = 50) {
  return db.select({ id: refunds.id, marketId: refunds.marketId }).from(refunds).where(eq(refunds.status, 'requested')).orderBy(asc(refunds.createdAt)).limit(limit);
}

// ── Reads ────────────────────────────────────────────────────────────────────
/** What the customer paid and got back on one errand (RLS: the payer and admins). */
export async function paymentsForErrand(db: Db, claims: JwtClaims, errandId: string) {
  return asUser(db, claims, async (tx) => ({
    intents: await tx.select().from(paymentIntents).where(eq(paymentIntents.errandId, errandId)).orderBy(desc(paymentIntents.createdAt)),
    refunds: await tx.select().from(refunds).where(eq(refunds.errandId, errandId)).orderBy(asc(refunds.createdAt)),
  }));
}

/** Server-side status re-check after the customer returns from checkout (never trusts the redirect). */
export async function intentForRecheck(db: Db, intentId: string) {
  const [i] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, intentId));
  return i ?? null;
}

export async function applyVerifiedPayment(db: Db, ev: { intentId: string; providerRef: string; amount: Money; fee?: Money }) {
  return asSystem(db, 'payments.applyVerified (status query)', (tx) => applyPaymentSucceeded(tx, ev));
}
