/**
 * Charging a team errand to its business (docs/architecture/22). Instead of a card payment, the poster
 * charges the accepted errand (or a top-up) to the business's account. It's recorded as a payment from
 * the pseudo-provider `invoice:<business>`, so escrow, release, refunds and reconciliation all work as for
 * a card; that provider's clearing account is what the business owes, invoiced monthly.
 */
import { and, eq, inArray, lte } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { businessAccounts, businessInvoices, businessMembers, errands, paymentIntents, topupRequests } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { accountProvider, chargeRefusal, isAccountProvider } from '../business/domain/billing';
import { freezeQuote } from './domain/postings';
import { balanceOf } from './ledger';
import { applyPaymentSucceeded, errandQuote, PaymentError, type ApplyResult } from './service';

/** What a business owes now (unpaid invoices plus charges not yet invoiced) and whether an invoice is overdue. */
export async function accountPosition(tx: Tx | Db, b: { id: string; marketId: string; currency: string }, now: Date) {
  const owedMinor = await balanceOf(tx, { marketId: b.marketId, currency: b.currency, purpose: 'provider_clearing', owner: { type: 'provider', key: accountProvider(b.id) } });
  const [late] = await tx.select({ id: businessInvoices.id }).from(businessInvoices)
    .where(and(eq(businessInvoices.businessId, b.id), eq(businessInvoices.status, 'open'), lte(businessInvoices.dueAt, now))).limit(1);
  return { owedMinor, overdue: !!late };
}

/** Lock the business and check a charge of `amountMinor` by `userId` is allowed. */
async function checkCharge(tx: Tx, businessId: string, userId: string, currency: string, amountMinor: bigint, now: Date) {
  const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, businessId)).for('update');
  if (!b) throw new PaymentError('not_found');
  const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers).where(and(eq(businessMembers.businessId, b.id), eq(businessMembers.userId, userId)));
  if (!m || m.role === 'viewer') throw new PaymentError('account_not_allowed');
  const pos = await accountPosition(tx, { id: b.id, marketId: b.marketId, currency }, now);
  const refusal = chargeRefusal({ billing: b.billing, status: b.status, creditLimitMinor: b.creditLimitMinor, ...pos }, amountMinor);
  if (refusal) throw new PaymentError(`account_${refusal}`);
  return b;
}

/** Poster charges an accepted team errand to the business. The errand is funded at once. */
export async function chargeErrandToBusiness(db: Db, input: { customerId: string; errandId: string }, now = new Date()): Promise<ApplyResult> {
  return asSystem(db, 'payments.chargeToBusiness (poster checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
    if (!e || e.customerId !== input.customerId) throw new PaymentError('not_found');
    if (e.status !== 'offer_accepted') throw new PaymentError(e.status === 'funded' ? 'already_paid' : 'wrong_status', { status: e.status });
    if (!e.businessAccountId) throw new PaymentError('account_not_invoice_billed');
    const q = await errandQuote(tx, e);
    await checkCharge(tx, e.businessAccountId, input.customerId, e.currency, q.customerTotalMinor, now);
    // A card checkout that was started is dropped; if it's paid anyway, that payment is refunded.
    await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'charged_to_business' })
      .where(and(eq(paymentIntents.errandId, e.id), eq(paymentIntents.purpose, 'escrow_funding'), inArray(paymentIntents.status, ['created', 'pending'])));
    const id = uuidv7();
    await tx.insert(paymentIntents).values({
      id, marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'escrow_funding', provider: accountProvider(e.businessAccountId),
      amountMinor: q.customerTotalMinor, currency: e.currency, quote: freezeQuote(q), status: 'pending', providerRef: id,
    });
    return applyPaymentSucceeded(tx, { intentId: id, providerRef: id, amount: { amountMinor: q.customerTotalMinor, currency: e.currency } }, now);
  });
}

/** Was this errand charged to its business? (Then its top-ups are too.) */
export async function chargedToBusiness(db: Db | Tx, errandId: string) {
  const [i] = await db.select({ provider: paymentIntents.provider }).from(paymentIntents)
    .where(and(eq(paymentIntents.errandId, errandId), eq(paymentIntents.purpose, 'escrow_funding'), eq(paymentIntents.status, 'succeeded')));
  return !!i && isAccountProvider(i.provider);
}

/** Customer approves a Runner's top-up on an errand charged to the business: it's charged there too. */
export async function chargeTopupToBusiness(db: Db, input: { customerId: string; topupId: string }, now = new Date()): Promise<ApplyResult> {
  return asSystem(db, 'payments.topupToBusiness (owner checked)', async (tx) => {
    const [t] = await tx.select().from(topupRequests).where(eq(topupRequests.id, input.topupId)).for('update');
    const [e] = t ? await tx.select().from(errands).where(eq(errands.id, t.errandId)).for('update') : [];
    if (!t || !e || e.customerId !== input.customerId) throw new PaymentError('not_found');
    if (e.status !== 'in_progress' || (t.status !== 'requested' && t.status !== 'approved')) throw new PaymentError('wrong_status');
    if (!e.businessAccountId || !(await chargedToBusiness(tx, e.id))) throw new PaymentError('account_not_invoice_billed');
    await checkCharge(tx, e.businessAccountId, input.customerId, e.currency, t.amountMinor, now);
    await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'charged_to_business' })
      .where(and(eq(paymentIntents.errandId, e.id), eq(paymentIntents.purpose, 'topup'), inArray(paymentIntents.status, ['created', 'pending'])));
    const id = uuidv7();
    await tx.insert(paymentIntents).values({
      id, marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'topup', provider: accountProvider(e.businessAccountId),
      amountMinor: t.amountMinor, currency: t.currency, quote: { topupId: t.id }, status: 'pending', providerRef: id,
    });
    await tx.update(topupRequests).set({ status: 'approved', paymentIntentId: id }).where(eq(topupRequests.id, t.id));
    return applyPaymentSucceeded(tx, { intentId: id, providerRef: id, amount: { amountMinor: t.amountMinor, currency: t.currency } }, now);
  });
}
