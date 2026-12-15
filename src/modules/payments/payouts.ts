/**
 * Stage 6 milestone 2: paying Runners (docs/architecture/13-payments).
 *
 * - A Runner's available money is the ledger balance of their `runner_payable` account. A payout commits
 *   all of it (payout_initiated) and lists which errands it covers (payout_items), so nothing is paid twice.
 * - One payout in flight per Runner (unique index). Settled → payout_settled; failed → payout_failed
 *   (money back to available); reversed after paying → payout_reversed.
 * - Nigeria (automated): paid on confirmation and retried by the sweeper. Saint Vincent (bank file):
 *   draft batch twice a week → two different finance admins approve (Q9) → export → submit → mark lines.
 * Provider calls happen outside database transactions; adapters are passed in by the server layer.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { errands, payoutAccounts, payoutBatches, payoutItems, payouts, users } from '../../../db/schema';
import { decryptField, encryptField } from '@/lib/field-crypto';
import { uuidv7 } from '@/lib/ids';
import type { BatchItem, ObjectStore, PayoutProvider, ProviderContext } from '@/providers/types';
import { recordEvent } from '../errands/service';
import { payoutFailed, payoutInitiated, payoutReversed, payoutSettled, type PayoutSource } from './domain/postings';
import { balanceOf, post } from './ledger';

export class PayoutError extends Error {
  constructor(public readonly code: string, public readonly detail?: Record<string, unknown>) { super(code); }
}
type PayoutRow = typeof payouts.$inferSelect;
const IN_FLIGHT = ['pending', 'in_batch', 'processing'] as const;
const sourceFor = (p: { provider: string }): PayoutSource => (p.provider === 'bank_batch' ? { type: 'bank' } : { type: 'provider', key: p.provider });

// ── Bank accounts ────────────────────────────────────────────────────────────
export type BankAccountInput = {
  userId: string; marketId: string; bankCode: string | null; bankName: string; branchCode: string | null;
  accountNumber: string; accountName: string; nameVerified: boolean; recipientRef: string | null;
};
/** Save the Runner's bank account (replacing the previous one). The number is encrypted; only the last 4 digits stay readable. */
export async function saveBankAccount(db: Db, a: BankAccountInput) {
  const digits = a.accountNumber.replace(/\s+/g, '');
  if (!/^\d{6,20}$/.test(digits)) throw new PayoutError('invalid_account_number');
  if (!a.accountName.trim() || !a.bankName.trim()) throw new PayoutError('invalid_account');
  return asSystem(db, 'payouts.saveBankAccount (self-service)', async (tx) => {
    await tx.update(payoutAccounts).set({ status: 'replaced' }).where(and(eq(payoutAccounts.userId, a.userId), eq(payoutAccounts.status, 'active')));
    const id = uuidv7();
    await tx.insert(payoutAccounts).values({
      id, marketId: a.marketId, userId: a.userId, bankCode: a.bankCode, bankName: a.bankName.trim().slice(0, 80), branchCode: a.branchCode?.trim().slice(0, 20) || null,
      accountName: a.accountName.trim().slice(0, 120), accountNumberEnc: encryptField(digits), accountNumberLast4: digits.slice(-4),
      nameVerified: a.nameVerified, recipientRef: a.recipientRef,
    });
    return id;
  });
}

/** The Runner's current account, without the encrypted number. */
export async function activeAccount(db: Db | Tx, userId: string) {
  const [a] = await db.select({
    id: payoutAccounts.id, bankName: payoutAccounts.bankName, bankCode: payoutAccounts.bankCode, branchCode: payoutAccounts.branchCode, accountName: payoutAccounts.accountName,
    last4: payoutAccounts.accountNumberLast4, nameVerified: payoutAccounts.nameVerified, recipientRef: payoutAccounts.recipientRef, createdAt: payoutAccounts.createdAt,
  }).from(payoutAccounts).where(and(eq(payoutAccounts.userId, userId), eq(payoutAccounts.status, 'active')));
  return a ?? null;
}

// ── Earnings ─────────────────────────────────────────────────────────────────
const available = (tx: Db | Tx, runnerId: string, marketId: string, currency: string) =>
  balanceOf(tx, { marketId, currency, purpose: 'runner_payable', owner: { type: 'user', id: runnerId } });

