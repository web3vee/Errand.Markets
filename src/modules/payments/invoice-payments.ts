/**
 * Paying a business invoice online (docs/architecture/22). A business admin pays an open invoice by card
 * or bank link through the market's payment provider, instead of a bank transfer that finance marks by
 * hand. It runs on the same rails as an errand payment: our payment id is the provider's reference, money
 * moves only on a verified webhook or a server-side status query, and every posting has an idempotency key.
 *
 * Ledger:
 * - Paid:      `invoice_paid` provider clearing (real provider) → provider clearing `invoice:<business>`.
 *              Same idempotency key as a transfer marked by finance, so an invoice is only ever settled once.
 * - Not owed:  money for an invoice that's already paid, or the wrong amount, is held in refunds payable
 *              (`invoice_payment_held`) and the payment becomes `refund_due`.
 * - Refunded:  `invoice_payment_refunded` refunds payable → provider clearing, once the provider says the
 *              refund went through (or finance refunded it by hand, with a reference).
 *
 * Refunds go to the provider's refund API by themselves (outside any transaction, like an errand's refund):
 * refund_due → refund_pending (sent) → refunded. A send that errors goes back to refund_due and the
 * sweeper tries again. One the provider refuses, or can't do by API, is refund_failed: finance sends it
 * again or refunds it by hand.
 * The provider's fee is an expense, as for any card payment (Q12).
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { businessAccounts, businessInvoicePayments, businessInvoices, businessMembers } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import type { Money, PaymentEvent, PaymentProvider, ProviderContext } from '@/providers/types';
import { accountProvider } from '../business/domain/billing';
import { providerFee } from './domain/postings';
import { post } from './ledger';

export class InvoicePaymentError extends Error {
  constructor(public readonly code: 'not_found' | 'already_paid' | 'not_allowed' | 'wrong_status' | 'reference_required' | 'currency_mismatch') { super(code); }
}

type Payment = typeof businessInvoicePayments.$inferSelect;
type Scope = 'all' | string[];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE = ['created', 'pending'] as const;
/** Money that wasn't owed, on its way back. */
export const REFUNDING = ['refund_due', 'refund_pending', 'refund_failed'] as const;
/** A refund the provider hasn't confirmed after this long can be confirmed by hand (as for errand refunds). */
export const INVOICE_REFUND_STUCK_MS = 24 * 3600_000;

// ── Starting ─────────────────────────────────────────────────────────────────
/**
 * A business admin starts paying an open invoice. Reuses an unfinished attempt with the same provider
 * (same checkout page); otherwise drops it and creates a new one for the whole invoice. The caller then
 * asks the provider for a checkout.
 */
export async function beginInvoicePayment(db: Db, input: { payerId: string; invoiceId: string; provider: string }) {
  if (!UUID.test(input.invoiceId)) throw new InvoicePaymentError('not_found');
  return asSystem(db, 'payments.beginInvoicePayment (admin checked)', async (tx) => {
    const [i] = await tx.select().from(businessInvoices).where(eq(businessInvoices.id, input.invoiceId)).for('update');
    if (!i) throw new InvoicePaymentError('not_found');
    const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers)
      .where(and(eq(businessMembers.businessId, i.businessId), eq(businessMembers.userId, input.payerId)));
    if (!m) throw new InvoicePaymentError('not_found');
    if (m.role !== 'admin') throw new InvoicePaymentError('not_allowed');
    if (i.status !== 'open') throw new InvoicePaymentError('already_paid');
    const live = await tx.select().from(businessInvoicePayments)
      .where(and(eq(businessInvoicePayments.invoiceId, i.id), inArray(businessInvoicePayments.status, [...LIVE, 'succeeded'])));
    const current = live[0];
    if (current?.status === 'succeeded') throw new InvoicePaymentError('already_paid');
    if (current && current.provider === input.provider && current.checkoutUrl && current.payerId === input.payerId) return { payment: current, reuse: true };
    if (current) await tx.update(businessInvoicePayments).set({ status: 'expired', failureReason: 'superseded', updatedAt: new Date() }).where(eq(businessInvoicePayments.id, current.id));
    const [payment] = await tx.insert(businessInvoicePayments).values({
      id: uuidv7(), invoiceId: i.id, businessId: i.businessId, marketId: i.marketId, payerId: input.payerId, provider: input.provider,
      amountMinor: i.amountMinor, currency: i.currency,
    }).returning();
    return { payment: payment!, reuse: false };
  });
}

