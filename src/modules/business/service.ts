import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { businessAccounts, businessInvites, businessMembers, errands, markets, users } from '../../../db/schema';
import { uuidv7 } from '@/lib/ids';
import {
  BUDGET_STATUSES, budgetNearlyUsed, canManage, canPost, checkLimits, cleanName, errandValue, INVITE_DAYS, isRole, MAX_BUSINESSES_PER_PERSON, MAX_MEMBERS,
  monthWindow, localMonth, type BusinessRole, type Limits,
} from './domain/business';

/**
 * Business accounts (docs/architecture/18): a team that posts errands together. Members are added by
 * invitation to their verified phone number; admins set a monthly budget and a per-errand cap. Every
 * member sees the team's errands and the monthly statement; each errand is still paid for by whoever
 * posted it. Reads of the caller's own team go through RLS; everything else checks the role first.
 */

export class BusinessError extends Error {
  constructor(public readonly code:
    | 'not_found' | 'not_allowed' | 'name_invalid' | 'too_many' | 'team_full' | 'already_member' | 'phone_invalid'
    | 'invite_invalid' | 'last_admin' | 'closed' | 'amount_invalid' | 'role_invalid'
    | 'invalid_billing' | 'invalid_credit_limit' | 'invalid_terms' | 'reference_required' | 'already_paid' | 'invalid_bank_details') { super(code); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const LIVE = BUDGET_STATUSES as unknown as (typeof errands.$inferSelect.status)[];

type Member = { role: BusinessRole; business: typeof businessAccounts.$inferSelect };

/** The caller's role in a business, with the business row (locked when asked). Not a member → not_found. */
async function membership(tx: Tx, userId: string, businessId: string, lock = false): Promise<Member> {
  if (!UUID.test(businessId)) throw new BusinessError('not_found');
  const q = tx.select().from(businessAccounts).where(eq(businessAccounts.id, businessId));
  const [b] = lock ? await q.for('update') : await q;
  if (!b) throw new BusinessError('not_found');
  const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers)
    .where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, userId)));
  if (!m) throw new BusinessError('not_found');
  return { role: m.role, business: b };
}

async function requireAdmin(tx: Tx, userId: string, businessId: string): Promise<Member> {
  const m = await membership(tx, userId, businessId, true);
  if (!canManage(m.role)) throw new BusinessError('not_allowed');
  if (m.business.status !== 'active') throw new BusinessError('closed');
  return m;
}

async function activeCount(tx: Tx, userId: string) {
  const [{ n }] = (await tx.execute(sql`select count(*)::int as n from business_members m join business_accounts b on b.id = m.business_id and b.status = 'active' where m.user_id = ${userId}`)) as unknown as [{ n: number }];
  return n;
}

// ── The business ─────────────────────────────────────────────────────────────
export async function createBusiness(db: Db, userId: string, marketId: string, name: unknown) {
  const clean = cleanName(name);
  if (!clean) throw new BusinessError('name_invalid');
  return asSystem(db, 'business.create (caller becomes its admin)', async (tx) => {
    const [u] = await tx.select({ marketId: users.marketId, status: users.status }).from(users).where(eq(users.id, userId)).for('share');
    if (!u || u.status !== 'active' || u.marketId !== marketId) throw new BusinessError('not_allowed');
    if (await activeCount(tx, userId) >= MAX_BUSINESSES_PER_PERSON) throw new BusinessError('too_many');
    const id = uuidv7();
    await tx.insert(businessAccounts).values({ id, marketId, name: clean, createdBy: userId });
    await tx.insert(businessMembers).values({ businessId: id, userId, role: 'admin', addedBy: userId });
    return { businessId: id };
  });
}

export async function renameBusiness(db: Db, actorId: string, businessId: string, name: unknown) {
  const clean = cleanName(name);
  if (!clean) throw new BusinessError('name_invalid');
  await asSystem(db, 'business.rename (admin)', async (tx) => {
    await requireAdmin(tx, actorId, businessId);
    await tx.update(businessAccounts).set({ name: clean }).where(eq(businessAccounts.id, businessId));
  });
}

