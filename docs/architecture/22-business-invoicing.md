# 22 — Monthly invoicing for business accounts

Business accounts (18) started with each poster paying per errand by card. This adds the other half of
Q38: a business that finance staff trust can **charge errands to its account** and pay **one invoice a
month** by bank transfer.

## Who does what

| Who | What |
|---|---|
| Finance staff (`/admin/business`, `finance` permission, their markets only) | Turn invoice billing on with a **credit limit** and **payment terms** (7, 14 or 30 days), or back to card. Mark an invoice **paid** with the bank transfer's reference. |
| Team admins and posters | On an accepted errand posted for the team: "Charge {amount} to {team}" next to the card button. A top-up on an errand charged to the team can go on the account too. Viewers can't charge. |
| Team admins | See billing on the team page: what's owed, the limit, what's left, and the invoices, each with its lines. Told when an invoice is issued (`business_invoice_issued`, push) and when it's overdue (`business_invoice_overdue`, push and SMS). |

Posters can always pay by card instead; nothing about the errand changes after it's paid.

## Rules

- A charge is refused when the business isn't invoice-billed, is closed, has an **overdue invoice**, or
  the charge would take what it owes over the credit limit (`account_*` errors on the errand page).
- On the **1st of each month (market time)** the sweep issues one invoice per business for everything
  on its account up to the end of last month that isn't on an invoice yet: errand charges and top-ups,
  less refunds as credits. No invoice when the total isn't positive; the rest carries over.
- Due date: issue date + terms. From then on it's overdue and the account is blocked until finance marks
  it paid. Admins are told once.
- Switching a business back to card stops new charges; what's already owed is still invoiced.

## Money

The business's account is a pseudo payment provider, `invoice:<business id>`, with its own
`provider_clearing` account, so an account charge goes through exactly the same path as a card payment.

| Event | Ledger |
|---|---|
| Charge (errand or top-up) | A `payment_intents` row from provider `invoice:<id>`, applied as succeeded at once: `escrow_funded` / `topup_funded` (provider clearing → errand escrow). No provider fee. |
| Refund (cancellation, dispute, unspent items) | `refund_initiated` then, straight away, `refund_settled` (no provider to call): the clearing account goes back down — a credit on the next invoice. |
| Invoice paid | `invoice_paid`: bank operating → provider clearing `invoice:<id>`. |

What the business owes is the balance of its clearing account. Card reconciliation (14) looks only at
real providers, so these never show up as mismatches. The monthly statement (18) counts an account
charge as "Paid", like a card payment.

## Data

- `business_accounts`: `billing card|invoice`, `credit_limit_minor`, `terms_days`, `billing_set_by`,
  `billing_set_at`.
- `business_invoices (id, business_id, market_id, number INV-YYYYMM-xxxxxxxx, period YYYY-MM,
  amount_minor, currency, status open|paid, issued_at, due_at, paid_at, paid_reference, marked_paid_by,
  overdue_notified_at)`, one per business per period.
- `business_invoice_items (invoice_id, ledger_transaction_id unique, errand_id, kind, amount_minor
  signed, at)`: each ledger movement is invoiced once.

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

## Not built yet

- Paying an invoice online by card or bank link (finance marks transfers by hand).
- PDF invoices and tax lines (VAT), and the platform's bank details on the invoice page.
- Reminders before the due date, and late fees.
- Issuing an invoice early (closing a business mid-month waits for the 1st).
