# 14 — Privacy: legal pages, data download and account deletion

This page covers the Terms of Service and Privacy Policy pages, "Download my data", and self-service account deletion. It records what was built, what it keeps and why, and what still needs a lawyer. The questions for counsel are in [08](./08-compliance-flags.md) (NG-5, VC-4, BOTH-3, BOTH-8).

## Legal pages

- `/{locale}/{market}/terms` and `/{locale}/{market}/privacy` are public and statically rendered (revalidated every 5 minutes, like the homepage). They're linked from the site footer, the sign-in page ("By continuing you agree to…") and the account page.
- The text is in `messages/<language>.json` under `legal`, with one title and body per section. Blank lines split paragraphs. The section lists are in `src/ui/legal/legal-page.tsx`, along with `LEGAL_UPDATED`, the date shown at the top.
- The text is the same in every market (no market-specific wording in the catalogs). It names provider *categories* (payments, SMS, identity verification), not companies, and says data is stored "currently in the United Kingdom". Update that sentence if a market moves region ([07](./07-data-residency.md)).
- **Draft.** Every page shows a "Draft for legal review" notice. Bracketed placeholders still need content:
  - company legal name and address;
  - retention periods;
  - minimum age for customers;
  - limitation of liability;
  - governing law per market.

  Once counsel approves, remove the notice (`legal.draftNotice` and its paragraph in `legal-page.tsx`) and update `LEGAL_UPDATED`.
- Contact is "Help in the app" (support chat) until a business email exists (09 Q23).

## Download my data

`GET /{locale}/{market}/account/export` (button on the account page) returns a JSON file built by `modules/identity/export.ts`. It needs the person signed in, is limited to 5 downloads an hour, and is sent with `Cache-Control: no-store`.