export async function attachInvoiceCheckout(db: Db, paymentId: string, r: { providerRef: string; checkoutUrl: string }) {
  await asSystem(db, 'payments.attachInvoiceCheckout', (tx) => tx.update(businessInvoicePayments)
    .set({ providerRef: r.providerRef, checkoutUrl: r.checkoutUrl, status: 'pending', updatedAt: new Date() })
    .where(and(eq(businessInvoicePayments.id, paymentId), eq(businessInvoicePayments.status, 'created'))));
}

export async function abandonInvoicePayment(db: Db, paymentId: string, reason: string) {
  await asSystem(db, 'payments.abandonInvoicePayment', (tx) => tx.update(businessInvoicePayments)
    .set({ status: 'failed', failureReason: reason.slice(0, 200), updatedAt: new Date() })
    .where(and(eq(businessInvoicePayments.id, paymentId), inArray(businessInvoicePayments.status, [...LIVE]))));
}

// ── Applying provider truth ──────────────────────────────────────────────────
export type InvoicePaid = { invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint; payerId: string };
export type InvoiceRefunded = { paymentId: string; invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint; payerId: string };
export type InvoicePaymentResult = { paid: InvoicePaid | null; refundDue: { paymentId: string; marketId: string; reason: string } | null; refunded?: InvoiceRefunded | null };

/** Is this provider reference one of ours for an invoice? (Errand payments live in payment_intents.) */
export async function invoicePaymentById(db: Db | Tx, id: string): Promise<Payment | null> {
  if (!UUID.test(id)) return null;
  const [p] = await db.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, id));
  return p ?? null;
}

/**
 * A verified payment for an invoice arrived. If the invoice is still open and the amount is right, it's
 * paid. Otherwise (paid meanwhile by transfer or another payment, or a different amount) the money is held
 * for a refund rather than kept. Replays are no-ops.
 */