/** Set or clear the monthly budget and per-errand cap (minor units; null = none). */
export async function setLimits(db: Db, actorId: string, businessId: string, limits: Limits) {
  for (const v of [limits.monthlyBudgetMinor, limits.errandCapMinor]) if (v !== null && v <= 0n) throw new BusinessError('amount_invalid');
  await asSystem(db, 'business.setLimits (admin)', async (tx) => {
    await requireAdmin(tx, actorId, businessId);
    await tx.update(businessAccounts).set({ monthlyBudgetMinor: limits.monthlyBudgetMinor, errandCapMinor: limits.errandCapMinor }).where(eq(businessAccounts.id, businessId));
  });
}

/**
 * Close the business: nobody can post for it any more and pending invitations end. Errands already
 * posted carry on, and the team keeps read access to them and to past statements.
 */
export async function closeBusiness(db: Db, actorId: string, businessId: string, now = new Date()) {
  await asSystem(db, 'business.close (admin)', async (tx) => {
    await requireAdmin(tx, actorId, businessId);
    await closeInTx(tx, businessId, now);
  });
}

async function closeInTx(tx: Tx, businessId: string, now: Date) {
  await tx.update(businessAccounts).set({ status: 'closed', closedAt: now }).where(eq(businessAccounts.id, businessId));
  await tx.update(businessInvites).set({ endedAt: now, outcome: 'closed' }).where(and(eq(businessInvites.businessId, businessId), isNull(businessInvites.endedAt)));
}

// ── Team ─────────────────────────────────────────────────────────────────────
export type MyBusiness = { id: string; name: string; role: BusinessRole; status: 'active' | 'closed'; members: number };

/** Businesses the caller is on, open ones first (RLS: the caller's own teams). */
export async function listMyBusinesses(db: Db, claims: JwtClaims): Promise<MyBusiness[]> {
  return asUser(db, claims, async (tx) => {
    const rows = await tx.select({ id: businessAccounts.id, name: businessAccounts.name, status: businessAccounts.status, role: businessMembers.role,
      members: sql<number>`(select count(*)::int from business_members x where x.business_id = ${businessAccounts.id})` })
      .from(businessMembers).innerJoin(businessAccounts, eq(businessAccounts.id, businessMembers.businessId))
      .where(eq(businessMembers.userId, claims.sub)).orderBy(businessAccounts.status, businessAccounts.name);
    return rows.map((r) => ({ ...r, members: Number(r.members) }));
  });
}

export type TeamMember = { userId: string; name: string; role: BusinessRole; joinedAt: Date; isYou: boolean };
export type PendingInvite = { id: string; phoneE164: string; role: BusinessRole; expiresAt: Date; invitedBy: string };
export type BusinessView = {
  id: string; marketId: string; name: string; status: 'active' | 'closed'; role: BusinessRole; limits: Limits;
  members: TeamMember[];
  /** Admins only (empty for others). */
  invites: PendingInvite[];
  /** This month (market time): what the team's live and done errands add up to. */
  month: string; spentMinor: bigint;
};

/** One business, for a member. Members and invites are read under RLS; names come from the system for this team only. */
export async function getBusiness(db: Db, claims: JwtClaims, businessId: string, now = new Date()): Promise<BusinessView | null> {
  if (!UUID.test(businessId)) return null;
  const base = await asUser(db, claims, async (tx) => {
    const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, businessId));
    if (!b) return null;
    const team = await tx.select().from(businessMembers).where(eq(businessMembers.businessId, businessId));
    const me = team.find((m) => m.userId === claims.sub);
    if (!me) return null; // ops/finance admins can read the row, but this view is for the team
    const invites = canManage(me.role) ? await tx.select().from(businessInvites)
      .where(and(eq(businessInvites.businessId, businessId), isNull(businessInvites.endedAt), gt(businessInvites.expiresAt, now))).orderBy(desc(businessInvites.createdAt)) : [];
    return { b, team, me, invites };
  });
  if (!base) return null;
  const { b, team, me, invites } = base;
  return asSystem(db, 'business.getBusiness (names of the caller\'s team, month spend)', async (tx) => {
    const ids = [...new Set([...team.map((m) => m.userId), ...invites.map((i) => i.invitedBy)])];
    const names = new Map((await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name ?? '']));
    const tz = await timezoneOf(tx, b.marketId);
    const month = localMonth(now, tz);
    const spentMinor = await spentIn(tx, businessId, month, tz);
    const order = { admin: 0, poster: 1, viewer: 2 } as const;
    return {
      id: b.id, marketId: b.marketId, name: b.name, status: b.status, role: me.role,
      limits: { monthlyBudgetMinor: b.monthlyBudgetMinor, errandCapMinor: b.errandCapMinor },
      members: team.map((m) => ({ userId: m.userId, name: names.get(m.userId) ?? '', role: m.role, joinedAt: m.createdAt, isYou: m.userId === claims.sub }))
        .sort((a, z) => order[a.role] - order[z.role] || a.joinedAt.getTime() - z.joinedAt.getTime()),
      invites: invites.map((i) => ({ id: i.id, phoneE164: i.phoneE164, role: i.role, expiresAt: i.expiresAt, invitedBy: names.get(i.invitedBy) ?? '' })),
      month, spentMinor,
    };
  });
}

