/**
 * Runner profiles and the ops watchlist (docs/architecture/26). Profiles are shown to people who have
 * had an errand with the Runner (from acceptance on), to the Runner, and to staff; never to the public.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { errandCategories, errands, runnerProfiles, runnerServiceAreas, runnerSkills, serviceAreas, users } from '../../../db/schema';
import { badges, distribution, watchReasons, type RunnerStats } from './domain/reputation';

const ts = (d: Date) => d.toISOString();

/** Stats for several Runners at once. */
export async function runnerStats(tx: Tx, runnerIds: string[], now = new Date()): Promise<Map<string, RunnerStats>> {
  const ids = [...new Set(runnerIds)];
  const out = new Map<string, RunnerStats>();
  if (!ids.length) return out;
  const list = sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);
  const d30 = new Date(now.getTime() - 30 * 86_400_000);
  const d90 = new Date(now.getTime() - 90 * 86_400_000);
  const rows = (await tx.execute(sql`
    with r as (select id from unnest(array[${list}]) as id),
    rated as (select ratee_id, stars, created_at, row_number() over (partition by ratee_id order by created_at desc) as n
      from ratings where ratee_id in (select id from r) and rater_role = 'customer' and app.rating_revealed(id))
    select r.id,
      (select count(*)::int from errands e where e.runner_id = r.id and e.status in ('confirmed', 'paid_out')) as completed,
      (select count(*)::int from errands e where e.runner_id = r.id and e.status in ('confirmed', 'paid_out') and e.requires_purchase) as shopping,
      (select count(*)::int from rated x where x.ratee_id = r.id) as rating_count,
      (select avg(stars)::float from rated x where x.ratee_id = r.id) as rating_avg,
      (select count(*)::int from rated x where x.ratee_id = r.id and x.n <= 10) as recent_count,
      (select avg(stars)::float from rated x where x.ratee_id = r.id and x.n <= 10) as recent_avg,
      (select count(*)::int from rated x where x.ratee_id = r.id and x.stars = 1 and x.created_at >= ${ts(d30)}) as one_stars_30d,
      (select count(*)::int from errand_events v where v.actor_id = r.id and v.event = 'runner_withdrew' and v.at >= ${ts(d30)}) as withdrawals_30d,
      (select count(*)::int from errand_events v where v.actor_id = r.id and v.event = 'runner_accepted' and v.at >= ${ts(d90)}) as accepted_90d,
      (select count(*)::int from errand_events v where v.actor_id = r.id and v.event = 'runner_withdrew' and v.at >= ${ts(d90)}) as withdrawn_90d
    from r`)) as unknown as Record<string, unknown>[];
  for (const x of rows) {
    const avg = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
    out.set(String(x.id), {
      completed: Number(x.completed), shopping: Number(x.shopping), ratingCount: Number(x.rating_count), ratingAvg: avg(x.rating_avg),
      recentCount: Number(x.recent_count), recentAvg: avg(x.recent_avg), oneStars30d: Number(x.one_stars_30d), withdrawals30d: Number(x.withdrawals_30d),
      accepted90d: Number(x.accepted_90d), withdrawn90d: Number(x.withdrawn_90d),
    });
  }
  return out;
}

/** Badges for the Runners shown on a page (e.g. "Your Runners"). */
export async function runnerBadges(db: Db, runnerIds: string[]) {
  return asSystem(db, 'reputation.badges', async (tx) => new Map([...(await runnerStats(tx, runnerIds))].map(([id, s]) => [id, badges(s)])));
}

/** May this person see this Runner's profile? */
async function canView(tx: Tx, viewerId: string, runnerId: string, staff: boolean) {
  if (staff || viewerId === runnerId) return true;
  const [e] = await tx.select({ id: errands.id }).from(errands)
    .where(and(eq(errands.customerId, viewerId), eq(errands.runnerId, runnerId))).limit(1);
  return !!e;
}

