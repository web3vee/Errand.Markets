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
  pending|paid|cancelled, payment_intent_id, paid_at, created_at)`. At most one pending or paid tip per
  errand (partial unique index).
- `payment_intents.purpose` gains `tip`.
- `market_fee_schedules.tip_max_minor`.

## Security

- **Clients only read.** `SELECT` for `authenticated`, RLS `app.can_see_errand(errand_id)`: the customer,
  the Runner and staff. Team members of a business errand don't see it.
- Trigger `app.enforce_tip_rules`: only the errand's customer can tip its Runner (and never themselves);
  only for errands `confirmed` or `paid_out` within 14 days of confirmation; never above the limit; a
  tip starts unpaid; its errand, people and amount never change; paid and cancelled are final. Rows
  are never deleted.
- Money only moves on verified provider truth, as for every payment (13).

## Account data

The data export lists tips given and received (`tipsGiven`, `tipsReceived`). Tips are financial records
and are kept when an account is deleted, like payments.

## Not built yet

- A note with the tip.
- Tipping from the "rate your Runner" step in one go.
- Tips in the admin health dashboard.
