/**
 * Tips (docs/architecture/20): after confirming an errand, the customer can thank their Runner with money.
 *
 * - Any amount up to the market's maximum (presets are only suggestions); all of it goes to the Runner.
 * - Paid through the market's normal checkout (payment_intents.purpose = 'tip'); applied by
 *   applyTipPaid in ./service on a verified payment, then paid out like any other earnings.
 * - At most one tip is paid per errand, and one waits at checkout at a time (a new amount replaces it).
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { errands, paymentIntents, tips } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { cleanTipNote, tipAmountError, TIPPABLE_STATUSES, tipWindowOpen, type TipSettings } from './domain/tips';
import { PaymentError } from './service';

export type BeginTipInput = {
  customerId: string; errandId: string; amountMinor: bigint | null; note: string | null; provider: string; settings: TipSettings | null | undefined;
};

/**
 * Customer starts (or resumes) paying a tip. Reuses the waiting checkout when nothing changed; a new
 * amount or note replaces the waiting tip. The caller then asks the provider for a checkout.
 */
export async function beginTip(db: Db, input: BeginTipInput, now = new Date()) {
  const bad = tipAmountError(input.amountMinor, input.settings);
  if (bad) throw new PaymentError(bad);
  const amountMinor = input.amountMinor!;
  const note = cleanTipNote(input.note);
  return asSystem(db, 'tips.begin (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
    if (!e || e.customerId !== input.customerId || !e.runnerId) throw new PaymentError('not_found');
    if (!(TIPPABLE_STATUSES as readonly string[]).includes(e.status)) throw new PaymentError('wrong_status', { status: e.status });
    if (!tipWindowOpen(e.confirmedAt, now)) throw new PaymentError('tip_closed');
    const [live] = await tx.select().from(tips).where(and(eq(tips.errandId, e.id), inArray(tips.status, ['pending', 'paid']))).for('update');
    if (live?.status === 'paid') throw new PaymentError('already_tipped');
    if (live) {
      const [i] = live.paymentIntentId ? await tx.select().from(paymentIntents).where(eq(paymentIntents.id, live.paymentIntentId)) : [];
      const same = live.amountMinor === amountMinor && live.note === note && i?.provider === input.provider;
      if (same && i && (i.status === 'created' || i.status === 'pending') && i.checkoutUrl) return { intent: i, tipId: live.id, reuse: true };
      // Replaced: the old checkout can no longer pay this tip (if it does anyway, it is refunded).
      await tx.update(tips).set({ status: 'cancelled' }).where(eq(tips.id, live.id));
      if (i && (i.status === 'created' || i.status === 'pending')) {
        await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'tip_replaced' }).where(eq(paymentIntents.id, i.id));
      }
    }
    const tipId = uuidv7();
    const [intent] = await tx.insert(paymentIntents).values({
      id: uuidv7(), marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'tip', provider: input.provider,
      amountMinor, currency: e.currency, quote: { tipId },
    }).returning();
    await tx.insert(tips).values({
      id: tipId, marketId: e.marketId, errandId: e.id, customerId: e.customerId, runnerId: e.runnerId, amountMinor, currency: e.currency, note, paymentIntentId: intent!.id,
    });
    return { intent: intent!, tipId, reuse: false };
  });
}

/** The tip on one errand that is paid or waiting at checkout, as this viewer may see it (RLS: customer, Runner, admins). */
export async function tipForErrand(db: Db, claims: JwtClaims, errandId: string) {
  const rows = await asUser(db, claims, (tx) => tx.select().from(tips)
    .where(and(eq(tips.errandId, errandId), inArray(tips.status, ['pending', 'paid', 'refunded']))).orderBy(desc(tips.createdAt)).limit(1));
  return rows[0] ?? null;
}

/** A Runner's paid tips in one market: all-time total and count, and the most recent ones with their errand. */
export async function tipsForRunner(db: Db, runnerId: string, marketId: string, limit = 10) {
  return asSystem(db, 'tips.forRunner (own tips)', async (tx) => {
    const [total] = (await tx.execute(sql`select coalesce(sum(amount_minor), 0)::text as total, count(*)::int as n from tips
      where runner_id = ${runnerId} and market_id = ${marketId} and status = 'paid'`)) as unknown as [{ total: string; n: number }];
    const recent = await tx.select({ id: tips.id, errandId: tips.errandId, title: errands.title, amountMinor: tips.amountMinor, note: tips.note, paidAt: tips.paidAt })
      .from(tips).innerJoin(errands, eq(errands.id, tips.errandId))
      .where(and(eq(tips.runnerId, runnerId), eq(tips.marketId, marketId), eq(tips.status, 'paid'))).orderBy(desc(tips.paidAt)).limit(limit);
    return { totalMinor: BigInt(total.total), count: total.n, recent };
  });
}
