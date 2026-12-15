/**
 * Referrals (docs/architecture/23). Everyone has an invite code. A new person claims one within their
 * first 30 days, before their first paid errand. When their first errand as a customer is confirmed,
 * both get credit; when they complete enough errands as a Runner, the person who invited them gets a
 * bonus (paid out with their earnings if they're a Runner, as credit if not).
 */
import { randomInt } from 'node:crypto';
import { and, count, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { errands, markets, paymentIntents, referralCodes, referralPrograms, referrals, userRoles, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import { creditGranted, referralBonus } from '../payments/domain/postings';
import { balanceOf, post } from '../payments/ledger';

export class ReferralError extends Error {
  constructor(public readonly code: string) { super(code); }
}

export const CLAIM_WINDOW_DAYS = 30;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const DONE = ['confirmed', 'paid_out'] as const;
export const normaliseInvite = (s: string) => s.trim().toUpperCase().replace(/[\s-]+/g, '');

async function programFor(tx: Tx, marketId: string) {
  return (await tx.select().from(referralPrograms).where(eq(referralPrograms.marketId, marketId)))[0] ?? null;
}
export const referralProgram = (db: Db, marketId: string) => asSystem(db, 'referrals.program', (tx) => programFor(tx, marketId));

export async function saveProgram(db: Db, adminId: string, marketId: string, p: { active: boolean; rewardMinor: bigint | null; runnerBonusMinor: bigint | null; runnerErrands: number; maxPerReferrer: number }) {
  if (p.rewardMinor !== null && p.rewardMinor <= 0n) throw new ReferralError('invalid_amount');
  if (p.runnerBonusMinor !== null && p.runnerBonusMinor <= 0n) throw new ReferralError('invalid_amount');
  if (!(p.runnerErrands >= 1 && p.runnerErrands <= 50) || !(p.maxPerReferrer >= 1 && p.maxPerReferrer <= 1000)) throw new ReferralError('invalid_limits');
  await asSystem(db, 'referrals.saveProgram (finance)', (tx) => tx.insert(referralPrograms).values({ marketId, ...p, updatedBy: adminId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: referralPrograms.marketId, set: { ...p, updatedBy: adminId, updatedAt: new Date() } }));
}

async function codeFor(tx: Tx, userId: string) {
  const [have] = await tx.select({ code: referralCodes.code }).from(referralCodes).where(eq(referralCodes.userId, userId));
  if (have) return have.code;
  for (let i = 0; i < 10; i++) {
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const ins = await tx.insert(referralCodes).values({ userId, code }).onConflictDoNothing().returning({ code: referralCodes.code });
    if (ins.length) return ins[0]!.code;
    const [mine] = await tx.select({ code: referralCodes.code }).from(referralCodes).where(eq(referralCodes.userId, userId));
    if (mine) return mine.code;
  }
  throw new ReferralError('no_code');
}

/** Why this person can't claim an invite now, or null. */
async function claimProblem(tx: Tx, user: typeof users.$inferSelect, now: Date) {
  if (!user.phoneE164) return 'phone_required';
  if (now.getTime() - user.createdAt.getTime() > CLAIM_WINDOW_DAYS * 86_400_000) return 'too_late';
  const [r] = await tx.select({ id: referrals.id }).from(referrals).where(eq(referrals.referredId, user.id));
  if (r) return 'already_invited';
  const [paid] = await tx.select({ n: count() }).from(paymentIntents)
    .where(and(eq(paymentIntents.customerId, user.id), eq(paymentIntents.purpose, 'escrow_funding'), eq(paymentIntents.status, 'succeeded')));
  const [ran] = await tx.select({ n: count() }).from(errands).where(and(eq(errands.runnerId, user.id), inArray(errands.status, [...DONE])));
  if ((paid?.n ?? 0) > 0 || (ran?.n ?? 0) > 0) return 'not_new';
  return null;
}

/** The invite page: my code, my credit, who I've invited, and whether I can still claim someone's code. */
export async function myReferrals(db: Db, userId: string, now = new Date()) {
  return asSystem(db, 'referrals.mine (self)', async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, userId));
    if (!u) throw new ReferralError('not_found');
    const [m] = await tx.select({ currency: markets.currencyCode }).from(markets).where(eq(markets.id, u.marketId));
    const program = await programFor(tx, u.marketId);
    const code = await codeFor(tx, userId);
    const invited = await tx.select({ referredId: referrals.referredId, name: users.displayName, createdAt: referrals.createdAt,
      customerRewardedAt: referrals.customerRewardedAt, runnerRewardedAt: referrals.runnerRewardedAt })
      .from(referrals).innerJoin(users, eq(users.id, referrals.referredId)).where(eq(referrals.referrerId, userId)).orderBy(desc(referrals.createdAt)).limit(100);
    const [by] = await tx.select({ name: users.displayName, rewardedAt: referrals.customerRewardedAt }).from(referrals)
      .innerJoin(users, eq(users.id, referrals.referrerId)).where(eq(referrals.referredId, userId));
    const credit = await balanceOf(tx, { marketId: u.marketId, currency: m!.currency, purpose: 'customer_credit', owner: { type: 'user', id: userId } });
    return { code, program, invited, invitedBy: by ?? null, creditMinor: credit, canClaim: program?.active ? (await claimProblem(tx, u, now)) === null : false };
  });
}

