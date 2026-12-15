# 23 — Error monitoring and alerts

Approved 2026-12-08 ([09](./09-open-questions.md)). Errors and things a person must act on reach **Sentry** as well as the logs, so they get noticed without anyone reading logs. Without a DSN, nothing is sent: local and sandbox runs only log, as before.

## What is reported

| What | How | Where in code |
|---|---|---|
| Unhandled errors while rendering pages, in server actions and route handlers | Next.js `onRequestError` | `src/instrumentation.ts` |
| Browser errors | Sentry browser SDK, plus the last-resort `global-error.tsx` page | `src/instrumentation-client.ts` |
| (build) | `withSentryConfig` packages the server instrumentation and, with a token, uploads source maps | `next.config.ts` |
| Handled failures (the request carried on, or a retry follows) | `reportError(name, error, context)` | `src/server/observability.ts` |
| Problems a person must act on, though nothing threw | `alert(name, context, { fingerprint, level })` | same |
| The 5-minute sweeper stopping, overrunning or failing | Sentry cron monitor `errands-sweeper` (`monitored(...)`) | `src/jobs/functions.ts`, `/api/cron/sweep` |

Handled failures reported today:

| Event name | When |
|---|---|
| `checkout.failed` | The payment provider refused to start a checkout |
| `webhook.failed` | A correctly signed payment or KYC webhook couldn't be applied (it's stored as `failed` for retry) |
| `refund.failed` | Sending a refund threw (the sweeper retries; the refunds screen shows it) |
| `payout.failed_to_start` | An automated payout (NG) couldn't start |
| `otp.send_failed` | A sign-in code couldn't be sent by SMS. Repeated, it means nobody can sign in in that market |
| `kyc.start_failed` | A Runner's identity check couldn't start |
| `reconcile.failed`, `reconcile.provider_failed` | The reconciliation run, or the daily check against the payment provider, failed |
| `account.identity_erase_failed` | A deleted account's sign-in identity couldn't be erased (the sweeper retries) |
| `job.failed` | A background job used up its retries (Inngest), or an inline job failed (local) |
| `safety.contact_sms_failed` | A Runner pressed "Get help" and the text to their emergency contact failed (staff still have the alert) |
| `schedules.post_failed` | A scheduled errand couldn't be posted |
| `otp.provider_setup_failed` | A market's SMS provider isn't set up (missing keys, or sandbox mode on production), so no sign-in codes go out |
| `support.notify_failed`, `chat.notify_failed` | A chat or support message was saved but its notification failed |

Alerts:

| Event name | Level | One Sentry issue per | When |
|---|---|---|---|
| `reconciliation.finding` | error | market + kind + subject | A reconciliation problem is **first** found (books don't balance, escrow left on a finished errand, a refund or payout stuck 24 h, a payment only we or only the provider have, an amount mismatch). Repeats of the same open problem don't alert again; it stays on the admin Payouts page until it clears |
| `webhook.rejected` | warning | provider + reason | A webhook failed its signature check: a wrong secret after a rotation, or someone probing |

Every report has the tag `event` (the name above) and, where known, `market`, `provider`, `job` and `kind`, so alert rules and searches can filter on them.

## Personal data

Sentry is a sub-processor (Privacy Policy "Who sees it"; question for counsel: [08](./08-compliance-flags.md) BOTH-10). Two layers keep personal data out:

1. **The SDK collects none:** no user details, cookies, request or response bodies, query strings or server name. Of the request headers, only `user-agent`, `content-type` and `accept-language` (`dataCollection` in `src/observability/sentry-options.ts`).
2. **Everything is scrubbed before sending** (`src/lib/scrub.ts`, also applied to the JSON log lines):
   - error messages, breadcrumbs, tags and context;
   - phone numbers (E.164, international and local formats), email addresses, JWTs and bearer tokens, API keys, and any run of 9 or more digits (bank account and ID numbers) are replaced;
   - keys named like `phone`, `email`, `token`, `secret`, `password`, `otp`, `account_number` or `cookie` are redacted whole.

   Ids (UUIDs), dates and amounts are kept: they make a report useful and mean nothing outside our database.

Session replay is not enabled. Performance tracing is off unless `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` is set.

## Setup

1. Create a Sentry organisation in the **EU data region**. Create one project, platform Next.js.
2. Set the project's DSN as `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN` in Vercel (Production and Preview). Vercel's system variables give the environment and release; override with `NEXT_PUBLIC_SENTRY_ENVIRONMENT` if needed.
3. In the project's settings, turn on **server-side data scrubbing** and add `phone`, `msisdn`, `account_number` and `nin` to the sensitive fields, as a second net behind our scrubber.
4. Alert rules (Alerts → Create rule), each to the on-call email or Slack channel:
   - **Money**: a new issue where `event` is `reconciliation.finding`, `refund.failed`, `payout.failed_to_start` or `webhook.failed`. Notify at once.
   - **Safety**: any `event:safety.contact_sms_failed`. Notify at once.
   - **Sign-in**: any `event:otp.provider_setup_failed`; `event:otp.send_failed`, more than 5 events in 10 minutes in one `market`.
   - **Webhooks rejected**: `event:webhook.rejected`, more than 10 in an hour.
   - **Everything else**: a new issue, or an issue seen 100 times in an hour.
5. **Source maps** (readable stack traces): create an organisation auth token with the `project:releases` scope and set `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` and `SENTRY_PROJECT` for the **build** in Vercel. The build uploads the maps and deletes them, so they're never served. Without a token nothing is uploaded and browser traces show minified code.
6. The cron monitor `errands-sweeper` appears after the first sweep. Under Crons, set it to alert on a missed or failed check-in. When it misses, auto-release, expiry, refund and payout retries and reconciliation have all stopped.

## Not done

- **SMS and push delivery failures** for notifications aren't reported one by one (push failures are routine). They're recorded on `notification_deliveries`.
- **Uptime** (is the site up at all) isn't monitored. Sentry Uptime or Vercel's checks can do it with no code.
