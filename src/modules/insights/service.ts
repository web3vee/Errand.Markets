import { sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import { fillDays, type DayRow, type Window } from './domain/health';

/**
 * Marketplace health (docs/architecture/16). Aggregates only: counts, rates, medians and sums for
 * one market. No person is named and no row is returned, so it reads as the system once the
 * caller's market scope has been checked here.
 */

export class InsightsError extends Error {
  constructor(public code: 'out_of_scope') { super(code); }
}

export type PeriodMetrics = {
  /** Errands published in the period (the cohort for the matching metrics below). */
  posted: number;
  /** Of those, how many a Runner accepted (ever, so a recent day is still settling). */
  filled: number;
  /** Of those, how many expired without any Runner accepting. */
  expiredUnfilled: number;
  /** Minutes from publishing to the first Runner accepting, among the filled. */
  medianAcceptMin: number | null;
  p90AcceptMin: number | null;
  /** Errands first paid for in the period (the cohort for the outcome metrics below). */
  paid: number;
  completed: number;
  /** Paid for, then cancelled, expired or refunded: the customer got nothing done. */
  paidThenCancelled: number;
  disputed: number;
  /** Runners who backed out after the customer had paid. */
  runnerWithdrawals: number;
  /** Distinct Runners who accepted an errand in the period. */
  activeRunners: number;
  /** Runners approved by KYC in the period. */
  newRunners: number;
  customers: number;
  /** Customers who had posted before the period too. */
  returningCustomers: number;
  safetyAlerts: number;
  /** Runner acceptances in the period, and how many were a saved Runner taking an errand offered to them first (17). */
  accepts: number;
  rehiredAccepts: number;
  /** Tips paid in the period (20): how many, and their total in minor units. */
  tips: number;
  tipsMinor: bigint;
  /** Minor units of the market currency. */
  paidIn: bigint;
  refunded: bigint;
  paidOut: bigint;
};

export type AreaRow = { areaId: string; name: Record<string, string>; posted: number; filled: number; expiredUnfilled: number; medianAcceptMin: number | null; runners: number };

/**
 * Price guidance (29), for errands published in the period that had a suggested range. "Below" compares
 * the errand's price now (the price a Runner took, once taken) with the range recorded when it was published.
 */
export type GuidanceMetrics = {
  guided: number;
  below: number; belowFilled: number;
  inRange: number; inRangeFilled: number;
  /** Told "nobody has taken it yet" with a price to raise it to; of those, how many raised it, and how many were then taken. */
  nudged: number; raisedAfterNudge: number; filledAfterNudge: number;
};

export type MarketHealth = {
  current: PeriodMetrics;
  guidance: GuidanceMetrics;
  previous: PeriodMetrics;
  /** Runners approved by KYC now (a snapshot, not a period figure). */
  verifiedRunners: number;
  daily: DayRow[];
  areas: AreaRow[];
};

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
type Row = Record<string, unknown>;
async function one(tx: Tx, q: ReturnType<typeof sql>): Promise<Row> {
  return ((await tx.execute(q)) as unknown as Row[])[0] ?? {};
}

/** Errands published in [from, to) with when a Runner first accepted each. */
const cohort = (marketId: string, from: Date, to: Date) => sql`
  select e.id, e.customer_id, e.status, e.origin_service_area_id, e.published_at, e.price_minor, e.guide_low_minor, e.guide_source, e.price_nudged_at,
    (select min(v.at) from errand_events v where v.errand_id = e.id and v.event = 'runner_accepted') as first_accept
  from errands e
  where e.market_id = ${marketId} and e.published_at >= ${ts(from)} and e.published_at < ${ts(to)}`;

const acceptMin = sql`greatest(0, extract(epoch from (first_accept - published_at)) / 60)`;

async function periodMetrics(tx: Tx, marketId: string, from: Date, to: Date): Promise<PeriodMetrics> {
  const m = await one(tx, sql`
    with c as (${cohort(marketId, from, to)})
    select count(*)::int as posted,
      count(first_accept)::int as filled,
      count(*) filter (where status = 'expired' and first_accept is null)::int as expired_unfilled,
      percentile_cont(0.5) within group (order by ${acceptMin}) filter (where first_accept is not null) as median_min,
      percentile_cont(0.9) within group (order by ${acceptMin}) filter (where first_accept is not null) as p90_min,
      count(distinct customer_id)::int as customers,
      count(distinct customer_id) filter (where exists (
        select 1 from errands p where p.customer_id = c.customer_id and p.market_id = ${marketId} and p.published_at < ${ts(from)}
      ))::int as returning_customers
    from c`);
  // An errand can be paid for twice (a Runner backs out, another takes it): count it where it was first paid.
  const o = await one(tx, sql`
    with p as (
      select v.errand_id from errand_events v join errands e on e.id = v.errand_id
      where e.market_id = ${marketId} and v.event = 'payment_confirmed'
      group by v.errand_id having min(v.at) >= ${ts(from)} and min(v.at) < ${ts(to)}
    )
    select count(*)::int as paid,
      count(*) filter (where e.status in ('confirmed', 'paid_out'))::int as completed,
      count(*) filter (where e.status in ('cancelled', 'expired', 'refunded'))::int as paid_then_cancelled,
      count(*) filter (where exists (select 1 from disputes d where d.errand_id = p.errand_id))::int as disputed
    from p join errands e on e.id = p.errand_id`);
  const r = await one(tx, sql`
    select
      (select count(distinct v.actor_id)::int from errand_events v join errands e on e.id = v.errand_id
        where e.market_id = ${marketId} and v.event = 'runner_accepted' and v.at >= ${ts(from)} and v.at < ${ts(to)}) as active_runners,
      (select count(*)::int from errand_events v join errands e on e.id = v.errand_id
        where e.market_id = ${marketId} and v.event = 'runner_withdrew' and v.from_status in ('funded', 'in_progress')
          and v.at >= ${ts(from)} and v.at < ${ts(to)}) as runner_withdrawals,
      (select count(*)::int from runner_profiles where market_id = ${marketId} and kyc_status = 'approved'
        and kyc_approved_at >= ${ts(from)} and kyc_approved_at < ${ts(to)}) as new_runners,
      (select count(*)::int from errand_events v join errands e on e.id = v.errand_id
        where e.market_id = ${marketId} and v.event = 'runner_accepted' and v.at >= ${ts(from)} and v.at < ${ts(to)}) as accepts,
      (select count(*)::int from errand_events v join errands e on e.id = v.errand_id
        where e.market_id = ${marketId} and v.event = 'runner_accepted' and v.data->>'rehired' = 'true' and v.at >= ${ts(from)} and v.at < ${ts(to)}) as rehired_accepts,
      (select count(*)::int from payment_intents where market_id = ${marketId} and purpose = 'tip' and status = 'succeeded'
        and succeeded_at >= ${ts(from)} and succeeded_at < ${ts(to)}) as tips,
      (select coalesce(sum(amount_minor), 0)::text from payment_intents where market_id = ${marketId} and purpose = 'tip' and status = 'succeeded'
        and succeeded_at >= ${ts(from)} and succeeded_at < ${ts(to)}) as tips_minor,
      (select count(*)::int from safety_alerts where market_id = ${marketId} and created_at >= ${ts(from)} and created_at < ${ts(to)}) as safety_alerts,
      (select coalesce(sum(amount_minor), 0)::text from payment_intents where market_id = ${marketId} and status = 'succeeded'
        and succeeded_at >= ${ts(from)} and succeeded_at < ${ts(to)}) as paid_in,
      (select coalesce(sum(amount_minor), 0)::text from refunds where market_id = ${marketId} and status = 'succeeded'
        and settled_at >= ${ts(from)} and settled_at < ${ts(to)}) as refunded,
      (select coalesce(sum(amount_minor), 0)::text from payouts where market_id = ${marketId} and status = 'paid'
        and paid_at >= ${ts(from)} and paid_at < ${ts(to)}) as paid_out`);
  return {
    posted: Number(m.posted ?? 0), filled: Number(m.filled ?? 0), expiredUnfilled: Number(m.expired_unfilled ?? 0),
    medianAcceptMin: num(m.median_min), p90AcceptMin: num(m.p90_min),
    paid: Number(o.paid ?? 0), completed: Number(o.completed ?? 0), paidThenCancelled: Number(o.paid_then_cancelled ?? 0), disputed: Number(o.disputed ?? 0),
    runnerWithdrawals: Number(r.runner_withdrawals ?? 0), activeRunners: Number(r.active_runners ?? 0), newRunners: Number(r.new_runners ?? 0),
    customers: Number(m.customers ?? 0), returningCustomers: Number(m.returning_customers ?? 0), safetyAlerts: Number(r.safety_alerts ?? 0),
    accepts: Number(r.accepts ?? 0), rehiredAccepts: Number(r.rehired_accepts ?? 0), tips: Number(r.tips ?? 0), tipsMinor: BigInt(String(r.tips_minor ?? '0')),
    paidIn: BigInt(String(r.paid_in ?? '0')), refunded: BigInt(String(r.refunded ?? '0')), paidOut: BigInt(String(r.paid_out ?? '0')),
  };
}

function inScope(scope: 'all' | string[], marketId: string) {
  return scope === 'all' || scope.includes(marketId);
}

/** The health of one market over a period and the period before. The caller passes the admin's market scope. */
export async function marketHealth(db: Db, input: { marketId: string; timezone: string; scope: 'all' | string[]; window: Window }): Promise<MarketHealth> {
  if (!inScope(input.scope, input.marketId)) throw new InsightsError('out_of_scope');
  const { marketId, window: w } = input;
  return asSystem(db, 'insights.marketHealth (aggregates; admin market scope checked)', async (tx) => {
    const current = await periodMetrics(tx, marketId, w.from, w.to);
    const previous = await periodMetrics(tx, marketId, w.prevFrom, w.prevTo);
    const v = await one(tx, sql`select count(*)::int as n from runner_profiles where market_id = ${marketId} and kyc_status = 'approved'`);
    const days = (await tx.execute(sql`
      with c as (${cohort(marketId, w.from, w.to)})
      select to_char(published_at at time zone ${input.timezone}, 'YYYY-MM-DD') as day, count(*)::int as posted, count(first_accept)::int as filled
      from c group by 1`)) as unknown as { day: string; posted: number; filled: number }[];
    const areas = (await tx.execute(sql`
      with c as (${cohort(marketId, w.from, w.to)}),
      a as (
        select origin_service_area_id as area_id, count(*)::int as posted, count(first_accept)::int as filled,
          count(*) filter (where status = 'expired' and first_accept is null)::int as expired_unfilled,
          percentile_cont(0.5) within group (order by ${acceptMin}) filter (where first_accept is not null) as median_min
        from c group by 1
      ),
      r as (
        select sa.service_area_id as area_id, count(*)::int as runners
        from runner_service_areas sa join runner_profiles rp on rp.user_id = sa.user_id
        where rp.market_id = ${marketId} and rp.kyc_status = 'approved' group by 1
      )
      select s.id as area_id, s.name, coalesce(a.posted, 0) as posted, coalesce(a.filled, 0) as filled,
        coalesce(a.expired_unfilled, 0) as expired_unfilled, a.median_min, coalesce(r.runners, 0) as runners
      from service_areas s left join a on a.area_id = s.id left join r on r.area_id = s.id
      where s.market_id = ${marketId} and (s.active or a.posted is not null)
      order by coalesce(a.posted, 0) desc, s.sort`)) as unknown as Row[];
    const g = await one(tx, sql`
      with c as (${cohort(marketId, w.from, w.to)})
      select count(*) filter (where guide_source is not null)::int as guided,
        count(*) filter (where price_minor < guide_low_minor)::int as below,
        count(first_accept) filter (where price_minor < guide_low_minor)::int as below_filled,
        count(*) filter (where price_minor >= guide_low_minor)::int as in_range,
        count(first_accept) filter (where price_minor >= guide_low_minor)::int as in_range_filled,
        count(*) filter (where price_nudged_at is not null)::int as nudged,
        count(*) filter (where price_nudged_at is not null and exists (
          select 1 from errand_events v where v.errand_id = c.id and v.event = 'price_changed' and (v.at >= c.price_nudged_at or v.data->>'via' = 'price_nudge')
            and (v.data->>'to')::bigint > (v.data->>'from')::bigint))::int as raised,
        count(*) filter (where price_nudged_at is not null and first_accept >= price_nudged_at)::int as filled_after
      from c`);
    const guidance: GuidanceMetrics = {
      guided: Number(g.guided ?? 0), below: Number(g.below ?? 0), belowFilled: Number(g.below_filled ?? 0),
      inRange: Number(g.in_range ?? 0), inRangeFilled: Number(g.in_range_filled ?? 0),
      nudged: Number(g.nudged ?? 0), raisedAfterNudge: Number(g.raised ?? 0), filledAfterNudge: Number(g.filled_after ?? 0),
    };
    return {
      current, guidance, previous, verifiedRunners: Number(v.n ?? 0),
      daily: fillDays(w.days, days.map((d) => ({ day: d.day, posted: Number(d.posted), filled: Number(d.filled) }))),
      areas: areas.map((a) => ({
        areaId: String(a.area_id), name: a.name as Record<string, string>, posted: Number(a.posted), filled: Number(a.filled),
        expiredUnfilled: Number(a.expired_unfilled), medianAcceptMin: num(a.median_min), runners: Number(a.runners),
      })),
    };
  });
}
