import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, char, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { chargebackStatus, ledgerAccountType, ledgerSide, payoutAccountStatus, reconIssueStatus, tipStatus, topupStatus, payoutBatchStatus, payoutStatus, paymentPurpose, paymentStatus, refundStatus } from './enums';
import { users } from './identity';
import { markets } from './markets';
import { errands } from './marketplace';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Stage 6: one attempt to collect money for an errand. The id doubles as the provider "reference",
 * so a provider callback always maps back to exactly one intent. `quote` is the price breakdown
 * frozen when the intent was created (docs/architecture/04 §1).
 */
export const paymentIntents = pgTable(
  'payment_intents',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    purpose: paymentPurpose('purpose').notNull(),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    status: paymentStatus('status').notNull().default('created'),
    providerFeeMinor: bigint('provider_fee_minor', { mode: 'bigint' }),
    checkoutUrl: text('checkout_url'),
    quote: jsonb('quote').notNull(),
    /** Promo code discount and customer credit used (docs/architecture/25); amount_minor is what the card pays. */
    promoCodeId: uuid('promo_code_id'),
    promoMinor: bigint('promo_minor', { mode: 'bigint' }).notNull().default(sql`0`),
    creditMinor: bigint('credit_minor', { mode: 'bigint' }).notNull().default(sql`0`),
    failureReason: text('failure_reason'),
    succeededAt: timestamp('succeeded_at', { withTimezone: true }),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payment_intents_errand').on(t.errandId),
    // At most one live funding attempt per errand (a failed/expired one can be retried).
    uniqueIndex('payment_intents_one_live_funding').on(t.errandId).where(sql`purpose = 'escrow_funding' and status in ('created', 'pending', 'succeeded')`),
  ],
);

/** Money going back to a customer (surplus, cancellation, dispute). */
export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    paymentIntentId: uuid('payment_intent_id').notNull().references(() => paymentIntents.id),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    reasonCode: text('reason_code').notNull(),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    status: refundStatus('status').notNull().default('requested'),
    failureReason: text('failure_reason'),
    /** Set when finance confirms a refund by hand: their bank transfer or provider-dashboard reference. */
    manualReference: text('manual_reference'),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('refunds_errand').on(t.errandId), index('refunds_status').on(t.status)],
);

/** Chart of accounts (docs/architecture/04 §2), created on first use per market + currency + owner. */
export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    currency: char('currency', { length: 3 }).notNull(),
    type: ledgerAccountType('type').notNull(),
    purpose: text('purpose').notNull(),
    ownerType: text('owner_type').notNull(),
    ownerId: uuid('owner_id'),
    ownerKey: text('owner_key').notNull(), // owner_id or the provider name; makes the unique index total
    createdAt,
  },
  (t) => [uniqueIndex('ledger_accounts_identity').on(t.marketId, t.currency, t.purpose, t.ownerType, t.ownerKey)],
);

export const ledgerTransactions = pgTable(
  'ledger_transactions',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    currency: char('currency', { length: 3 }).notNull(),
    kind: text('kind').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    errandId: uuid('errand_id').references(() => errands.id),
    paymentIntentId: uuid('payment_intent_id').references(() => paymentIntents.id),
    refundId: uuid('refund_id').references(() => refunds.id),
    payoutId: uuid('payout_id'),
    reversesId: uuid('reverses_id'),
    createdBy: uuid('created_by').references(() => users.id),
    memo: jsonb('memo').notNull().default({}),
    createdAt,
  },
  (t) => [uniqueIndex('ledger_transactions_idempotency').on(t.idempotencyKey), index('ledger_transactions_errand').on(t.errandId)],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    transactionId: uuid('transaction_id').notNull().references(() => ledgerTransactions.id),
    accountId: uuid('account_id').notNull().references(() => ledgerAccounts.id),
    side: ledgerSide('side').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
  },
  (t) => [index('ledger_entries_transaction').on(t.transactionId), index('ledger_entries_account').on(t.accountId)],
);

// ── Payouts (Stage 6, milestone 2) ───────────────────────────────────────────
/** Where a Runner is paid. The account number is encrypted (lib/field-crypto); only the last 4 digits are readable. */
export const payoutAccounts = pgTable(
  'payout_accounts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    bankCode: text('bank_code'),
    bankName: text('bank_name').notNull(),
    branchCode: text('branch_code'),
    accountName: text('account_name').notNull(),
    accountNumberEnc: text('account_number_enc').notNull(),
    accountNumberLast4: text('account_number_last4').notNull(),
    nameVerified: boolean('name_verified').notNull().default(false),
    recipientRef: text('recipient_ref'),
    status: payoutAccountStatus('status').notNull().default('active'),
    createdAt,
  },
  (t) => [uniqueIndex('payout_accounts_one_active').on(t.userId).where(sql`status = 'active'`)],
);

