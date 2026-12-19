# 24 · Setup check

Before a market goes live, each outside service must accept our keys and settings. The setup check makes **one read-only call per provider** and says, in plain words, what works and what to fix. It moves no money, sends no text message and starts no identity check. The one write is a tiny test file in storage, which it deletes again.

- **Admin page:** `/admin/setup` (permission `config`). It runs only when you press **Run the check**. An admin for all markets also sees the platform-wide settings; a market's admin sees that market only.
- **Command line:** `pnpm providers:check [NG|VC]` (reads `.env.local` if present). Exit code 1 if anything needs fixing, so it can gate a deploy.

Results are codes with a few safe values (an HTTP status, a currency, a setting's *name*), turned into text in English or French. A key or token never appears on the page or in the output, and a provider's raw error text is not shown.

## What is checked

| Area | Check | Notes |
|---|---|---|
| App secrets | `NEXT_PUBLIC_APP_URL`, `APP_SECRET`, `ID_HASH_PEPPER`, `AUTH_SESSION_SECRET` set; `FIELD_ENCRYPTION_KEY` is 32 bytes | |
| File storage | Write, read back, make a signed link, delete | Local disk is a warning (a failure on production) |
| Firebase | The service account can read users (a made-up uid must come back "not found"); the web config is set when Google sign-in is on | |
| Background jobs | `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, `CRON_SECRET` | Failure on production, warning elsewhere |
| Push | VAPID keys | Same |
| Error monitoring | Sentry DSNs | Warning only |
| Mode | `PROVIDER_MODE_<MARKET>` | Sandbox calls no provider (a note; a failure on production) |
| Paystack (NG payments) | `GET /balance`: key accepted, test key vs live key matches the deploy, the account holds the market's currency | |
| Paystack transfers (NG payouts) | `GET /bank?country=…&currency=…` lists banks | Reminder: turn transfer OTP off (no read-only way to see it) |
| Termii (NG SMS) | `GET /api/get-balance`: key and credit; `GET /api/sender-id`: sender ID approved | Response shapes UNVERIFIED, like the adapter; an unexpected shape is a warning |
| Twilio (VC SMS) | Account active and not a trial; the Messaging Service exists | |
| Dojah (NG identity) | `GET /api/v1/balance` with the app id and secret key | UNVERIFIED path; `DOJAH_BASE_URL_NG` points it at Dojah's sandbox |
| Sumsub (VC identity) | Signed `GET /resources/applicants/-/levels`; the market's level exists | |
| Scotiabank ECom+ (VC payments) | Not built: reported as needing work | Bank batch payouts have nothing to check online |

Each market also lists the **webhook addresses** to enter in the providers' dashboards (live mode only).

A missing or malformed setting is reported by its variable name, using the same parsing as the providers themselves (`providers/registry.ts`), so the check and the app can't disagree about what is set.

## Code

- `providers/checks.ts`: one function per provider (`fetch` passed in, so tests use fake responses).
- `providers/registry.ts` `marketProviderChecks`: a market's checks from its settings.
- `server/provider-check.ts`: platform checks and the full report; `scripts/provider-check.ts`: the command.
- Tests: `tests/unit/provider-checks.test.ts` (every check against fake responses, and every code has text), `tests/e2e/setup-check.spec.ts` (the page, scoping, the permission).

## Not done

- **Not yet run against real accounts.** Each check follows the provider's public API; the Termii and Dojah ones are as unverified as those adapters. The first staging run will confirm them.
- **Webhooks aren't tested end to end.** The check lists the addresses; a provider's "send test webhook" button is the way to prove they arrive.
- **Daily run:** the sweep runs it once a day per market and opens a staff alert for config admins when a check fails (key expired, Termii credit gone); see [32](./32-staff-alerts.md). The page still runs it on demand.
