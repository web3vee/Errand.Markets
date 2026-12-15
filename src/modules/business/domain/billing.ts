/**
 * Invoice billing for business accounts (docs/architecture/22). Pure rules: the account a business's
 * charges go to, the month an invoice covers, its number and due date, and whether a charge is allowed.
 */
import { utcToZonedLocal, zonedLocalToUtc } from '@/lib/time';

export const BILLING_MODES = ['card', 'invoice'] as const;
export type Billing = (typeof BILLING_MODES)[number];
export const TERMS_CHOICES = [7, 14, 30] as const;
/** Ledger kinds that move what a business owes and go on its invoice. */
export const INVOICED_KINDS = ['escrow_funded', 'topup_funded', 'refund_settled'] as const;

/** The pseudo-provider an errand is "paid" from when it's charged to a business; its clearing account is what the business owes. */
export const accountProvider = (businessId: string) => `invoice:${businessId}`;
export const isAccountProvider = (provider: string) => provider.startsWith('invoice:');

/**
 * The month to invoice now: the one before the current month in market time, and where it ends.
 * Everything charged before `cutoff` and not yet invoiced goes on it.
 */
export function periodToInvoice(now: Date, timeZone: string): { period: string; cutoff: Date } {
  const local = utcToZonedLocal(now, timeZone);
  const y = Number(local.slice(0, 4));
  const m = Number(local.slice(5, 7));
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  return { period: prev, cutoff: zonedLocalToUtc(`${local.slice(0, 7)}-01T00:00`, timeZone)! };
}

export const invoiceNumber = (period: string, businessId: string) => `INV-${period.replace('-', '')}-${businessId.replace(/-/g, '').slice(-8).toUpperCase()}`;
export const dueDate = (issuedAt: Date, termsDays: number) => new Date(issuedAt.getTime() + termsDays * 86_400_000);
export const isOverdue = (i: { status: string; dueAt: Date }, now: Date) => i.status === 'open' && i.dueAt <= now;

export type ChargeCheck = { billing: string; status: string; creditLimitMinor: bigint | null; owedMinor: bigint; overdue: boolean };
/** Why a charge to the business's account isn't allowed (null when it is). */
export function chargeRefusal(b: ChargeCheck, amountMinor: bigint): 'not_invoice_billed' | 'closed' | 'overdue' | 'over_credit' | null {
  if (b.billing !== 'invoice') return 'not_invoice_billed';
  if (b.status !== 'active') return 'closed';
  if (b.overdue) return 'overdue';
  if (b.creditLimitMinor === null || b.owedMinor + amountMinor > b.creditLimitMinor) return 'over_credit';
  return null;
}
