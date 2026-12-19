# 22 — Monthly invoicing for business accounts

Business accounts (18) started with each poster paying per errand by card. This adds the other half of
Q38: a business that finance staff trust can **charge errands to its account** and pay **one invoice a
month** by bank transfer.

## Who does what

| Who | What |
|---|---|
| Finance staff (`/admin/business`, `finance` permission, their markets only) | Turn invoice billing on with a **credit limit** and **payment terms** (7, 14 or 30 days), or back to card. Mark an invoice **paid** with the bank transfer's reference. Send again, or refund by hand, an online payment that wasn't owed when the provider couldn't refund it. |
| Team admins and posters | On an accepted errand posted for the team: "Charge {amount} to {team}" next to the card button. A top-up on an errand charged to the team can go on the account too. Viewers can't charge. |
| Team admins | See billing on the team page: what's owed, the limit, what's left, and the invoices, each with its lines. **Pay an open invoice online** by card or bank link, or by bank transfer. Told when an invoice is issued (`business_invoice_issued`, push) and when it's overdue (`business_invoice_overdue`, push and SMS), and when one is paid online (`business_invoice_paid`, push). |

Posters can always pay an errand by card instead; nothing about the errand changes after it's paid.

## Rules

- A charge is refused when the business isn't invoice-billed, is closed, has an **overdue invoice**, or
  the charge would take what it owes over the credit limit (`account_*` errors on the errand page).
- On the **1st of each month (market time)** the sweep issues one invoice per business for everything
  on its account up to the end of last month that isn't on an invoice yet: errand charges and top-ups,
  less refunds as credits. No invoice when the total isn't positive; the rest carries over.
- Due date: issue date + terms. From then on it's overdue and the account is blocked until it's paid
  (online, or a transfer finance marks). Admins are told once.
- Switching a business back to card stops new charges; what's already owed is still invoiced.

## Money

The business's account is a pseudo payment provider, `invoice:<business id>`, with its own
`provider_clearing` account, so an account charge goes through exactly the same path as a card payment.

| Event | Ledger |
|---|---|
| Charge (errand or top-up) | A `payment_intents` row from provider `invoice:<id>`, applied as succeeded at once: `escrow_funded` / `topup_funded` (provider clearing → errand escrow). No provider fee. |
| Refund (cancellation, dispute, unspent items) | `refund_initiated` then, straight away, `refund_settled` (no provider to call): the clearing account goes back down — a credit on the next invoice. |
| Invoice paid by transfer | `invoice_paid`: bank operating → provider clearing `invoice:<id>`. |
| Invoice paid online | `invoice_paid`: provider clearing (Paystack, sandbox…) → provider clearing `invoice:<id>`; the provider's fee as `provider_fee`. Same idempotency key as by transfer, so an invoice settles once. |
| Online payment not owed | `invoice_payment_held`: provider clearing → refunds payable. Then, when the provider confirms the refund (or finance refunded it by hand), `invoice_payment_refunded`: refunds payable → provider clearing. |

What the business owes is the balance of its clearing account. Card reconciliation (14) looks only at
real providers, so these never show up as mismatches. The monthly statement (18) counts an account
charge as "Paid", like a card payment.

## Paying online

On an open invoice, team admins see **Pay {amount}**. It opens the market's payment provider checkout
for the whole invoice, offering card and bank (on Paystack: `channels` card, `bank` (pay with bank) and
`bank_transfer`). It's the errand payment path (13): our `business_invoice_payments.id` is the provider's
reference; money moves only on a signed webhook re-checked with the provider, or a status query when the
admin comes back (`/pay/return`); replays are no-ops. The invoice turns `paid` (`paid_via = online`,
`payment_id`, `paid_reference` = provider reference) when the provider confirms. Back on the invoice
page the admin sees "Payment received", "waiting for confirmation" or "didn't go through, try again".

- One live attempt per invoice. Going back to the invoice reuses the same checkout; a failed one can be
  tried again. Posters and viewers can't pay; finance staff see the invoice but don't pay it.
- **Paid twice.** If finance marks a transfer while a checkout is open, the checkout is dropped. A payment
  that still arrives for a paid invoice, or for a different amount, isn't kept: it's held as
  `refund_due` and sent straight back through the provider's refund API, to the provider that took it
  (after the transaction that held it commits; the sweeper retries a send that errored). The payer is
  told when the refund goes through (`business_invoice_refunded`). See **Refunds** below.
