# 13 — Payments, escrow, refunds and payouts (as built in Stage 6)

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
  The days and hour are market config (`payoutBatchSchedule`, `markets.payout_batch_schedule`); unset means Monday and Thursday from 09:00. The Earnings page shows the market's own days in the reader's language.
2. Two **different** people approve: two admins for a scheduled batch; for a hand-made one, the creator's action counts as the first approval and a second admin completes it. Postgres enforces this too.
3. A finance admin makes the bank file. It's stored privately, its SHA-256 is recorded, and it can be downloaded by finance admins of that market only.
4. The admin uploads the file in the bank portal and marks the batch submitted.
5. The admin marks each line paid or failed. A batch can be cancelled until it's submitted.
6. The file format `generic_csv_v1` is a **placeholder** until Scotiabank's bulk-payment spec arrives. Cells that could run as spreadsheet formulas are neutralised.

**Bank details.** Account numbers are encrypted with AES-256-GCM (`FIELD_ENCRYPTION_KEY`); only the last 4 digits are readable. Clients have no database access to bank details or batches. Runners can read only their own payouts.

**Admin area.** Any admin can enter `/admin`, and each page checks its own permission: Runner review, held errands and disputes need `ops`; payouts need `finance`. The menu shows only what an admin may use. (Before this, the admin area required `ops`, which would have locked out finance-only admins.)

## Milestone 3

**Funding timeout (Q15).** An accepted errand not paid within 30 minutes (`unfunded_offer_timeout_minutes`) goes back to `open`:
- the Runner is released, and both sides are told;
- unfinished checkouts are expired;
- a payment that still arrives later is refunded automatically.

**Runner backs out after payment (Q6).** Allowed while `funded`, or `in_progress` on a non-shopping errand. Once a shopping errand has started, the Runner may have bought items, so they report a problem instead.
- The errand returns to `open` with a fresh expiry, and the customer's money stays held.
- The Runner gets a strike (`runner_profiles.strikes`), with no money penalty.
- The customer's choice:
  - **Wait for another Runner:** the next Runner to accept goes straight to `funded`, because it's already paid. The price is locked.
  - **Cancel:** full refund.
- If nobody accepts before it expires, it's refunded and ends `refunded`.

This added three state transitions (`funded → open`, `in_progress → open`, `expired → refunded`) in TypeScript and Postgres. The parity test still holds.

**Item top-ups (Q17/Q18).**
1. On a shopping errand in progress, the Runner asks for an extra amount, with an optional note.
2. The customer either:
   - **pays it** through the same checkout: ledger `topup_funded`, into the errand's held money;
   - **declines** (Q18): they agree in chat what to buy within the budget, or the customer cancels.
3. One request can be open at a time. It closes when the errand is completed, disputed or backed out of, and a payment arriving after that is refunded.
4. At release, the Runner is reimbursed up to the estimate plus paid top-ups. Any unspent amount goes back to the customer.

**Tips.** After confirming, the customer can tip the Runner through the same checkout (`purpose = 'tip'`). Ledger `tip_funded` then `tip_released`: the whole tip passes through the errand's escrow to `runner_payable` and is paid out with the Runner's earnings. See [20](./20-tips.md).

**Chargebacks.** A provider chargeback (Paystack `charge.dispute.create`, field names UNVERIFIED) is recorded once.
- If the errand isn't finished, it's frozen as a dispute (reason "card payment disputed with the bank").
- A finance admin settles it as **won** (nothing moves) or **lost**:
  - The money is taken first from what the errand still holds; the errand ends `refunded` because the bank refunded the customer.
  - Any rest is a platform loss (`chargeback_losses`).
  - If the Runner was at fault (Q12), the loss is recovered from their **unpaid** earnings only, never below zero.

**Reconciliation.** Findings appear on the admin Payouts page and close automatically when the problem clears. A finance admin can also mark one handled.
- **Our own books, every sweep:**
  - the trial balance is zero;
  - no finished errand still holds money;
  - payouts in transit match in-flight payouts;
  - no refund or transfer is stuck for more than 24 hours.
- **Against the provider, once a day** at 02:00 market time, for providers that can list payments (Paystack): payments only the provider has, payments only we have, and amount differences.

## Refunds that need attention

`/{locale}/admin/refunds` (finance permission, own markets only; linked in the header and from a `refund_stuck` reconciliation finding) lists, oldest first, every refund the app couldn't finish on its own:

| Shown as | Status | What finance can do |
|---|---|---|
| Refund by hand | `manual_required` (the provider can't refund by API) | Refund in the provider's dashboard or by bank transfer, then **mark as done** |
| Provider refused | `failed` (provider's refund webhook) | **Try again now**, or pay another way and **mark as done** |
| Sending fails | `requested` with a failure reason (the provider call errors; the sweeper keeps retrying) | **Try again now** |
| Not confirmed | `pending` or `requested` for 24 hours | `requested`: **try again now**. `pending`: **mark as done** only if the provider's dashboard shows it paid |

- **Try again** (`reopenRefund`) puts the refund back to `requested` and sends it at once. It is never offered for `pending` (the provider may still pay it, so sending again could refund twice) or `manual_required`.
- **Mark as done** (`markManualRefundDone`) needs a reference of 3 to 100 characters (bank transfer or provider refund ID). It settles the refund in the ledger like a provider confirmation, so a cancelled errand becomes `refunded`. The reference is stored on the refund (`manual_reference`; the customer can see it); who did it and their note go to the admin audit log. A database check allows `manual_reference` only on a succeeded refund.
- Each row shows the errand, customer, amount, reason, provider, the payment and refund references to search for at the provider, how long it has waited, and the last error.
- Sandbox: tick "Refunds of this payment need staff" on the test checkout page to make that payment's refunds come back `manual_required`.

## Still not built

- **Scotiabank ECom+ (Saint Vincent card payments).** Waiting for their documentation. Saint Vincent works end to end in sandbox mode only.

## Before real money (go-live checklist)

1. Paystack: test-mode keys in a staging environment. Run a real checkout, webhook, refund and transfer, and confirm the refund webhook fields. Transfers need OTP disabled on the Paystack account.
2. Set the Paystack webhook URL to `/api/webhooks/paystack/ng`, and add Paystack's source IPs as a second check.
3. Decide and set the cancellation fee per market.
4. Point `PAYSTACK_CUSTOMER_EMAIL_DOMAIN_NG` at a domain that discards mail.
5. Set a strong `FIELD_ENCRYPTION_KEY` (32 random bytes, base64) and keep it safe. Losing it makes saved bank numbers unreadable.
6. Get Scotiabank's bulk-payment file spec and replace `generic_csv_v1`.
7. Give at least two people the `finance` permission for Saint Vincent.
8. Check the Paystack dispute (`charge.dispute.*`) and refund webhook field names against a test account.
