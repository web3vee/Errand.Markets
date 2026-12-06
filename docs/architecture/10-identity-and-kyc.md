# 10 — Identity, auth & KYC (as built in Stage 3)

## Sign-in

Phone codes are ours; Google sign-in is Firebase Authentication; the database (Postgres, hosted on Supabase) and its RLS are unchanged. Decision: [09](./09-open-questions.md) Q0, revised 2026-12-06.

```mermaid
sequenceDiagram
  actor U as User
  participant App as Errand.markets
  participant DB as Postgres (otp_challenges, auth_identities)
  participant SMS as SmsProvider (Termii NG / Twilio VC)
  U->>App: phone number (validated against the market's phone rules)
  App->>App: rate limits (60s cooldown, 5/h per phone, 20/h per IP)
  App->>DB: new challenge: keyed hash of a random 6-digit code, 5-minute expiry
  App->>SMS: send "Your Errand.markets code is …" via the phone's market provider
  U->>App: 6-digit code (15/h per phone; 5 attempts per code)
  App->>DB: consume the challenge; find or create the identity for that phone
  App->>App: session cookie (HS256 JWT); ensureUser: users row in the phone's market + customer role
```

- **One gateway** (`AppAuth` in `src/server/auth/app.ts`) in every environment. `AUTH_MODE` only decides how Google works: `firebase` (production) or `local` (a labelled sandbox stand-in; refused on production deploys). In sandbox provider mode the SMS goes to the sandbox outbox instead of Termii/Twilio.
- **Identities** are `public.auth_identities` (id, phone, email, Google uid, name, erased_at), closed to the `anon`/`authenticated` roles. `users.id` references it. Migration 0024 created it from the existing users, keeping every id.
- **Session**: an HS256 JWT `{ sub, role: 'authenticated', phone?, email? }` in the httpOnly cookie `em_session`, 12 hours, signed with `AUTH_SESSION_SECRET`. Server code sets it as `request.jwt.claims` per transaction (`asUser`), which is what `auth.uid()` / `auth.jwt()` read in RLS policies. Codes are never stored, only an HMAC keyed with the same secret.
- The phone number travels between "send code" and "enter code" in a 10-minute signed httpOnly cookie, never in the URL.
- `next` redirects are allow-listed to `/{locale}/…` after URL normalisation (open-redirect test included).

## Google sign-in

```mermaid
sequenceDiagram
  actor U as User
  participant B as Browser (Firebase JS SDK)
  participant G as Google
  participant App as Errand.markets server
  participant FB as Firebase Admin
  U->>B: "Continue with Google" on /{locale}/{market}/sign-in
  B->>G: signInWithPopup(GoogleAuthProvider)
  G->>B: Firebase ID token
  B->>App: finishGoogleSignIn(idToken) (server action; 30/h per IP)
  App->>FB: verifyIdToken(idToken, checkRevoked)
  App->>App: provider google.com + verified email required
  App->>App: identity: linked Google uid, else same email (linked), else new; session cookie
  App->>App: ensureUser: users row in the market they signed in from, Google name, email, NO phone
  Note over U,App: browsing is open; posting an errand or becoming a Runner first needs a verified phone
  U->>App: /account/phone → number → 6-digit code (same code path as phone sign-in)
  App->>App: linkVerifiedPhone (never replaces a number; a number on another account is refused)
```

- The browser only signs in to Firebase to get an ID token, which is used once. The Firebase browser session isn't used afterwards; our session cookie is the session.

- **Why a phone is still required to transact:** customers and Runners must be able to reach each other, Runner KYC and payouts are tied to the phone, and SMS is our fallback channel. `requireVerifiedPhone` guards posting and every Runner page/action, and DB triggers (migration 0020) refuse errands, Runner roles and Runner profiles for users without `phone_e164`. Users can't write `phone_e164` themselves (column grants); only the verified-OTP path can.
- **Market** for Google users is the market they signed in from (not inferable from a phone). The phone they add must belong to one of that market's `phone_regions`.
- **Same person, two accounts?** Google and phone sign-ins are separate identities. If a Google user tries to add a number that already has an account, they're told to sign in with that number instead. We don't merge accounts automatically.
- **Local mode** has no Google: "Continue with Google" opens a labelled sandbox page (`/sign-in/google-sandbox`, 404 outside local auth) that signs in with any email, the way a Google identity arrives.
- **Shown when** `AUTH_MODE=local`, or in Firebase mode when `AUTH_GOOGLE_ENABLED=1` and both the web config and Admin credentials are set.
- **Tested** against the Firebase Auth emulator (`tests/integration/firebase-emulator.test.ts`, optional; see README): unverified emails, non-Google providers, garbage and revoked tokens are refused, and account deletion removes the Firebase user. Token signatures (emulator tokens are unsigned) and the popup itself are **not yet run against a real Firebase project.**

### Production setup (Firebase)