| Included | Left out |
|---|---|
| Profile, roles, Runner profile and service areas | Staff notes (review notes, resolution notes) |
| Errands they posted, in full: items, stops, places, contacts | Customers' places and contacts on errands they *ran* |
| Errands they ran (summary) | Messages others sent them (the other person's data) |
| Messages they sent; their support conversations (both sides, no staff names) | Ratings of them that are still blind |
| Ratings they gave; ratings they received once revealed | Full bank account numbers (last 4 only) |
| Disputes and reports they filed | ID images, ID numbers (never stored) |
| Safety alerts they raised; live locations they shared as a Runner ([15](./15-safety.md)) | How staff handled an alert (resolution notes) |
| Payments, refunds, payouts, bank accounts (last 4) | File contents (uploads are listed, not attached) |
| Identity checks (status, dates, reason code) | |
| Saved places: name, area, pin, landmark, contact ([31](./31-saved-places.md)) | |
| Notifications, push devices, count of people they blocked | |

Money is in minor units, as text. The format is versioned (`format`, `version`).

## Delete account

`/{locale}/{market}/account/delete` shows either what is still in the way, with a link to sort out each item, or what will be deleted and what kept, with a confirmation checkbox.

### Blockers

Deletion is refused while anything is still in motion (`DELETION_BLOCKERS` in `modules/identity/deletion.ts`):

| Blocker | Meaning | Sorted out by |
|---|---|---|
| `open_errands` | They posted an errand that isn't `confirmed`, `paid_out`, `cancelled`, `refunded` or `expired` | Cancelling or finishing it |
| `active_jobs` | They're the Runner on an errand in an active status | Finishing it, or backing out |
| `refunds_pending` | A refund to them is `requested`, `pending` or `manual_required` | Waiting, or support |
| `chargebacks_open` | A card dispute on one of their errands is open | Support/finance |
| `payout_in_flight` | A payout to them is `pending`, `in_batch` or `processing` | Waiting |
| `earnings_unpaid` | Their `runner_payable` balance isn't zero (either sign) | Being paid out |
| `admin_access` | They hold an active admin grant | Another admin revoking it |

### What happens

The checks and the changes run in one transaction, under `FOR UPDATE` on the user's row. Posting an errand and accepting one take `FOR SHARE` on the same row, so neither can slip in between.

| Cleared or removed at once | Kept, unnamed |
|---|---|
| `users`: phone, email and name nulled; `status = 'deleted'`, `deleted_at` set | Ledger, payments, refunds, payouts (append-only / financial records) |
| All roles revoked | Errands, events, offers, disputes, reports, ratings (the other side's record too) |
| Runner profile: bio and emergency contact nulled, set offline; service areas removed | Messages and support messages (append-only; the other person still sees them) |
| Their places: contact name, phone, address text and landmark cleared; pin rounded to 2 decimals (~1 km) | KYC verification rows, including the ID-number hash, so a banned person can't return with the same ID |
| Saved places ([31](./31-saved-places.md)): deleted entirely | |
| Payout accounts: full encrypted number and provider recipient removed (last 4 and bank name kept) | Their other uploaded files, for 180 days (see *Uploaded files* below) |
| Push subscriptions, notifications and their deliveries, blocks they made, sandbox SMS outbox rows | Safety alerts they raised (evidence, like disputes) |
| Live locations they shared as a Runner ([15](./15-safety.md)) | |
| Their profile photo and uploads never attached to anything (files deleted from storage) | |

Then:

1. The **sign-in identity** is erased (`AuthGateway.eraseIdentity`): if they signed in with Google, their Firebase Auth user is deleted (Admin SDK); then phone, email, Google uid and name are nulled on `auth_identities` and `erased_at` is set. The row (and its id, which the app's rows reference) stays.
2. If erasing fails, the account is already closed. `users.auth_erased_at` stays null, and the 5-minute sweep retries (`eraseDeletedIdentities`).
3. Files due now are deleted from storage (`removeDueMedia`); the sweep retries any that fail.
4. The person is signed out and sees a confirmation page. The same number or Google account can later sign up again as a **new** account.

### Uploaded files

`media.remove_after` says when a file is due to go; `media.removed_at` when it went (migration 0042). Deletion sets `remove_after` for every file the person uploaded (`modules/media/removal.ts`):

| File | Deleted from storage |
|---|---|
| Profile photo; uploads never attached to an errand, chat or support thread | At once |
| Errand photos, proof and receipt photos, chat photos and voice notes, support attachments | `DELETED_ACCOUNT_MEDIA_RETENTION_DAYS` (180) after the account is deleted (Q49) |

- They are evidence in disputes and card chargebacks, which can come months after an errand (card networks allow about 120 days, sometimes more). A file whose errand (directly, or through its chat or support thread) has an **open dispute or chargeback** waits until it closes.
- The 5-minute sweep deletes due files (`removeDueMedia`, `ObjectStore.delete`) and then sets `removed_at`. A storage failure is reported (`account.media_remove_failed`) and retried on the next sweep.
- The `media` row stays (size, type, hash), so records still show a file existed. A removed file is never served (`/api/media/[id]` answers 404). Errand and proof photo lists leave it out; chats and report transcripts say "Photo removed" or "Voice note removed".
- Other people's uploads in the same chat are theirs and are not affected.

### Guarantees

- **Database.** Trigger `app.deleted_user_frozen` (migration 0023) stops a deleted account's status, phone, email, name, market or deletion time being changed back, by any role. It also refuses marking an account deleted without clearing its details. `users_phone_or_email` allows both to be null only on a deleted account.
- **Sessions.** `getSession()` (`server/context.ts`) returns null for a deleted account. A session still open on another device (session cookie, up to 12 h) can't act or read anything.
- **Other people's view.** Names come from `users.display_name`, so a deleted person shows as "—" in chats, ratings and admin screens.

## Not done (follow-ups)

- **Retention schedule.** Kept records are kept indefinitely until counsel sets periods (08 BOTH-3); the 180 days for a deleted account's files is a default (Q49). Then add a job that purges or further anonymises old messages, media and KYC rows, for open accounts too.
- **Third parties.** The person isn't deleted at the KYC provider (Dojah/Sumsub applicant data) or the payment provider (Paystack customer record). Their APIs and our retention obligations decide this (08 BOTH-8).
- **Uploaded files of open accounts** are kept while the account is open, however old. A voice note is arguably biometric data (08 BOTH-3).
- **Storage backups.** If the bucket gets object versioning or backups, deleted files must expire there too.
- **No "Deleted account" label** in other people's views; they see "—".
- **Re-authentication** isn't required to delete; an active session plus a confirmation tick is enough. Consider a fresh OTP if sessions get longer.
- **No admin tooling** for deletion requests that arrive by email or support. Staff ask the person to use the account page.
