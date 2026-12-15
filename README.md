# Errand.markets

The marketplace for getting things done. Launching in Nigeria (Abuja) and Saint Vincent & the Grenadines.

- Hosting: [`docs/deploy.md`](docs/deploy.md)
- Architecture: [`docs/architecture`](docs/architecture/README.md)
- Design system: [`docs/design`](docs/design/README.md)
- Privacy: Terms and Privacy pages are **drafts for legal review**; account deletion and data download are described in [`docs/architecture/14`](docs/architecture/14-privacy-and-account-data.md)

## Develop

Requirements: Node 22+, pnpm 10, PostgreSQL 16 (local; production Postgres is hosted on Supabase).

```bash
pnpm install
cp .env.example .env.local        # set DATABASE_URL_EU_WEST_2, AUTH_MODE=local, AUTH_SESSION_SECRET, APP_SECRET, SANDBOX_WEBHOOK_SECRET, ID_HASH_PEPPER
pnpm db:local:reset               # LOCAL ONLY: roles/auth shim + migrations + seed
pnpm dev                          # http://localhost:3000
```

In local/sandbox mode no SMS is sent. The code screen shows the code, and identity checks use a sandbox page. "Continue with Google" opens a sandbox page that signs in with any email. Everything is labelled "Sandbox".

Sign-in is by mobile number (our own codes, sent by Termii in Nigeria and Twilio in St Vincent) or Google (Firebase Authentication); uploads are stored in Cloud Storage for Firebase. Production setup is in [`docs/architecture/10`](docs/architecture/10-identity-and-kyc.md#production-setup-firebase).

Sign-in is by mobile number or Google. Google accounts can look around straight away but must add a verified mobile number before posting an errand or becoming a Runner.

Make yourself an admin (after signing in once):

```bash
pnpm admin:grant --phone +2348031234567 --market NG --perms ops   # or --market ALL
```

### Tests

```bash
pnpm test               # unit (money, tax-ready pricing helpers, OTP, RBAC, KYC rules, provider signatures)
pnpm test:integration   # against local Postgres: RLS, privileges, triggers, KYC flow — every market, plus a test-only third market (XW)
pnpm build && pnpm start -p 3100 &
E2E_BASE_URL=http://localhost:3100 pnpm test:e2e   # browser: sign-in (phone + Google) → Runner → KYC → admin approval, both markets
pnpm lint               # includes architecture boundary rules
# Optional: Google sign-in against the Firebase Auth emulator (npx firebase emulators:start --only auth --project demo-errand)
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_PROJECT_ID=demo-errand FIREBASE_USE_ADC=1 \
  pnpm vitest run --config vitest.integration.config.mts tests/integration/firebase-emulator.test.ts
```

### Adding a market

A market is configuration, not code: add an entry to `db/seed/markets.ts` (currency, timezone, phone countries,
providers, the identity documents Runners may verify with (`kycDocuments`), for bank-file payouts the
batch days and hour (`payoutBatchSchedule`, default Monday and Thursday from 09:00), the tip presets and maximum
(`tips`; leave it out to turn tips off), service areas, and its name /
launch region / ID requirement / area names per UI language) and run
`pnpm db:migrate`. Nothing in `messages/*.json` is market-specific. A market can span several countries: list
them all in `phoneRegions` and `geoCountries`. Providers are chosen by
name in the market's `providers` and their credentials come from `<PROVIDER>_<SETTING>_<MARKET>`
variables (see `.env.example`), so a market reusing Twilio, Sumsub or Paystack needs settings, not
code. Paystack outside Nigeria also needs `PAYSTACK_BANK_COUNTRY_<MARKET>` and
`PAYSTACK_RECIPIENT_TYPE_<MARKET>` (from Paystack's docs), and its payouts currently rely on
Paystack's account-name check. A provider with no adapter yet needs one in `src/providers`. Tests run every per-market check against all markets, including the fixture in
`tests/fixtures/markets.ts`.

### Languages

UI text lives in `messages/<language>.json` (English and French today). A market offers the
languages listed in its `uiLanguages` in `db/seed/markets.ts`, default first. French is for
French-speaking markets: they list `['fr', 'en']`, so French is the default and visitors can switch
to English. Other markets (Nigeria, St Vincent) list `['en']`; a French link to them opens in English.
A market must have its market text
(name, launch region, ID requirement, area names) in each of them. With more than one language a
switcher appears in the header and footer. Money, numbers and dates follow the reader's language with
the market's region (`fr` in Nigeria → `fr-NG`: « 2 500,50 ₦ »), including amounts people type.

Adding a language: copy `messages/en.json` to `messages/<lang>.json`, translate it, add it to
`CATALOGS` in `src/server/render-notification.ts` (SMS/push), and list it in a market's `uiLanguages`.
`pnpm test` checks every catalog has the same keys, placeholders, plurals and tags as English.

### Useful URLs

`/en` (detected market or picker), `/en/ng`, `/en/vc`, `/en/ng/sign-in`, `/en/ng/account`, `/en/ng/runner/verify`, `/en/admin/runners`, `/en/design`.

Layout QA: `ENABLE_PSEUDO_LOCALES=1 pnpm dev`, then `/en-XA/ng` (long strings) or `/ar-XB/vc` (right-to-left).
