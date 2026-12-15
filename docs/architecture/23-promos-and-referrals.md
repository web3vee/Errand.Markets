# 23 — Promo codes and invites

Two ways to bring people in, both **paid by the platform**. A discount never changes what the Runner
earns: the card pays less, and the platform tops the errand's escrow up to its full price.

## Promo codes

Finance staff make codes on **Promos** (`/admin/promos`), per market:

- **Fixed** (an amount off) or **percent** (of the errand price and service fee, never item money),
  with an optional cap on a percent code.
- Optional start and end dates, a total number of uses, and "first paid errand only".
- Each customer can use a code **once**. A code's terms can't change after it's made (the database
  refuses); it can be switched off, and its end date and use limit can change.

The customer types the code on the errand page once a Runner has accepted. The page shows the full
price, the code's discount, any credit, and the new "Pay" amount. Nothing is reserved until they pay.

**The card always pays at least the shopping estimate and one major unit of the currency** (₦1, EC$1).
Items are never discounted, and there is always a real payment to refund against.

Codes are case-insensitive; spaces and hyphens are ignored. Limits are checked when checkout starts. If
two customers pay at the same moment, a code with a total limit can go one or two over: we honour the
price the customer saw (Q50).

## Credit

Credit comes from invites (below). It's used **automatically** at checkout, after any promo code, up to
the same limit. It can't be cashed out and is lost if the account is deleted (Q51).

If the credit was spent on another errand before the provider confirmed this payment, or the code was
used on another errand in the meantime, the payment is **refunded in full** (`discount_unavailable`) and
the errand stays waiting for payment. The customer pays again at the new price.

## Invites

Each person has an 8-character invite code (no 0/O or 1/I) and a link,
`/{locale}/{market}/invite/{code}`, on **Account → Invite friends**.

A new person claims a code on the same page (the link pre-fills it, through sign-in) if:

- the market's invites are on, and the code belongs to an active account in the same market;
- it isn't their own code, and they haven't claimed one before;
- they joined less than **30 days** ago, have a verified phone, and haven't had a paid errand or
  finished one as a Runner;
- the person who invited them has fewer than the market's maximum of rewarded invites (default 50).

Rewards, set per market by finance (leave an amount empty to turn that reward off):

| When | Who | What |
|---|---|---|
| The invited person's first errand as a customer is confirmed | both | credit (e.g. ₦500 each) |
| The invited person has finished N errands as a Runner (default 3) | the inviter | a bonus: added to their earnings and paid out with them if they're a Runner; credit if not |

Rewards are given when the errand is confirmed (by the customer, auto-release or a dispute decided for
the Runner) and by the sweep as a catch-up, once each (`referral_reward` notification, push).

## Money

New ledger purposes: `marketing_expense` (expense, platform) and `customer_credit` (liability, per user).

| Event | Ledger |
|---|---|
| Discounted payment succeeds | `escrow_funded` for the card amount, then `discount_applied`: marketing expense (promo) + customer credit (credit) → errand escrow. Escrow holds the full price; release is unchanged. |
| Refund on a discounted payment | Back to the **card first**, up to what it paid and hasn't had back; then to the customer's **credit**; then the promo part to **marketing** (`discount_returned`: refunds payable → customer credit / marketing expense). If the whole promo amount comes back, the code can be used again. |
| Invite reward | `referral_credit`: marketing expense → customer credit. |
| Runner invite bonus | `referral_bonus`: marketing expense → Runner payable, tied to the invited Runner's errand. It is paid out like earnings (payout items list it against that errand, which isn't marked paid out by the inviter's payout). |

Promos shows marketing spend per market for the last 30 days, net of discounts returned with refunds,
and invite counts.

## Data

`promo_codes`, `promo_redemptions` (one live redemption per code and customer), `referral_programs`,
`referral_codes`, `referrals` (one per invited person; rewards are set once each).
`payment_intents` gains `promo_code_id`, `promo_minor` and `credit_minor`, fixed once made. All are
server-only (no client grants). The personal data export includes the person's invite code, who
invited them, whom they invited, codes used and their credit history.
