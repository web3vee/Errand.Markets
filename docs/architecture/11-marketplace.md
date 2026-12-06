# 11 — Errand marketplace (as built in Stage 4)

## Flow

```mermaid
sequenceDiagram
  actor C as Customer
  participant App as Errand.markets
  actor R as Runner (KYC approved)
  C->>App: post errand (category, details, items?, stops w/ area + landmark + contact, price, time, photos)
  App->>App: validate (areas/pins, min price & item cap if configured) → screen prohibited items
  alt block match
    App-->>C: refused (which items)
  else review match
    App-->>C: held for admin review (draft)
  else clean
    App->>App: status open, expires in 48h (or the "done by" time)
    App-->>R: "New errand near you" (in-app + push) to Runners serving those areas
  end
  R->>App: browse (area names + price only — no pins, landmarks, contacts, customer identity)
  R->>App: ask a question (thread per errand+Runner)
  C->>App: edit price while open (optimistic version)
  R->>App: Accept for <price> (must match the price shown)
  App->>App: row lock → first eligible Runner wins → offer_accepted
  App-->>C: "A Runner accepted" (in-app + push + SMS)
  App-->>R: other Runners' threads close, exact location stays hidden until payment (Stage 6)
```

## Decisions applied

- **Pricing:** the customer's price (`pricing_mode = fixed`). The first eligible Runner wins (row lock + a unique "one accepted offer per errand" index). Counter-offers stay switched off via `runner_rules.pricing_control`.
- **Fees (decided 2026-11-26):** 5% service fee on the errand price, paid by the customer, with **no minimum price**. Commission is `0`. Item cap is still NULL (not decided). Customers see a live breakdown (price + fee + items estimate = total) before posting, and Runners see "You earn".
- **Payment order (decided):** the customer pays after a Runner accepts, including the item estimate. After acceptance an errand waits in `offer_accepted` until Stage 6 adds payment (Stage 6 added checkout; see [13](./13-payments.md)). The 30-minute funding timeout is **not active yet**: without payments it would bounce every accepted errand back to open.
- **Prohibited items:** the screening engine is live and tested, but the per-market lists are empty until legal provides them. Admins clear or reject held errands at `/en/admin/errands`.

## Privacy and access

| Data | Customer | Runner browsing | Assigned Runner | Admin (ops/support, own markets) |
|---|---|---|---|---|
| Title, price, category, area names, items, photos | ✓ | ✓ (safe projection) | ✓ | ✓ |
| Exact pin, landmark, contact phone (`places`) | ✓ | ✗ | only after **funded** | ✓ |
| Messages | own threads | own threads | own threads | support |

Enforced by RLS (`app.can_see_place`, `app.can_see_errand`, `app.is_conversation_participant`), with service-level projections for browsing. Integration tests assert that a Runner can't read open errands or places directly.

## Database guarantees

- Legal state transitions: `app.errand_transition_allowed` trigger. A test asserts it is identical to `TRANSITIONS` in TypeScript.
- Same market everywhere: errand ↔ customer ↔ Runner ↔ offer ↔ place ↔ service area (triggers).
- `errand_events` and `messages` are append-only.

## Locations

Every stop has a **service area** (required), a **pin** and a **landmark note** (required), plus an optional contact name and phone. The pin comes from the device's GPS if it falls inside one of our areas (checked against the area boundary), otherwise it's the area centre. **Area boundaries are approximate circles** (`boundary_status = 'approximate'`) until real neighbourhood boundaries are drawn. A Google Maps picker can replace this once a browser key exists.

## Images

Uploads are downscaled on the device first (long edge 1600px). The server then verifies the image by decoding it (JPEG, PNG or WebP only), applies EXIF rotation, **strips all metadata including GPS**, re-encodes as WebP (q72) and stores it privately (Cloud Storage for Firebase in production, local disk in sandbox). Images are served only through `/api/media/:id` after an access check. Reference photos of an *open* errand are visible to verified Runners of that market only.

## Messaging and notifications

