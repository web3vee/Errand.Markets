# 13 — Payments, escrow, refunds and payouts (as built in Stage 6, milestones 1–2)

The design is in [04](./04-payments-and-ledger.md). This page records what milestone 1 built, what it deliberately left for later, and what has to happen before real money moves.

## What happens

```mermaid
sequenceDiagram
  actor C as Customer
  participant App as Errand.markets
  participant P as Payment provider (sandbox / Paystack)
  C->>App: Pay ₦2,625.00 (errand is offer_accepted)
  App->>App: freeze quote, create payment_intent (id = provider reference)
  App->>P: create checkout
  App-->>C: redirect to checkout
  C->>P: pay
  P->>App: signed webhook
  App->>P: re-query status + amount (Paystack)
  App->>App: one DB transaction: dedupe event, ledger escrow_funded, errand → funded
  App-->>C: back to the errand (return page re-checks; the redirect alone proves nothing)
  Note over App: later — confirm / auto-release / dispute / cancel
  App->>App: same transaction as the status change: ledger posting (+ refund rows)
  App->>P: after commit: send refunds
  P->>App: refund webhook (or immediate result) → refund_settled
```

## Money rules (all tested)

| Event | Ledger | Refund |
|---|---|---|
| Payment verified | `escrow_funded`: provider clearing → errand escrow. Provider fee posted as an expense (Q12: platform absorbs). | — |
| Payment late (errand cancelled / Runner backed out) or wrong amount | Funded into escrow, then `refund_initiated` for all of it | Full refund. The errand is **not** funded. |
| Confirm, auto-release, dispute released | `escrow_released`: Runner payable = price + items spent (up to the estimate); service fee → revenue; unspent item money → refunds payable | Unspent item money |
| Customer cancels after paying (Q5) | `cancellation_settled`: fixed fee (if set) → Runner payable; rest → refunds payable | The rest. Errand → `refunded` once it settles. |
| Dispute refunded | `refund_initiated` for everything held | Everything held |
| Refund settled | `refund_settled`: refunds payable → provider clearing | — |

Every errand's escrow ends at **0**, and the trial balance (Σ debits − Σ credits) is **0** in every scenario: happy path, cheaper receipt, replayed webhook, wrong amount, late payment, cancellation with and without a fee, both dispute outcomes, and manual refunds.

**Postgres enforces the ledger**, so a code bug fails the transaction instead of corrupting money (`0009_payments_security.sql`):
- entries are positive;
- every transaction balances at COMMIT, with at least 2 entries;
- an entry's currency equals its account's and its transaction's (no FX), in the same market;
- ledger rows can't be updated or deleted;
- idempotency keys are unique;
- a succeeded payment can't be un-succeeded;
- clients have no access to the ledger at all.

## Providers

| Market | Mode | Provider | Status |
|---|---|---|---|
| any | sandbox | `sandbox-pay` | Test checkout page; choices are sent as **signed webhooks** through the real handler. Refunds settle immediately. |
| NG | live | `paystack` | Built from Paystack's public API docs: initialize, verify, refund, HMAC-SHA512 webhooks. Unit-tested with fake responses. **Not yet run against a Paystack test account.** |
| VC | live | `scotia_ecom` | **Not built** — needs Scotiabank's ECom+ documentation (06). In live mode the Pay button explains card payment isn't available yet. |

Paystack needs an email for every payment, but we sign people in by phone. We send `<user id>@<PAYSTACK_CUSTOMER_EMAIL_DOMAIN_NG>`, which should be a domain we own that discards mail. Refund webhook field names are marked UNVERIFIED in the adapter until checked against a test account.

## Decisions applied (2026-11-29)

- **Q5:** the cancellation fee is fixed per market (`market_fee_schedules.cancellation_fee_minor`). **It is not set yet, so cancelling after payment refunds everything** until an admin sets it.
- **Q12:** the platform absorbs processing fees.
- **Q4a:** the service fee applies to the errand price only.
- **Q3:** Saint Vincent is card only.

