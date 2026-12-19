/**
 * Monthly invoices for invoice-billed businesses (docs/architecture/22).
 *
 * - Finance staff turn invoice billing on for a business, with a credit limit and payment terms.
 * - On the 1st of each month (market time) the sweep issues one invoice per business for everything on
 *   its account that isn't invoiced yet: charges and top-ups, less refunds (as credits).
 * - The business pays online (card or bank link, payments/invoice-payments.ts), or by bank transfer that
 *   finance marks paid with the reference. While an invoice is overdue, nothing more can be charged to the account (posters can still pay by card).
 */
import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { businessAccounts, businessInvoiceItems, businessInvoices, businessMembers, errands, marketBilling, markets, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { post } from '../payments/ledger';
import { accountPosition } from '../payments/on-account';
import { expireInvoiceCheckouts } from '../payments/invoice-payments';
import { accountProvider, BILLING_MODES, dueDate, INVOICED_KINDS, invoiceNumber, isOverdue, periodToInvoice, TERMS_CHOICES } from './domain/billing';
import { BusinessError } from './service';

type Scope = 'all' | string[];
const inScope = (scope: Scope, marketId: string) => scope === 'all' || scope.includes(marketId);
const audit = (tx: Parameters<Parameters<typeof asSystem>[2]>[0], a: { actorId: string; marketId: string; action: string; subjectId: string; data: unknown }) =>
  tx.execute(sql`insert into admin_audit_log (actor_id, market_id, action, subject_type, subject_id, data)
    values (${a.actorId}, ${a.marketId}, ${a.action}, 'business_account', ${a.subjectId}, ${JSON.stringify(a.data)}::jsonb)`);

// ── Finance: billing settings ────────────────────────────────────────────────
export async function setBilling(db: Db, input: { adminId: string; scope: Scope; businessId: string; billing: string; creditLimitMinor: bigint | null; termsDays: number | null }, now = new Date()) {
  if (!(BILLING_MODES as readonly string[]).includes(input.billing)) throw new BusinessError('invalid_billing');
  const invoice = input.billing === 'invoice';
  if (invoice && (!input.creditLimitMinor || input.creditLimitMinor <= 0n)) throw new BusinessError('invalid_credit_limit');
  if (invoice && !(TERMS_CHOICES as readonly number[]).includes(input.termsDays ?? -1)) throw new BusinessError('invalid_terms');
  await asSystem(db, 'business.setBilling (finance, scope checked)', async (tx) => {
    const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, input.businessId)).for('update');
    if (!b || !inScope(input.scope, b.marketId)) throw new BusinessError('not_found');
    if (b.status !== 'active' && invoice) throw new BusinessError('closed');
    const values = invoice
      ? { billing: 'invoice', creditLimitMinor: input.creditLimitMinor, termsDays: input.termsDays }
      : { billing: 'card', creditLimitMinor: null, termsDays: null };
    await tx.update(businessAccounts).set({ ...values, billingSetBy: input.adminId, billingSetAt: now }).where(eq(businessAccounts.id, b.id));
    await audit(tx, { actorId: input.adminId, marketId: b.marketId, action: 'business.billing_set', subjectId: b.id,
      data: { billing: values.billing, creditLimitMinor: values.creditLimitMinor?.toString() ?? null, termsDays: values.termsDays } });
  });
}

// ── Issuing ──────────────────────────────────────────────────────────────────
type Movement = { transaction_id: string; errand_id: string; kind: string; net: string; created_at: Date | string };

/** Movements on a business's account before `cutoff` that no invoice covers yet. */
async function unbilled(tx: Parameters<Parameters<typeof asSystem>[2]>[0], businessId: string, cutoff: Date) {
  return (await tx.execute(sql`
    select t.id as transaction_id, t.errand_id, t.kind, t.created_at,
      sum(case when e.side = 'debit' then e.amount_minor else -e.amount_minor end)::text as net
    from ledger_transactions t join ledger_entries e on e.transaction_id = t.id join ledger_accounts a on a.id = e.account_id
    where a.purpose = 'provider_clearing' and a.owner_key = ${accountProvider(businessId)}
      and t.kind in (${sql.join(INVOICED_KINDS.map((k) => sql`${k}`), sql`, `)})
      and t.created_at < ${cutoff.toISOString()}::timestamptz
      and not exists (select 1 from business_invoice_items i where i.ledger_transaction_id = t.id)
    group by t.id, t.errand_id, t.kind, t.created_at
    order by t.created_at`)) as unknown as Movement[];
}