export async function earningsFor(db: Db, runnerId: string, market: { id: string; currency: string }) {
  const availableMinor = await available(db, runnerId, market.id, market.currency);
  const rows = await db.select().from(payouts).where(eq(payouts.runnerId, runnerId)).orderBy(desc(payouts.createdAt)).limit(20);
  const inTransitMinor = rows.filter((p) => (IN_FLIGHT as readonly string[]).includes(p.status)).reduce((s, p) => s + p.amountMinor, 0n);
  return { availableMinor, inTransitMinor, payouts: rows };
}

/** Errand-by-errand earnings not yet covered by a live (not failed/reversed) payout. Sums to the available balance. */
async function uncovered(tx: Tx, runnerId: string) {
  return (await tx.execute(sql`
    with credits as (
      select t.errand_id, sum(e.amount_minor) as amt from ledger_entries e
        join ledger_transactions t on t.id = e.transaction_id join ledger_accounts a on a.id = e.account_id
      where a.purpose = 'runner_payable' and a.owner_key = ${runnerId} and e.side = 'credit'
        and t.kind in ('escrow_released', 'cancellation_settled', 'tip_released', 'referral_bonus') and t.errand_id is not null
      group by t.errand_id),
    covered as (
      select pi.errand_id, sum(pi.amount_minor) as amt from payout_items pi join payouts p on p.id = pi.payout_id
      where p.runner_id = ${runnerId} and p.status not in ('failed', 'reversed') group by pi.errand_id)
    select c.errand_id, (c.amt - coalesce(v.amt, 0))::text as due from credits c left join covered v using (errand_id)
    where c.amt - coalesce(v.amt, 0) > 0 order by c.errand_id`) as unknown as { errand_id: string; due: string }[])
    .map((r) => ({ errandId: r.errand_id, dueMinor: BigInt(r.due) }));
}

/**
 * Commit everything a Runner is owed to one payout (inside the caller's transaction).
 * Returns null when there's nothing to pay, no account, or a payout is already in flight.
 */