/** The public invite page. Null when the code doesn't exist, isn't for this market, or the program is off. */
export async function inviteFor(db: Db, marketId: string, rawCode: string) {
  const code = normaliseInvite(rawCode);
  if (!/^[A-Z0-9]{6,12}$/.test(code)) return null;
  return asSystem(db, 'referrals.invite (public)', async (tx) => {
    const [r] = await tx.select({ userId: referralCodes.userId, name: users.displayName, marketId: users.marketId, status: users.status })
      .from(referralCodes).innerJoin(users, eq(users.id, referralCodes.userId)).where(eq(referralCodes.code, code));
    if (!r || r.marketId !== marketId || r.status !== 'active') return null;
    const program = await programFor(tx, marketId);
    if (!program?.active) return null;
    return { code, firstName: (r.name ?? '').split(/\s+/)[0] ?? '', rewardMinor: program.rewardMinor };
  });
}

/** A new person enters the code of whoever invited them. */
export async function claimReferral(db: Db, userId: string, rawCode: string, now = new Date()) {
  const code = normaliseInvite(rawCode);
  return asSystem(db, 'referrals.claim (self)', async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!u) throw new ReferralError('not_found');
    const program = await programFor(tx, u.marketId);
    if (!program?.active) throw new ReferralError('program_off');
    const [owner] = await tx.select({ userId: referralCodes.userId, marketId: users.marketId, status: users.status })
      .from(referralCodes).innerJoin(users, eq(users.id, referralCodes.userId)).where(eq(referralCodes.code, code));
    if (!owner || owner.marketId !== u.marketId || owner.status !== 'active') throw new ReferralError('unknown_code');
    if (owner.userId === userId) throw new ReferralError('own_code');
    const problem = await claimProblem(tx, u, now);
    if (problem) throw new ReferralError(problem);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'referrer:' + owner.userId}))`);
    const [n] = await tx.select({ n: count() }).from(referrals).where(eq(referrals.referrerId, owner.userId));
    if ((n?.n ?? 0) >= program.maxPerReferrer) throw new ReferralError('referrer_full');
    await tx.insert(referrals).values({ id: uuidv7(), marketId: u.marketId, referrerId: owner.userId, referredId: userId, createdAt: now });
    return { referrerId: owner.userId };
  });
}

export type ReferralReward = { userId: string; marketId: string; amountMinor: bigint; kind: 'credit' | 'bonus'; reason: 'invited' | 'inviter' | 'runner' };

/**
 * After an errand is confirmed: reward its customer's invite (first confirmed errand) and its Runner's
 * (Nth confirmed errand as a Runner). Idempotent; safe to call again from the sweep.
 */
export async function settleReferrals(db: Db, errandId: string, now = new Date()): Promise<ReferralReward[]> {
  return asSystem(db, 'referrals.settle', async (tx) => {
    const [e] = await tx.select().from(errands).where(eq(errands.id, errandId));
    if (!e || !(DONE as readonly string[]).includes(e.status)) return [];
    const program = await programFor(tx, e.marketId);
    if (!program?.active) return [];
    const out: ReferralReward[] = [];
    const base = { marketId: e.marketId, currency: e.currency, errandId: e.id };

    if (program.rewardMinor) {
      const [r] = await tx.select().from(referrals).where(and(eq(referrals.referredId, e.customerId), isNull(referrals.customerRewardedAt))).for('update');
      if (r && r.marketId === e.marketId) {
        for (const [userId, reason] of [[r.referredId, 'invited'], [r.referrerId, 'inviter']] as const) {
          await post(tx, { ...base, kind: 'referral_credit', idempotencyKey: `referral_credit:${r.id}:${userId}`, memo: { referralId: r.id },
            legs: creditGranted({ userId, amountMinor: program.rewardMinor }) });
          out.push({ userId, marketId: e.marketId, amountMinor: program.rewardMinor, kind: 'credit', reason });
        }
        await tx.update(referrals).set({ customerRewardedAt: now, customerErrandId: e.id }).where(eq(referrals.id, r.id));
      }
    }
    if (program.runnerBonusMinor && e.runnerId) {
      const [r] = await tx.select().from(referrals).where(and(eq(referrals.referredId, e.runnerId), isNull(referrals.runnerRewardedAt))).for('update');
      const [done] = r ? await tx.select({ n: count() }).from(errands).where(and(eq(errands.runnerId, e.runnerId), inArray(errands.status, [...DONE]))) : [];
      if (r && r.marketId === e.marketId && (done?.n ?? 0) >= program.runnerErrands) {
        const [role] = await tx.select({ s: userRoles.status }).from(userRoles).where(and(eq(userRoles.userId, r.referrerId), eq(userRoles.role, 'runner'), eq(userRoles.status, 'active')));
        const amountMinor = program.runnerBonusMinor;
        if (role) {
          await post(tx, { ...base, kind: 'referral_bonus', idempotencyKey: `referral_bonus:${r.id}`, memo: { referralId: r.id }, legs: referralBonus({ runnerId: r.referrerId, amountMinor }) });
        } else {
          await post(tx, { ...base, kind: 'referral_credit', idempotencyKey: `referral_bonus:${r.id}`, memo: { referralId: r.id }, legs: creditGranted({ userId: r.referrerId, amountMinor }) });
        }
        await tx.update(referrals).set({ runnerRewardedAt: now, runnerErrandId: e.id }).where(eq(referrals.id, r.id));
        out.push({ userId: r.referrerId, marketId: e.marketId, amountMinor, kind: role ? 'bonus' : 'credit', reason: 'runner' });
      }
    }
    return out;
  });
}

/** Confirmed errands whose referral reward hasn't been given yet (the sweep's catch-up). */
export async function referralsDue(db: Db, limit = 100) {
  return asSystem(db, 'referrals.due', async (tx) => {
    const rows = await tx.select({ id: errands.id }).from(errands)
      .innerJoin(referrals, or(
        and(eq(referrals.referredId, errands.customerId), isNull(referrals.customerRewardedAt)),
        and(eq(referrals.referredId, errands.runnerId), isNull(referrals.runnerRewardedAt)),
      ))
      .innerJoin(referralPrograms, and(eq(referralPrograms.marketId, errands.marketId), eq(referralPrograms.active, true)))
      .where(and(inArray(errands.status, [...DONE]), isNotNull(errands.confirmedAt))).limit(limit);
    return [...new Set(rows.map((r) => r.id))];
  });
}

/** Referral activity per market for the staff page. */
export async function referralStats(db: Db, marketIds: string[] | null) {
  return asSystem(db, 'referrals.stats (finance)', async (tx) => tx.select({
    marketId: referrals.marketId, invited: count(), rewarded: sql<number>`count(${referrals.customerRewardedAt})::int`, runnerRewarded: sql<number>`count(${referrals.runnerRewardedAt})::int`,
  }).from(referrals).where(marketIds ? inArray(referrals.marketId, marketIds) : undefined).groupBy(referrals.marketId));
}
