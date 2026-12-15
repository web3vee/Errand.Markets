/**
 * Promo codes (docs/architecture/24). Finance makes codes per market; a customer types one when paying
 * for an accepted errand. The discount is frozen on the payment intent and posted when the payment
 * succeeds, together with any credit the customer has.
 */
import { and, count, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { errands, markets, paymentIntents, promoCodes, promoRedemptions } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { applyDiscounts, normaliseCode, PROMO_CODE_RE, promoProblem, promoValue, type PromoProblem, type PromoTerms } from '../pricing/domain/discount';
import { balanceOf } from '../payments/ledger';

export class PromoError extends Error {
  constructor(public readonly code: string) { super(code); }
}
type PromoRow = typeof promoCodes.$inferSelect;
const terms = (p: PromoRow): PromoTerms => ({ ...p, kind: p.kind as PromoTerms['kind'] });

/** Customer credit available in a market's currency, less what unfinished checkouts have set aside. */
export async function creditAvailable(tx: Tx | Db, p: { marketId: string; currency: string; customerId: string; exceptErrandId?: string }) {
  const balance = await balanceOf(tx, { marketId: p.marketId, currency: p.currency, purpose: 'customer_credit', owner: { type: 'user', id: p.customerId } });
  const [held] = await tx.select({ s: sql<string>`coalesce(sum(${paymentIntents.creditMinor}), 0)::text` }).from(paymentIntents)
    .where(and(eq(paymentIntents.customerId, p.customerId), eq(paymentIntents.currency, p.currency), inArray(paymentIntents.status, ['created', 'pending']),
      p.exceptErrandId ? ne(paymentIntents.errandId, p.exceptErrandId) : undefined));
  const left = balance - BigInt(held?.s ?? '0');
  return left > 0n ? left : 0n;
}

/** Look a code up for this customer and errand. Returns the code and what it takes off, or why not. */
export async function promoFor(tx: Tx, p: { marketId: string; customerId: string; errandId: string; code: string; totalMinor: bigint; itemEstimateMinor: bigint; now: Date }):
  Promise<{ ok: true; promo: PromoRow; valueMinor: bigint } | { ok: false; problem: PromoProblem }> {
  const code = normaliseCode(p.code);
  if (!PROMO_CODE_RE.test(code)) return { ok: false, problem: 'promo_unknown' };
  const [promo] = await tx.select().from(promoCodes).where(and(eq(promoCodes.marketId, p.marketId), eq(promoCodes.code, code)));
  if (!promo) return { ok: false, problem: 'promo_unknown' };
  const [uses] = await tx.select({ n: count() }).from(promoRedemptions).where(and(eq(promoRedemptions.promoId, promo.id), isNull(promoRedemptions.releasedAt)));
  const [mine] = await tx.select({ n: count() }).from(promoRedemptions)
    .where(and(eq(promoRedemptions.promoId, promo.id), eq(promoRedemptions.customerId, p.customerId), isNull(promoRedemptions.releasedAt)));
  const [paid] = await tx.select({ n: count() }).from(paymentIntents)
    .where(and(eq(paymentIntents.customerId, p.customerId), eq(paymentIntents.purpose, 'escrow_funding'), eq(paymentIntents.status, 'succeeded'), ne(paymentIntents.errandId, p.errandId)));
  const problem = promoProblem(terms(promo), { now: p.now, uses: uses?.n ?? 0, usedByCustomer: (mine?.n ?? 0) > 0, paidErrandsBefore: paid?.n ?? 0 });
  if (problem) return { ok: false, problem };
  return { ok: true, promo, valueMinor: promoValue(terms(promo), p) };
}

/** Promo + credit for a checkout of `totalMinor`. Throws PromoError when the code can't be used. */
export async function discountsFor(tx: Tx, p: { marketId: string; currency: string; minorUnit: number; customerId: string; errandId: string; code: string | null; totalMinor: bigint; itemEstimateMinor: bigint; now: Date }) {
  let promo: PromoRow | null = null;
  let value = 0n;
  if (p.code) {
    const r = await promoFor(tx, { ...p, code: p.code });
    if (!r.ok) throw new PromoError(r.problem);
    promo = r.promo;
    value = r.valueMinor;
  }
  const credit = await creditAvailable(tx, { ...p, exceptErrandId: p.errandId });
  const d = applyDiscounts({ totalMinor: p.totalMinor, itemEstimateMinor: p.itemEstimateMinor, minorUnit: p.minorUnit, promoMinor: value, creditBalanceMinor: credit });
  return { ...d, promoId: d.promoMinor > 0n ? promo!.id : null };
}

/** What the customer would pay for an accepted errand, for the errand page (nothing is reserved). */
export async function checkoutPreview(db: Db, p: { customerId: string; errandId: string; totalMinor: bigint; code: string | null; now?: Date }) {
  return asSystem(db, 'promos.preview (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, p.errandId));
    if (!e || e.customerId !== p.customerId) return null;
    const [m] = await tx.select({ minorUnit: markets.currencyMinorUnit }).from(markets).where(eq(markets.id, e.marketId));
    try {
      const d = await discountsFor(tx, { marketId: e.marketId, currency: e.currency, minorUnit: m!.minorUnit, customerId: p.customerId, errandId: e.id,
        code: p.code, totalMinor: p.totalMinor, itemEstimateMinor: e.itemEstimateMinor, now: p.now ?? new Date() });
      return { ...d, problem: null as string | null };
    } catch (err) {
      if (!(err instanceof PromoError)) throw err;
      const d = await discountsFor(tx, { marketId: e.marketId, currency: e.currency, minorUnit: m!.minorUnit, customerId: p.customerId, errandId: e.id,
        code: null, totalMinor: p.totalMinor, itemEstimateMinor: e.itemEstimateMinor, now: p.now ?? new Date() });
      return { ...d, problem: err.code };
    }
  });
}