async function createPayout(tx: Tx, input: { runnerId: string; marketId: string; currency: string; provider: string; batchId: string | null }) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'payout:' + input.runnerId}))`); // serialise per Runner
  const [inFlight] = await tx.select({ id: payouts.id }).from(payouts).where(and(eq(payouts.runnerId, input.runnerId), inArray(payouts.status, [...IN_FLIGHT])));
  if (inFlight) return null;
  const account = await activeAccount(tx, input.runnerId);
  if (!account) return null;
  const items = await uncovered(tx, input.runnerId);
  const amountMinor = items.reduce((s, i) => s + i.dueMinor, 0n);
  if (amountMinor <= 0n) return null;
  const balance = await available(tx, input.runnerId, input.marketId, input.currency);
  if (balance < amountMinor) throw new PayoutError('balance_mismatch', { balance: balance.toString(), items: amountMinor.toString() });
  const id = uuidv7();
  await tx.insert(payouts).values({ id, marketId: input.marketId, runnerId: input.runnerId, payoutAccountId: account.id, amountMinor, currency: input.currency,
    provider: input.provider, batchId: input.batchId, status: input.batchId ? 'in_batch' : 'pending' });
  await tx.insert(payoutItems).values(items.map((i) => ({ payoutId: id, errandId: i.errandId, amountMinor: i.dueMinor })));
  await post(tx, { marketId: input.marketId, currency: input.currency, kind: 'payout_initiated', idempotencyKey: `payout_initiated:${id}`, payoutId: id,
    legs: payoutInitiated({ runnerId: input.runnerId, amountMinor }) });
  return { id, amountMinor, recipientRef: account.recipientRef };
}

// ── Outcomes (webhook, provider response, or admin for bank files) ───────────
export async function applyPayoutOutcome(tx: Tx, input: { payoutId: string; outcome: 'paid' | 'failed' | 'reversed'; providerRef?: string | null; reason?: string | null; actorId?: string | null }, now = new Date()) {
  const [p] = await tx.select().from(payouts).where(eq(payouts.id, input.payoutId)).for('update');
  if (!p) throw new PayoutError('unknown_payout', { payoutId: input.payoutId });
  const base = { marketId: p.marketId, currency: p.currency, payoutId: p.id, createdBy: input.actorId ?? null };
  if (input.outcome === 'paid') {
    if (p.status === 'paid' || p.status === 'reversed') return { payout: p, changed: false };
    if (p.status === 'failed') throw new PayoutError('already_failed');
    await tx.update(payouts).set({ status: 'paid', paidAt: now, providerRef: input.providerRef ?? p.providerRef }).where(eq(payouts.id, p.id));
    await post(tx, { ...base, kind: 'payout_settled', idempotencyKey: `payout_settled:${p.id}`, legs: payoutSettled({ amountMinor: p.amountMinor, source: sourceFor(p) }) });
    // Confirmed errands covered by this payout are now fully paid out.
    const items = await tx.select({ errandId: payoutItems.errandId }).from(payoutItems).where(eq(payoutItems.payoutId, p.id));
    if (items.length) {
      const done = await tx.update(errands).set({ status: 'paid_out', version: sql`${errands.version} + 1` })
        // Only this Runner's errands: a referral bonus (25) is tied to the errand of the Runner they invited.
        .where(and(inArray(errands.id, items.map((i) => i.errandId)), eq(errands.status, 'confirmed'), eq(errands.runnerId, p.runnerId))).returning({ id: errands.id });
      for (const d of done) await recordEvent(tx, d.id, 'confirmed', 'paid_out', 'paid_out', 'provider', null, { payoutId: p.id });
    }
    return { payout: p, changed: true };
  }
  if (input.outcome === 'failed') {
    if (p.status === 'failed') return { payout: p, changed: false };
    if (p.status === 'paid' || p.status === 'reversed') throw new PayoutError('already_paid');
    await tx.update(payouts).set({ status: 'failed', failureReason: (input.reason ?? 'failed').slice(0, 200), providerRef: input.providerRef ?? p.providerRef }).where(eq(payouts.id, p.id));
    await post(tx, { ...base, kind: 'payout_failed', idempotencyKey: `payout_failed:${p.id}`, legs: payoutFailed({ runnerId: p.runnerId, amountMinor: p.amountMinor }) });
    return { payout: p, changed: true };
  }
  if (p.status === 'reversed') return { payout: p, changed: false };
  if (p.status !== 'paid') throw new PayoutError('not_paid');
  await tx.update(payouts).set({ status: 'reversed', failureReason: (input.reason ?? 'reversed').slice(0, 200) }).where(eq(payouts.id, p.id));
  await post(tx, { ...base, kind: 'payout_reversed', idempotencyKey: `payout_reversed:${p.id}`, legs: payoutReversed({ runnerId: p.runnerId, amountMinor: p.amountMinor, source: sourceFor(p) }) });
  return { payout: p, changed: true };
}

// ── Nigeria: automated transfers ─────────────────────────────────────────────
/** Pay a Runner everything they're owed now (Q9: NG per errand on confirmation). Safe to call repeatedly. */
export async function payRunnerNow(db: Db, runnerId: string, market: { id: string; currency: string }, provider: PayoutProvider, ctx: ProviderContext) {
  if (provider.mode !== 'automated' || !provider.initiate) throw new PayoutError('not_automated');
  const created = await asSystem(db, 'payouts.create (automated)', (tx) => createPayout(tx, { runnerId, marketId: market.id, currency: market.currency, provider: provider.key, batchId: null }));
  if (!created) return null;
  if (!created.recipientRef) {
    return asSystem(db, 'payouts.no recipient', (tx) => applyPayoutOutcome(tx, { payoutId: created.id, outcome: 'failed', reason: 'no_recipient' })).then(() => ({ id: created.id, status: 'failed' as const }));
  }
  let r: Awaited<ReturnType<NonNullable<PayoutProvider['initiate']>>>;
  try {
    r = await provider.initiate(ctx, { payoutId: created.id, recipientRef: created.recipientRef, amount: { amountMinor: created.amountMinor, currency: market.currency }, narration: 'Errand.markets earnings' });
  } catch (e) {
    // Unknown outcome (network): leave it `processing`; the provider's webhook or a status check settles it.
    await asSystem(db, 'payouts.initiate error', (tx) => tx.update(payouts).set({ status: 'processing', failureReason: String(e).slice(0, 200) }).where(eq(payouts.id, created.id)));
    return { id: created.id, status: 'processing' as const };
  }
  await asSystem(db, 'payouts.initiate result', async (tx) => {
    if (r.status === 'processing') await tx.update(payouts).set({ status: 'processing', providerRef: r.providerRef }).where(eq(payouts.id, created.id));
    else await applyPayoutOutcome(tx, { payoutId: created.id, outcome: r.status, providerRef: r.providerRef, reason: r.reason });
  });
  return { id: created.id, status: r.status };
}

/** Runners in a market with money waiting, an account, and nothing in flight (sweeper + batch builder). */
export async function runnersOwed(db: Db, marketId: string) {
  const rows = (await db.execute(sql`
    select a.owner_id as runner_id from ledger_balances a
    join payout_accounts pa on pa.user_id = a.owner_id and pa.status = 'active'
    where a.market_id = ${marketId} and a.purpose = 'runner_payable' and a.owner_type = 'user' and a.balance > 0
      and not exists (select 1 from payouts p where p.runner_id = a.owner_id and p.status in ('pending', 'in_batch', 'processing'))`)) as unknown as { runner_id: string }[];
  return rows.map((r) => r.runner_id);
}

// ── Bank batches (Saint Vincent today) ───────────────────────────────────────
export const BATCH_FORMAT = 'generic_csv_v1';
export type BatchSchedule = { weekdays: number[]; hour: number };
/** Q9 default: twice weekly, Monday and Thursday from 09:00 market time. A market can set its own. */
export const DEFAULT_BATCH_SCHEDULE: BatchSchedule = { weekdays: [1, 4], hour: 9 };

/** Is a scheduled batch due now (right weekday/hour in the market's timezone, none created today)? */
export async function batchDue(db: Db, market: { id: string; timezone: string; payoutBatchSchedule?: BatchSchedule | null }, now = new Date()) {
  const schedule = market.payoutBatchSchedule ?? DEFAULT_BATCH_SCHEDULE;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: market.timezone, weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map((p) => [p.type, p.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday!);
  if (!schedule.weekdays.includes(weekday) || Number(parts.hour) < schedule.hour) return false;
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const [r] = (await db.execute(sql`select count(*)::int as n from payout_batches where market_id = ${market.id}
    and (created_at at time zone ${market.timezone})::date = ${today}::date`)) as unknown as [{ n: number }];
  return r.n === 0;
}

/** Build a draft batch: one payout per Runner who is owed money. Returns null when nobody is owed. */
export async function createDraftBatch(db: Db, market: { id: string; currency: string }, createdBy: string | null) {
  const owed = await runnersOwed(db, market.id);
  if (!owed.length) return null;
  return asSystem(db, 'payouts.createDraftBatch', async (tx) => {
    const batchId = uuidv7();
    // A finance admin who builds a batch by hand gives the first approval by doing so; the scheduler needs two.
    await tx.insert(payoutBatches).values({ id: batchId, marketId: market.id, currency: market.currency, exportFormat: BATCH_FORMAT, createdBy, approvedBy: createdBy });
    let total = 0n, count = 0;
    for (const runnerId of owed) {
      const p = await createPayout(tx, { runnerId, marketId: market.id, currency: market.currency, provider: 'bank_batch', batchId });
      if (p) { total += p.amountMinor; count++; }
    }
    if (!count) { await tx.update(payoutBatches).set({ status: 'cancelled' }).where(eq(payoutBatches.id, batchId)); return null; }
    await tx.update(payoutBatches).set({ totalMinor: total, itemCount: count }).where(eq(payoutBatches.id, batchId));
    return { batchId, totalMinor: total, itemCount: count };
  });
}

type AdminScope = 'all' | string[];
async function lockBatch(tx: Tx, batchId: string, scope: AdminScope) {
  const [b] = await tx.select().from(payoutBatches).where(eq(payoutBatches.id, batchId)).for('update');
  if (!b) throw new PayoutError('not_found');
  if (scope !== 'all' && !scope.includes(b.marketId)) throw new PayoutError('out_of_scope');
  return b;
}
const audit = (tx: Tx, adminId: string, marketId: string, action: string, id: string, data: Record<string, unknown> = {}) =>
  tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
    values (${adminId}, ${marketId}, ${action}, 'payout_batch', ${id}, ${JSON.stringify(data)}::jsonb)`);