export type IssuedInvoice = { invoiceId: string; businessId: string; marketId: string; number: string; amountMinor: bigint; dueAt: Date };

/**
 * Issue last month's invoices that are due (once a month per business, from the 1st in market time).
 * A business whose unbilled total isn't positive (say, only refunds) gets none; its credits carry over.
 */
export async function issueInvoices(db: Db, now = new Date(), only?: string[]): Promise<IssuedInvoice[]> {
  const candidates = await asSystem(db, 'business.invoices candidates', (tx) => tx.select({ b: businessAccounts, timeZone: markets.timezone, currency: markets.currencyCode })
    .from(businessAccounts).innerJoin(markets, eq(markets.id, businessAccounts.marketId))
    .where(sql`(${businessAccounts.billing} = 'invoice' or exists (select 1 from ledger_accounts a where a.purpose = 'provider_clearing'
      and a.owner_key = 'invoice:' || ${businessAccounts.id}::text))${only ? sql` and ${businessAccounts.id} in (${sql.join(only.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``}`));
  const out: IssuedInvoice[] = [];
  for (const c of candidates) {
    const { period, cutoff } = periodToInvoice(now, c.timeZone);
    const issued = await asSystem(db, 'business.issueInvoice', async (tx) => {
      await tx.select({ id: businessAccounts.id }).from(businessAccounts).where(eq(businessAccounts.id, c.b.id)).for('update');
      const [done] = await tx.select({ id: businessInvoices.id }).from(businessInvoices).where(and(eq(businessInvoices.businessId, c.b.id), eq(businessInvoices.period, period)));
      if (done) return null;
      const items = await unbilled(tx, c.b.id, cutoff);
      const total = items.reduce((s, i) => s + BigInt(i.net), 0n);
      if (total <= 0n) return null;
      const id = uuidv7();
      const number = invoiceNumber(period, c.b.id);
      const due = dueDate(now, c.b.termsDays ?? 14);
      await tx.insert(businessInvoices).values({ id, businessId: c.b.id, marketId: c.b.marketId, number, period, amountMinor: total, currency: c.currency, issuedAt: now, dueAt: due });
      await tx.insert(businessInvoiceItems).values(items.map((i) => ({ invoiceId: id, ledgerTransactionId: i.transaction_id, errandId: i.errand_id, kind: i.kind, amountMinor: BigInt(i.net), at: new Date(i.created_at) })));
      return { invoiceId: id, businessId: c.b.id, marketId: c.b.marketId, number, amountMinor: total, dueAt: due };
    });
    if (issued) out.push(issued);
  }
  return out;
}

// ── Paying ───────────────────────────────────────────────────────────────────
/** Finance confirms the business paid an invoice by bank transfer: what it owes goes down by the invoice. */
export async function markInvoicePaid(db: Db, input: { adminId: string; scope: Scope; invoiceId: string; reference: string }, now = new Date()) {
  const reference = input.reference.trim();
  if (reference.length < 3 || reference.length > 100) throw new BusinessError('reference_required');
  await asSystem(db, 'business.markInvoicePaid (finance, scope checked)', async (tx) => {
    const [i] = await tx.select().from(businessInvoices).where(eq(businessInvoices.id, input.invoiceId)).for('update');
    if (!i || !inScope(input.scope, i.marketId)) throw new BusinessError('not_found');
    if (i.status !== 'open') throw new BusinessError('already_paid');
    await tx.update(businessInvoices).set({ status: 'paid', paidAt: now, paidVia: 'transfer', paidReference: reference, markedPaidBy: input.adminId }).where(eq(businessInvoices.id, i.id));
    // An online checkout someone started is dropped; if it's paid anyway, that money is held for a refund.
    await expireInvoiceCheckouts(tx, i.id, 'paid_by_transfer');
    await post(tx, { marketId: i.marketId, currency: i.currency, kind: 'invoice_paid', idempotencyKey: `invoice_paid:${i.id}`, createdBy: input.adminId, memo: { invoiceId: i.id, reference },
      legs: [
        { purpose: 'bank_operating', owner: { type: 'platform' }, side: 'debit', amountMinor: i.amountMinor },
        { purpose: 'provider_clearing', owner: { type: 'provider', key: accountProvider(i.businessId) }, side: 'credit', amountMinor: i.amountMinor },
      ] });
    await audit(tx, { actorId: input.adminId, marketId: i.marketId, action: 'business.invoice_paid', subjectId: i.businessId, data: { invoiceId: i.id, number: i.number, reference } });
  });
}

/** Invoices that just became overdue: marked so the business's admins are told once. */
export async function newlyOverdue(db: Db, now = new Date()) {
  return asSystem(db, 'business.newlyOverdue', (tx) => tx.update(businessInvoices).set({ overdueNotifiedAt: now })
    .where(and(eq(businessInvoices.status, 'open'), lte(businessInvoices.dueAt, now), isNull(businessInvoices.overdueNotifiedAt)))
    .returning({ invoiceId: businessInvoices.id, businessId: businessInvoices.businessId, marketId: businessInvoices.marketId, number: businessInvoices.number, amountMinor: businessInvoices.amountMinor }));
}

/** Days before the due date that a reminder goes out (27). */
export const DUE_REMINDER_DAYS = 3;

/** Open invoices due within the next few days that haven't been reminded about; marks them (once). */
export async function invoicesDueSoon(db: Db, now = new Date()) {
  const until = new Date(now.getTime() + DUE_REMINDER_DAYS * 86_400_000);
  return asSystem(db, 'business.invoicesDueSoon', (tx) => tx.update(businessInvoices).set({ dueRemindedAt: now })
    .where(and(eq(businessInvoices.status, 'open'), gt(businessInvoices.dueAt, now), lte(businessInvoices.dueAt, until), isNull(businessInvoices.dueRemindedAt)))
    .returning({ invoiceId: businessInvoices.id, businessId: businessInvoices.businessId, marketId: businessInvoices.marketId, number: businessInvoices.number, amountMinor: businessInvoices.amountMinor, dueAt: businessInvoices.dueAt }));
}

/** Bank details printed on invoices for a market (27). Null until finance sets them. */
export async function billingDetails(db: Db, marketId: string) {
  return asSystem(db, 'business.billingDetails', async (tx) => (await tx.select().from(marketBilling).where(eq(marketBilling.marketId, marketId)))[0] ?? null);
}

export async function saveBillingDetails(db: Db, input: { adminId: string; scope: Scope; marketId: string; payeeName: string; bankDetails: string }) {
  if (!inScope(input.scope, input.marketId)) throw new BusinessError('not_found');
  const payeeName = input.payeeName.trim();
  const bankDetails = input.bankDetails.trim();
  if (payeeName.length < 2 || payeeName.length > 100 || bankDetails.length < 5 || bankDetails.length > 500) throw new BusinessError('invalid_bank_details');
  const values = { payeeName, bankDetails, updatedBy: input.adminId, updatedAt: new Date() };
  await asSystem(db, 'business.saveBillingDetails (finance, scope checked)', (tx) => tx.insert(marketBilling).values({ marketId: input.marketId, ...values })
    .onConflictDoUpdate({ target: marketBilling.marketId, set: values }));
}

// ── Reads ────────────────────────────────────────────────────────────────────
export type BillingView = { billing: string; creditLimitMinor: bigint | null; termsDays: number | null; owedMinor: bigint; overdue: boolean };

/** A business's billing and what it owes (for its members and finance; the caller checks who may see it). */
export async function billingFor(db: Db, b: { id: string; marketId: string; currency: string }, now = new Date()): Promise<BillingView> {
  return asSystem(db, 'business.billingFor (caller checked)', async (tx) => {
    const [row] = await tx.select({ billing: businessAccounts.billing, creditLimitMinor: businessAccounts.creditLimitMinor, termsDays: businessAccounts.termsDays })
      .from(businessAccounts).where(eq(businessAccounts.id, b.id));
    return { ...row!, ...(await accountPosition(tx, b, now)) };
  });
}

/** The business's invoices, newest first (RLS: its admins and finance staff). */
export async function listInvoices(db: Db, claims: JwtClaims, businessId: string, now = new Date()) {
  const rows = await asUser(db, claims, (tx) => tx.select().from(businessInvoices).where(eq(businessInvoices.businessId, businessId)).orderBy(desc(businessInvoices.issuedAt)));
  return rows.map((i) => ({ ...i, overdue: isOverdue(i, now) }));
}

/** One invoice with its lines (errand, who posted it, what moved), if the viewer may see it (RLS). */
export async function invoiceDetail(db: Db, claims: JwtClaims, invoiceId: string, now = new Date()) {
  const [i] = await asUser(db, claims, (tx) => tx.select().from(businessInvoices).where(eq(businessInvoices.id, invoiceId)));
  if (!i) return null;
  const lines = await asSystem(db, 'business.invoiceDetail (visibility checked)', (tx) => tx
    .select({ errandId: businessInvoiceItems.errandId, kind: businessInvoiceItems.kind, amountMinor: businessInvoiceItems.amountMinor, at: businessInvoiceItems.at, title: errands.title, postedBy: users.displayName })
    .from(businessInvoiceItems).innerJoin(errands, eq(errands.id, businessInvoiceItems.errandId)).leftJoin(users, eq(users.id, errands.customerId))
    .where(eq(businessInvoiceItems.invoiceId, i.id)).orderBy(asc(businessInvoiceItems.at)));
  const [b] = await asSystem(db, 'business.invoiceDetail name', (tx) => tx.select({ name: businessAccounts.name }).from(businessAccounts).where(eq(businessAccounts.id, i.businessId)));
  return { invoice: { ...i, overdue: isOverdue(i, now) }, businessName: b?.name ?? '', lines };
}

/** Finance: businesses in their markets, with billing and what each owes. */
export async function businessesForFinance(db: Db, scope: Scope, now = new Date()) {
  if (scope !== 'all' && scope.length === 0) return [];
  const rows = await asSystem(db, 'business.forFinance (scope filtered)', (tx) => tx.select({ b: businessAccounts, currency: markets.currencyCode })
    .from(businessAccounts).innerJoin(markets, eq(markets.id, businessAccounts.marketId))
    .where(scope === 'all' ? undefined : inArray(businessAccounts.marketId, scope)).orderBy(asc(businessAccounts.name)).limit(500));
  const out = [];
  for (const r of rows) out.push({ ...r.b, currency: r.currency, ...(await asSystem(db, 'business.position', (tx) => accountPosition(tx, { id: r.b.id, marketId: r.b.marketId, currency: r.currency }, now))) });
  return out;
}

/** Finance: one business's invoices (any status), newest first. */
export async function invoicesForFinance(db: Db, scope: Scope, businessId: string, now = new Date()) {
  const rows = await asSystem(db, 'business.invoicesForFinance (scope checked)', (tx) => tx.select().from(businessInvoices).where(eq(businessInvoices.businessId, businessId)).orderBy(desc(businessInvoices.issuedAt)));
  return rows.filter((i) => inScope(scope, i.marketId)).map((i) => ({ ...i, overdue: isOverdue(i, now) }));
}

/** Who hears about a business's invoices: its current admins. */
export async function businessAdmins(db: Db, businessId: string) {
  const rows = await asSystem(db, 'business.admins (notifications)', (tx) => tx.select({ id: businessMembers.userId, name: businessAccounts.name })
    .from(businessMembers).innerJoin(businessAccounts, eq(businessAccounts.id, businessMembers.businessId))
    .where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.role, 'admin'))));
  return { name: rows[0]?.name ?? '', ids: rows.map((r) => r.id) };
}
