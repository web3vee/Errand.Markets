import { and, eq, sql } from 'drizzle-orm';
import { asSystem, asUser, type Db, type JwtClaims, type Tx } from '../../../db/client';
import { errands, favouriteRunners } from '../../../db/schema';
import { recordEvent } from '../errands/service';
import { MAX_SAVED_RUNNERS, reservationActive, SAVEABLE_STATUSES } from './domain/rehire';

/**
 * Rehire (docs/architecture/17): customers save Runners who did a good job and can offer a new
 * errand to one of them first, for a few minutes, before it opens to everyone.
 */

export class RehireError extends Error {
  constructor(public readonly code: 'not_allowed' | 'too_many' | 'not_found' | 'not_held') { super(code); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Save the Runner of one of the customer's finished errands. Idempotent. */
export async function saveRunner(db: Db, customerId: string, errandId: string) {
  if (!UUID.test(errandId)) throw new RehireError('not_found');
  return asSystem(db, 'rehire.saveRunner (customer owns the errand)', async (tx) => {
    const [e] = await tx.select({ customerId: errands.customerId, runnerId: errands.runnerId, marketId: errands.marketId, status: errands.status })
      .from(errands).where(eq(errands.id, errandId));
    if (!e || e.customerId !== customerId) throw new RehireError('not_found');
    if (!e.runnerId || !(SAVEABLE_STATUSES as readonly string[]).includes(e.status)) throw new RehireError('not_allowed');
    const [{ n }] = (await tx.execute(sql`select count(*)::int as n from favourite_runners where customer_id = ${customerId}`)) as unknown as [{ n: number }];
    const [already] = await tx.select().from(favouriteRunners).where(and(eq(favouriteRunners.customerId, customerId), eq(favouriteRunners.runnerId, e.runnerId)));
    if (already) return { runnerId: e.runnerId };
    if (n >= MAX_SAVED_RUNNERS) throw new RehireError('too_many');
    await tx.insert(favouriteRunners).values({ customerId, runnerId: e.runnerId, marketId: e.marketId });
    return { runnerId: e.runnerId };
  });
}

/** Remove a saved Runner. Errands already offered to them keep their (short) head start. */
export async function unsaveRunner(db: Db, customerId: string, runnerId: string) {
  if (!UUID.test(runnerId)) return;
  await asSystem(db, 'rehire.unsaveRunner (own list)', (tx) =>
    tx.delete(favouriteRunners).where(and(eq(favouriteRunners.customerId, customerId), eq(favouriteRunners.runnerId, runnerId))));
}

export async function isSaved(db: Db, claims: JwtClaims, runnerId: string) {
  const rows = await asUser(db, claims, (tx) => tx.select({ r: favouriteRunners.runnerId }).from(favouriteRunners).where(eq(favouriteRunners.runnerId, runnerId)));
  return rows.length > 0;
}

export type SavedRunner = {
  runnerId: string; name: string; savedAt: Date;
  /** Errands this Runner finished for this customer. */
  together: number;
  /** Their average rating from everyone, and how many ratings (null when none yet). */
  rating: number | null; ratings: number;
  /** Can an errand be offered to them right now (verified, active, not blocked either way)? */
  available: boolean;
};

/**
 * The customer's saved Runners, most recently saved first. The list itself is read under RLS (own rows
 * only); names and stats come from the system, for those Runners only.
 */
export async function listSavedRunners(db: Db, claims: JwtClaims): Promise<SavedRunner[]> {
  const rows = await asUser(db, claims, (tx) => tx.select().from(favouriteRunners).orderBy(sql`${favouriteRunners.createdAt} desc`));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.runnerId);
  const stats = await asSystem(db, 'rehire.listSavedRunners (names and stats of the caller\'s saved Runners)', async (tx) =>
    (await tx.execute(sql`
      select u.id, coalesce(u.display_name, '') as name,
        (u.status = 'active' and rp.kyc_status = 'approved'
          and exists (select 1 from user_roles r where r.user_id = u.id and r.role = 'runner' and r.status = 'active')
          and not exists (select 1 from blocks b where (b.blocker_id = u.id and b.blocked_id = ${claims.sub}) or (b.blocker_id = ${claims.sub} and b.blocked_id = u.id))
        ) as available,
        (select count(*)::int from errands e where e.customer_id = ${claims.sub} and e.runner_id = u.id and e.status in ('confirmed', 'paid_out')) as together,
        (select avg(stars)::float from ratings where ratee_id = u.id) as rating,
        (select count(*)::int from ratings where ratee_id = u.id) as ratings
      from users u left join runner_profiles rp on rp.user_id = u.id
      where u.id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)) as unknown as { id: string; name: string; available: boolean; together: number; rating: number | null; ratings: number }[]);
  const byId = new Map(stats.map((s) => [s.id, s]));
  return rows.map((r) => {
    const s = byId.get(r.runnerId);
    return {
      runnerId: r.runnerId, name: s?.name ?? '', savedAt: r.createdAt, together: s?.together ?? 0,
      rating: s?.rating === null || s?.rating === undefined ? null : Math.round(Number(s.rating) * 10) / 10, ratings: s?.ratings ?? 0, available: !!s?.available,
    };
  });
}

type Held = { errandId: string; marketId: string; customerId: string; runnerId: string; title: string };

async function endHold(tx: Tx, errandId: string, now: Date, check: (e: typeof errands.$inferSelect) => boolean, event: string, actor: { type: 'customer' | 'runner' | 'system'; id: string | null }): Promise<Held> {
  const [e] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
  if (!e || !check(e)) throw new RehireError('not_found');
  if (!reservationActive(e, now)) throw new RehireError('not_held');
  await tx.update(errands).set({ reservationEndedAt: now }).where(eq(errands.id, errandId));
  await recordEvent(tx, errandId, 'open', 'open', event, actor.type, actor.id, { runnerId: e.reservedFor });
  return { errandId, marketId: e.marketId, customerId: e.customerId, runnerId: e.reservedFor!, title: e.title };
}

/** The saved Runner can't take it: it opens to everyone now. */
export async function passOnOffer(db: Db, runnerId: string, errandId: string, now = new Date()) {
  if (!UUID.test(errandId)) throw new RehireError('not_found');
  return asSystem(db, 'rehire.passOnOffer (the Runner it is offered to)', (tx) =>
    endHold(tx, errandId, now, (e) => e.reservedFor === runnerId, 'offer_passed', { type: 'runner', id: runnerId }));
}

/** The customer stops waiting: it opens to everyone now. */
export async function openToEveryone(db: Db, customerId: string, errandId: string, now = new Date()) {
  if (!UUID.test(errandId)) throw new RehireError('not_found');
  return asSystem(db, 'rehire.openToEveryone (customer owns the errand)', (tx) =>
    endHold(tx, errandId, now, (e) => e.customerId === customerId, 'offer_opened', { type: 'customer', id: customerId }));
}

/**
 * Sweep: holds whose time is up. Runners can already see these (the hold is checked against the
 * clock); this records the end and returns them so everyone else can be told.
 */
export async function lapsedOffers(db: Db, now = new Date()): Promise<Held[]> {
  return asSystem(db, 'rehire.lapsedOffers (sweep)', async (tx) => {
    const due = await tx.select().from(errands).where(and(
      eq(errands.status, 'open'), sql`${errands.reservedFor} is not null`, sql`${errands.reservationEndedAt} is null`, sql`${errands.reservedUntil} <= ${now.toISOString()}`,
    )).for('update', { skipLocked: true }).limit(200);
    const out: Held[] = [];
    for (const e of due) {
      await tx.update(errands).set({ reservationEndedAt: now }).where(eq(errands.id, e.id));
      await recordEvent(tx, e.id, 'open', 'open', 'offer_lapsed', 'system', null, { runnerId: e.reservedFor });
      out.push({ errandId: e.id, marketId: e.marketId, customerId: e.customerId, runnerId: e.reservedFor!, title: e.title });
    }
    return out;
  });
}