/** Four-eyes (Q9): two different people. A hand-made batch already carries its creator's approval. */
export async function approveBatch(db: Db, input: { adminId: string; scope: AdminScope; batchId: string }, now = new Date()) {
  return asSystem(db, 'payouts.approveBatch (finance, scope checked)', async (tx) => {
    const b = await lockBatch(tx, input.batchId, input.scope);
    if (b.status !== 'draft') throw new PayoutError('wrong_status', { status: b.status });
    if (b.approvedBy === input.adminId) throw new PayoutError('same_approver');
    if (!b.approvedBy) await tx.update(payoutBatches).set({ approvedBy: input.adminId }).where(eq(payoutBatches.id, b.id));
    else await tx.update(payoutBatches).set({ secondApprovedBy: input.adminId, status: 'approved', approvedAt: now }).where(eq(payoutBatches.id, b.id));
    await audit(tx, input.adminId, b.marketId, b.approvedBy ? 'payout_batch.approved' : 'payout_batch.first_approval', b.id);
    return { approved: !!b.approvedBy };
  });
}

/** Generate the bank file (after both approvals), store it privately, record its SHA-256. */
export async function exportBatch(db: Db, input: { adminId: string; scope: AdminScope; batchId: string }, provider: PayoutProvider, ctx: ProviderContext, store: ObjectStore, now = new Date()) {
  if (!provider.buildBatchFile) throw new PayoutError('not_batch');
  const b = await asSystem(db, 'payouts.export check', async (tx) => {
    const b = await lockBatch(tx, input.batchId, input.scope);
    if (b.status !== 'approved' && b.status !== 'exported') throw new PayoutError('wrong_status', { status: b.status });
    return b;
  });
  const rows = await db.select({ p: payouts, a: payoutAccounts }).from(payouts).innerJoin(payoutAccounts, eq(payoutAccounts.id, payouts.payoutAccountId))
    .where(and(eq(payouts.batchId, b.id), eq(payouts.status, 'in_batch'))).orderBy(payouts.id);
  const items: BatchItem[] = rows.map(({ p, a }) => ({
    payoutId: p.id, beneficiaryName: a.accountName, bankName: a.bankName, bankCode: a.bankCode, branchCode: a.branchCode,
    accountNumber: decryptField(a.accountNumberEnc), amount: { amountMinor: p.amountMinor, currency: p.currency },
  }));
  const file = await provider.buildBatchFile(ctx, { batchId: b.id, items });
  const sha = createHash('sha256').update(file.bytes).digest('hex');
  const path = `${ctx.market.code.toLowerCase()}/payout-batches/${file.filename}`;
  await store.put(path, file.bytes, file.contentType);
  await asSystem(db, 'payouts.export record', async (tx) => {
    await tx.update(payoutBatches).set({ status: 'exported', exportPath: path, exportSha256: sha, exportedAt: now }).where(eq(payoutBatches.id, b.id));
    await audit(tx, input.adminId, b.marketId, 'payout_batch.exported', b.id, { sha256: sha, items: items.length });
  });
  return { path, sha256: sha, filename: file.filename };
}

