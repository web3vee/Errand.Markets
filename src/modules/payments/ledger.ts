import { and, eq, sql } from 'drizzle-orm';
import type { Db, Tx } from '../../../db/client';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { ACCOUNT_TYPES, type AccountPurpose, type Leg, type Owner } from './domain/postings';

/**
 * Double-entry ledger writer. Balance, currency and append-only rules are also enforced by Postgres
 * (migration 0009), so a bug here fails the whole database transaction instead of corrupting money.
 */
const ownerKey = (o: Owner) => (o.type === 'platform' ? 'platform' : o.type === 'provider' ? o.key : o.id);

async function account(tx: Tx, marketId: string, currency: string, purpose: AccountPurpose, owner: Owner): Promise<string> {
  const key = ownerKey(owner);
  const where = and(eq(ledgerAccounts.marketId, marketId), eq(ledgerAccounts.currency, currency), eq(ledgerAccounts.purpose, purpose),
    eq(ledgerAccounts.ownerType, owner.type), eq(ledgerAccounts.ownerKey, key));
  const [found] = await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(where);
  if (found) return found.id;
  await tx.insert(ledgerAccounts).values({
    marketId, currency, purpose, type: ACCOUNT_TYPES[purpose], ownerType: owner.type, ownerKey: key,
    ownerId: owner.type === 'errand' || owner.type === 'user' ? owner.id : null,
  }).onConflictDoNothing();
  const [row] = await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(where);
  return row!.id;
}

export type PostInput = {
  marketId: string; currency: string; kind: string; idempotencyKey: string; legs: Leg[];
  errandId?: string | null; paymentIntentId?: string | null; refundId?: string | null; payoutId?: string | null; createdBy?: string | null; memo?: Record<string, unknown>;
};

/** Posts one balanced transaction. Replaying the same idempotency key is a no-op (returns posted: false). */
export async function post(tx: Tx, p: PostInput): Promise<{ id: string; posted: boolean }> {
  const id = uuidv7();
  const inserted = await tx.insert(ledgerTransactions).values({
    id, marketId: p.marketId, currency: p.currency, kind: p.kind, idempotencyKey: p.idempotencyKey, errandId: p.errandId ?? null,
    paymentIntentId: p.paymentIntentId ?? null, refundId: p.refundId ?? null, payoutId: p.payoutId ?? null, createdBy: p.createdBy ?? null, memo: p.memo ?? {},
  }).onConflictDoNothing({ target: ledgerTransactions.idempotencyKey }).returning({ id: ledgerTransactions.id });
  if (!inserted.length) {
    const [existing] = await tx.select({ id: ledgerTransactions.id }).from(ledgerTransactions).where(eq(ledgerTransactions.idempotencyKey, p.idempotencyKey));
    return { id: existing!.id, posted: false };
  }
  const rows = [];
  for (const l of p.legs) rows.push({ transactionId: id, accountId: await account(tx, p.marketId, p.currency, l.purpose, l.owner), side: l.side, amountMinor: l.amountMinor, currency: p.currency });
  await tx.insert(ledgerEntries).values(rows);
  return { id, posted: true };
}

/** Balance of one account by purpose + owner (normal-side positive). 0 if the account doesn't exist yet. */
export async function balanceOf(tx: Tx | Db, p: { marketId: string; currency: string; purpose: AccountPurpose; owner: Owner }): Promise<bigint> {
  const rows = (await tx.execute(sql`select balance from ledger_balances where market_id = ${p.marketId} and currency = ${p.currency}
    and purpose = ${p.purpose} and owner_type = ${p.owner.type} and account_id in (select id from ledger_accounts where owner_key = ${ownerKey(p.owner)})`)) as unknown as { balance: string }[];
  return rows.reduce((s, r) => s + BigInt(r.balance), 0n);
}

/** Σ debits − Σ credits over every entry in a market + currency. Always 0 for a healthy ledger. */
export async function trialBalance(db: Db | Tx, marketId: string, currency: string): Promise<bigint> {
  const [r] = (await db.execute(sql`select coalesce(sum(case when e.side = 'debit' then e.amount_minor else -e.amount_minor end), 0)::text as net
    from ledger_entries e join ledger_accounts a on a.id = e.account_id where a.market_id = ${marketId} and a.currency = ${currency}`)) as unknown as [{ net: string }];
  return BigInt(r.net);
}