export async function runnerProfile(db: Db, p: { viewerId: string; runnerId: string; staff: boolean; now?: Date }) {
  return asSystem(db, 'reputation.profile (access checked)', async (tx) => {
    const [r] = await tx.select({ name: users.displayName, avatarMediaId: users.avatarMediaId, status: users.status, marketId: runnerProfiles.marketId, kycStatus: runnerProfiles.kycStatus,
      since: runnerProfiles.kycApprovedAt, vehicle: runnerProfiles.vehicle, bio: runnerProfiles.bio })
      .from(runnerProfiles).innerJoin(users, eq(users.id, runnerProfiles.userId)).where(eq(runnerProfiles.userId, p.runnerId));
    if (!r || r.status === 'deleted' || r.kycStatus !== 'approved') return null;
    if (!(await canView(tx, p.viewerId, p.runnerId, p.staff))) return null;
    const stats = (await runnerStats(tx, [p.runnerId], p.now))!.get(p.runnerId)!;
    const areas = await tx.select({ slug: serviceAreas.slug, name: serviceAreas.name }).from(runnerServiceAreas)
      .innerJoin(serviceAreas, eq(serviceAreas.id, runnerServiceAreas.serviceAreaId)).where(eq(runnerServiceAreas.userId, p.runnerId));
    const skills = await tx.select({ key: errandCategories.key, nameKey: errandCategories.nameKey }).from(runnerSkills)
      .innerJoin(errandCategories, eq(errandCategories.id, runnerSkills.categoryId))
      .where(and(eq(runnerSkills.userId, p.runnerId), eq(errandCategories.active, true))).orderBy(errandCategories.sort);
    const counts = (await tx.execute(sql`select stars, count(*)::int as n from ratings
      where ratee_id = ${p.runnerId} and rater_role = 'customer' and app.rating_revealed(id) group by stars`)) as unknown as { stars: number; n: number }[];
    // Comments: revealed, from customers, newest first. Never who wrote them.
    const comments = (await tx.execute(sql`select stars, comment, created_at from ratings
      where ratee_id = ${p.runnerId} and rater_role = 'customer' and app.rating_revealed(id) and comment is not null and length(trim(comment)) > 0
      order by created_at desc limit 5`)) as unknown as { stars: number; comment: string; created_at: string | Date }[];
    return {
      name: r.name ?? '', avatarMediaId: r.avatarMediaId, since: r.since, vehicle: r.vehicle, bio: r.bio, areas, skills, stats, badges: badges(stats),
      distribution: distribution(Object.fromEntries(counts.map((c) => [c.stars, c.n]))),
      comments: comments.map((c) => ({ stars: c.stars, comment: c.comment, at: new Date(c.created_at) })),
    };
  });
}

/**
 * Runners ops should look at: low recent ratings, repeated one-star ratings, or backing out of errands.
 * Candidates are approved Runners with a low rating in the last 90 days or a withdrawal in the last 30.
 */
export async function watchlist(db: Db, marketIds: string[] | 'all', now = new Date()) {
  return asSystem(db, 'reputation.watchlist (ops, scoped)', async (tx) => {
    const d90 = new Date(now.getTime() - 90 * 86_400_000);
    const d30 = new Date(now.getTime() - 30 * 86_400_000);
    const scope = marketIds === 'all' ? sql`true` : marketIds.length ? sql`p.market_id in (${sql.join(marketIds.map((m) => sql`${m}::uuid`), sql`, `)})` : sql`false`;
    const cand = (await tx.execute(sql`select p.user_id from runner_profiles p where p.kyc_status = 'approved' and ${scope} and (
      exists (select 1 from ratings g where g.ratee_id = p.user_id and g.rater_role = 'customer' and g.stars <= 2 and g.created_at >= ${ts(d90)})
      or exists (select 1 from errand_events v where v.actor_id = p.user_id and v.event = 'runner_withdrew' and v.at >= ${ts(d30)})) limit 500`)) as unknown as { user_id: string }[];
    if (!cand.length) return [];
    const stats = await runnerStats(tx, cand.map((c) => c.user_id), now);
    const flagged = [...stats].map(([id, s]) => ({ id, stats: s, reasons: watchReasons(s) })).filter((x) => x.reasons.length);
    if (!flagged.length) return [];
    const who = await tx.select({ id: users.id, name: users.displayName, marketId: runnerProfiles.marketId, strikes: runnerProfiles.strikes })
      .from(users).innerJoin(runnerProfiles, eq(runnerProfiles.userId, users.id)).where(inArray(users.id, flagged.map((f) => f.id)));
    const byId = new Map(who.map((w) => [w.id, w]));
    return flagged.map((f) => ({ ...f, name: byId.get(f.id)?.name ?? '', marketId: byId.get(f.id)?.marketId ?? '', strikes: byId.get(f.id)?.strikes ?? 0 }))
      .sort((a, b) => b.reasons.length - a.reasons.length || (a.stats.recentAvg ?? 5) - (b.stats.recentAvg ?? 5));
  });
}