export async function applyInvoicePaymentSucceeded(tx: Tx, ev: { paymentId: string; providerRef: string; amount: Money; fee?: Money }, now = new Date()): Promise<InvoicePaymentResult> {
  const none: InvoicePaymentResult = { paid: null, refundDue: null };
  const [p] = await tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, ev.paymentId)).for('update');
  if (!p) throw new InvoicePaymentError('not_found');
  if (p.status === 'succeeded' || p.status === 'refunded' || (REFUNDING as readonly string[]).includes(p.status)) return none; // replay
  if (ev.amount.currency !== p.currency) throw new InvoicePaymentError('currency_mismatch'); // no FX: can't even post it
  const [i] = await tx.select().from(businessInvoices).where(eq(businessInvoices.id, p.invoiceId)).for('update');
  const received = ev.amount.amountMinor;
  const base = { marketId: p.marketId, currency: p.currency, memo: { invoicePaymentId: p.id, invoiceId: p.invoiceId } };
  if (ev.fee && ev.fee.amountMinor > 0n) {
    await post(tx, { ...base, kind: 'provider_fee', idempotencyKey: `provider_fee:${p.id}`, legs: providerFee({ provider: p.provider, amountMinor: ev.fee.amountMinor }) });
  }
  const fee = ev.fee?.amountMinor ?? null;
  if (i && i.status === 'open' && received === i.amountMinor) {
    // A late payment on a dropped attempt still counts: any other unfinished attempt is dropped first.
    await tx.update(businessInvoicePayments).set({ status: 'expired', failureReason: 'paid_by_other_attempt', updatedAt: now })
      .where(and(eq(businessInvoicePayments.invoiceId, i.id), inArray(businessInvoicePayments.status, [...LIVE]), sql`${businessInvoicePayments.id} <> ${p.id}`));
    // Payment first: the invoice's trigger checks that a succeeded payment of it exists.
    await tx.update(businessInvoicePayments).set({ status: 'succeeded', providerRef: ev.providerRef, succeededAt: now, providerFeeMinor: fee, failureReason: null, updatedAt: now })
      .where(eq(businessInvoicePayments.id, p.id));
    await tx.update(businessInvoices).set({ status: 'paid', paidAt: now, paidVia: 'online', paymentId: p.id, paidReference: ev.providerRef.slice(0, 100) })
      .where(eq(businessInvoices.id, i.id));
    await post(tx, { ...base, kind: 'invoice_paid', idempotencyKey: `invoice_paid:${i.id}`, legs: [
      { purpose: 'provider_clearing', owner: { type: 'provider', key: p.provider }, side: 'debit', amountMinor: received },
      { purpose: 'provider_clearing', owner: { type: 'provider', key: accountProvider(i.businessId) }, side: 'credit', amountMinor: received },
    ] });
    return { paid: { invoiceId: i.id, businessId: i.businessId, marketId: i.marketId, number: i.number, amountMinor: received, payerId: p.payerId }, refundDue: null };
  }
  const reason = !i || i.status !== 'open' ? 'already_paid' : 'amount_mismatch';
  await tx.update(businessInvoicePayments).set({ status: 'refund_due', providerRef: ev.providerRef, succeededAt: now, receivedMinor: received, providerFeeMinor: fee, failureReason: reason, updatedAt: now })
    .where(eq(businessInvoicePayments.id, p.id));
  await post(tx, { ...base, kind: 'invoice_payment_held', idempotencyKey: `invoice_payment_held:${p.id}`, memo: { ...base.memo, reason }, legs: [
    { purpose: 'provider_clearing', owner: { type: 'provider', key: p.provider }, side: 'debit', amountMinor: received },
    { purpose: 'refunds_payable', owner: { type: 'platform' }, side: 'credit', amountMinor: received },
  ] });
  return { paid: null, refundDue: { paymentId: p.id, marketId: p.marketId, reason } };
}

export async function applyInvoicePaymentFailed(tx: Tx, ev: { paymentId: string; reason?: string }) {
  await tx.update(businessInvoicePayments).set({ status: 'failed', failureReason: (ev.reason ?? 'failed').slice(0, 200), updatedAt: new Date() })
    .where(and(eq(businessInvoicePayments.id, ev.paymentId), inArray(businessInvoicePayments.status, [...LIVE])));
}

export async function applyVerifiedInvoicePayment(db: Db, ev: { paymentId: string; providerRef: string; amount: Money; fee?: Money }) {
  return asSystem(db, 'payments.applyVerifiedInvoicePayment (status query)', (tx) => applyInvoicePaymentSucceeded(tx, ev));
}

/** Finance marked the invoice paid by transfer: unfinished online attempts are dropped (one that's paid anyway is held for a refund). */
export async function expireInvoiceCheckouts(tx: Tx, invoiceId: string, reason: string) {
  await tx.update(businessInvoicePayments).set({ status: 'expired', failureReason: reason, updatedAt: new Date() })
    .where(and(eq(businessInvoicePayments.invoiceId, invoiceId), inArray(businessInvoicePayments.status, [...LIVE])));
}

// ── Money not owed: refunds ──────────────────────────────────────────────────
type SettledBy = { via: 'provider'; providerRef: string | null } | { via: 'manual'; adminId: string; reference: string };