// ── Staff ────────────────────────────────────────────────────────────────────
export type NewPromo = {
  code: string; kind: 'fixed' | 'percent'; amountMinor: bigint | null; percentBps: number | null; maxDiscountMinor: bigint | null;
  startsAt: Date | null; endsAt: Date | null; maxUses: number | null; firstErrandOnly: boolean; note: string | null;
};

export async function createPromo(db: Db, adminId: string, marketId: string, input: NewPromo) {
  const code = normaliseCode(input.code);
  if (!PROMO_CODE_RE.test(code)) throw new PromoError('invalid_code');
  if (input.kind === 'fixed' && !(input.amountMinor && input.amountMinor > 0n)) throw new PromoError('invalid_amount');
  if (input.kind === 'percent' && !(input.percentBps && input.percentBps >= 1 && input.percentBps <= 10000)) throw new PromoError('invalid_percent');
  if (input.startsAt && input.endsAt && input.endsAt <= input.startsAt) throw new PromoError('invalid_dates');
  if (input.maxUses !== null && !(input.maxUses > 0)) throw new PromoError('invalid_uses');
  return asSystem(db, 'promos.create (finance)', async (tx) => {
    const [taken] = await tx.select({ id: promoCodes.id }).from(promoCodes).where(and(eq(promoCodes.marketId, marketId), eq(promoCodes.code, code)));
    if (taken) throw new PromoError('code_taken');
    const id = uuidv7();
    await tx.insert(promoCodes).values({
      id, marketId, code, kind: input.kind, amountMinor: input.kind === 'fixed' ? input.amountMinor : null,
      percentBps: input.kind === 'percent' ? input.percentBps : null, maxDiscountMinor: input.kind === 'percent' ? input.maxDiscountMinor : null,
      startsAt: input.startsAt, endsAt: input.endsAt, maxUses: input.maxUses, firstErrandOnly: input.firstErrandOnly, note: input.note?.slice(0, 200) || null, createdBy: adminId,
    });
    return id;
  });
}

export async function setPromoActive(db: Db, id: string, marketIds: string[] | null, active: boolean) {
  await asSystem(db, 'promos.setActive (finance)', (tx) => tx.update(promoCodes).set({ active })
    .where(and(eq(promoCodes.id, id), marketIds ? inArray(promoCodes.marketId, marketIds) : undefined)));
}

/** Codes for the staff page, newest first, with how often each was used and what it gave away. */
export async function listPromos(db: Db, marketIds: string[] | null) {
  return asSystem(db, 'promos.list (finance)', async (tx) => {
    const rows = await tx.select().from(promoCodes).where(marketIds ? inArray(promoCodes.marketId, marketIds) : undefined).orderBy(desc(promoCodes.createdAt)).limit(200);
    if (!rows.length) return [];
    const used = await tx.select({ promoId: promoRedemptions.promoId, n: count(), total: sql<string>`coalesce(sum(${promoRedemptions.amountMinor}), 0)::text` })
      .from(promoRedemptions).where(and(inArray(promoRedemptions.promoId, rows.map((r) => r.id)), isNull(promoRedemptions.releasedAt))).groupBy(promoRedemptions.promoId);
    const by = new Map(used.map((u) => [u.promoId, u]));
    return rows.map((r) => ({ ...r, uses: by.get(r.id)?.n ?? 0, givenMinor: BigInt(by.get(r.id)?.total ?? '0') }));
  });
}

/** Marketing spend per market and currency since `from`: promo discounts, referral credit and bonuses, net of returns. */
export async function marketingSpend(db: Db, marketIds: string[] | null, from: Date) {
  return asSystem(db, 'promos.spend (finance)', async (tx) => (await tx.execute(sql`
    select a.market_id, a.currency, t.kind,
      sum(case when e.side = 'debit' then e.amount_minor else -e.amount_minor end)::text as net
    from ledger_entries e join ledger_accounts a on a.id = e.account_id join ledger_transactions t on t.id = e.transaction_id
    where a.purpose = 'marketing_expense' and t.created_at >= ${from.toISOString()}
      ${marketIds ? sql`and a.market_id in (${sql.join(marketIds.map((m) => sql`${m}`), sql`, `)})` : sql``}
    group by a.market_id, a.currency, t.kind order by a.market_id, t.kind`) as unknown as { market_id: string; currency: string; kind: string; net: string }[])
    .map((r) => ({ marketId: r.market_id, currency: r.currency, kind: r.kind, netMinor: BigInt(r.net) })));
}
