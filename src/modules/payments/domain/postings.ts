/**
 * Ledger posting rules (docs/architecture/04 §2–3). Pure: each builder returns balanced legs or throws.
 * Accounts are named by purpose + owner; the ledger service finds or creates the concrete rows.
 */
export const ACCOUNT_TYPES = {
  provider_clearing: 'asset',
  bank_operating: 'asset',
  customer_escrow: 'liability',
  runner_payable: 'liability',
  payouts_in_transit: 'liability',
  refunds_payable: 'liability',
  tax_payable: 'liability',
  commission_revenue: 'revenue',
  service_fee_revenue: 'revenue',
  provider_fees: 'expense',
  chargeback_losses: 'expense',
  /** Promo discounts, referral credit and bonuses (24): paid by the platform. */
  marketing_expense: 'expense',
  /** Credit a customer can spend on errands (24). Never paid out in cash. */
  customer_credit: 'liability',
} as const;
export type AccountPurpose = keyof typeof ACCOUNT_TYPES;
export type Owner = { type: 'platform' } | { type: 'errand' | 'user'; id: string } | { type: 'provider'; key: string };
export type Leg = { purpose: AccountPurpose; owner: Owner; side: 'debit' | 'credit'; amountMinor: bigint };

export class PostingError extends Error {}

const platform: Owner = { type: 'platform' };
const D = (purpose: AccountPurpose, owner: Owner, amountMinor: bigint): Leg => ({ purpose, owner, side: 'debit', amountMinor });
const C = (purpose: AccountPurpose, owner: Owner, amountMinor: bigint): Leg => ({ purpose, owner, side: 'credit', amountMinor });

/** Drops zero legs, rejects negatives, and checks debits = credits. */
export function balanced(legs: Leg[]): Leg[] {
  if (legs.some((l) => l.amountMinor < 0n)) throw new PostingError('negative leg');
  const kept = legs.filter((l) => l.amountMinor > 0n);
  const d = kept.filter((l) => l.side === 'debit').reduce((s, l) => s + l.amountMinor, 0n);
  const c = kept.filter((l) => l.side === 'credit').reduce((s, l) => s + l.amountMinor, 0n);
  if (d !== c) throw new PostingError(`unbalanced: debits ${d} credits ${c}`);
  if (kept.length < 2) throw new PostingError('a transaction needs at least two non-zero legs');
  return kept;
}

/** Money the customer paid is now held for this errand. */
export const escrowFunded = (p: { errandId: string; provider: string; amountMinor: bigint }) =>
  balanced([D('provider_clearing', { type: 'provider', key: p.provider }, p.amountMinor), C('customer_escrow', { type: 'errand', id: p.errandId }, p.amountMinor)]);

/** A paid tip leaves the errand's held money for the Runner, whole: no commission, no service fee (20). */
export const tipReleased = (p: { errandId: string; runnerId: string; amountMinor: bigint }) =>
  balanced([D('customer_escrow', { type: 'errand', id: p.errandId }, p.amountMinor), C('runner_payable', { type: 'user', id: p.runnerId }, p.amountMinor)]);

/** The provider's processing fee (decision Q12: the platform absorbs it). */
export const providerFee = (p: { provider: string; amountMinor: bigint }) =>
  balanced([D('provider_fees', { type: 'provider', key: p.provider }, p.amountMinor), C('provider_clearing', { type: 'provider', key: p.provider }, p.amountMinor)]);

/** Frozen price breakdown (pricing/domain/quote.ts), stored as strings in payment_intents.quote. */
export type FrozenQuote = {
  customerTotalMinor: bigint; runnerEarningsMinor: bigint; commissionMinor: bigint; taxTotalMinor: bigint; itemEstimateMinor: bigint;
};

/**
 * Release on confirmation. The Runner gets their earnings plus item reimbursement up to the estimate
 * held in escrow; any unspent estimate goes back to the customer (refunds_payable). Spending above the
 * estimate needs an approved top-up (Q17) — not built yet — so reimbursement is capped at the estimate
 * and the shortfall is reported to the caller.
 */