/** The refund went through: the held money leaves refunds payable. Returns what to tell the payer. */
async function settleInvoiceRefund(tx: Tx, p: Payment, by: SettledBy, now: Date): Promise<InvoiceRefunded> {
  await tx.update(businessInvoicePayments).set({
    status: 'refunded', refundedVia: by.via, refundedAt: now, updatedAt: now,
    ...(by.via === 'manual' ? { refundReference: by.reference, refundedBy: by.adminId } : { refundProviderRef: by.providerRef ?? p.refundProviderRef, refundFailureReason: null }),
  }).where(eq(businessInvoicePayments.id, p.id));
  const reference = by.via === 'manual' ? by.reference : by.providerRef ?? p.refundProviderRef;
  await post(tx, { marketId: p.marketId, currency: p.currency, kind: 'invoice_payment_refunded', idempotencyKey: `invoice_payment_refunded:${p.id}`,
    createdBy: by.via === 'manual' ? by.adminId : null, memo: { invoicePaymentId: p.id, via: by.via, reference }, legs: [
      { purpose: 'refunds_payable', owner: { type: 'platform' }, side: 'debit', amountMinor: p.receivedMinor! },
      { purpose: 'provider_clearing', owner: { type: 'provider', key: p.provider }, side: 'credit', amountMinor: p.receivedMinor! },
    ] });
  const [i] = await tx.select({ number: businessInvoices.number }).from(businessInvoices).where(eq(businessInvoices.id, p.invoiceId));
  return { paymentId: p.id, invoiceId: p.invoiceId, businessId: p.businessId, marketId: p.marketId, number: i?.number ?? '', amountMinor: p.receivedMinor!, payerId: p.payerId };
}

export type InvoiceRefundOutcome = { status: 'refunded' | 'pending' | 'failed' | 'retry' | 'skipped'; refunded: InvoiceRefunded | null; reason?: string };

/**
 * Send a `refund_due` payment's money back through the provider (outside any transaction), then record what
 * it said. Safe to call repeatedly: the row is claimed first, and only `refund_due` is sent. The refund goes
 * to the provider that took the payment; if the market has since moved to another one, finance does it.
 */
export async function executeInvoiceRefund(db: Db, paymentId: string, provider: PaymentProvider, ctx: ProviderContext, now = new Date()): Promise<InvoiceRefundOutcome> {
  const fail = (reason: string) => asSystem(db, 'payments.invoiceRefund failed', async (tx) => {
    await tx.update(businessInvoicePayments).set({ status: 'refund_failed', refundFailureReason: reason.slice(0, 300), updatedAt: now })
      .where(and(eq(businessInvoicePayments.id, paymentId), eq(businessInvoicePayments.status, 'refund_pending')));
    return { status: 'failed' as const, refunded: null, reason };
  });
  const p = await asSystem(db, 'payments.invoiceRefund claim', async (tx) => {
    const [row] = await tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, paymentId)).for('update');
    if (!row || row.status !== 'refund_due') return null;
    await tx.update(businessInvoicePayments).set({ status: 'refund_pending', refundSentAt: now, updatedAt: now }).where(eq(businessInvoicePayments.id, row.id));
    return row;
  });
  if (!p) return { status: 'skipped', refunded: null };
  if (provider.key !== p.provider) return fail('provider_changed');
  if (!provider.capabilities.refundsViaApi) return fail('manual_required');
  try {
    const out = await provider.refund(ctx, { paymentRef: p.providerRef ?? p.id, refundId: p.id, amount: { amountMinor: p.receivedMinor!, currency: p.currency },
      reason: `invoice_${p.failureReason ?? 'not_owed'}` });
    if (out.status === 'manual_required') return fail('manual_required');
    return asSystem(db, 'payments.invoiceRefund result', async (tx) => {
      const [row] = await tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, p.id)).for('update');
      // The provider's webhook may have answered first.
      if (!row || row.status !== 'refund_pending') return { status: 'skipped' as const, refunded: null };
      if (out.status === 'succeeded') return { status: 'refunded' as const, refunded: await settleInvoiceRefund(tx, row, { via: 'provider', providerRef: out.providerRef }, now) };
      await tx.update(businessInvoicePayments).set({ refundProviderRef: out.providerRef, refundFailureReason: null, updatedAt: now }).where(eq(businessInvoicePayments.id, row.id));
      return { status: 'pending' as const, refunded: null };
    });
  } catch (err) {
    // Back to refund_due so the sweeper tries again; keep the reason for finance.
    await asSystem(db, 'payments.invoiceRefund error', (tx) => tx.update(businessInvoicePayments)
      .set({ status: 'refund_due', refundFailureReason: String(err).slice(0, 300), updatedAt: now })
      .where(and(eq(businessInvoicePayments.id, p.id), eq(businessInvoicePayments.status, 'refund_pending'))));
    return { status: 'retry', refunded: null, reason: String(err) };
  }
}

