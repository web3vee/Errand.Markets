# 01 — Stack & structure

## 1. Stack confirmation

| Concern | Decided | Notes / things I need you to confirm |
|---|---|---|
| Framework | Next.js 15 App Router + TypeScript (strict) | Next.js 16 is current as of this writing. I'll stay on **15.x** as instructed unless you say otherwise. |
| PWA | Web app manifest, service worker (Serwist), offline app shell, Web Push (VAPID) | iOS push requires the PWA be installed to the home screen (iOS 16.4+). SMS is the fallback channel for critical events. |
| DB | Postgres hosted on Supabase, **eu-west-2 (London)** | PostGIS extension for service-area polygons and pin-in-area checks. |
| ORM / migrations | Drizzle ORM + drizzle-kit | RLS policies, triggers and constraint triggers live in hand-written SQL migrations next to the generated ones. |
| Auth | **Own phone OTP + Firebase Authentication (Google)** | Revised 2026-12-06 (09). Codes are ours, sent by Termii (NG) / Twilio Messaging (VC); Google sign-in through Firebase; our own session JWT, which RLS reads through `auth.uid()`. See §3 and 10. |
| Storage | Cloud Storage for Firebase | One private bucket, no client access (security rules deny all); the server writes through the Admin SDK and serves files via `/api/media/:id` after an access check. KYC documents stay with Dojah/Sumsub. |
| Realtime | Polling today | Chat polls `/api/conversations/:id/messages`. Broadcast triggers for Supabase Realtime are in the migrations (they only switch on where the `realtime` schema exists) if we want push later. |
| UI | Tailwind CSS + shadcn/ui (restyled to tokens) | Logical CSS properties (`ms-`/`me-`, `start`/`end`) everywhere for RTL. |
| Jobs | Inngest | Auto-release, reminders, expiry, payout batches, KYC/payment reconciliation sweeps. |
| Validation / forms | Zod + React Hook Form | Zod schemas are shared client/server, and the server re-validates. |
| i18n | next-intl | Locale-prefixed routes `/[locale]/…`. `Intl.NumberFormat`/`DateTimeFormat` for all formatting. Currency precision comes from **our config**, not Intl defaults. |
| Phone | libphonenumber-js | Accepted countries come from `markets.phone_regions` (one or more per market); calling codes come from libphonenumber, not hardcoded. |
| Hosting | Vercel, functions region `lhr1` | Webhook routes are Node runtime (crypto, raw body). |
| Tests | Vitest (unit), Vitest against local Postgres (integration; optional Firebase Auth emulator test), Playwright (e2e, Stage 4+) | Money, ledger, tax and state-machine tests from Stage 3 onward. |
| Package manager | pnpm | |
| Observability | *Proposal:* Sentry + Vercel logs, structured JSON logs with `market`, `request_id`, `errand_id` | Needs your OK (extra account). |

## 2. Repository layout

A single Next.js app with strict module boundaries. A monorepo isn't worth it yet, and the layout below can split into packages later without code changes.