export async function markBatchSubmitted(db: Db, input: { adminId: string; scope: AdminScope; batchId: string }, now = new Date()) {
  return asSystem(db, 'payouts.submitted (finance, scope checked)', async (tx) => {
    const b = await lockBatch(tx, input.batchId, input.scope);
    if (b.status !== 'exported') throw new PayoutError('wrong_status', { status: b.status });
    await tx.update(payoutBatches).set({ status: 'submitted', submittedAt: now }).where(eq(payoutBatches.id, b.id));
    await audit(tx, input.adminId, b.marketId, 'payout_batch.submitted', b.id);
  });
}

/** After the bank confirms: mark one line paid or failed. The batch settles when every line is decided. */
export async function markBatchLine(db: Db, input: { adminId: string; scope: AdminScope; payoutId: string; outcome: 'paid' | 'failed'; reason: string | null }, now = new Date()) {
  return asSystem(db, 'payouts.markLine (finance, scope checked)', async (tx) => {
    const [p] = await tx.select().from(payouts).where(eq(payouts.id, input.payoutId));
    if (!p?.batchId) throw new PayoutError('not_found');
    const b = await lockBatch(tx, p.batchId, input.scope);
    if (b.status !== 'submitted' && b.status !== 'partially_settled') throw new PayoutError('wrong_status', { status: b.status });
    const r = await applyPayoutOutcome(tx, { payoutId: p.id, outcome: input.outcome, reason: input.reason, actorId: input.adminId }, now);
    const lines = await tx.select({ status: payouts.status }).from(payouts).where(eq(payouts.batchId, b.id));
    const open = lines.some((l) => (IN_FLIGHT as readonly string[]).includes(l.status));
    if (!open) await tx.update(payoutBatches).set({ status: lines.every((l) => l.status === 'paid') ? 'settled' : 'partially_settled', settledAt: now }).where(eq(payoutBatches.id, b.id));
    await audit(tx, input.adminId, b.marketId, `payout.${input.outcome}`, b.id, { payoutId: p.id, reason: input.reason });
    return { ...r, runnerId: p.runnerId, batchDone: !open };
  });
}