async function timezoneOf(tx: Tx, marketId: string) {
  const [m] = await tx.select({ tz: markets.timezone }).from(markets).where(eq(markets.id, marketId));
  return m!.tz;
}

/** What the business's live and done errands published in a local month add up to (price + items). */
async function spentIn(tx: Tx, businessId: string, month: string, tz: string, excludeErrandId?: string): Promise<bigint> {
  const { from, to } = monthWindow(month, tz);
  const [r] = (await tx.execute(sql`select coalesce(sum(price_minor + item_estimate_minor), 0)::text as s from errands
    where business_account_id = ${businessId} and status in (${sql.join(LIVE.map((s) => sql`${s}`), sql`, `)})
      and published_at >= ${from.toISOString()} and published_at < ${to.toISOString()}
      ${excludeErrandId ? sql`and id <> ${excludeErrandId}` : sql``}`)) as unknown as [{ s: string }];
  return BigInt(r.s);
}

export async function changeRole(db: Db, actorId: string, businessId: string, userId: string, role: unknown) {
  if (!isRole(role)) throw new BusinessError('role_invalid');
  if (!UUID.test(userId)) throw new BusinessError('not_found');
  await asSystem(db, 'business.changeRole (admin)', async (tx) => {
    await requireAdmin(tx, actorId, businessId);
    const team = await tx.select().from(businessMembers).where(eq(businessMembers.businessId, businessId)).for('update');
    const target = team.find((m) => m.userId === userId);
    if (!target) throw new BusinessError('not_found');
    if (target.role === 'admin' && role !== 'admin' && team.filter((m) => m.role === 'admin').length === 1) throw new BusinessError('last_admin');
    await tx.update(businessMembers).set({ role }).where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, userId)));
  });
}

/**
 * Remove someone from the team (admins), or leave it yourself (anyone). The last admin can't leave
 * while others remain: they hand over first. The last person leaving closes the business.
 */
export async function removeMember(db: Db, actorId: string, businessId: string, userId: string, now = new Date()) {
  if (!UUID.test(userId)) throw new BusinessError('not_found');
  return asSystem(db, 'business.removeMember (admin, or self)', async (tx) => {
    const me = await membership(tx, actorId, businessId, true);
    if (userId !== actorId && !canManage(me.role)) throw new BusinessError('not_allowed');
    const team = await tx.select().from(businessMembers).where(eq(businessMembers.businessId, businessId)).for('update');
    const target = team.find((m) => m.userId === userId);
    if (!target) throw new BusinessError('not_found');
    const rest = team.filter((m) => m.userId !== userId);
    if (target.role === 'admin' && rest.length > 0 && !rest.some((m) => m.role === 'admin')) throw new BusinessError('last_admin');
    if (rest.length === 0 && me.business.status === 'active') await closeInTx(tx, businessId, now);
    await tx.delete(businessMembers).where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, userId)));
    return { closed: rest.length === 0 };
  });
}

// ── Invitations ──────────────────────────────────────────────────────────────
/**
 * Invite a phone number (already validated for the market by the caller). If someone in the market
 * has that verified number they're returned so they can be told; otherwise it waits for them to sign
 * up. Inviting the same number again renews the pending invite.
 */
