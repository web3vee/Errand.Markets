# 19 — Scheduled and recurring errands

A customer can set an errand to post **later** (once, at a chosen time) or **every week** (on chosen
days at a chosen time, optionally until an end date). We post it for them at that time, exactly as if
they had pressed "Post" then, and tell them it's live.

A schedule is a saved *template*, not an errand. Each run creates a fresh, ordinary errand: the same
price checks, prohibited-item screening, contact-detail rules, team budget and offers flow as any other.
Nothing about an errand changes because a schedule posted it, apart from `errands.schedule_id`.

## The flow

1. **Post form → "When should it go live?"** Now (as before), Later (a date and time), or Every week
   (day checkboxes, a time, optional "Until"). Times are in the market's time zone, shown in the label
   ("At (WAT)").
2. When scheduling, "When?" (a fixed window) is replaced by **"Needs doing within"** (any time, or 1–8
   hours after it's posted), since a fixed window would be in the past by the next run. Photos aren't
   offered (Q42). There is no draft button.
3. **Checked up front.** The template is validated against the first run (`validateErrandInput`), so a
   bad price, a prohibited item or contact details fail at once, not silently next week.
4. **Reminder.** About an hour before a run: "Your errand … posts at 9:00" (`schedule_reminder`), with
   time to pause or skip it. Not sent for a run less than an hour after the schedule was made.
5. **Run.** The 5-minute sweep posts it and sends `schedule_posted`. If posting fails it sends
   `schedule_skipped` with the reason; the schedule carries on with the next run unless the reason can't
   go away by itself (see below).
6. **`/errands/scheduled`.** Every schedule with its rule, next run, last posted errand (linked) or last
   skip and why, and Pause / Resume / Skip next / Stop.

## Rules

| | |
|---|---|
| First run | At least 5 minutes from now, at most 30 days ahead (one-off). Weekly: the next chosen day/time at least 5 minutes away. |
| Limit | 20 schedules that haven't ended, per customer (enforced in the DB). |
| Late runs | If the sweep reaches a run more than 60 minutes after its time (an outage), it is **skipped** as `missed`, not posted late (Q40). |
| Pause | Nothing posts. **Resume doesn't post the runs missed while paused** (Q41); it continues from the next one. |
| Skip next | Weekly only: moves to the following run. |
| Stop | Ends the schedule. Errands it already posted carry on. Can't be undone. |
| One-off | Ends after its run, posted or skipped. |
| Until | The last run is on or before that local date; then the schedule ends. |
| Time changes | Times are local. A time that doesn't exist on a DST change day (01:30 when clocks jump to 02:00) moves forward by the gap. NG and VC have no DST. |

**Exactly once.** The sweep locks due schedules (`FOR UPDATE SKIP LOCKED`) and moves `next_run_at` on
*before* posting, in the same transaction, so two sweeps can't post the same run twice. A crash after
the move and before the post loses that one run rather than duplicating it.

**When a run can't post.** Budget, cap, price or screening failures skip just that run (the next one
may fit: a new month resets the team budget, Q43). A saved Runner who is no longer available is dropped
from that run and the errand goes to everyone (Q44). An account that can no longer post, a business it
can no longer post for, or a category or area that no longer exists **ends** the schedule.

## Editing a schedule

"Edit" on the Scheduled page changes what's posted and when, in place:

- **What:** title, details, price, time window ("Needs doing within").
- **Where:** the drop-off and the optional pick-up / buy / collect stop (kind, area, pin, landmark,
  contact, instructions). Saved places (31) can fill a stop; the edit form doesn't save new ones.
- **Items:** whether the Runner buys anything (when the category allows it) and the list.
- **Saved Runner:** offer it first to one of your saved Runners, or to everyone.
- **When:** the date and time of a one-off; the days, time and end date of a weekly one.

Its kind (once or weekly), category and team stay as they are; to change those, stop it and schedule a
new errand. The database refuses a change of kind or team.

The edit is checked like a new schedule (`updateSchedule`): the same title, details, stop and item limits
as the post form, then the errand checks as if posted at the next run (a drop-off in a served area, items
when buying, contact details, prohibited items, team cap, the saved Runner). Choosing a saved Runner who
can't take errands is refused; a saved Runner the schedule **already had** who has since become
unavailable is kept, so other edits still save, and each run falls back to everyone as before (Q44). A
stop in an area that's no longer served comes back empty in the form, to pick another. The next run is
worked out again from now; a paused schedule stays paused. Errands it already posted don't change.

## Post this again

A finished errand of your own (confirmed, paid out, cancelled, refunded or expired) shows "Need it
again?" with **Post this again** and **Repeat every week**. Both open the post form filled in from it
(`errandCopy`, RLS: the customer only): category, title, details, price, items, places and contacts,
and the team if you can still post for it. Repeat every week also picks "Every week", leaving the days
and time to choose. Nothing is posted until the form is sent; photos aren't copied.

## Data

- `errand_schedules (id, market_id, customer_id, business_account_id?, title, template jsonb, kind
  once|weekly, weekdays smallint[]?, local_time?, until_date?, first_run_at, next_run_at?, status
  active|paused|ended, reminded_for?, runs, last_run_at?, last_errand_id?, last_skip_reason?, …)`.
  The template holds what the post form sent, money as strings in minor units.
- `errands.schedule_id`, a foreign key, fixed at creation.

## Security

- **Clients only read.** `SELECT` for `authenticated`, RLS `customer_id = auth.uid()`. Every change
  goes through the service as the service role.
- Check constraints keep the shape honest: weekly needs days in 1–7 and an `HH:MM` time; one-offs have
  neither; `status = 'ended'` exactly when `next_run_at` is null.
- Trigger `app.enforce_schedule_rules`: the owner, market, kind and business never change; an ended
  schedule can't restart; on insert the customer is active in that market, may post for the business
  (admin or poster of an active business there), and has fewer than 20 live schedules. Rows are never
  deleted.
- Trigger `app.enforce_errand_schedule`: an errand's `schedule_id` must be the same customer's schedule
  with the same business, and never changes.

## Account deletion and export

Deleting an account ends its schedules and clears their templates (titles, addresses, notes). The data
export lists them (`scheduledErrands`).

## Not built yet

- Changing a schedule's team, category or kind (stop it and make a new one).
- Other rules: every two weeks, monthly, several times a day.
- Photos on a scheduled errand (Q42).
