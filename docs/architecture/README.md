# Errand.markets — Architecture (Stage 1)

> Status: **Draft for review.** No app code has been written. Everything here is a proposal until you approve it.

| # | Document | What it covers |
|---|---|---|
| 01 | [Stack & structure](./01-stack-and-structure.md) | Stack confirmation, notes against the decided stack, repo layout, module boundaries, request lifecycle |
| 02 | [Data model](./02-data-model.md) | ERD (markets, identity, errands, ledger, tax, payouts, Phase 2), table-by-table notes, RLS strategy |
| 03 | [Errand state machine](./03-errand-state-machine.md) | States, transitions, guards, side effects, timers |
| 04 | [Payments & ledger](./04-payments-and-ledger.md) | Fee & tax pipeline, double-entry chart of accounts, per-market flow diagrams (NG, VC) |
| 05 | [Adapter interfaces](./05-adapters.md) | `PaymentProvider`, `PayoutProvider`, `KycProvider`, `SmsProvider`, `MapsProvider` + registry and sandbox mode |
| 06 | [External accounts](./06-external-accounts.md) | What you need to set up, per market, and which env var each key goes to |
| 07 | [Data residency](./07-data-residency.md) | What regional pinning would require and what we do now to keep it possible |
| 08 | [Compliance flags](./08-compliance-flags.md) | Questions for a lawyer: launch markets and future regions |
| 09 | [Open questions](./09-open-questions.md) | Product decisions I need from you before Stages 3–6 |
| 10 | [Identity, auth & KYC](./10-identity-and-kyc.md) | As built in Stage 3: sign-in flow, roles, access-control layers, KYC states, local dev |
| 11 | [Errand marketplace](./11-marketplace.md) | As built in Stage 4: posting, screening, browsing, first-to-accept, privacy, messaging, notifications, images |
| 12 | [Fulfilment](./12-fulfilment.md) | As built in Stage 5: sandbox payment, start, proof photos, confirm and auto-release, disputes, cancel/back out, blind ratings |
| 13 | [Payments](./13-payments.md) | As built in Stage 6: checkout, ledger, escrow, refunds, cancellations, Runner payouts (NG transfers, VC four-eyes bank batches), funding timeout, paid back-outs, item top-ups, chargebacks, reconciliation |
| 14 | [Privacy & account data](./14-privacy-and-account-data.md) | Terms and Privacy pages (draft for legal review), "Download my data", self-service account deletion: blockers, what's cleared vs kept, identity erasure |
| 15 | [Safety](./15-safety.md) | Live location while in progress, "Get help" alerts to staff (and the Runner's emergency contact), Runner check-ins, handover codes, the `/admin/safety` queue |
| 16 | [Marketplace health](./16-marketplace-health.md) | The `/admin/health` dashboard: fill rate, time to first accept, expiries with no Runner, outcomes after payment, Runners per area, money in and out per market, and a daily alert to ops when the last 7 days look wrong |
| 17 | [Rehire this Runner](./17-rehire.md) | "Your Runners": save a Runner after a finished errand, and offer them your next errand first for 10 minutes before it opens to everyone |
| 18 | [Business accounts](./18-business-accounts.md) | Teams that post errands together: invitations by phone, admin/poster/viewer roles, monthly budget and per-errand cap enforced in the DB, monthly statement and CSV |
| 19 | [Scheduled errands](./19-scheduled-errands.md) | Post an errand later or every week: a saved template posted by the sweep with a reminder an hour before, pause, skip, edit and stop, exactly-once runs; "Post this again" or "Repeat every week" from a finished errand |
| 20 | [Tips](./20-tips.md) | Tip the Runner after a finished errand: suggested amounts, paid through checkout, released whole to the Runner's earnings with no commission, paid out with their next payout |
| 21 | [Notification settings](./21-notification-settings.md) | Switch push and SMS off by category (payments, disputes, safety and account stay on), quiet hours that hold what can wait, and a daily summary of new errands for Runners |
| 22 | [Monthly invoicing](./22-business-invoicing.md) | Finance turns invoice billing on for a business with a credit limit and terms; the team charges errands to its account, gets one invoice a month and pays by bank transfer; overdue invoices stop new charges |
| 23 | [Error monitoring](./23-error-monitoring.md) | Sentry: what's reported, alerts, the sweeper monitor, personal-data scrubbing, setup |
| 24 | [Setup check](./24-setup-check.md) | One read-only call per provider to prove keys and settings work before going live: `/admin/setup` and `pnpm providers:check` |
| 25 | [Promo codes and invites](./25-promos-and-referrals.md) | Finance makes promo codes; everyone gets an invite link; both people get credit when an invited customer's first errand is done, and Runners get a bonus for inviting Runners. Discounts are paid by the platform, never by the Runner |
| 26 | [Runner reputation](./26-runner-reputation.md) | Runner profiles (rating, errands done, tenure, badges, recent comments) for customers who've worked with them; an ops watchlist for low ratings and back-outs |
| 27 | [Receipts and email](./27-receipts-and-email.md) | A printable receipt per errand from what was actually paid and refunded; receipts, invoices and payouts by email; bank details on invoices and a reminder before they're due |
| 28 | [Priority errands](./28-priority-errands.md) | Customers mark an errand urgent for a fee that goes to the Runner; urgent errands are listed first |
| 29 | [Price guidance](./29-price-guidance.md) | What errands like this usually pay, shown while posting (from taken errands, or ops' starting range), a warning below it, a one-tap "raise the price" nudge when nobody takes an errand, ops controls at `/admin/pricing`, and fill rates in and below range on the health page |
| 30 | [Profiles](./30-profiles.md) | Profile photos (cropped square, seen only by people who've had an errand together and staff), the kinds of errand a Runner likes doing, a profile-strength checklist for Runners, and redesigned Account and Runner profile screens |
| 31 | [Saved places](./31-saved-places.md) | Customers save places they use often (home, office) and pick one for any stop when posting; managed at Account → Saved places, with recent stops to save in one tap. Private to the owner; errands keep their own copy |
| 32 | [Staff alerts](./32-staff-alerts.md) | Checks every 5 minutes for errands nobody takes, people waiting (identity checks, disputes, support), stuck refunds, failed payouts, money that doesn't match and a failing daily setup check; tells the right staff once, reminds until someone's on it, and says when it clears; `/admin/alerts` with channels per person and thresholds per market |

Repo root also has [`.env.example`](../../.env.example) with every secret namespaced per market.

## Principles that every later stage follows

1. **Market is a first-class dimension.** Users, errands, offers, payment intents, ledger accounts, ledger transactions, payouts, disputes, and reports carry a `market_id`. Every service call runs inside a `MarketContext` built from the `markets` row; no code reads a currency, phone prefix, fee, tax rate, locale or provider from anywhere else.
2. **Money is `bigint` in minor units + ISO 4217 code.** The minor-unit precision comes from `markets.currency_minor_unit`. There is no FX. A ledger entry's currency must match its account's currency, which is enforced in the DB.
3. **Balances come from the ledger.** Nothing stores a mutable balance. Journal entries are append-only, and corrections are reversing entries.
4. **Providers are behind interfaces.** Domain code receives `ctx.providers.payment` and similar handles. Lint rules stop `src/modules/**` from importing `src/providers/**`.
5. **Provider truth drives money state.** Payment, refund, payout and KYC status change only on a verified webhook or a server-side status query. Client redirects only ever trigger a server-side re-check.
6. **Everything is idempotent.** Webhooks are deduplicated by `(provider, event_id)`. Ledger transactions have unique `idempotency_key`s. Mutating API routes accept an `Idempotency-Key`.
7. **Defense in depth.** Zod at the edge, RBAC + market scope in the service layer, RLS in Postgres, and DB constraints and triggers for invariants (balanced journals, legal state transitions, same-market offers).
8. **Phase 2 is additive.** Ride-hailing, drivers, corporate accounts, subscriptions, priority and inter-island are each new tables or nullable columns, never a rewrite.