export async function inviteMember(db: Db, actorId: string, businessId: string, phoneE164: string, role: unknown, now = new Date()) {
  if (!E164.test(phoneE164)) throw new BusinessError('phone_invalid');
  if (!isRole(role)) throw new BusinessError('role_invalid');
  return asSystem(db, 'business.invite (admin)', async (tx) => {
    const { business } = await requireAdmin(tx, actorId, businessId);
    const [invitee] = await tx.select({ id: users.id }).from(users)
      .where(and(eq(users.phoneE164, phoneE164), eq(users.marketId, business.marketId), eq(users.status, 'active')));
    const team = await tx.select({ userId: businessMembers.userId }).from(businessMembers).where(eq(businessMembers.businessId, businessId));
    if (invitee && team.some((m) => m.userId === invitee.id)) throw new BusinessError('already_member');
    if (team.length >= MAX_MEMBERS) throw new BusinessError('team_full');
    await tx.update(businessInvites).set({ endedAt: now, outcome: 'revoked' })
      .where(and(eq(businessInvites.businessId, businessId), eq(businessInvites.phoneE164, phoneE164), isNull(businessInvites.endedAt)));
    const id = uuidv7();
    await tx.insert(businessInvites).values({ id, businessId, phoneE164, role, invitedBy: actorId, expiresAt: new Date(now.getTime() + INVITE_DAYS * 86_400_000), createdAt: now });
    return { inviteId: id, inviteeId: invitee?.id ?? null, businessName: business.name, marketId: business.marketId };
  });
}

export async function revokeInvite(db: Db, actorId: string, businessId: string, inviteId: string, now = new Date()) {
  if (!UUID.test(inviteId)) throw new BusinessError('not_found');
  await asSystem(db, 'business.revokeInvite (admin)', async (tx) => {
    await requireAdmin(tx, actorId, businessId);
    await tx.update(businessInvites).set({ endedAt: now, outcome: 'revoked' })
      .where(and(eq(businessInvites.id, inviteId), eq(businessInvites.businessId, businessId), isNull(businessInvites.endedAt)));
  });
}

export type MyInvite = { id: string; businessId: string; businessName: string; role: BusinessRole; invitedBy: string; expiresAt: Date };

/** Pending invitations to the caller's verified number, in their market. */
export async function listMyInvites(db: Db, claims: JwtClaims, now = new Date()): Promise<MyInvite[]> {
  const rows = await asUser(db, claims, (tx) => tx.select().from(businessInvites)
    .where(and(isNull(businessInvites.endedAt), gt(businessInvites.expiresAt, now), sql`${businessInvites.phoneE164} = (select phone_e164 from users where id = ${claims.sub})`)));
  if (!rows.length) return [];
  return asSystem(db, 'business.listMyInvites (names for the caller\'s own invitations)', async (tx) => {
    const [me] = await tx.select({ marketId: users.marketId }).from(users).where(eq(users.id, claims.sub));
    const bs = await tx.select().from(businessAccounts).where(inArray(businessAccounts.id, rows.map((r) => r.businessId)));
    const names = new Map((await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, rows.map((r) => r.invitedBy)))).map((u) => [u.id, u.name ?? '']));
    const byId = new Map(bs.map((b) => [b.id, b]));
    return rows.flatMap((r) => {
      const b = byId.get(r.businessId);
      if (!b || b.status !== 'active' || b.marketId !== me?.marketId) return [];
      return [{ id: r.id, businessId: b.id, businessName: b.name, role: r.role, invitedBy: names.get(r.invitedBy) ?? '', expiresAt: r.expiresAt }];
    });
  });
}

/** Accept or decline an invitation to the caller's own verified number. */
export async function respondToInvite(db: Db, userId: string, inviteId: string, accept: boolean, now = new Date()) {
  if (!UUID.test(inviteId)) throw new BusinessError('invite_invalid');
  return asSystem(db, 'business.respondToInvite (invitee, by verified number)', async (tx) => {
    const [inv] = await tx.select().from(businessInvites).where(eq(businessInvites.id, inviteId)).for('update');
    const [u] = await tx.select({ phone: users.phoneE164, marketId: users.marketId, status: users.status }).from(users).where(eq(users.id, userId));
    if (!inv || !u || u.status !== 'active' || !u.phone || u.phone !== inv.phoneE164 || inv.endedAt || inv.expiresAt <= now) throw new BusinessError('invite_invalid');
    const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, inv.businessId)).for('update');
    if (!b || b.status !== 'active' || b.marketId !== u.marketId) throw new BusinessError('invite_invalid');
    if (accept) {
      const [already] = await tx.select().from(businessMembers).where(and(eq(businessMembers.businessId, b.id), eq(businessMembers.userId, userId)));
      if (!already) {
        if (await activeCount(tx, userId) >= MAX_BUSINESSES_PER_PERSON) throw new BusinessError('too_many');
        const [{ n }] = (await tx.execute(sql`select count(*)::int as n from business_members where business_id = ${b.id}`)) as unknown as [{ n: number }];
        if (n >= MAX_MEMBERS) throw new BusinessError('team_full');
        await tx.insert(businessMembers).values({ businessId: b.id, userId, role: inv.role, addedBy: inv.invitedBy });
      }
    }
    await tx.update(businessInvites).set({ endedAt: now, outcome: accept ? 'accepted' : 'declined' }).where(eq(businessInvites.id, inviteId));
    return { businessId: b.id, invitedBy: inv.invitedBy, marketId: b.marketId, businessName: b.name };
  });
}

