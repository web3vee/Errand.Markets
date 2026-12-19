# 28 — Receipts, email and invoice reminders

## Receipts

Every errand that has been paid has a **receipt page**, `/{locale}/{market}/errands/{id}/receipt`, linked
from the errand page ("Receipt"). It is built from what actually happened, not from today's prices:

- each successful payment (the errand, item top-ups, a tip), with its receipt number (`R-` and the last
  10 characters of the payment's id) and time;
- for the errand payment, the frozen breakdown: errand price, service fee, item estimate, tax, then any
  promo code and credit (25), and what the card paid (or "charged to the team's account", 22);
- every settled refund with its reason;
- the total paid after refunds.

Only the errand's customer and staff (ops, support, finance) can open it. "Print or save as PDF" uses the
browser's print dialog; the app header and links are hidden when printing. Receipts are not tax invoices
(Q56).

### Receipt notifications

The sweep finds payments and refunds settled in the last 24 hours that haven't had a receipt and sends
one notification each: `payment_receipt` (in-app and email) and `refund_receipt` (in-app, push and
email). `receipts_sent` records each one, so a receipt goes out once whatever path settled the money
(webhook, status check, business account, staff). Money settled before this shipped gets no receipt.

## Email

A third delivery channel, next to push and SMS. **Money documents** are emailed by default: receipts,
invoices (issued, due soon, overdue) and paid payouts. Other updates are emailed only to people who
ask for them, category by category ([21](./21-notification-settings.md)). It goes to the account's email address, which today means
people who signed in with Google; phone-only accounts get the same notifications in the app and by push.

- **Settings:** "Email me receipts and invoices" on Notification settings (`email_off = {money}`), and an
  Email box per switchable category (`email_on`, off by default). Email never waits for quiet hours.
- **Provider:** sandbox markets write emails to the outbox (`/dev/outbox`). Live, `EMAIL_PROVIDER=resend`
  with `RESEND_API_KEY` and `EMAIL_FROM` (Q55). Without it, email deliveries are skipped
  (`email_not_configured`), nothing else changes.
- **Content:** the notification's title as the subject, its text, a link to the page in the person's
  language, and a line saying why they got it and where to change it. Plain text and simple HTML.

## Invoices (22)

- **Bank details:** finance sets a payee name and bank details per market on Business billing. They're
  printed on every unpaid invoice with "quote {number} as the reference". Until they're set, the invoice
  says to ask through Help.
- **Print or save as PDF** on the invoice page, like receipts.
- **Reminder before it's due:** 3 days before the due date, the business's admins get
  `business_invoice_due_soon` (push and email), once per invoice (`due_reminded_at`).