## Payouts (milestone 2)

A Runner's money is the balance of their `runner_payable` ledger account (`/runner/earnings`). A payout commits **all of it** and records which errands it covers (`payout_items`), so nothing is paid twice. There's only ever one payout in flight per Runner.

| Ledger | When |
|---|---|
| `payout_initiated`: Runner payable → payouts in transit | payout created |
| `payout_settled`: in transit → provider balance (NG) or platform bank account (VC) | provider/bank confirms |
| `payout_failed`: in transit → Runner payable | transfer failed or batch cancelled; the money is paid again next time |
| `payout_reversed`: provider/bank → Runner payable | a paid transfer came back (Paystack `transfer.reversed`) |

Confirmed errands covered by a settled payout move to `paid_out`.

**Nigeria — automated (Q9: per errand on confirmation).**
1. The Runner picks a bank and enters a 10-digit account number.
2. The bank returns the account name (name enquiry), and we register a Paystack transfer recipient.
3. After each confirmation, auto-release, dispute release or cancellation fee, everything owed is sent as one transfer.
4. Results arrive on the same Paystack webhook (`transfer.success` / `failed` / `reversed`). The sweeper retries Runners who are still owed.

**Saint Vincent — bank file, twice weekly, four-eyes (Q9).**
1. The sweeper builds a draft batch on **Monday and Thursday from 09:00** market time. A finance admin can also create one by hand.
2. Two **different** people approve: two admins for a scheduled batch; for a hand-made one, the creator's action counts as the first approval and a second admin completes it. Postgres enforces this too.
3. A finance admin makes the bank file. It's stored privately, its SHA-256 is recorded, and it can be downloaded by finance admins of that market only.
4. The admin uploads the file in the bank portal and marks the batch submitted.
5. The admin marks each line paid or failed. A batch can be cancelled until it's submitted.
6. The file format `generic_csv_v1` is a **placeholder** until Scotiabank's bulk-payment spec arrives. Cells that could run as spreadsheet formulas are neutralised.

**Bank details.** Account numbers are encrypted with AES-256-GCM (`FIELD_ENCRYPTION_KEY`); only the last 4 digits are readable. Clients have no database access to bank details or batches. Runners can read only their own payouts.

**Admin area.** Any admin can enter `/admin`, and each page checks its own permission: Runner review, held errands and disputes need `ops`; payouts need `finance`. The menu shows only what an admin may use. (Before this, the admin area required `ops`, which would have locked out finance-only admins.)

## Left for later milestones

- **Milestone 3:**
  - **Item top-ups (Q17/Q18).** Until then, a Runner who spends more than the estimate is reimbursed up to the estimate, and the shortfall is recorded on the release (`memo.shortfallMinor`).
  - **Runner cancels after payment (Q6).** Needs a "reopen a paid errand" transition; until then the Runner reports a problem.
  - Chargebacks.
  - The daily reconciliation job.
  - Scotiabank ECom+.
  - The 30-minute funding timeout.
- An admin screen for refunds needing attention. The service (`markManualRefundDone`) exists; the page doesn't yet.

## Before real money (go-live checklist)

1. Paystack: test-mode keys in a staging environment. Run a real checkout, webhook, refund and transfer, and confirm the refund webhook fields. Transfers need OTP disabled on the Paystack account.
2. Set the Paystack webhook URL to `/api/webhooks/paystack/ng`, and add Paystack's source IPs as a second check.
3. Decide and set the cancellation fee per market.
4. Point `PAYSTACK_CUSTOMER_EMAIL_DOMAIN_NG` at a domain that discards mail.
5. Set a strong `FIELD_ENCRYPTION_KEY` (32 random bytes, base64) and keep it safe. Losing it makes saved bank numbers unreadable.
6. Get Scotiabank's bulk-payment file spec and replace `generic_csv_v1`.
7. Give at least two people the `finance` permission for Saint Vincent.
