# 20 — Tips for Runners

After confirming an errand, a customer can **thank their Runner with a tip**. All of it goes to the
Runner: no service fee, no commission, and the platform absorbs the processing fee as it does for any
payment (Q12). Tips are paid out with the Runner's earnings, the same way their market pays everything
else.

## The flow

1. **Offer.** On a finished errand (status `confirmed` or `paid_out`) the customer sees "Thank Rita
   with a tip" next to the rating, while the tip window is open: **7 days from confirmation**, the same
   as the rating window (Q47). The form offers the market's preset amounts, an "Or another amount"
   field, and an optional note for the Runner (up to 200 characters).
2. **Pay.** "Add tip" goes to the market's normal checkout (`payment_intents.purpose = 'tip'`). A typed
   amount wins over the preset. Any amount above zero and up to the market's maximum is accepted. The
   presets are only suggestions.
3. **Applied on provider truth.** As with every payment, the tip is applied only on a verified webhook
   or a server-side status query (`applyPaymentSucceeded` → `applyTipPaid`), never on the redirect.
   The return page sends the customer back to the errand with "Thank you! Your tip is on its way".
4. **The Runner is told** (`tip_received`, push and in-app, no SMS). The errand page shows them "Cora
   tipped you ₦1,000" and the note, and the timeline gets "Tip added". The customer sees "You tipped
   Rita ₦1,000".
5. **Paid out.** Nigeria pays the Runner straight away (as on confirmation), if they have a bank
   account. Saint Vincent includes it in the next bank batch.

**One tip per errand.** Once a tip is paid, the form is gone (`already_tipped`). While one is waiting
at checkout, adding the same tip again resumes that checkout. A different amount or note **replaces**
it: the old checkout is expired. If the old checkout is paid anyway, that payment is refunded in full
(`late_tip`).

## Market settings

A market's `tips` config (`db/seed/markets.ts`, stored in `markets.tip_settings`):

```ts
tips: { presetsMinor: [50_000, 100_000, 200_000], maxMinor: 5_000_000 } // NG: ₦500 / ₦1,000 / ₦2,000, at most ₦50,000
```

There are 1–4 ascending positive presets, none above `maxMinor`, all in the currency's minor units.
The schema and a DB check enforce this. If `tips` is left out, **tips are off** in that market: no form,
and the server refuses (`tips_off`). The launch defaults (Q46) are NG ₦500 / ₦1,000 / ₦2,000 (max
₦50,000) and VC EC$5 / EC$10 / EC$20 (max EC$500).

## Money

A tip passes through the errand's escrow to the Runner within one database transaction, so the
escrow is back to zero at commit and reconciliation's `escrow_left` check still holds:

| Transaction | Debit | Credit |
|---|---|---|
| `tip_funded` | `provider_clearing` (provider) | `customer_escrow` (errand) |
| `provider_fee` (if reported) | `provider_fees` | `provider_clearing` |
| `tip_released` | `customer_escrow` (errand) | `runner_payable` (Runner) |

Idempotency keys are `tip_funded:<intent>` and `tip_released:<tip>`, so replays do nothing.

**Payouts.** `uncovered()` counts `tip_released` credits per errand along with `escrow_released` and
`cancellation_settled`. So a tip on an errand already paid out goes into a new payout of its own (NG),
and a tip before the next batch shares the errand's batch line with its earnings (VC). An errand
moves to `paid_out` as before; a later tip doesn't change its status.

**When the payment can't be a tip** (it was replaced, the errand can no longer be tipped, or the amount
doesn't match), the whole amount is refunded (`late_tip` / `amount_mismatch`) and the tip is
`cancelled`. Nothing is silently kept.

**Chargebacks.** A tip's errand is already done, so a chargeback on it doesn't freeze anything; it is
recorded on the timeline. If finance marks it lost, the loss is the platform's unless they choose
"against the Runner". That choice recovers it from the Runner's unpaid earnings, never below zero (Q12).
The tip becomes `refunded`.

## Data

`tips (id, market_id, errand_id, customer_id, runner_id, amount_minor, currency, note, status,
payment_intent_id, paid_at, created_at, updated_at)`, with status `pending → paid → (refunded)` or
`pending → cancelled`.

- **RLS:** readable by the customer who gave it, the Runner who got it, and finance/ops/support admins
  of the market. Clients can't write; the server does.
- **Trigger (`app.enforce_tip`):** a new tip must match its errand's market, customer, Runner and
  currency, the errand must be `confirmed` or `paid_out`, and it starts `pending`. Amount and parties
  never change. `cancelled` and `refunded` are final, and a paid tip can only become `refunded`. The
  payment must be a `tip` intent for the same errand and amount. Rows are never deleted.
- **Unique index:** at most one `pending` or `paid` tip per errand.

## Where it shows

- **Customer:** the errand page (form, "waiting for payment", "You tipped…").
- **Runner:** the errand page, and a "Tips" section on `/runner/earnings`: the total, the count, and
  recent tips with their errand and note. Tips are already inside "Available" until paid out.
- **Ops/finance:** `/admin/health` gains a "Tips to Runners" tile (total and count in the period).
  Tips are also inside "Paid in".

## Privacy

"Download my data" includes tips given (with notes) and tips received. Deleting an account clears the
notes on tips that person gave. The money records stay, as for every payment.

## Open decisions (09)

- **Q46** preset amounts and maximum per market (defaults above).
- **Q47** how long after confirming a customer can tip (default: 7 days, the rating window).
- **Q48** whether tips on a business team's errands count against the team's monthly budget (default:
  no; the budget counts price and items only, and the poster pays the tip personally, as for errands
  under Q38). The team's monthly statement does show a tip inside "Paid" for its errand, because it
  is money paid on that errand.

## Files

- `src/modules/payments/domain/tips.ts` (pure rules), `src/modules/payments/tips.ts` (`beginTip`,
  `tipForErrand`, `tipsForRunner`), `applyTipPaid` in `src/modules/payments/service.ts`,
  `tipReleased` in `domain/postings.ts`
- `db/schema/money.ts` (`tips`), `db/migrations/0034_tips.sql`, `0035_tips_security.sql`
- `src/server/payments.ts` (`startTipCheckout`, pay-out and notify after a tip), `src/server/workflows.ts` (`onTipPaid`)
- UI: `errands/[id]/fulfilment-panel.tsx` (tip block), `fulfil-actions.ts` (`tipAction`),
  `pay/return` (`?f=tipped`), `runner/earnings`, `admin/health`
- Tests: `tests/unit/tips.test.ts`, `tests/integration/tips.test.ts` (every market), `tests/e2e/tips.spec.ts` (NG, VC)