```
.
├── .env.example
├── drizzle.config.ts
├── db/
│   ├── local/supabase-shim.sql     # LOCAL ONLY: roles + auth.uid()/auth.jwt() for local Postgres
│   ├── seed/                       # markets, service areas, categories
│   ├── schema/                     # Drizzle table definitions, one file per domain
│   ├── migrations/                 # drizzle-kit output + hand-written *.sql (RLS, triggers)
│   └── client.ts                   # regional router: dbFor(market) → Drizzle instance (see 07)
├── messages/                       # i18n catalogs: en.json (+ future locales)
├── src/
│   ├── app/
│   │   ├── [locale]/
│   │   │   ├── (marketing)/        # homepage, market picker, become-a-runner, business, rides teaser
│   │   │   ├── (customer)/         # post errand, my errands, checkout, chat
│   │   │   ├── (runner)/           # browse, offers, active jobs, earnings, KYC
│   │   │   └── (admin)/admin/      # market-scoped admin
│   │   └── api/
│   │       ├── webhooks/[provider]/[market]/route.ts   # e.g. /api/webhooks/paystack/ng
│   │       └── inngest/route.ts
│   ├── modules/                    # DOMAIN — no provider imports, no Next imports
│   │   ├── markets/                # MarketContext, config loading, fee schedules, runner rules
│   │   ├── identity/               # users, roles, admin scopes, profiles, blocks/reports
│   │   ├── kyc/
│   │   ├── places/                 # addresses, landmarks, service-area checks
│   │   ├── errands/                # aggregate, state machine, categories, prohibited-item screening
│   │   ├── offers/
│   │   ├── messaging/
│   │   ├── notifications/
│   │   ├── pricing/                # quote(), fee lines, tax step, rounding
│   │   ├── ledger/                 # chart of accounts, postJournal(), balances
│   │   ├── payments/               # payment intents, top-ups, refunds, webhook event handling
│   │   ├── payouts/                # automated + batch payouts, export generation
│   │   ├── disputes/
│   │   └── ratings/
│   │   # each module: domain/ (pure), service.ts (use cases), repo.ts, schemas.ts (Zod), policy.ts (RBAC)
│   ├── providers/                  # ADAPTERS — implement interfaces from src/providers/types.ts
│   │   ├── types.ts
│   │   ├── registry.ts             # adapter key (from markets row) → factory(credentials)
│   │   ├── payment/{paystack,scotia-ecom,sandbox}/
│   │   ├── payout/{paystack-transfers,bank-batch,sandbox}/
│   │   ├── kyc/{dojah,sumsub,sandbox}/
│   │   ├── sms/{termii,twilio,sandbox}/
│   │   └── maps/{google,sandbox}/
│   ├── jobs/                       # Inngest functions (thin; call module services)
│   ├── server/                     # request plumbing: session, RBAC guard, idempotency, rate limit, errors
│   ├── lib/                        # money, phone, i18n format helpers, ids (UUIDv7), crypto
│   └── ui/                         # design system: tokens, primitives (restyled shadcn), patterns
└── tests/
    ├── unit/                       # pure domain: money, pricing, tax, ledger, state machine
    ├── integration/                # DB + RLS + webhooks per provider (recorded fixtures)
    └── e2e/
```

**Enforced boundaries** (ESLint `no-restricted-imports` + dependency-cruiser in CI):
- `src/modules/**` must not import `src/providers/**` (only `src/providers/types.ts`), `next/*`, or `src/app/**`.
- `src/modules/*/domain/**` is pure: no DB, no I/O. This is where money, tax, and state-machine logic live and get unit-tested.
- Only `db/client.ts` knows connection strings and regions.

## 3. Auth: phone codes and Google

*Revised 2026-12-06.* Originally Option A (Supabase Auth + Send-SMS hook). We moved off Supabase Auth: Supabase now only hosts the database.

- **Phone:** our own 6-digit codes (keyed hash stored, 5-minute expiry, 5 attempts), delivered by the market's `SmsProvider`: Termii (NG), Twilio Programmable Messaging (VC). We check the code, not the SMS provider.
- **Google:** Firebase Authentication in the browser produces an ID token; the server verifies it with the Firebase Admin SDK and signs the person in.
- **Session:** our own HS256 JWT in an httpOnly cookie, with the claims RLS reads (`sub`, `role`, `phone`, `email`).
- Twilio Verify / Termii Token could replace our code generation later behind the same `SmsProvider` interface.

Details in [10](./10-identity-and-kyc.md).

## 4. Request lifecycle (every mutating call)

```mermaid
sequenceDiagram
  participant C as Client (PWA)
  participant R as Route handler / Server Action
  participant G as server/ guard
  participant S as module service
  participant DB as Postgres (RLS)
  C->>R: POST + Idempotency-Key
  R->>R: Zod parse (reject 400)
  R->>G: session → user, roles, admin scopes
  G->>G: rate limit (per user + IP + market)
  G->>S: call with MarketContext(user.market)
  S->>S: policy.ts RBAC + market check
  S->>DB: tx: set role authenticated + jwt claims → RLS applies
  DB-->>S: rows / constraint errors
  S-->>R: result (domain error → typed HTTP error)
  R-->>C: JSON (i18n error keys, never raw messages)
```

Two DB access modes:
- `asUser(session)`: wraps each transaction in `set local role authenticated` with the JWT claims, so **RLS is enforced even for server code** acting for a user.
- `asSystem(reason)`: service role, used only by webhooks, Inngest jobs and admin use cases that pass `policy.ts`. Every call is logged with its reason.
