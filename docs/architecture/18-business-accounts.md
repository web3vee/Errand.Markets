# 18 — Business accounts

The homepage used to say "Business accounts with team access and monthly invoicing are coming soon".
This is the team part of that, plus spending limits and a monthly statement. Invoice billing (paying
monthly instead of per errand) is in 22.

A **business account** is a team in one market that posts errands together. Every member sees the
team's errands; admins set a monthly budget and a per-errand cap; anyone on the team can read the
monthly statement and download it as CSV. **Each errand is still paid for by whoever posts it**,
exactly as a personal errand is.

## Roles

| Role | Sees team errands and statements | Posts for the team | Manages team, limits, invitations, closing |
|---|---|---|---|
| `admin` | yes | yes | yes |
| `poster` | yes | yes | no |
| `viewer` | yes | no | no |

An open business with members always has at least one admin. A deferred constraint trigger checks it
at commit, so a hand-over can happen in either order. The last admin can't leave or step down while
others remain; the last member leaving closes the business. The only member sees no "Leave team"
button: closing is a deliberate action with its own confirmation.

## The flow

1. **Start one.** `/[market]/account/business` → name it. The creator becomes its admin. One person
   can be on up to 10 open businesses; a business can have up to 50 members (both enforced in the DB).
2. **Invite by mobile number.** An admin enters a number (validated for the market) and a role. If
   someone in the market already has that verified number they get an in-app and push notification
   (`business_invite`); otherwise the invitation waits for them to sign up with that number. **We never
   text a number we were given** (Q37). Invitations last 7 days; inviting the same number again
   replaces the pending one. Admins can cancel pending invitations.
3. **Join.** The invitee sees "Invitations to you" on the same page and joins or declines. Matching is
   by the *verified* phone on their account, in the same market. Whoever sent it is told (`business_joined`).
4. **Post for the team.** The post form has "Post for" (Just me / each team they can post for), with
   the cap and the budget left this month shown as a hint and a warning as they type. The team page has
   "Post an errand for the team" (`?business=` preselects it).
5. **See it.** Team members see the errand on the team page, and can open it read-only: title, details,
   items, status and history, with "Posted for Kola Foods by Pat". Not its chat, payments, disputes,
   exact pins or contact numbers: those stay with the poster and the Runner. Someone else's *draft*
   isn't listed. Runners are never told an errand is a business's (Q10 still holds).
6. **Statement.** `/account/business/[id]/statement?month=YYYY-MM`: every team errand *published* that
   month (market time), who posted it, its status and value, what was paid for it (succeeded payments,
   top-ups included) and refunded (succeeded refunds), with totals. The CSV has the same rows.

## Limits: what counts

An errand's **value** for both limits is its price plus the estimated cost of items to buy. Fees are
excluded (they're computed at payment and differ by method). The **monthly budget** counts errands
published in the current month, market time, that are live or done (`open` … `paid_out`, `disputed`).
Drafts, cancelled, expired and refunded errands don't count, so cancelling frees budget (Q39).

Checked when an errand is created (cap), published (cap, budget, and that the poster may still post for
an open business), and when its price changes. A poster removed from the team can't publish their old
business draft. An errand cleared by admin review that no longer fits stays a draft for the customer
to change, instead of failing the admin's action.

## Data

- `business_accounts (id, market_id, name, status active|closed, monthly_budget_minor?, errand_cap_minor?,
  created_by, created_at, closed_at)`. Never deleted; closing can't be undone.
- `business_members (business_id, user_id, role, added_by, created_at)`, primary key on both ids.
- `business_invites (id, business_id, phone_e164, role, invited_by, expires_at, ended_at, outcome)`. At
  most one pending per number per business (partial unique index).
- `errands.business_account_id` (the Phase 2 placeholder), now a foreign key. **Fixed at creation.**

## Security

- **Clients only read.** All three tables are `SELECT`-only for `authenticated`. RLS: a business row for
  its members (and ops/finance/support admins of its market); member rows for the team; invitations for
  the business's admins and for the person whose verified number they're addressed to.
- **Team visibility is separate from participant visibility.** New permissive policies
  (`errands_team_read`, and the same for `errand_stops`, `errand_items`, `errand_events`) use
  `app.can_see_team_errand()`. `app.can_see_errand()` is **unchanged**, so disputes, top-ups, media,
  realtime topics and chat stay with the customer, the Runner and staff. `places` stay owner/Runner only.
- **The money rules are in the database.** Trigger `app.enforce_errand_business` re-checks membership,
  the business's status and market, the cap and the monthly budget on insert, publish and price change,
  under a row lock on the business, so two posts can't both squeeze under the budget. The service
  checks first only to give a clear error (`business_not_allowed`, `business_over_cap`, `business_over_budget`).
- **CSV.** Cells that start with `= + - @` (or tab/CR) get a leading `'` so a spreadsheet never runs an
  errand title as a formula. Downloads are rate-limited and `no-store`.

## Admins acting for a teammate

An admin of an active team can **confirm** or **cancel** an errand another member posted for the team,
as the poster could (say the poster is away). `actsAsCustomer` in `errands/fulfilment.ts` checks it; the
errand event records the admin as the actor, with `onBehalfOf` the poster. Money is unchanged: refunds
still go back to whoever paid. On the errand page the admin sees a "As the team's admin" panel and the
proof photos (`media_team_admin_read`, migration 0047). Admins also get the "errand done, please
confirm" notification, and the poster is told when an admin confirmed or cancelled (`team_errand_handled`).
Paying, chatting, tips, ratings and disputes stay with the poster. Posters and viewers can only look.

## Budget warning

When a team's errands this month (price + items, as for the budget) reach **80%** of its monthly budget,
its admins get `business_budget_warning` once that month: the sweep checks teams with a budget and
records the month in `business_accounts.budget_warned_month` (migration 0048).

## Account deletion and export

Deleting an account takes the person off every team first. Where they were the only admin, the
longest-standing member becomes admin; where they were the only member, the business closes. Pending
invitations to their number end. The data export lists their memberships (`businessAccounts`).

## Not built yet

- Team members other than admins acting on each other's errands; chatting with the Runner for someone else.
- Admin (staff) tooling for business accounts beyond billing (22) and what RLS already shows ops and finance.