- Daily provider reconciliation counts invoice payments alongside errand payments.
- In live mode a market without a card provider (Saint Vincent, until Scotiabank ECom+) shows "Online
  payment isn't available in this market yet" and the bank details as before. Sandbox: the test checkout
  works for invoices too.

## Refunds of payments not owed

| Status | Meaning | Who acts |
|---|---|---|
| `refund_due` | Held, waiting to be sent (or the last send errored: `refund_failure_reason` keeps why) | The app, now and on every sweep |
| `refund_pending` | Sent; the provider will confirm by webhook (`refund_provider_ref`) | The provider |
| `refund_failed` | The provider refused it, can't refund by API (`manual_required`), or the market has moved to another provider (`provider_changed`) | Finance |
| `refunded` | Back with the payer: `refunded_via provider`, or `manual` with finance's reference | — |

- A provider that refunds at once (sandbox) settles in the same call; Paystack answers `pending` and its
  `refund.processed` / `refund.failed` webhook settles it, matched by the refund's id and the payment's
  reference. Webhook refund events are checked against invoice payments before errand refunds.
- On `/admin/business` → **Invoice payments to refund** each line says where it stands. Finance can
  **send again** one the provider refused, and **mark refunded** with a reference one that's waiting,
  refused, only refundable by hand, or sent over 24 hours ago with no answer (after checking the
  provider's dashboard). Both are audited (`business.invoice_refund_retried`,
  `business.invoice_payment_refunded`).
- Staff alerts (32): refused ones, and ones still not back after 24 hours, count under **Refunds stuck**;
  `/admin/refunds` points to the business page. They're also a reconciliation finding
  (`invoice_payment_refund_due`).

## Data

- `business_accounts`: `billing card|invoice`, `credit_limit_minor`, `terms_days`, `billing_set_by`,
  `billing_set_at`.
- `business_invoices (id, business_id, market_id, number INV-YYYYMM-xxxxxxxx, period YYYY-MM,
  amount_minor, currency, status open|paid, issued_at, due_at, paid_at, paid_reference, marked_paid_by,
  overdue_notified_at)`, one per business per period.
- `business_invoice_items (invoice_id, ledger_transaction_id unique, errand_id, kind, amount_minor
  signed, at)`: each ledger movement is invoiced once.
- `business_invoices.paid_via transfer|online`, `payment_id`.
- `business_invoice_payments (id = provider reference, invoice_id, business_id, market_id, payer_id,
  provider, provider_ref, amount_minor, currency, status created|pending|succeeded|failed|expired|
  refund_due|refund_pending|refund_failed|refunded, checkout_url, provider_fee_minor, received_minor,
  failure_reason, succeeded_at, refund_sent_at, refund_provider_ref, refund_failure_reason,
  refunded_via provider|manual, refund_reference, refunded_by, refunded_at)`.

## Security

- **Clients only read.** Invoices: the business's admins and finance staff for that market (RLS). Items
  follow their invoice. Posters and viewers see neither.
- `app.enforce_invoice_intent` on `payment_intents` from an `invoice:` provider: the errand must belong
  to that business, which must be active and invoice-billed, and the customer must be one of its admins
  or posters.
- Invoices can't be changed once issued (only open → paid, once) or deleted. Each item must match a real
  ledger movement on that business's account (kind, amount, errand), and a deferred check makes the items
  add up to the invoice.
- Billing changes and "mark paid" are audited (`business.billing_set`, `business.invoice_paid`).
- Invoice payments: the business's admins and finance staff read (RLS); clients never write. A trigger
  checks a new payment is for the whole open invoice, in its business and market, by one of its admins;
  only forward status changes are allowed (refund_due → refund_pending → refunded or refund_failed;
  refund_failed → refund_due when finance sends it again), what was received can't change while it's
  being refunded, and a succeeded or refunded payment is final. Refunded by hand needs who and a
  reference. An invoice paid
  online must point at a succeeded payment of itself for its amount; paid by transfer needs who marked it.

## Not built yet

- PDF invoices and tax lines (VAT).
- Late fees. (Bank details on the invoice and a reminder before it's due are built: 27.)
- Issuing an invoice early (closing a business mid-month waits for the 1st).