1. Create a Firebase project (or add Firebase to the Google Cloud project). Add a **Web app**; its config gives `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`.
2. Authentication → Sign-in method: enable **Google** only. Set the public-facing name and support email (shown on Google's consent screen). Authentication → Settings → **Authorized domains**: add the production domain(s).
3. Service account (Project settings → Service accounts → Generate key) → `FIREBASE_SERVICE_ACCOUNT_JSON`. It needs Firebase Authentication Admin and Storage Object Admin on the bucket.
4. Storage: create the default bucket in **europe-west2 (London)**, so the Privacy Policy's "stored in the United Kingdom" stays true (see [07](./07-data-residency.md)). Set the **security rules to deny all client access** (`allow read, write: if false;`). The app reads and writes through the Admin SDK and serves files only via `/api/media/:id`.
5. Set `AUTH_MODE=firebase`, `AUTH_SESSION_SECRET` (≥32 random chars) and `AUTH_GOOGLE_ENABLED=1`. Phone codes need the market's SMS provider credentials (Termii NG, Twilio VC) and `PROVIDER_MODE_<MARKET>=live`.

## Roles & profiles

- First sign-in creates `users` (home market = the phone's market, or for Google the market signed in from) + `customer` role + `customer_profiles`.
- "Become a Runner" requires a verified phone, then adds the `runner` role + `runner_profiles` (in the user's market only, enforced by DB trigger). The profile has service areas (own market only, trigger), vehicle, bio and an optional emergency contact.
- Admins: `admin` role + `admin_grants(market_id NULL = all, permissions)`. Bootstrap with `pnpm admin:grant --phone … --market <CODE>|ALL --perms ops`. Admin pages return 404 to everyone else.
- A signed-in user opening another market's URL is redirected to the same page in their own market.

## Accepted identity documents

- Each market lists the documents Runners may verify with (`markets.kyc_documents`, e.g. `{nin}` in
  Nigeria; `{national_id,passport,drivers_licence}` in St Vincent). `runner_id_requirement` says the same
  in words for the UI.
- A provider approval on any other document gets the `document_not_accepted` flag: it goes to an admin
  and is never auto-approved.
- Each KYC adapter declares what it can verify (`DojahKyc.DOCUMENTS`, `SumsubKyc.DOCUMENTS`); a unit test
  fails if a market asks its provider for a document it can't check. For Sumsub, the level set in
  `SUMSUB_LEVEL_NAME_<MARKET>` decides what Runners are asked for, so keep it in step with the list.

## How access control is layered

1. **Zod** on every action input.
2. **Server guards** (`requireAccount`, `requireVerifiedPhone`, `requireAdmin(perm)`) on every page and action. Admin scope is re-checked inside `decideVerification`.
3. **Postgres RLS**: user requests run as role `authenticated` with the user's JWT claims (`asUser`), so policies apply to server code, not just browser clients. Privileges start from `revoke all`, and clients get only listed columns (e.g. users can't update `kyc_status`).
4. **Triggers** for invariants: same-market Runner profile, service areas and KYC rows, verified phone for errands and Runners, plus an append-only admin audit log.
5. An **integration test pins the exact privilege list** for `anon` / `authenticated`. Supabase (which hosts the database) grants new `public` tables to those roles by default, so every new table must be explicitly revoked or granted, or this test fails.

## KYC

```mermaid
stateDiagram-v2
  [*] --> not_started
  not_started --> pending: start (provider session)
  resubmission_required --> pending: retry
  pending --> pending: retry / abandon (old attempt cancelled)
  pending --> in_review: provider approved (default — admin must decide)
  pending --> approved: provider approved AND market.kyc_auto_approve AND no flags
  pending --> resubmission_required: provider asks to retry
  pending --> rejected: provider final reject
  in_review --> approved: admin approve
  in_review --> rejected: admin reject (reason required)
  in_review --> resubmission_required: admin asks to resubmit
  approved --> rejected: admin revokes
```

- Flags computed for the reviewer: `underage` (from `runner_rules.min_age_years`), `duplicate_identity` (keyed hash of the ID number already approved on another account), `name_mismatch`, `failed_checks`, `missing_date_of_birth`.
- Stored: a normalised summary (checks, document type, name on document, age in years, flags) and an HMAC of the ID number. **Not stored:** raw ID numbers, dates of birth or images (those stay with Dojah/Sumsub). Webhook payloads are redacted before storage.
- Webhooks: `/api/webhooks/{provider}/{market}` → signature check on the raw body → dedupe on `(provider, event_id)` → apply → `processed`. Duplicates are no-ops, failures are recorded and retried, and late events after an admin decision are ignored.
- **Sandbox provider** (`sandbox-kyc`): the Runner is sent to a local page to pick the outcome, which posts a *signed* webhook through the same pipeline.
- Dojah and Sumsub adapters are **UNVERIFIED** against live docs (unreachable from the build environment). They're unit-tested against my implementation of their documented schemes, and every assumption is listed at the top of each adapter file.

## Local development

`pnpm db:local:reset` applies `db/local/supabase-shim.sql` (local only: roles `anon`/`authenticated`/`service_role`, `auth.uid()` / `auth.jwt()`, and a stub `auth.users` that migration 0001 still references), then the migrations, then the seed. The same migrations run unchanged on the Supabase-hosted database.