// ── Posting for a business ───────────────────────────────────────────────────
export type PostingBusiness = { id: string; name: string; limits: Limits; spentMinor: bigint };

/** Open businesses the person may post for, with this month's spend (for the post form). */
export async function postingBusinesses(db: Db, userId: string, now = new Date()): Promise<PostingBusiness[]> {
  return asSystem(db, 'business.postingBusinesses (own memberships)', async (tx) => {
    const rows = await tx.select({ b: businessAccounts, role: businessMembers.role }).from(businessMembers)
      .innerJoin(businessAccounts, eq(businessAccounts.id, businessMembers.businessId))
      .where(and(eq(businessMembers.userId, userId), eq(businessAccounts.status, 'active'))).orderBy(businessAccounts.name);
    const out: PostingBusiness[] = [];
    for (const r of rows) {
      if (!canPost(r.role)) continue;
      const tz = await timezoneOf(tx, r.b.marketId);
      out.push({ id: r.b.id, name: r.b.name, limits: { monthlyBudgetMinor: r.b.monthlyBudgetMinor, errandCapMinor: r.b.errandCapMinor }, spentMinor: await spentIn(tx, r.b.id, localMonth(now, tz), tz) });
    }
    return out;
  });
}

/**
 * Inside the errand transaction: may this person post an errand of this value for the business now?
 * Locks the business row so two posts can't both squeeze under the budget (the database trigger checks
 * the same at insert and publish; this gives a clear error first).
 */
export async function checkPostFor(tx: Tx, input: { userId: string; marketId: string; businessId: string; valueMinor: bigint; publishing: boolean; errandId?: string; now: Date }):
  Promise<{ ok: true } | { ok: false; reason: 'not_allowed' | 'over_cap' | 'over_budget' }> {
  if (!UUID.test(input.businessId)) return { ok: false, reason: 'not_allowed' };
  const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, input.businessId)).for('update');
  const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers)
    .where(and(eq(businessMembers.businessId, input.businessId), eq(businessMembers.userId, input.userId)));
  if (!b || b.status !== 'active' || b.marketId !== input.marketId || !canPost(m?.role)) return { ok: false, reason: 'not_allowed' };
  const limits = { monthlyBudgetMinor: b.monthlyBudgetMinor, errandCapMinor: b.errandCapMinor };
  const tz = await timezoneOf(tx, b.marketId);
  const spent = input.publishing && limits.monthlyBudgetMinor !== null ? await spentIn(tx, b.id, localMonth(input.now, tz), tz, input.errandId) : 0n;
  const r = checkLimits(input.publishing ? limits : { ...limits, monthlyBudgetMinor: null }, spent, input.valueMinor);
  return r.ok ? r : { ok: false, reason: r.reason };
}

export { errandValue };

// ── Team errands and the statement ───────────────────────────────────────────
export type TeamErrand = {
  id: string; title: string; status: typeof errands.$inferSelect.status; postedBy: string; postedByYou: boolean;
  valueMinor: bigint; currency: string; createdAt: Date; publishedAt: Date | null;
};

/** The team's errands, newest first (RLS: members see their business's errands). */
export async function teamErrands(db: Db, claims: JwtClaims, businessId: string, limit = 50): Promise<TeamErrand[]> {
  if (!UUID.test(businessId)) return [];
  const rows = await asUser(db, claims, (tx) => tx.select().from(errands)
    .where(eq(errands.businessAccountId, businessId)).orderBy(desc(errands.createdAt)).limit(Math.min(limit, 200)));
  // Someone else's draft isn't the team's business yet.
  const visible = rows.filter((e) => e.status !== 'draft' || e.customerId === claims.sub);
  if (!visible.length) return [];
  const names = await posterNames(db, visible.map((e) => e.customerId));
  return visible.map((e) => ({
    id: e.id, title: e.title, status: e.status, postedBy: names.get(e.customerId) ?? '', postedByYou: e.customerId === claims.sub,
    valueMinor: errandValue(e.priceMinor, e.itemEstimateMinor), currency: e.currency, createdAt: e.createdAt, publishedAt: e.publishedAt,
  }));
}

