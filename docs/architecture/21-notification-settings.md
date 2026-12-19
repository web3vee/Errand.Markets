# 21 — Notification settings

`/notifications/settings` (linked from Notifications and Account). People choose which push and text
messages reach their phone, set quiet hours, and Runners choose how they hear about new errands.
**Every notification is still recorded in the app**; settings only change push and SMS.

## Categories

Each notification type has a category and an `urgent` flag (`NOTIFICATION_TYPES`).

| Category | Can be switched off | Examples |
|---|---|---|
| Your errands | Push and SMS | started, done, cancelled, confirm reminders, ratings, rehire offers |
| Messages | Push | chat messages, support replies |
| New errands near you | One by one / daily summary / off (Runners) | `errand_nearby` |
| Scheduled errands | Push | reminders, posted, skipped |
| Business teams | Push | invitations, someone joined |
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

## Data and security

- `notification_preferences (user_id, push_off text[], sms_off text[], quiet_start, quiet_end,
  jobs_mode instant|digest|off, digest_sent_at, updated_at)`. No row means the defaults: everything on.
- `notification_deliveries.not_before`, with a partial index on held deliveries.
- `SELECT` only for `authenticated`, RLS on `user_id = auth.uid()`; the server writes. Checks: only
  switchable categories in the off lists, quiet hours both or neither and different, a known jobs mode.
- Settings are applied when a notification is created, so changing them doesn't affect alerts already
  held for quiet hours.

## Account data

The export includes `notificationSettings`; deleting an account deletes them.

## Not built yet

- Per-errand mute ("stop telling me about this one").
- A summary option for other categories.
- Email.
