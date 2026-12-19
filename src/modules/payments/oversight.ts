/**
 * Stage 6 milestone 3: chargebacks and reconciliation (docs/architecture/13-payments).
 */
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { businessInvoicePayments, chargebacks, disputes, errands, errandTips, paymentIntents, payouts, reconciliationIssues, refunds } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import type { Money } from '@/providers/types';
import { recordEvent } from '../errands/service';
import { DISPUTABLE_STATUSES } from '../errands/domain/fulfilment';
import { balanceOf, post, trialBalance } from './ledger';
import type { Leg } from './domain/postings';

export class OversightError extends Error {
  constructor(public readonly code: string) { super(code); }
}
type Scope = 'all' | string[];
const inScope = (scope: Scope, marketId: string) => scope === 'all' || scope.includes(marketId);

// ── Chargebacks ─────────────────────────────────────────────────────────────
/**
 * The customer disputed the card payment with their bank. Record it once. If the errand isn't finished,
 * freeze it (a dispute) so no money goes to the Runner while it's open.
 */
export async function openChargeback(tx: Tx, ev: { chargebackRef: string; paymentRef: string; amount: Money }) {
  const [intent] = await tx.select().from(paymentIntents).where(and(eq(paymentIntents.providerRef, ev.paymentRef), eq(paymentIntents.status, 'succeeded')));
  if (!intent) throw new OversightError('unknown_payment');
  const id = uuidv7();
  const inserted = await tx.insert(chargebacks).values({ id, marketId: intent.marketId, paymentIntentId: intent.id, errandId: intent.errandId, providerRef: ev.chargebackRef,
    amountMinor: ev.amount.amountMinor > 0n ? ev.amount.amountMinor : intent.amountMinor, currency: intent.currency }).onConflictDoNothing().returning({ id: chargebacks.id });
  if (!inserted.length) return null; // already recorded
  const [e] = await tx.select().from(errands).where(eq(errands.id, intent.errandId)).for('update');
  if (e && DISPUTABLE_STATUSES.includes(e.status)) {
    await tx.insert(disputes).values({ id: uuidv7(), marketId: e.marketId, errandId: e.id, raisedBy: e.customerId, raisedRole: 'customer', fromStatus: e.status, reasonCode: 'chargeback', details: null });
    await tx.update(errands).set({ status: 'disputed', autoReleaseAt: null, version: e.version + 1 }).where(eq(errands.id, e.id));
    await recordEvent(tx, e.id, e.status, 'disputed', 'chargeback_opened', 'provider', null, { chargebackId: id });
  } else if (e) {
    await recordEvent(tx, e.id, e.status, e.status, 'chargeback_opened', 'provider', null, { chargebackId: id });
  }
  return { chargebackId: id, errandId: intent.errandId, marketId: intent.marketId };
}

/**
 * Finance admin settles a chargeback (Q12). Won: nothing moves. Lost: the provider has taken the money back:
 * first from what the errand still holds (the errand ends `refunded`), the rest is a platform loss. If the
 * loss is against the Runner, it's recovered from their unpaid earnings (never below zero).
 */