async function posterNames(db: Db, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map<string, string>();
  return asSystem(db, 'business.posterNames (team members only)', async (tx) =>
    new Map((await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, uniq))).map((u) => [u.id, u.name ?? ''])));
}

export type StatementRow = {
  errandId: string; publishedAt: Date; title: string; postedBy: string; status: typeof errands.$inferSelect.status;
  /** Price + estimated items: what counted against the budget. */
  valueMinor: bigint;
  /** What the poster actually paid (succeeded payments, top-ups included) and got back (succeeded refunds). */
  paidMinor: bigint; refundedMinor: bigint;
};
export type Statement = {
  businessId: string; businessName: string; month: string; currency: string; minorUnit: number;
  rows: StatementRow[];
  totals: { valueMinor: bigint; paidMinor: bigint; refundedMinor: bigint; netMinor: bigint };
};

/**
 * The monthly statement: every team errand published in the month (market time) that went live,
 * with what was paid and refunded for it. For members only; money is read by the system after that check.
 */
export async function statement(db: Db, claims: JwtClaims, businessId: string, month: string): Promise<Statement | null> {
  if (!UUID.test(businessId)) return null;
  const mine = await asUser(db, claims, async (tx) => {
    const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers).where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, claims.sub)));
    return !!m;
  });
  if (!mine) return null;
  return asSystem(db, 'business.statement (member checked)', async (tx) => {
    const [b] = await tx.select().from(businessAccounts).where(eq(businessAccounts.id, businessId));
    const [mk] = await tx.select({ tz: markets.timezone, currency: markets.currencyCode, minorUnit: markets.currencyMinorUnit }).from(markets).where(eq(markets.id, b!.marketId));
    const { from, to } = monthWindow(month, mk!.tz);
    const rows = (await tx.execute(sql`
      select e.id, e.published_at, e.title, e.status, e.customer_id, coalesce(u.display_name, '') as poster,
        (e.price_minor + e.item_estimate_minor)::text as value,
        coalesce((select sum(p.amount_minor) from payment_intents p where p.errand_id = e.id and p.status = 'succeeded'), 0)::text as paid,
        coalesce((select sum(r.amount_minor) from refunds r where r.errand_id = e.id and r.status = 'succeeded'), 0)::text as refunded
      from errands e join users u on u.id = e.customer_id
      where e.business_account_id = ${businessId} and e.published_at >= ${from.toISOString()} and e.published_at < ${to.toISOString()}
      order by e.published_at, e.id`)) as unknown as { id: string; published_at: string | Date; title: string; status: StatementRow['status']; poster: string; value: string; paid: string; refunded: string }[];
    const out: StatementRow[] = rows.map((r) => ({
      errandId: r.id, publishedAt: new Date(r.published_at), title: r.title, postedBy: r.poster, status: r.status,
      valueMinor: BigInt(r.value), paidMinor: BigInt(r.paid), refundedMinor: BigInt(r.refunded),
    }));
    const sum = (f: (r: StatementRow) => bigint) => out.reduce((s, r) => s + f(r), 0n);
    const paid = sum((r) => r.paidMinor), refunded = sum((r) => r.refundedMinor);
    return {
      businessId, businessName: b!.name, month, currency: mk!.currency, minorUnit: mk!.minorUnit, rows: out,
      totals: { valueMinor: sum((r) => ((LIVE as string[]).includes(r.status) ? r.valueMinor : 0n)), paidMinor: paid, refundedMinor: refunded, netMinor: paid - refunded },
    };
  });
}

/** The business an errand was posted for, if the viewer is on that team (for the errand page). */
export async function errandBusiness(db: Db, claims: JwtClaims, businessId: string | null) {
  if (!businessId) return null;
  return asUser(db, claims, async (tx) => {
    const [b] = await tx.select({ id: businessAccounts.id, name: businessAccounts.name, billing: businessAccounts.billing, status: businessAccounts.status }).from(businessAccounts).where(eq(businessAccounts.id, businessId));
    if (!b) return null;
    const [m] = await tx.select({ role: businessMembers.role }).from(businessMembers).where(and(eq(businessMembers.businessId, businessId), eq(businessMembers.userId, claims.sub)));
    return { ...b, role: m?.role ?? null };
  });
}

