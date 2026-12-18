# 20 — Tips

After a finished errand the customer can add a tip for the Runner. **All of it goes to the Runner**:
no commission, no service fee, and the platform absorbs the card fee, as for any payment (Q12).

## The flow

1. The errand is **confirmed** (by the customer, by auto-release or by a dispute decided for the Runner).
   For the next **14 days** the customer's errand page shows "Add a tip for {name}?" (Q46).
2. Suggested amounts are 10%, 15% and 20% of the errand's price, rounded up to a whole unit of the
   currency (₦2,500 → ₦250 / ₦375 / ₦500), or any other amount up to the limit.
3. "Pay tip" opens the same checkout as the errand's payment, for the tip only.
4. When the provider confirms the payment, the tip is added to the Runner's earnings and they're told
   (`tip_received`, push). In Nigeria it's paid out straight away, like earnings on confirmation; in
   Saint Vincent it goes in the next bank batch.
5. Both sides see it on the errand page. The Runner's Earnings page shows the total and recent tips.

One tip per errand. Picking a different amount before paying replaces the unpaid one.

## Tipping from the rating step

While the customer still has to rate (7 days) and can tip, the "Rate {name}" form also shows
"Add a tip for {name}", marked **Optional**: "No tip" (chosen by default) or the suggested amounts.
"Send rating" saves the rating first and, if a tip was picked, goes straight to the tip's checkout, so
rating and tipping take one tap. If the tip is refused (the limit, payments unavailable), the rating
still stands and the error shows by the tip panel.

The separate tip panel stays hidden while the rating form offers the tip, and appears once the
customer has rated without one (other amounts and a note are there), until the 14 days are up.

## Limit

At most the errand's price, unless the market sets a lower or higher cap
(`market_fee_schedules.tip_max_minor`). Not set in any market yet.

## Money

| Event | Ledger |
|---|---|
| Tip paid | `tip_funded`: provider clearing → errand escrow (the provider fee, if any, as `provider_fee`), then `tip_released`: errand escrow → Runner payable, in the same transaction. |
| Replaced tip paid anyway, or wrong amount | `tip_funded`, then `refund_initiated` for all of it (`replaced_tip` / `amount_mismatch`). The tip isn't paid. |

The escrow step means a tip uses the same refund path as every other payment, and an errand never
ends holding money. Payouts count `tip_released` credits per errand, like `escrow_released`, so a tip
paid after the errand's earnings were paid out goes in the next payout, listed against that errand.

A business's monthly statement (18) counts a tip in "Paid" for its errand: it's money the poster spent.

## Data

- `errand_tips (id, market_id, errand_id, customer_id, runner_id, amount_minor, currency, status
  pending|paid|cancelled|refunded, note, payment_intent_id, paid_at, created_at)`. At most one pending or paid tip per
  errand (partial unique index).
- `payment_intents.purpose` gains `tip`.
- `market_fee_schedules.tip_max_minor`.

## Security

- **Clients only read.** `SELECT` for `authenticated`, RLS `app.can_see_errand(errand_id)`: the customer,
  the Runner and staff. Team members of a business errand don't see it.
- Trigger `app.enforce_tip_rules`: only the errand's customer can tip its Runner (and never themselves);
  only for errands `confirmed` or `paid_out` within 14 days of confirmation; never above the limit; a
  tip starts unpaid; its errand, people and amount never change; paid and cancelled are final, except that a paid tip can become refunded after a lost chargeback; the note can only be cleared. Rows
  are never deleted.
- Money only moves on verified provider truth, as for every payment (13).

## Note

The customer can add an optional note with the tip (up to 200 characters; trimmed and single-spaced).
The Runner sees it on the errand page and in the tips list on their Earnings page, once the tip is
paid. A different note before paying replaces the unpaid tip, as a different amount does. The note can
never be rewritten, only cleared (trigger), and a DB check caps its length.

## Bank chargebacks

A tip's errand is already done, so a chargeback on a tip doesn't freeze anything: it's recorded on the
errand's timeline. If finance marks it **lost**, the tip becomes `refunded` (the only change a paid tip
allows). The loss is the platform's unless finance chooses "against the Runner", which recovers it from
the Runner's unpaid earnings, never below zero (Q12). The books stay balanced either way.

## Health dashboard

`/admin/health` has a "Tips" tile: how many tips were paid in the period, with their total underneath.
Tips are also inside "Paid in".

## Account data

The data export lists tips given and received (`tipsGiven`, `tipsReceived`), with their notes. Tips are
financial records and are kept when an account is deleted, like payments; the notes the person wrote
are cleared.

