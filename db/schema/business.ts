import { sql } from 'drizzle-orm';
import { bigint, char, index, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { businessRole, businessStatus, invoiceStatus } from './enums';
import { users } from './identity';
import { markets } from './markets';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Business accounts (docs/architecture/18): a team that posts errands together in one market. Errands
 * posted for the business carry `errands.business_account_id`; every member can see them, and the
 * admins set an optional monthly budget and a per-errand cap (both enforced in the database).
 * Each errand is still paid for by the member who posted it, as today.
 */
export const businessAccounts = pgTable(
  'business_accounts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    name: text('name').notNull(),
    status: businessStatus('status').notNull().default('active'),
    /** Most the team's errands may add up to in one calendar month (market time). NULL = no budget. */
    monthlyBudgetMinor: bigint('monthly_budget_minor', { mode: 'bigint' }),
    /** Most one errand may be worth. NULL = no cap. */
    errandCapMinor: bigint('errand_cap_minor', { mode: 'bigint' }),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt,
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /**
     * Invoice billing (docs/architecture/22): `card` (each poster pays, as before) or `invoice` (posters
     * charge accepted errands to the business, which pays a monthly invoice). Set by finance staff only.
     */
    billing: text('billing').notNull().default('card'),
    /** Most the business may owe at once (unpaid invoices plus charges not yet invoiced). */
    creditLimitMinor: bigint('credit_limit_minor', { mode: 'bigint' }),
    /** Days from issue to due date. */
    termsDays: smallint('terms_days'),
    billingSetBy: uuid('billing_set_by').references(() => users.id),
    billingSetAt: timestamp('billing_set_at', { withTimezone: true }),
    /** The local month ('YYYY-MM') the admins were last warned the budget is nearly used. */
    budgetWarnedMonth: text('budget_warned_month'),
  },
  (t) => [index('business_accounts_market').on(t.marketId)],
);

/** Who is on the team, and what they may do: admin (everything), poster (post + see), viewer (see). */
export const businessMembers = pgTable(
  'business_members',
  {
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    role: businessRole('role').notNull(),
    addedBy: uuid('added_by').references(() => users.id),
    createdAt,
  },
  (t) => [primaryKey({ columns: [t.businessId, t.userId] }), index('business_members_user').on(t.userId)],
);

/**
 * An invitation to join, by verified phone number. The invitee sees it once signed in with that
 * number in the same market; nothing is sent to numbers without an account (no unsolicited SMS).
 */
export const businessInvites = pgTable(
  'business_invites',
  {
    id: uuid('id').primaryKey(),
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    phoneE164: text('phone_e164').notNull(),
    role: businessRole('role').notNull(),
    invitedBy: uuid('invited_by').notNull().references(() => users.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when it stops being pending: accepted, declined, revoked, or the business closed. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    outcome: text('outcome'),
    createdAt,
  },
  (t) => [
    index('business_invites_phone').on(t.phoneE164),
    // One pending invite per number per business.
    uniqueIndex('business_invites_one_pending').on(t.businessId, t.phoneE164).where(sql`ended_at is null`),
  ],
);

/**
 * A monthly invoice (docs/architecture/22): everything charged to the business's account before the end
 * of `period` (market time) and not yet invoiced, less refunds. Paid by bank transfer, marked by finance.
 */
export const businessInvoices = pgTable(
  'business_invoices',
  {
    id: uuid('id').primaryKey(),
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    number: text('number').notNull().unique(),
    /** The month it covers, YYYY-MM. */
    period: char('period', { length: 7 }).notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    status: invoiceStatus('status').notNull().default('open'),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    paidReference: text('paid_reference'),
    markedPaidBy: uuid('marked_paid_by').references(() => users.id),
    /** How it was paid: `transfer` (finance marked a bank transfer) or `online` (card or bank link, 22). */
    paidVia: text('paid_via'),
    /** The online payment that paid it, when paid online. */
    paymentId: uuid('payment_id'),
    overdueNotifiedAt: timestamp('overdue_notified_at', { withTimezone: true }),
    /** The reminder a few days before it's due (27). */
    dueRemindedAt: timestamp('due_reminded_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('business_invoices_period').on(t.businessId, t.period), index('business_invoices_open').on(t.status, t.dueAt)],
);

/** What an invoice is made of: one ledger movement on the business's account each (a charge, a top-up, a refund as a credit). */
export const businessInvoiceItems = pgTable(
  'business_invoice_items',
  {
    invoiceId: uuid('invoice_id').notNull().references(() => businessInvoices.id),
    ledgerTransactionId: uuid('ledger_transaction_id').notNull().unique(),
    errandId: uuid('errand_id').notNull(),
    kind: text('kind').notNull(),
    /** Positive for a charge, negative for a credit. */
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (t) => [index('business_invoice_items_invoice').on(t.invoiceId)],
);

/**
 * Paying an invoice online (docs/architecture/22): a business admin pays by card or bank link through the
 * market's payment provider. Our id is the provider's reference, like payment_intents. At most one live
 * attempt per invoice. Money that arrives for an invoice that's already paid (or the wrong amount) is
 * held as `refund_due` until finance refunds it.
 */
export const businessInvoicePayments = pgTable(
  'business_invoice_payments',
  {
    id: uuid('id').primaryKey(),
    invoiceId: uuid('invoice_id').notNull().references(() => businessInvoices.id),
    businessId: uuid('business_id').notNull().references(() => businessAccounts.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    payerId: uuid('payer_id').notNull().references(() => users.id),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    /**
     * created | pending | succeeded | failed | expired, then for money that wasn't owed:
     * refund_due (to send) | refund_pending (with the provider) | refund_failed (finance acts) | refunded
     */
    status: text('status').notNull().default('created'),
    checkoutUrl: text('checkout_url'),
    providerFeeMinor: bigint('provider_fee_minor', { mode: 'bigint' }),
    /** What actually arrived, when it differs from amount_minor or the invoice was already paid. */
    receivedMinor: bigint('received_minor', { mode: 'bigint' }),
    failureReason: text('failure_reason'),
    succeededAt: timestamp('succeeded_at', { withTimezone: true }),
    /** When the refund was last sent to the provider, and the provider's id for it. */
    refundSentAt: timestamp('refund_sent_at', { withTimezone: true }),
    refundProviderRef: text('refund_provider_ref'),
    /** Why the last refund attempt didn't go through ('manual_required': the provider can't refund by API). */
    refundFailureReason: text('refund_failure_reason'),
    /** provider (its refund API) | manual (finance, with a reference) */
    refundedVia: text('refunded_via'),
    refundReference: text('refund_reference'),
    refundedBy: uuid('refunded_by').references(() => users.id),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('business_invoice_payments_invoice').on(t.invoiceId),
    index('business_invoice_payments_refunds').on(t.status).where(sql`status in ('refund_due', 'refund_pending', 'refund_failed')`),
    uniqueIndex('business_invoice_payments_one_live').on(t.invoiceId).where(sql`status in ('created', 'pending', 'succeeded')`),
  ],
);

/** Where businesses send bank transfers for invoices, per market (27). Set by finance. */
export const marketBilling = pgTable('market_billing', {
  marketId: uuid('market_id').primaryKey().references(() => markets.id),
  payeeName: text('payee_name').notNull(),
  /** Bank, account name and number, sort/branch code: printed on invoices as written. */
  bankDetails: text('bank_details').notNull(),
  updatedBy: uuid('updated_by').references(() => users.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
