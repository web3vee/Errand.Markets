/**
 * Tips (docs/architecture/20): after a finished errand, the customer can add a tip for the Runner. It's
 * paid through checkout like a top-up (purpose `tip`) and, once the provider confirms it, released
 * whole to the Runner's earnings: no commission, no service fee. One tip per errand.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims } from '../../../db/client';
import { errands, errandTips, marketFeeSchedules, paymentIntents } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { cleanTipNote, tipCap, tipWindowOpen } from './domain/tips';
import { PaymentError } from './service';

/** The tip limit for an errand (its fee schedule's, or its price). */
export async function tipLimitFor(db: Db, e: { priceMinor: bigint; feeScheduleId: string | null }) {
  const [f] = e.feeScheduleId ? await db.select({ max: marketFeeSchedules.tipMaxMinor }).from(marketFeeSchedules).where(eq(marketFeeSchedules.id, e.feeScheduleId)) : [];
  return tipCap(e.priceMinor, f?.max ?? null);
}

/**
 * Customer chose a tip (and maybe a note): create (or resume) its payment. An unpaid tip of another amount or note is replaced;
 * if its old checkout is paid after all, that money is refunded. The caller then opens checkout.
 */
export async function beginTipFunding(db: Db, input: { customerId: string; errandId: string; amountMinor: bigint; note?: string | null; provider: string }, now = new Date()) {
  if (input.amountMinor <= 0n) throw new PaymentError('tip_invalid');
  const note = cleanTipNote(input.note);
  return asSystem(db, 'payments.beginTip (owner checked)', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
    if (!e || e.customerId !== input.customerId) throw new PaymentError('not_found');
    if (!tipWindowOpen(e, now)) throw new PaymentError('tip_closed');
    const [f] = e.feeScheduleId ? await tx.select({ max: marketFeeSchedules.tipMaxMinor }).from(marketFeeSchedules).where(eq(marketFeeSchedules.id, e.feeScheduleId)) : [];
    if (input.amountMinor > tipCap(e.priceMinor, f?.max ?? null)) throw new PaymentError('tip_too_much');
    const [live] = await tx.select().from(errandTips).where(and(eq(errandTips.errandId, e.id), inArray(errandTips.status, ['pending', 'paid']))).for('update');
    if (live?.status === 'paid') throw new PaymentError('already_tipped');
    if (live) {
      const [i] = live.paymentIntentId ? await tx.select().from(paymentIntents).where(eq(paymentIntents.id, live.paymentIntentId)) : [];
      if (i && live.amountMinor === input.amountMinor && live.note === note && i.provider === input.provider && (i.status === 'pending' || i.status === 'created') && i.checkoutUrl) {
        return { intent: i, reuse: true };
      }
      await tx.update(errandTips).set({ status: 'cancelled' }).where(eq(errandTips.id, live.id));
      if (i && (i.status === 'pending' || i.status === 'created')) await tx.update(paymentIntents).set({ status: 'expired', failureReason: 'tip_replaced' }).where(eq(paymentIntents.id, i.id));
    }
    const tipId = uuidv7();
    await tx.insert(errandTips).values({ id: tipId, marketId: e.marketId, errandId: e.id, customerId: e.customerId, runnerId: e.runnerId!, amountMinor: input.amountMinor, currency: e.currency, note });
    const [intent] = await tx.insert(paymentIntents).values({
      id: uuidv7(), marketId: e.marketId, errandId: e.id, customerId: e.customerId, purpose: 'tip', provider: input.provider,
      amountMinor: input.amountMinor, currency: e.currency, quote: { tipId },
    }).returning();
    await tx.update(errandTips).set({ paymentIntentId: intent!.id }).where(eq(errandTips.id, tipId));
    return { intent: intent!, reuse: false };
  });
}

/** The errand's paid tip, or the one being paid (RLS: the customer, the Runner and staff). */
export async function tipForErrand(db: Db, claims: JwtClaims, errandId: string) {
  const [t] = await asUser(db, claims, (tx) => tx.select().from(errandTips)
    .where(and(eq(errandTips.errandId, errandId), inArray(errandTips.status, ['pending', 'paid']))).orderBy(desc(errandTips.createdAt)).limit(1));
  return t ?? null;
}

/** Tips a Runner has received: the total and the latest few, with the errand's title. */
export async function tipsReceived(db: Db, runnerId: string, limit = 5) {
  return asSystem(db, 'payments.tipsReceived (self)', async (tx) => {
    const [sum] = await tx.select({ total: sql<string>`coalesce(sum(${errandTips.amountMinor}), 0)::text`, n: sql<number>`count(*)::int` })
      .from(errandTips).where(and(eq(errandTips.runnerId, runnerId), eq(errandTips.status, 'paid')));
    const recent = await tx.select({ id: errandTips.id, errandId: errandTips.errandId, title: errands.title, amountMinor: errandTips.amountMinor, note: errandTips.note, paidAt: errandTips.paidAt })
      .from(errandTips).innerJoin(errands, eq(errands.id, errandTips.errandId))
      .where(and(eq(errandTips.runnerId, runnerId), eq(errandTips.status, 'paid'))).orderBy(desc(errandTips.paidAt)).limit(limit);
    return { totalMinor: BigInt(sum?.total ?? '0'), count: sum?.n ?? 0, recent };
  });
}
