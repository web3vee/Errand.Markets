# 21 — Notification settings

`/notifications/settings` (linked from Notifications and Account). People choose which push, text and
email messages reach them, which updates wait for a daily summary, set quiet hours, and Runners choose
how they hear about new errands. They can also mute a single errand from its page.
**Every notification is still recorded in the app**; settings only change push, SMS and email.

## Categories

Each notification type has a category and an `urgent` flag (`NOTIFICATION_TYPES`).

| Category | Can be switched off | Email on request | Daily summary | Examples |
|---|---|---|---|---|
| Your errands | Push and SMS | Yes | Yes | started, done, cancelled, confirm reminders, ratings, rehire offers |
| Messages | Push | Yes | No (someone is waiting) | chat messages, support replies |
| New errands near you | One by one / daily summary / off (Runners) | No | Its own | `errand_nearby` |
| Scheduled errands | Push | Yes | Yes | reminders, posted, skipped |
| Business teams | Push | Yes | Yes | invitations, someone joined |
| Payments and disputes | **No** | accepted (pay now), paid, top-ups, payouts, disputes, tips |
| Safety | **No** | alerts, check-ins |
| Your account and verification | **No** | identity checks |

The locked categories are what someone needs to get paid, stay safe and keep their account working
(Q47). The database refuses them in the off lists as well.

Staff alerts ([32](./32-staff-alerts.md)) are in the account category, so these settings don't switch
them off; staff choose push, text and email per kind of alert on `/admin/alerts` instead.

## Quiet hours

A start and end time in market time (may run past midnight). Push and SMS for notifications that can
wait are held until the end (`notification_deliveries.not_before`); the 5-minute sweep releases them
once (`releaseHeld`, `FOR UPDATE SKIP LOCKED`). **Urgent** ones never wait: anything about an errand in
progress (accepted, paid, started, cancelled, Runner backed out, top-ups, funding timeouts, rehire
offers, chat messages) and safety.

## Daily summary of new errands

A Runner who chooses it gets no push per new errand. Once a day, at the end of their quiet hours or at
08:00 market time, the sweep sends one `jobs_digest` ("5 new errands were posted in your areas since
your last summary"), and none if nothing new arrived. "Off" sends nothing; the list is still there.
The summary goes by push unless push is off for new errands. (Before, the setting that asked for the
summary also kept it from being pushed, so it only reached the app. It's now in the account category
and its channels come from the person's settings.)

## Daily summary of other updates

Your errands, Scheduled errands and Business teams each have a "Daily summary instead" box
(`summary_on`). Updates in those categories that can wait send nothing when they happen; they're in the
app. At the same time as the summary of new errands, the sweep counts the ones the person **hasn't
read** since the last summary and sends one `daily_summary` ("3 updates you haven't read yet"), or none
if there are none. It goes by push if push is on for any category it covers, by email if email was
chosen for any of them, never by SMS. **Urgent** updates (a cancellation, the Runner withdrawing or
starting, a rehire offer) still come at once. Messages can't wait for the summary.

## Email

Money documents are emailed unless switched off ([27](./27-receipts-and-email.md)). The switchable
categories except new errands can be emailed too, **only if the person ticks Email** for them
(`email_on`). The email boxes only appear for accounts with an email address (today, Google sign-in).
Types that can be emailed carry `email: true` in `NOTIFICATION_TYPES`; it's the same text, with a link
to the page. Email never waits for quiet hours. An update held for the daily summary isn't emailed on
its own; the summary is.

## Muting one errand

"Mute this errand" on an errand's page (its customer, its Runner, or an admin of the team it was posted
for: whoever can see it) stops push, SMS and email for the updates about it that can wait. They're still
in the app. Urgent updates still come, and so do payments, disputes and safety (locked). Chat messages
aren't affected (they're about the conversation, not the errand). Muted errands are listed on the
settings page with an Unmute button. A mute applies to the notifications that carry the errand's id.

## Data and security

- `notification_preferences (user_id, push_off text[], sms_off text[], email_off text[], email_on
  text[], summary_on text[], quiet_start, quiet_end, jobs_mode instant|digest|off, digest_sent_at,
  updated_at)`. No row means the defaults: push and SMS on, money emails on, nothing else emailed, no
  summary. `digest_sent_at` is shared by both summaries.
- `errand_mutes (user_id, errand_id, created_at)`, primary key on the pair. `SELECT` for its owner
  (RLS), written only by the server, which checks the person can see the errand.
- `notification_deliveries.not_before`, with a partial index on held deliveries.
- `SELECT` only for `authenticated`, RLS on `user_id = auth.uid()`; the server writes. Checks: only
  switchable categories in the off lists, `email_on` ⊆ errands/messages/scheduled/team, `summary_on` ⊆
  errands/scheduled/team, quiet hours both or neither and different, a known jobs mode.
- Settings are applied when a notification is created, so changing them doesn't affect alerts already
  held for quiet hours.

## Account data

The export includes `notificationSettings` and `mutedErrands`; deleting an account deletes both.

## Not built yet

- A mute that ends by itself (for a day, until the errand is done).
- Choosing the summary time separately from quiet hours.