export function escrowReleased(p: { errandId: string; runnerId: string; quote: FrozenQuote; itemActualMinor: bigint | null }) {
  const q = p.quote;
  const spent = p.itemActualMinor ?? q.itemEstimateMinor;
  const reimbursed = spent < q.itemEstimateMinor ? spent : q.itemEstimateMinor;
  const surplus = q.itemEstimateMinor - reimbursed;
  const shortfall = spent - reimbursed;
  const service = q.customerTotalMinor - q.runnerEarningsMinor - q.commissionMinor - q.taxTotalMinor - q.itemEstimateMinor;
  if (service < 0n) throw new PostingError('quote does not add up');
  const legs = balanced([
    D('customer_escrow', { type: 'errand', id: p.errandId }, q.customerTotalMinor),
    C('runner_payable', { type: 'user', id: p.runnerId }, q.runnerEarningsMinor + reimbursed),
    C('commission_revenue', platform, q.commissionMinor),
    C('service_fee_revenue', platform, service),
    C('tax_payable', platform, q.taxTotalMinor),
    C('refunds_payable', platform, surplus),
  ]);
  return { legs, runnerMinor: q.runnerEarningsMinor + reimbursed, refundMinor: surplus, shortfallMinor: shortfall };
}

/** Customer cancels after paying (Q5): a fixed fee to the Runner, the rest (incl. service fee) refunded. */
export function cancellationSettled(p: { errandId: string; runnerId: string; totalMinor: bigint; feeMinor: bigint }) {
  const fee = p.feeMinor < 0n ? 0n : p.feeMinor > p.totalMinor ? p.totalMinor : p.feeMinor;
  const refund = p.totalMinor - fee;
  const legs = balanced([
    D('customer_escrow', { type: 'errand', id: p.errandId }, p.totalMinor),
    C('runner_payable', { type: 'user', id: p.runnerId }, fee),
    C('refunds_payable', platform, refund),
  ]);
  return { legs, runnerMinor: fee, refundMinor: refund };
}

/** Everything held goes back to the customer (dispute refund, late or mismatched payment). */
export const fullRefundInitiated = (p: { errandId: string; amountMinor: bigint }) =>
  balanced([D('customer_escrow', { type: 'errand', id: p.errandId }, p.amountMinor), C('refunds_payable', platform, p.amountMinor)]);

/** The provider confirmed the refund left our balance. */
export const refundSettled = (p: { provider: string; amountMinor: bigint }) =>
  balanced([D('refunds_payable', platform, p.amountMinor), C('provider_clearing', { type: 'provider', key: p.provider }, p.amountMinor)]);

/** quote() output → the JSON we freeze on the payment intent (bigints as strings). */
export const freezeQuote = (q: FrozenQuote & Record<string, unknown>) => ({
  customerTotalMinor: q.customerTotalMinor.toString(), runnerEarningsMinor: q.runnerEarningsMinor.toString(), commissionMinor: q.commissionMinor.toString(),
  taxTotalMinor: q.taxTotalMinor.toString(), itemEstimateMinor: q.itemEstimateMinor.toString(),
});
export const thawQuote = (j: unknown): FrozenQuote => {
  const o = j as Record<string, string>;
  return {
    customerTotalMinor: BigInt(o.customerTotalMinor!), runnerEarningsMinor: BigInt(o.runnerEarningsMinor!), commissionMinor: BigInt(o.commissionMinor!),
    taxTotalMinor: BigInt(o.taxTotalMinor!), itemEstimateMinor: BigInt(o.itemEstimateMinor!),
  };
};

// ── Payouts ──────────────────────────────────────────────────────────────────
/** Where money leaves from: the provider balance (automated transfers) or the platform bank account (bank file). */
export type PayoutSource = { type: 'provider'; key: string } | { type: 'bank' };
const sourceLeg = (s: PayoutSource, amountMinor: bigint) =>
  s.type === 'provider' ? C('provider_clearing', { type: 'provider', key: s.key }, amountMinor) : C('bank_operating', platform, amountMinor);