/**
 * The provider says a refund finished. Is it one of an invoice payment's? Matched by the provider's refund
 * id, our payment id, or the payment's reference while a refund of it is out. `matched: false` lets the
 * caller look among errand refunds.
 */
export async function applyInvoiceRefundOutcome(tx: Tx, ev: Extract<PaymentEvent, { type: 'refund.succeeded' | 'refund.failed' }>, now = new Date()) {
  const statuses = ['refund_pending', 'refund_failed', 'refund_due', 'refunded'];
  let [p] = ev.providerRef ? await tx.select().from(businessInvoicePayments)
    .where(and(eq(businessInvoicePayments.refundProviderRef, ev.providerRef), ev.paymentRef ? eq(businessInvoicePayments.providerRef, ev.paymentRef) : undefined)).limit(1).for('update') : [];
  if (!p && ev.refundId && UUID.test(ev.refundId)) [p] = await tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, ev.refundId)).for('update');
  if (!p && ev.paymentRef) {
    [p] = await tx.select().from(businessInvoicePayments)
      .where(and(eq(businessInvoicePayments.providerRef, ev.paymentRef), inArray(businessInvoicePayments.status, statuses))).limit(1).for('update');
  }
  if (!p || !statuses.includes(p.status)) return { matched: false as const, refunded: null };
  if (ev.type === 'refund.succeeded') {
    // A refund sent earlier that went through after all still counts (once).
    if (p.status === 'refund_pending' || p.status === 'refund_failed') return { matched: true as const, refunded: await settleInvoiceRefund(tx, p, { via: 'provider', providerRef: ev.providerRef || null }, now) };
    return { matched: true as const, refunded: null };
  }
  if (p.status === 'refund_pending') {
    await tx.update(businessInvoicePayments).set({ status: 'refund_failed', refundFailureReason: (ev.reason ?? 'failed').slice(0, 300), updatedAt: now })
      .where(eq(businessInvoicePayments.id, p.id));
  }
  return { matched: true as const, refunded: null };
}