/** Cancel before the file is uploaded: every line fails back to the Runners' available balance. */
export async function cancelBatch(db: Db, input: { adminId: string; scope: AdminScope; batchId: string }) {
  return asSystem(db, 'payouts.cancelBatch (finance, scope checked)', async (tx) => {
    const b = await lockBatch(tx, input.batchId, input.scope);
    if (!['draft', 'approved', 'exported'].includes(b.status)) throw new PayoutError('wrong_status', { status: b.status });
    const lines = await tx.select({ id: payouts.id }).from(payouts).where(and(eq(payouts.batchId, b.id), eq(payouts.status, 'in_batch')));
    for (const l of lines) await applyPayoutOutcome(tx, { payoutId: l.id, outcome: 'failed', reason: 'batch_cancelled', actorId: input.adminId });
    await tx.update(payoutBatches).set({ status: 'cancelled' }).where(eq(payoutBatches.id, b.id));
    await audit(tx, input.adminId, b.marketId, 'payout_batch.cancelled', b.id);
  });
}

// ── Admin reads (caller has checked finance permission; scope filters markets) ──
export async function listBatches(db: Db, scope: AdminScope) {
  const q = db.select().from(payoutBatches);
  return (scope === 'all' ? q : q.where(inArray(payoutBatches.marketId, scope.length ? scope : ['00000000-0000-0000-0000-000000000000']))).orderBy(desc(payoutBatches.createdAt)).limit(50);
}
export async function batchDetail(db: Db, scope: AdminScope, batchId: string) {
  const [b] = await db.select().from(payoutBatches).where(eq(payoutBatches.id, batchId));
  if (!b || (scope !== 'all' && !scope.includes(b.marketId))) return null;
  const lines = await db.select({
    id: payouts.id, status: payouts.status, amountMinor: payouts.amountMinor, failureReason: payouts.failureReason, runnerId: payouts.runnerId, runnerName: users.displayName,
    bankName: payoutAccounts.bankName, last4: payoutAccounts.accountNumberLast4, accountName: payoutAccounts.accountName,
  }).from(payouts).innerJoin(payoutAccounts, eq(payoutAccounts.id, payouts.payoutAccountId)).innerJoin(users, eq(users.id, payouts.runnerId))
    .where(eq(payouts.batchId, b.id)).orderBy(payouts.id);
  return { batch: b, lines };
}
/** Automated payouts that need a look (failed or stuck processing). */
export async function payoutsNeedingAttention(db: Db, scope: AdminScope) {
  const conds = [isNull(payouts.batchId), inArray(payouts.status, ['failed', 'processing', 'reversed'])];
  if (scope !== 'all') conds.push(inArray(payouts.marketId, scope.length ? scope : ['00000000-0000-0000-0000-000000000000']));
  return db.select({ p: payouts, name: users.displayName }).from(payouts).innerJoin(users, eq(users.id, payouts.runnerId)).where(and(...conds)).orderBy(desc(payouts.createdAt)).limit(100);
}
export type { PayoutRow };