export async function resolveChargeback(db: Db, input: { adminId: string; scope: Scope; chargebackId: string; outcome: 'won' | 'lost'; againstRunner: boolean; note: string | null }, now = new Date()) {
  return asSystem(db, 'oversight.resolveChargeback (finance, scope checked)', async (tx) => {
    const [cb] = await tx.select().from(chargebacks).where(eq(chargebacks.id, input.chargebackId)).for('update');
    if (!cb) throw new OversightError('not_found');
    if (!inScope(input.scope, cb.marketId)) throw new OversightError('out_of_scope');
    if (cb.status !== 'open') throw new OversightError('already_resolved');
    const [intent] = await tx.select().from(paymentIntents).where(eq(paymentIntents.id, cb.paymentIntentId));
    const [e] = await tx.select().from(errands).where(eq(errands.id, cb.errandId)).for('update');
    let recovered = 0n;
    if (input.outcome === 'lost') {
      const held = await balanceOf(tx, { marketId: cb.marketId, currency: cb.currency, purpose: 'customer_escrow', owner: { type: 'errand', id: cb.errandId } });
      const fromEscrow = held < cb.amountMinor ? held : cb.amountMinor;
      const loss = cb.amountMinor - fromEscrow;
      const legs: Leg[] = [
        { purpose: 'provider_clearing', owner: { type: 'provider', key: intent!.provider }, side: 'credit', amountMinor: cb.amountMinor },
        ...(fromEscrow > 0n ? [{ purpose: 'customer_escrow' as const, owner: { type: 'errand' as const, id: cb.errandId }, side: 'debit' as const, amountMinor: fromEscrow }] : []),
        ...(loss > 0n ? [{ purpose: 'chargeback_losses' as const, owner: { type: 'platform' as const }, side: 'debit' as const, amountMinor: loss }] : []),
      ];
      await post(tx, { marketId: cb.marketId, currency: cb.currency, kind: 'chargeback_lost', idempotencyKey: `chargeback_lost:${cb.id}`, errandId: cb.errandId,
        paymentIntentId: cb.paymentIntentId, createdBy: input.adminId, legs: legs.filter((l) => l.amountMinor > 0n) });
      if (input.againstRunner && loss > 0n && e?.runnerId) {
        const available = await balanceOf(tx, { marketId: cb.marketId, currency: cb.currency, purpose: 'runner_payable', owner: { type: 'user', id: e.runnerId } });
        recovered = available < loss ? (available > 0n ? available : 0n) : loss;
        if (recovered > 0n) {
          await post(tx, { marketId: cb.marketId, currency: cb.currency, kind: 'chargeback_recovered', idempotencyKey: `chargeback_recovered:${cb.id}`, errandId: cb.errandId, createdBy: input.adminId,
            legs: [{ purpose: 'runner_payable', owner: { type: 'user', id: e.runnerId }, side: 'debit', amountMinor: recovered }, { purpose: 'chargeback_losses', owner: { type: 'platform' }, side: 'credit', amountMinor: recovered }] });
        }
      }
      // A tip the bank took back no longer counts as given (docs/architecture/20). Whether the Runner repays it is againstRunner.
      if (intent!.purpose === 'tip') await tx.update(errandTips).set({ status: 'refunded' }).where(and(eq(errandTips.paymentIntentId, intent!.id), eq(errandTips.status, 'paid')));
      // The bank gave the customer their money back: a frozen errand ends as refunded.
      if (e?.status === 'disputed') {
        await tx.update(disputes).set({ status: 'resolved', outcome: 'refund_customer', resolvedBy: input.adminId, resolvedAt: now, resolutionNote: 'chargeback lost' })
          .where(and(eq(disputes.errandId, e.id), eq(disputes.status, 'open')));
        await tx.update(errands).set({ status: 'refunded', version: e.version + 1 }).where(eq(errands.id, e.id));
        await recordEvent(tx, e.id, 'disputed', 'refunded', 'chargeback_lost', 'admin', input.adminId, { chargebackId: cb.id });
      }
    }
    await tx.update(chargebacks).set({ status: input.outcome, againstRunner: input.outcome === 'lost' ? input.againstRunner : null, recoveredMinor: recovered,
      resolvedBy: input.adminId, resolvedAt: now, note: input.note?.trim().slice(0, 500) || null }).where(eq(chargebacks.id, cb.id));
    await tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
      values (${input.adminId}, ${cb.marketId}, ${'chargeback.' + input.outcome}, 'chargeback', ${cb.id}, ${JSON.stringify({ againstRunner: input.againstRunner, recovered: recovered.toString() })}::jsonb)`);
    return { recoveredMinor: recovered };
  });
}

export async function listChargebacks(db: Db, scope: Scope) {
  const q = db.select().from(chargebacks);
  return (scope === 'all' ? q : q.where(inArray(chargebacks.marketId, scope.length ? scope : ['00000000-0000-0000-0000-000000000000']))).orderBy(desc(chargebacks.createdAt)).limit(100);
}

// ── Reconciliation ──────────────────────────────────────────────────────────
export type Finding = { kind: string; subjectKey: string; detail: Record<string, unknown> };
const H24 = 24 * 3_600_000;

/** Internal checks on our own books (cheap; safe to run every sweep). */
export async function internalChecks(db: Db, market: { id: string; currency: string }, now = new Date()): Promise<Finding[]> {
  const out: Finding[] = [];
  const tb = await trialBalance(db, market.id, market.currency);
  if (tb !== 0n) out.push({ kind: 'trial_balance', subjectKey: `${market.id}:${market.currency}`, detail: { netMinor: tb.toString() } });
  const leftover = (await db.execute(sql`select b.owner_id, b.balance::text from ledger_balances b join errands e on e.id = b.owner_id
    where b.market_id = ${market.id} and b.purpose = 'customer_escrow' and b.balance <> 0 and e.status in ('confirmed', 'paid_out', 'refunded', 'cancelled')`)) as unknown as { owner_id: string; balance: string }[];
  for (const r of leftover) out.push({ kind: 'escrow_left', subjectKey: r.owner_id, detail: { balanceMinor: r.balance } });
  const [transit] = (await db.execute(sql`select
      coalesce((select sum(balance) from ledger_balances where market_id = ${market.id} and purpose = 'payouts_in_transit'), 0)::text as ledger,
      coalesce((select sum(amount_minor) from payouts where market_id = ${market.id} and status in ('pending', 'in_batch', 'processing')), 0)::text as flight`)) as unknown as [{ ledger: string; flight: string }];
  if (transit.ledger !== transit.flight) out.push({ kind: 'payouts_in_transit', subjectKey: market.id, detail: { ledgerMinor: transit.ledger, inFlightMinor: transit.flight } });
  const stuckRefunds = await db.select({ id: refunds.id, status: refunds.status }).from(refunds)
    .where(and(eq(refunds.marketId, market.id), inArray(refunds.status, ['requested', 'pending', 'failed', 'manual_required']), lt(refunds.createdAt, new Date(now.getTime() - H24))));
  for (const r of stuckRefunds) out.push({ kind: 'refund_stuck', subjectKey: r.id, detail: { status: r.status } });
  const stuckPayouts = await db.select({ id: payouts.id, status: payouts.status }).from(payouts)
    .where(and(eq(payouts.marketId, market.id), eq(payouts.status, 'processing'), lt(payouts.createdAt, new Date(now.getTime() - H24))));
  for (const p of stuckPayouts) out.push({ kind: 'payout_stuck', subjectKey: p.id, detail: {} });
  // An invoice paid twice (or for the wrong amount, 22): refunded through the provider by itself. Finance
  // looks at /admin/business when the provider refused it, or it still isn't back after a day.
  const held = await db.select({ id: businessInvoicePayments.id, status: businessInvoicePayments.status, received: businessInvoicePayments.receivedMinor,
    reason: businessInvoicePayments.failureReason, error: businessInvoicePayments.refundFailureReason }).from(businessInvoicePayments)
    .where(and(eq(businessInvoicePayments.marketId, market.id), or(eq(businessInvoicePayments.status, 'refund_failed'),
      and(inArray(businessInvoicePayments.status, ['refund_due', 'refund_pending']), lt(businessInvoicePayments.succeededAt, new Date(now.getTime() - H24))))));
  for (const h of held) out.push({ kind: 'invoice_payment_refund_due', subjectKey: h.id, detail: { status: h.status, amountMinor: h.received?.toString() ?? null, reason: h.reason, error: h.error } });
  return out;
}

/** Compare a provider's list of successful payments with ours for one day. */
export async function providerChecks(db: Db, market: { id: string }, provider: string, settled: { intentId: string; amount: Money }[], range: { from: Date; to: Date }): Promise<Finding[]> {
  const out: Finding[] = [];
  const ours = await db.select({ id: paymentIntents.id, amount: paymentIntents.amountMinor, status: paymentIntents.status, succeededAt: paymentIntents.succeededAt }).from(paymentIntents)
    .where(and(eq(paymentIntents.marketId, market.id), eq(paymentIntents.provider, provider)));
  // Invoice payments (22) go through the same provider: money that arrived counts as recorded, whatever happened next.
  const invoicePaid = await db.select({ id: businessInvoicePayments.id, amount: sql<string>`coalesce(${businessInvoicePayments.receivedMinor}, ${businessInvoicePayments.amountMinor})::text`,
    status: businessInvoicePayments.status, succeededAt: businessInvoicePayments.succeededAt }).from(businessInvoicePayments)
    .where(and(eq(businessInvoicePayments.marketId, market.id), eq(businessInvoicePayments.provider, provider)));
  for (const p of invoicePaid) {
    ours.push({ id: p.id, amount: BigInt(p.amount), status: (['succeeded', 'refund_due', 'refund_pending', 'refund_failed', 'refunded'].includes(p.status) ? 'succeeded' : 'pending') as typeof ours[number]['status'], succeededAt: p.succeededAt });
  }
  const byId = new Map(ours.map((o) => [o.id, o]));
  const theirs = new Map(settled.map((s) => [s.intentId, s]));
  for (const s of settled) {
    const o = byId.get(s.intentId);
    if (!o || o.status !== 'succeeded') out.push({ kind: 'provider_payment_unrecorded', subjectKey: s.intentId, detail: { amountMinor: s.amount.amountMinor.toString(), ours: o?.status ?? 'missing' } });
    else if (o.amount !== s.amount.amountMinor) out.push({ kind: 'amount_mismatch', subjectKey: s.intentId, detail: { ours: o.amount.toString(), provider: s.amount.amountMinor.toString() } });
  }
  for (const o of ours) {
    if (o.status === 'succeeded' && o.succeededAt && o.succeededAt >= range.from && o.succeededAt < range.to && !theirs.has(o.id)) {
      out.push({ kind: 'payment_missing_at_provider', subjectKey: o.id, detail: { amountMinor: o.amount.toString() } });
    }
  }
  return out;
}

/**
 * Record findings: new ones open an issue, repeats update "last seen". Open issues of the kinds this run
 * checked that weren't found again are closed automatically (the condition cleared). Returns how many
 * were found and which of them are new (the caller alerts on those, once per problem).
 */
export async function recordFindings(db: Db, marketId: string, kinds: string[], findings: Finding[], now = new Date()) {
  return asSystem(db, 'oversight.recordFindings', async (tx) => {
    const opened: Finding[] = [];
    for (const f of findings) {
      const [open] = await tx.select({ id: reconciliationIssues.id }).from(reconciliationIssues)
        .where(and(eq(reconciliationIssues.kind, f.kind), eq(reconciliationIssues.subjectKey, f.subjectKey), eq(reconciliationIssues.status, 'open')));
      if (open) await tx.update(reconciliationIssues).set({ lastSeenAt: now, detail: f.detail }).where(eq(reconciliationIssues.id, open.id));
      else {
        await tx.insert(reconciliationIssues).values({ id: uuidv7(), marketId, kind: f.kind, subjectKey: f.subjectKey, detail: f.detail, firstSeenAt: now, lastSeenAt: now });
        opened.push(f);
      }
    }
    const seen = new Set(findings.map((f) => `${f.kind}|${f.subjectKey}`));
    const open = await tx.select().from(reconciliationIssues).where(and(eq(reconciliationIssues.marketId, marketId), eq(reconciliationIssues.status, 'open'), inArray(reconciliationIssues.kind, kinds)));
    for (const o of open) if (!seen.has(`${o.kind}|${o.subjectKey}`)) await tx.update(reconciliationIssues).set({ status: 'resolved', resolvedAt: now }).where(eq(reconciliationIssues.id, o.id));
    return { total: findings.length, opened };
  });
}
export const INTERNAL_KINDS = ['trial_balance', 'escrow_left', 'payouts_in_transit', 'refund_stuck', 'payout_stuck', 'invoice_payment_refund_due'];
export const PROVIDER_KINDS = ['provider_payment_unrecorded', 'amount_mismatch', 'payment_missing_at_provider'];

export async function listIssues(db: Db, scope: Scope) {
  const conds = [eq(reconciliationIssues.status, 'open')];
  if (scope !== 'all') conds.push(inArray(reconciliationIssues.marketId, scope.length ? scope : ['00000000-0000-0000-0000-000000000000']));
  return db.select().from(reconciliationIssues).where(and(...conds)).orderBy(desc(reconciliationIssues.lastSeenAt)).limit(200);
}

/** A finance admin marks an issue handled (e.g. after fixing it in the provider dashboard). */
export async function resolveIssue(db: Db, input: { adminId: string; scope: Scope; issueId: string }, now = new Date()) {
  return asSystem(db, 'oversight.resolveIssue (finance, scope checked)', async (tx) => {
    const [i] = await tx.select().from(reconciliationIssues).where(eq(reconciliationIssues.id, input.issueId)).for('update');
    if (!i) throw new OversightError('not_found');
    if (!inScope(input.scope, i.marketId)) throw new OversightError('out_of_scope');
    await tx.update(reconciliationIssues).set({ status: 'resolved', resolvedBy: input.adminId, resolvedAt: now }).where(eq(reconciliationIssues.id, i.id));
  });
}