export type BudgetWarning = { businessId: string; marketId: string; name: string; adminIds: string[]; spentMinor: bigint; budgetMinor: bigint; month: string };

/**
 * Teams whose errands this month have reached BUDGET_WARN_PERCENT of their monthly budget and whose
 * admins haven't been warned this month. Each is claimed (budget_warned_month) as it's returned, so a
 * warning goes out once a month however often the sweep runs.
 */
export async function budgetWarningsDue(db: Db, now = new Date()): Promise<BudgetWarning[]> {
  return asSystem(db, 'business.budgetWarnings sweep', async (tx) => {
    const teams = await tx.select().from(businessAccounts)
      .where(and(eq(businessAccounts.status, 'active'), sql`${businessAccounts.monthlyBudgetMinor} is not null`));
    const out: BudgetWarning[] = [];
    for (const b of teams) {
      const tz = await timezoneOf(tx, b.marketId);
      const month = localMonth(now, tz);
      if (b.budgetWarnedMonth === month) continue;
      const spent = await spentIn(tx, b.id, month, tz);
      if (!budgetNearlyUsed(b.monthlyBudgetMinor, spent)) continue;
      const claimed = await tx.update(businessAccounts).set({ budgetWarnedMonth: month })
        .where(and(eq(businessAccounts.id, b.id), sql`${businessAccounts.budgetWarnedMonth} is distinct from ${month}`)).returning({ id: businessAccounts.id });
      if (!claimed.length) continue;
      const admins = await tx.select({ id: businessMembers.userId }).from(businessMembers).where(and(eq(businessMembers.businessId, b.id), eq(businessMembers.role, 'admin')));
      out.push({ businessId: b.id, marketId: b.marketId, name: b.name, adminIds: admins.map((a) => a.id), spentMinor: spent, budgetMinor: b.monthlyBudgetMinor!, month });
    }
    return out;
  });
}

/** The admins of the active team an errand was posted for (none for a personal errand). */
export async function teamAdminsForErrand(db: Db, errandId: string): Promise<{ businessId: string; name: string; adminIds: string[] } | null> {
  return asSystem(db, 'business.teamAdminsForErrand (notifications)', async (tx) => {
    const rows = (await tx.execute(sql`select b.id, b.name, m.user_id from errands e
      join business_accounts b on b.id = e.business_account_id and b.status = 'active'
      join business_members m on m.business_id = b.id and m.role = 'admin'
      where e.id = ${errandId}`)) as unknown as { id: string; name: string; user_id: string }[];
    return rows.length ? { businessId: rows[0]!.id, name: rows[0]!.name, adminIds: rows.map((r) => r.user_id) } : null;
  });
}

// ── Account deletion ─────────────────────────────────────────────────────────
/**
 * Inside account deletion: take the person off every team. Where they were the only admin, the
 * longest-standing member takes over; where they were the only member, the business closes.
 */
export async function leaveAllBusinesses(tx: Tx, userId: string, now: Date) {
  const mine = await tx.select().from(businessMembers).where(eq(businessMembers.userId, userId));
  for (const m of mine) {
    const team = await tx.select().from(businessMembers).where(eq(businessMembers.businessId, m.businessId)).orderBy(businessMembers.createdAt).for('update');
    const rest = team.filter((x) => x.userId !== userId);
    if (rest.length === 0) {
      const [b] = await tx.select({ status: businessAccounts.status }).from(businessAccounts).where(eq(businessAccounts.id, m.businessId));
      if (b?.status === 'active') await closeInTx(tx, m.businessId, now);
    } else if (m.role === 'admin' && !rest.some((x) => x.role === 'admin')) {
      await tx.update(businessMembers).set({ role: 'admin' }).where(and(eq(businessMembers.businessId, m.businessId), eq(businessMembers.userId, rest[0]!.userId)));
    }
    await tx.delete(businessMembers).where(and(eq(businessMembers.businessId, m.businessId), eq(businessMembers.userId, userId)));
  }
  // Invitations they sent stay with the business; ones to their number end (the number is being erased).
  await tx.execute(sql`update business_invites set ended_at = ${now.toISOString()}, outcome = 'declined'
    where ended_at is null and phone_e164 = (select phone_e164 from users where id = ${userId})`);
}
