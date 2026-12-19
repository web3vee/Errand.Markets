# 32 — Staff alerts

A small team runs two markets. The app records everything that needs a person (refunds the provider
refused, payouts that failed, support chats nobody answered, errands nobody takes), but apart from
safety (15) and the daily health check (16) nothing told anyone. Staff alerts do: each sweep checks
every live market and tells the right staff **once** when a problem starts, **reminds** them while
nobody has picked it up, and says when it has **cleared**.

## What is checked

Every sweep (5 minutes). Each kind goes to staff with that permission (or `super`) for the market.

| Kind | Permission | Counts | Default threshold (Q62) | Urgent |
|---|---|---|---|---|
| Errands nobody has taken | ops | Open errands not accepted after the wait (not those still offered to a saved Runner first, 17) | 3 or more, waiting 60 min | |
| Identity checks waiting for a decision | ops | Runners whose check came back (`in_review`) | 1, waiting 24 h | |
| Disputes waiting | ops | Open disputes | 1, waiting 24 h | |
| Support chats waiting for a reply | support | Open chats where the person wrote last | 1, waiting 60 min | |
| Refunds stuck | finance | Refunds `failed` or `manual_required`, and ones not sent after the wait; invoice payments not owed (22) that were refused, or aren't back after the wait | 1, waiting 24 h | |
| Failed payouts | finance | Runners whose latest payout failed (a newer payout clears it) | 1 | ✓ |
| Payments that don't match the books | finance | Open reconciliation issues (13) | 1 | ✓ |
| Setup check failing | config | Checks that **fail** in the setup check (24), run **once a day** per market with the platform checks | 1 | ✓ |

The daily health check (16) is unchanged and still pushes ops its own summary.

## An alert's life

- **Opened** when a check finds a problem (at least the minimum count, after the wait) and there's no
  open alert of that kind in the market. Staff are told (`staff_alert`, or `staff_alert_urgent`).
- **Updated** quietly on each later check (count, oldest), never told again for the same state.
- **Reminded** every **4 hours** (Q62) while it stays open, unless someone pressed **I'm on it**
  (acknowledged) or **snoozed** it (1, 4 or 24 hours).
- **Resolved** when the check stops finding it (or the kind is switched off). Staff get a short
  "cleared" notification (`staff_alert_resolved`, push only). A resolved alert is final; a new problem
  later is a new alert.

One check per market and kind runs at a time (an advisory lock), and the database allows only one open
alert per market and kind, so two sweeps can't both open or resolve one.

## How staff hear

In-app always. Each staff member chooses **push, text message and email** per kind on `/admin/alerts`;
until they do, push and email, plus texts for urgent kinds. These are `account` notifications, so the
general notification settings (21) don't switch them off; non-urgent ones wait for the person's quiet
hours, urgent ones don't. Email needs an email address on the account; texts need the phone number
every account has.

## The admin page

`/admin/alerts` (any of ops, support, finance, config; "Alerts" in the header with the number open):

- **Open** alerts the admin's permissions cover, with the count, how long the oldest has waited, a link
  to the page to fix it, **I'm on it** and **Snooze**. Who acknowledged is shown to everyone.
- **Cleared in the last 7 days.**
- **How you hear about alerts**: the channels per kind.
- **Thresholds** for a market: on/off, the wait in minutes (kinds that only count failures have none)
  and the minimum count, for the kinds the admin's permissions cover. Changes apply from the next check.

Acknowledging, snoozing and changing thresholds are written to the admin audit log.

## Data

- `staff_alerts (id, market_id, kind, status, count, oldest_at, detail, opened_at, last_seen_at,
  last_notified_at, resolved_at, acknowledged_by, acknowledged_at, snoozed_until)`: one open row per
  market and kind (partial unique index). Market, kind and opening time never change; resolved rows are
  final; rows are never deleted.
- `staff_alert_settings (market_id, kind, enabled, minutes, min_count, last_checked_at, updated_by)`:
  no row means the defaults. `last_checked_at` is when the setup check last ran for the market.
- `staff_alert_subscriptions (user_id, kind, push, sms, email)`: no row means the defaults.
- All three are server-only: no client role can read or write them (RLS on, no grants). The rules
  (kinds, ranges, shapes) are also checked in the database.

Code: `src/modules/alerts/domain/alerts.ts` (kinds, defaults, `decide`), `src/modules/alerts/service.ts`
(checks, lifecycle, page actions), the sweep step in `src/server/workflows.ts` (`runStaffAlertChecks`).

## Not built yet

- Alerts for problems outside a market (the platform settings): they're included in each market's
  setup alert, so an admin for all markets sees one per market.
- On-call rotation or escalation (tell someone else if nobody acknowledges).
- Alerts on SMS or push delivery failures (23).
- Moving the daily health summary (16) into this page.