- One thread per (errand, Runner). It's read-only once another Runner is chosen or the errand expires. Block and report are on every thread, and a block also prevents accepting.
- Inbox: newest first, with the other person's role, the errand, a one-line preview of the latest message and an unread marker. The **Messages** nav item shows how many threads have unread messages.
- Thread: a sent message appears at once (the send action returns it) instead of waiting for the next poll. There are day separators, "Sent"/"Seen" on your latest message (from the other participant's `conversation_reads.last_read_at`, read server-side after the participant check, because RLS only exposes your own read row), and "Show earlier messages" (`?before=` cursor, 50 per page). Enter sends on keyboard devices, Shift+Enter adds a new line, and on touch screens Enter always adds a new line. Photos show a preview and can be removed before sending.
- Quick replies: one-tap phrases chosen by role and phase (`question` = a Runner asking about an open errand; `assigned` = the thread with the Runner doing it). See `modules/messaging/domain/quick-replies.ts`. The text comes from the sender's locale catalog (`chat.quick.*`).
- A Runner asking about an open errand can't read that errand through RLS. The inbox therefore loads errand titles server-side for threads the caller is already in (before this fix, those threads were missing from the asking Runner's inbox).
- Live updates: polling every 3 seconds while the tab is visible, and immediately when the tab regains focus.
- **Typing indicator.** Each poll carries the caller's heartbeat (`?typing=1`, or `?typing=0` once when they stop). It's stored as `conversation_reads.typing_at` (`support_threads.user_typing_at` / `staff_typing_at` for support) and counts as "typing…" for 6 seconds. Sending a message clears it. There are no extra requests, and it works across server instances.
- **Voice notes** (`media.kind = message_audio`, up to 2 minutes and 3 MB). Recorded in the browser with MediaRecorder: WebM/Opus, or MP4/AAC on Safari/iOS. The server accepts a file only if its magic bytes are WebM, Ogg or MP4 audio (`modules/media/domain/audio.ts`), stores it without transcoding, and serves it with the detected type. Access rules are the same as chat photos. `/api/media/:id` supports byte ranges (Safari needs them to play audio). `media.duration_ms` is reported by the recorder and used for display only. A DB check requires it on audio and forbids it elsewhere. `Permissions-Policy` allows `microphone=(self)`.
- **Support chat** (`support_threads`, `support_messages`; migrations 0014–0015). Any signed-in user can open a conversation from **Help** (`/:market/support`), optionally about one of their own errands (there's a link on every errand page). Any admin with the `support` (or `super`) permission for that market can read and reply in **Support inbox** (`/admin/support`). Threads needing a reply are listed first. Staff can claim, unassign, resolve and reopen, and the first staff reply claims the thread. A user replying to a resolved thread reopens it. RLS (`app.can_see_support_thread`) limits reads to the thread's user and in-market support staff. All writes are server-side, after an explicit user or staff-scope check. Messages are append-only. Notifications: `support_reply` goes to the user. `support_new` / `support_message` go to the assigned agent, or to every support admin in the market when nobody is assigned. Users see staff messages labelled "Support · {name}".
- **Contact details before payment (Q10).** In errand chats, a message containing a phone number, email address, messaging or social link (WhatsApp, Telegram, …) or bank details is refused until the errand is paid for. "Paid for" means the errand is in one of `FULL_DETAIL_STATUSES` and the sender is in the chosen Runner's thread. A Runner who wasn't chosen stays blocked. The sender sees why, and the composer shows a standing note while the rule applies (each poll refreshes it). Detection (`modules/messaging/domain/contact-guard.ts`) uses libphonenumber for the market's region plus any `+` international number. It also sees through common disguises: spacing and dots, number words ("zero eight…"), "o" for 0, a number split across words, and "name at gmail dot com". Prices with thousands separators or a currency marker are ignored. Blocked attempts are logged as `chat.contact_blocked` with the sender, the thread and the kinds found, never the text. The same detector runs when an errand is posted, on the title, details and item names, because Runners see those before they're hired. The error points to the stop's own contact-phone field, which stays private until payment. Stop landmarks and instructions aren't checked, because they're also private until then. Not covered: photos and voice notes, and support chats (deliberately).
- **Reports review** (`/admin/reports`, the `support` permission; migrations 0016–0017).
  - Reports filed from a chat record that chat (`reports.conversation_id`).
  - Three blocked contact-detail attempts by the same sender in a day file one system report (`source = 'system'`, no reporter, reason `contact_details`).
  - The list shows open reports first, with each person's open-report count.
  - The detail page shows the report, the reported person (phone, role and verification status, account status, join date), the chat transcript (including photos and voice notes; blocked messages are never stored), and their other reports.
  - Staff can assign, resolve as "action taken" or "dismissed" with a required note, and reopen.
  - Staff can also suspend or reinstate the account with a required note. They can't do that to themselves, other admins, or banned or deleted accounts.
  - Resolutions and account decisions go to `admin_audit_log`.
  - A suspended account is stopped on every page and action (`requireAccount`), and the errand service refuses its posts and acceptances. Payouts already owed are not stopped.
  - DB checks: a user report has a reporter and a system report doesn't; a resolved report records who resolved it and when.
- The chat UI (`src/ui/chat/thread.tsx`) is shared by errand chats, the user's support chat and the support console. Its `perspective` setting decides which bubbles count as "mine". Messages arrive by polling. Supabase Realtime broadcast triggers and channel policies are in the migration and only switch on where the `realtime` schema exists; they're unused while chat polls.
- Notifications are stored in-app. Delivery channels per type: push for most, and SMS only for acceptances, KYC decisions and rejections. Repeated chat alerts are merged into one unread notification per thread.
- Delivery runs through Inngest (`notifications/deliver`, retries) or in-process without Inngest keys. The sweeper (Inngest cron every 5 minutes, plus `/api/cron/sweep` as a backstop) expires errands.
- Web Push uses standard VAPID, so no vendor account is needed. Without keys, pushes are recorded in the sandbox outbox. The service worker also serves an offline page.
