# 16 — Marketplace health

`/admin/health` answers one question per market: **is the marketplace working?** Until now the
numbers existed (the sweep already counted expired errands every five minutes) but nobody looked at them.

## Who sees it

Admins with **ops** or **finance** for a market (`requireAdminAnyOf(['ops','finance'])`). An admin
with several markets picks one; money is never added across markets because there is no FX.

Everything on the page is an aggregate (counts, shares, medians, sums). No person is named, so the
service (`src/modules/insights/service.ts`) reads as the system **after** checking the requested
market is in the admin's scope (`InsightsError('out_of_scope')` otherwise).

## Periods

Presets: last **7, 30 or 90 days** (default 30). Days run midnight to midnight in the market's
time zone; today is included up to now. Each figure is compared with the **previous period of the
same length, cut at the same time of day**, so a half-finished today is not compared with a full day.

Deltas: counts and money as a relative change (`+12%`); rates in percentage points (`+3.5 pts`);
time to accept in minutes. With nothing in the previous period a tile shows no delta at all, and the
hero says so once.

## What is measured

Two cohorts, so every rate has an honest denominator:

**Matching**: errands **published** in the period.

| Figure | Definition |
|---|---|
| Fill rate (hero) | Share of the cohort with a `runner_accepted` event (at any time; recent days are still settling) |
| Time to first accept | Median (and 90th percentile) of first `runner_accepted` minus `published_at`, among filled errands |
| Expired with no Runner | Cohort errands with status `expired` and no `runner_accepted` event |
| Runners who accepted | Distinct Runners with a `runner_accepted` event in the period |

`errands.accepted_at` is not used: it is cleared when a Runner withdraws or payment times out. The
event log keeps the first acceptance.

**After payment**: errands whose **first** `payment_confirmed` event is in the period (an errand can be
paid for twice when a Runner backs out and another takes it; it counts once, where it was first paid).

| Figure | Definition |
|---|---|
| Completed | Status `confirmed` or `paid_out` |
| Paid, then cancelled | Status `cancelled`, `expired` or `refunded`: the customer paid and got nothing done |
| Disputed | At least one dispute raised |

**People**: customers posting (and the share who had posted before the period), Runners approved by
KYC in the period, Runners who backed out after payment (`runner_withdrew` from `funded` or
`in_progress`), safety alerts raised (15), the share of Runner acceptances that were a saved Runner
taking an errand offered to them first ("Rehired", 17: `runner_accepted` events with `rehired`), and
tips paid (20: count, with the total).

**Money** (market currency, settled in the period): payments in (`payment_intents` succeeded),
refunds out (`refunds` succeeded), payouts to Runners (`payouts` paid).

**By area**: per origin service area, the matching cohort's posted count, fill rate (as a meter),
median time to accept, expiries with no Runner, and verified Runners serving the area. An area with
at least **5** errands and a fill rate under **60%** is marked **Needs Runners** (Q32). Busiest first;
inactive areas appear only if errands started there.

## Alerts to ops (Q33)

Once a day per market, from **09:00 market time**, the sweep looks at the **last 7 full days** (today
left out, as its errands are still settling) and the 7 before, and tells the market's **ops** admins
(and super admins) in one push notification (`health_alert`) when:

| Finding | Rule |
|---|---|
| Low fill rate | At least 10 errands posted and under 60% filled |
| Falling fill rate | Not low, but 15 points or more under the 7 days before (at least 10 errands in each) |
| Areas need Runners | Any area marked Needs Runners (at least 5 errands, under 60% filled) |
| Runners backing out | 3 or more backed out after payment |

The notification links to this page for that market, last 7 days. Each market's day is checked once:
`ops_health_checks (market_id, day, alerts)` records it (found something or not) before anyone is told,
so two sweeps can't both send. Clients have no access to that table, and its rows never change.
Thresholds are in `src/modules/insights/domain/health.ts` (`healthAlerts`); the service is
`src/modules/insights/alerts.ts`.

## The chart

Errands posted and filled per day, in **emphasis form**: filled in the accent green, posted as grey
context, one axis. It has a legend, names at the line ends, a crosshair and tooltip on hover, tap or
arrow keys, and a "Show as a table" view with every day. It draws at its real width, so text keeps
its size on a phone. Series colours are CSS variables (`--chart-emphasis`, `--chart-context` in `globals.css`),
checked with the palette validator against each mode's surface. Dark mode has its own green
(`#3FB27E`), because the UI accent is too light for a chart line. The grey fails the chroma check by design: it is meant to read as grey.

## Files

- `src/modules/insights/domain/health.ts`: pure. Period windows in a time zone (DST-safe), rates, deltas, day filling, the area threshold.
- `src/modules/insights/service.ts`: `marketHealth()`, scope check and the SQL aggregates.
- `src/app/[locale]/admin/health/page.tsx`: the page. `src/ui/insights/fill-chart.tsx`: the chart.
- Tests: `tests/unit/health-domain.test.ts`, `tests/integration/health.test.ts` (every market; history moved into a random past week so other tests' data cannot leak in), `tests/e2e/health.spec.ts`.

## Not built yet

- This daily summary is push only, with fixed thresholds. Operational problems (errands nobody takes, people waiting, money stuck) are [staff alerts](./32-staff-alerts.md), with channels per person and thresholds per market.
- Category breakdowns, cohorts by week, export to CSV.
- Precomputed rollups. The queries scan one market's errands in the period, using the
  `errands_market_status` and `errand_events_errand` indexes. That is fine at current volume; add a
  nightly rollup table if the page gets slow.