const audit = (tx: Tx, adminId: string, p: Payment, action: string, data: Record<string, unknown>) => tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
  values (${adminId}, ${p.marketId}, ${action}, 'business_account', ${p.businessId}, ${JSON.stringify({ paymentId: p.id, invoiceId: p.invoiceId, ...data })}::jsonb)`);

async function lockForFinance(tx: Tx, scope: Scope, paymentId: string) {
  if (!UUID.test(paymentId)) throw new InvoicePaymentError('not_found');
  const [p] = await tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.id, paymentId)).for('update');
  if (!p || (scope !== 'all' && !scope.includes(p.marketId))) throw new InvoicePaymentError('not_found');
  return p;
}

/**
 * Finance refunded a payment that wasn't owed outside the app (the provider's dashboard or a bank transfer):
 * one waiting to be sent, one the provider refused or can't do by API, or one sent 24 hours ago with no
 * answer that the dashboard shows as done. Needs the reference; audited.
 */
export async function markInvoicePaymentRefunded(db: Db, input: { adminId: string; scope: Scope; paymentId: string; reference: string }, now = new Date()) {
  const reference = input.reference.trim();
  if (reference.length < 3 || reference.length > 100) throw new InvoicePaymentError('reference_required');
  return asSystem(db, 'payments.invoicePaymentRefunded (finance, scope checked)', async (tx) => {
    const p = await lockForFinance(tx, input.scope, input.paymentId);
    const stuck = p.status === 'refund_pending' && now.getTime() - (p.refundSentAt?.getTime() ?? now.getTime()) >= INVOICE_REFUND_STUCK_MS;
    if (p.status !== 'refund_due' && p.status !== 'refund_failed' && !stuck) throw new InvoicePaymentError('wrong_status');
    const refunded = await settleInvoiceRefund(tx, p, { via: 'manual', adminId: input.adminId, reference }, now);
    await audit(tx, input.adminId, p, 'business.invoice_payment_refunded', { reference, from: p.status, amountMinor: p.receivedMinor!.toString() });
    return refunded;
  });
}

/** Finance sends a refund the provider refused back to it. The caller then sends it (the sweeper would too). */
export async function reopenInvoiceRefund(db: Db, input: { adminId: string; scope: Scope; paymentId: string }, now = new Date()) {
  await asSystem(db, 'payments.reopenInvoiceRefund (finance, scope checked)', async (tx) => {
    const p = await lockForFinance(tx, input.scope, input.paymentId);
    if (p.status !== 'refund_failed' || p.refundFailureReason === 'manual_required' || p.refundFailureReason === 'provider_changed') throw new InvoicePaymentError('wrong_status');
    await tx.update(businessInvoicePayments).set({ status: 'refund_due', updatedAt: now }).where(eq(businessInvoicePayments.id, p.id));
    await audit(tx, input.adminId, p, 'business.invoice_refund_retried', { lastError: p.refundFailureReason });
  });
}

/** Sweeper: refunds still to send (new, or the last send errored), oldest first. */
export async function invoiceRefundsToSend(db: Db, limit = 100) {
  return asSystem(db, 'payments.invoiceRefundsToSend', (tx) => tx.select({ id: businessInvoicePayments.id, marketId: businessInvoicePayments.marketId })
    .from(businessInvoicePayments).where(eq(businessInvoicePayments.status, 'refund_due')).orderBy(businessInvoicePayments.updatedAt).limit(limit));
}

// ── Reads ────────────────────────────────────────────────────────────────────
/** Online payments of one invoice, newest first (RLS: the business's admins and finance staff). */
export async function paymentsForInvoice(db: Db, claims: JwtClaims, invoiceId: string) {
  if (!UUID.test(invoiceId)) return [];
  return asUser(db, claims, (tx) => tx.select().from(businessInvoicePayments).where(eq(businessInvoicePayments.invoiceId, invoiceId)).orderBy(desc(businessInvoicePayments.createdAt)));
}

/**
 * Finance: money paid online that wasn't owed and isn't back yet, in their markets, oldest first, with what
 * finance can do about each: send it again (the provider refused it), or confirm a refund made by hand.
 */
export async function invoicePaymentsToRefund(db: Db, scope: Scope, now = new Date()) {
  if (scope !== 'all' && scope.length === 0) return [];
  const rows = await asSystem(db, 'payments.invoicePaymentsToRefund (scope filtered)', (tx) => tx
    .select({ p: businessInvoicePayments, businessName: businessAccounts.name, number: businessInvoices.number })
    .from(businessInvoicePayments)
    .innerJoin(businessAccounts, eq(businessAccounts.id, businessInvoicePayments.businessId))
    .innerJoin(businessInvoices, eq(businessInvoices.id, businessInvoicePayments.invoiceId))
    .where(and(inArray(businessInvoicePayments.status, [...REFUNDING]), scope === 'all' ? undefined : inArray(businessInvoicePayments.marketId, scope)))
    .orderBy(businessInvoicePayments.succeededAt).limit(200));
  return rows.map((r) => {
    const p = r.p;
    const stuck = p.status === 'refund_pending' && now.getTime() - (p.refundSentAt?.getTime() ?? now.getTime()) >= INVOICE_REFUND_STUCK_MS;
    const handOnly = p.refundFailureReason === 'manual_required' || p.refundFailureReason === 'provider_changed';
    return { ...p, businessName: r.businessName, number: r.number, stuck,
      canRetry: p.status === 'refund_failed' && !handOnly,
      canMarkDone: p.status === 'refund_due' || p.status === 'refund_failed' || stuck };
  });
}