/** Saint Vincent: twice-weekly bank file, approved by two different finance admins (Q9). */
export const payoutBatches = pgTable(
  'payout_batches',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    currency: char('currency', { length: 3 }).notNull(),
    status: payoutBatchStatus('status').notNull().default('draft'),
    exportFormat: text('export_format').notNull(),
    exportPath: text('export_path'),
    exportSha256: char('export_sha256', { length: 64 }),
    totalMinor: bigint('total_minor', { mode: 'bigint' }).notNull().default(sql`0`),
    itemCount: integer('item_count').notNull().default(0),
    createdBy: uuid('created_by').references(() => users.id),
    approvedBy: uuid('approved_by').references(() => users.id),
    secondApprovedBy: uuid('second_approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    exportedAt: timestamp('exported_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [index('payout_batches_market').on(t.marketId, t.createdAt)],
);

export const payouts = pgTable(
  'payouts',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    payoutAccountId: uuid('payout_account_id').notNull().references(() => payoutAccounts.id),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    batchId: uuid('batch_id').references(() => payoutBatches.id),
    status: payoutStatus('status').notNull().default('pending'),
    failureReason: text('failure_reason'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payouts_runner').on(t.runnerId, t.createdAt),
    index('payouts_batch').on(t.batchId),
    // One payout in flight per Runner: the next one waits until this one settles or fails.
    uniqueIndex('payouts_one_in_flight').on(t.runnerId).where(sql`status in ('pending', 'in_batch', 'processing')`),
  ],
);

/** Which errands (or cancellation fees) a payout covers. */
export const payoutItems = pgTable(
  'payout_items',
  {
    payoutId: uuid('payout_id').notNull().references(() => payouts.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.payoutId, t.errandId] }), index('payout_items_errand').on(t.errandId)],
);

// ── Milestone 3 ──────────────────────────────────────────────────────────────
/** Q17/Q18: the Runner asks for more item money before buying; the customer approves and pays, or declines. */
export const topupRequests = pgTable(
  'topup_requests',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    note: text('note'),
    status: topupStatus('status').notNull().default('requested'),
    paymentIntentId: uuid('payment_intent_id').references(() => paymentIntents.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [uniqueIndex('topup_one_open_per_errand').on(t.errandId).where(sql`status in ('requested', 'approved')`)],
);

/**
 * A tip from the customer to the Runner after a finished errand (docs/architecture/20). Paid through
 * checkout like a top-up, then released straight to the Runner: no commission, no service fee.
 * One live tip per errand.
 */
export const errandTips = pgTable(
  'errand_tips',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    runnerId: uuid('runner_id').notNull().references(() => users.id),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    status: tipStatus('status').notNull().default('pending'),
    /** An optional thank-you shown to the Runner (up to 200 characters). Cleared if the customer deletes their account. */
    note: text('note'),
    paymentIntentId: uuid('payment_intent_id').references(() => paymentIntents.id),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [
    uniqueIndex('errand_tips_one_live').on(t.errandId).where(sql`status in ('pending', 'paid')`),
    index('errand_tips_runner').on(t.runnerId, t.status),
  ],
);

/** A customer disputed a card payment with their bank (provider chargeback). */
export const chargebacks = pgTable(
  'chargebacks',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    paymentIntentId: uuid('payment_intent_id').notNull().references(() => paymentIntents.id),
    errandId: uuid('errand_id').notNull().references(() => errands.id),
    providerRef: text('provider_ref').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    status: chargebackStatus('status').notNull().default('open'),
    againstRunner: boolean('against_runner'),
    recoveredMinor: bigint('recovered_minor', { mode: 'bigint' }),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    note: text('note'),
    createdAt,
  },
  (t) => [uniqueIndex('chargebacks_provider_ref').on(t.providerRef)],
);

/** Things the daily reconciliation found that a finance admin should look at. */
export const reconciliationIssues = pgTable(
  'reconciliation_issues',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    kind: text('kind').notNull(),
    subjectKey: text('subject_key').notNull(),
    detail: jsonb('detail').notNull().default({}),
    status: reconIssueStatus('status').notNull().default('open'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('recon_issue_open_subject').on(t.kind, t.subjectKey).where(sql`status = 'open'`)],
);