/** Runner's earnings are committed to a payout (no longer available for another). */
export const payoutInitiated = (p: { runnerId: string; amountMinor: bigint }) =>
  balanced([D('runner_payable', { type: 'user', id: p.runnerId }, p.amountMinor), C('payouts_in_transit', platform, p.amountMinor)]);

/** The bank/provider confirmed the money reached the Runner. */
export const payoutSettled = (p: { amountMinor: bigint; source: PayoutSource }) =>
  balanced([D('payouts_in_transit', platform, p.amountMinor), sourceLeg(p.source, p.amountMinor)]);

/** The transfer failed: the money is the Runner's to be paid again. */
export const payoutFailed = (p: { runnerId: string; amountMinor: bigint }) =>
  balanced([D('payouts_in_transit', platform, p.amountMinor), C('runner_payable', { type: 'user', id: p.runnerId }, p.amountMinor)]);

/** A paid transfer came back (e.g. Paystack transfer.reversed): money is back with us and owed to the Runner again. */
export const payoutReversed = (p: { runnerId: string; amountMinor: bigint; source: PayoutSource }) =>
  balanced([
    p.source.type === 'provider' ? D('provider_clearing', { type: 'provider', key: p.source.key }, p.amountMinor) : D('bank_operating', platform, p.amountMinor),
    C('runner_payable', { type: 'user', id: p.runnerId }, p.amountMinor),
  ]);

// ── Promo codes and referrals (docs/architecture/24) ───────────────────────────
/** The rest of the price, when a promo code or credit paid part of it: escrow still holds the full total. */
export const discountApplied = (p: { errandId: string; customerId: string; promoMinor: bigint; creditMinor: bigint }) =>
  balanced([
    D('marketing_expense', platform, p.promoMinor),
    D('customer_credit', { type: 'user', id: p.customerId }, p.creditMinor),
    C('customer_escrow', { type: 'errand', id: p.errandId }, p.promoMinor + p.creditMinor),
  ]);

/** Referral credit for a customer. */
export const creditGranted = (p: { userId: string; amountMinor: bigint }) =>
  balanced([D('marketing_expense', platform, p.amountMinor), C('customer_credit', { type: 'user', id: p.userId }, p.amountMinor)]);

/** A Runner's referral bonus: owed to them like earnings, and paid out with them. */
export const referralBonus = (p: { runnerId: string; amountMinor: bigint }) =>
  balanced([D('marketing_expense', platform, p.amountMinor), C('runner_payable', { type: 'user', id: p.runnerId }, p.amountMinor)]);

/**
 * Part of a refund that the card never paid goes back where it came from: credit to the customer's
 * credit, the promo part back to marketing (nothing is spent).
 */
export const discountReturned = (p: { customerId: string; creditMinor: bigint; promoMinor: bigint }) =>
  balanced([
    D('refunds_payable', platform, p.creditMinor + p.promoMinor),
    C('customer_credit', { type: 'user', id: p.customerId }, p.creditMinor),
    C('marketing_expense', platform, p.promoMinor),
  ]);

/**
 * Split a refund on a discounted payment: the card first, up to what it paid and hasn't had back; then
 * the customer's credit; then the promo part.
 */
export function splitRefund(p: { amountMinor: bigint; cardPaidMinor: bigint; cardRefundedMinor: bigint; creditUsedMinor: bigint; creditReturnedMinor: bigint }) {
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const pos = (a: bigint) => (a > 0n ? a : 0n);
  const card = min(p.amountMinor, pos(p.cardPaidMinor - p.cardRefundedMinor));
  const credit = min(p.amountMinor - card, pos(p.creditUsedMinor - p.creditReturnedMinor));
  return { cardMinor: card, creditMinor: credit, promoMinor: p.amountMinor - card - credit };
}
