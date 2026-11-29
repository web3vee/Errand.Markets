import { sql } from 'drizzle-orm';
import { bigint, bigserial, char, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ledgerAccountType, ledgerSide, paymentPurpose, paymentStatus, refundStatus } from './enums';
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
