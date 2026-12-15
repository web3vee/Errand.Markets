/**
 * Receipts (docs/architecture/26). A receipt page per errand for its customer, built from what was
 * actually paid (frozen quotes, discounts, top-ups, tips, refunds); and the sweep's list of payments and
 * refunds that still need their receipt notification (each once, by `receipts_sent`).
 */
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { asSystem, type Db } from '../../../db/client';
import { errands, paymentIntents, receiptsSent, refunds, users } from '../../../db/schema';
import { thawQuote } from './domain/postings';
import { isAccountProvider } from '../business/domain/billing';

export const RECEIPT_LOOKBACK_MS = 24 * 3600_000;
export const receiptNumber = (id: string) => `R-${id.replace(/-/g, '').slice(-10).toUpperCase()}`;

export type ReceiptDue = { kind: 'payment' | 'refund'; id: string; number: string; customerId: string; marketId: string; errandId: string; title: string; amountMinor: bigint; purpose: string };

/** Payments and refunds settled in the last day that haven't had a receipt yet. Claims them (once). */
export async function receiptsDue(db: Db, now = new Date(), limit = 200): Promise<ReceiptDue[]> {
  const since = new Date(now.getTime() - RECEIPT_LOOKBACK_MS);
  return asSystem(db, 'receipts.due', async (tx) => {
    const paid = await tx.select({ id: paymentIntents.id, customerId: paymentIntents.customerId, marketId: paymentIntents.marketId, errandId: paymentIntents.errandId,
      amountMinor: paymentIntents.amountMinor, purpose: paymentIntents.purpose, title: errands.title })
      .from(paymentIntents).innerJoin(errands, eq(errands.id, paymentIntents.errandId))
      .where(and(eq(paymentIntents.status, 'succeeded'), gte(paymentIntents.succeededAt, since),
        sql`not exists (select 1 from receipts_sent r where r.kind = 'payment' and r.ref_id = ${paymentIntents.id})`)).limit(limit);
    const back = await tx.select({ id: refunds.id, customerId: errands.customerId, marketId: refunds.marketId, errandId: refunds.errandId,
      amountMinor: refunds.amountMinor, purpose: refunds.reasonCode, title: errands.title })
      .from(refunds).innerJoin(errands, eq(errands.id, refunds.errandId))
      .where(and(eq(refunds.status, 'succeeded'), gte(refunds.settledAt, since),
        sql`not exists (select 1 from receipts_sent r where r.kind = 'refund' and r.ref_id = ${refunds.id})`)).limit(limit);
    const out: ReceiptDue[] = [];
    for (const [kind, rows] of [['payment', paid], ['refund', back]] as const) {
      for (const r of rows) {
        const claimed = await tx.insert(receiptsSent).values({ kind, refId: r.id, sentAt: now }).onConflictDoNothing().returning({ id: receiptsSent.refId });
        if (claimed.length) out.push({ kind, ...r, number: receiptNumber(r.id) });
      }
    }
    return out;
  });
}

export type ReceiptLine = { key: 'price' | 'priority' | 'service' | 'items' | 'tax' | 'promo' | 'credit' | 'topup' | 'tip'; amountMinor: bigint };

/** The receipt for one errand: its customer, or staff. Null when there's nothing paid or no access. */
export async function errandReceipt(db: Db, p: { viewerId: string; errandId: string; staff: boolean }) {
  return asSystem(db, 'receipts.errand (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, p.errandId));
    if (!e || (e.customerId !== p.viewerId && !p.staff)) return null;
    const intents = await tx.select().from(paymentIntents)
      .where(and(eq(paymentIntents.errandId, e.id), eq(paymentIntents.status, 'succeeded'))).orderBy(asc(paymentIntents.succeededAt));
    if (!intents.length) return null;
    const people = await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, [e.customerId, ...(e.runnerId ? [e.runnerId] : [])]));
    const name = (id: string | null) => people.find((x) => x.id === id)?.name ?? '';
    const payments = intents.map((i) => {
      const lines: ReceiptLine[] = [];
      if (i.purpose === 'escrow_funding') {
        const q = thawQuote(i.quote);
        // Priority (27): the Runner's share above the price is the priority fee (no tax on it at launch).
        const priority = e.priority === 'priority' ? q.runnerEarningsMinor + q.commissionMinor - e.priceMinor : 0n;
        lines.push({ key: 'price', amountMinor: e.priceMinor });
        if (priority > 0n) lines.push({ key: 'priority', amountMinor: priority });
        lines.push({ key: 'service', amountMinor: q.customerTotalMinor - e.priceMinor - priority - q.itemEstimateMinor - q.taxTotalMinor });
        if (q.itemEstimateMinor > 0n) lines.push({ key: 'items', amountMinor: q.itemEstimateMinor });
        if (q.taxTotalMinor > 0n) lines.push({ key: 'tax', amountMinor: q.taxTotalMinor });
        if (i.promoMinor > 0n) lines.push({ key: 'promo', amountMinor: -i.promoMinor });
        if (i.creditMinor > 0n) lines.push({ key: 'credit', amountMinor: -i.creditMinor });
      } else lines.push({ key: i.purpose === 'tip' ? 'tip' : 'topup', amountMinor: i.amountMinor });
      return { id: i.id, number: receiptNumber(i.id), purpose: i.purpose, at: i.succeededAt!, paidMinor: i.amountMinor, onAccount: isAccountProvider(i.provider), lines };
    });
    const back = await tx.select().from(refunds).where(and(eq(refunds.errandId, e.id), eq(refunds.status, 'succeeded'))).orderBy(asc(refunds.settledAt));
    const paidMinor = payments.reduce((s, x) => s + x.paidMinor, 0n);
    const refundedMinor = back.reduce((s, r) => s + r.amountMinor, 0n);
    return {
      errand: { id: e.id, title: e.title, status: e.status, currency: e.currency, marketId: e.marketId, createdAt: e.createdAt, confirmedAt: e.confirmedAt },
      customer: name(e.customerId), runner: (name(e.runnerId).split(/\s+/)[0] ?? ''),
      payments, refunds: back.map((r) => ({ id: r.id, number: receiptNumber(r.id), reason: r.reasonCode, at: r.settledAt!, amountMinor: r.amountMinor })),
      paidMinor, refundedMinor, netMinor: paidMinor - refundedMinor,
    };
  });
}
