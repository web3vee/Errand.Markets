# Hosting Errand.markets

The app runs on **Vercel** (functions in London, `lhr1`), with **Supabase** for Postgres (eu-west-2),
**Firebase** for Google sign-in and file storage, and **Inngest** for background jobs. `vercel.json` in
the repo already sets the region, build commands and the backstop cron.

Go live in two steps:

1. **Staging**: a Vercel *Preview* deployment in sandbox mode. No real payments, SMS or ID checks; the
   code screen shows the code and pages are labelled "Sandbox". Needs only Vercel, Supabase and secrets.
2. **Production**: the same project on your domain, with live provider keys. Production deploys
   (`VERCEL_ENV=production`) **refuse** sandbox providers, `AUTH_MODE=local`, local file storage and
   unsent push, so they will not start until the real accounts are set up.

## 1. Database (Supabase)

1. Create a Supabase project in **London (eu-west-2)**. Pro plan with point-in-time recovery is recommended (it holds a ledger).
2. Database → Extensions: enable **postgis**.
3. Project Settings → Database → Connection string: copy the **pooler** URL (transaction mode, port 6543). This is `DATABASE_URL_EU_WEST_2`.
4. From your computer, run the migrations and seed the markets:

```bash
DATABASE_URL_EU_WEST_2='postgres://…pooler.supabase.com:6543/postgres' pnpm db:migrate
```

Run `pnpm db:migrate` again after every release that adds a migration (`db/migrations`).

## 2. Secrets

Generate each once and keep them in a password manager. Never rotate `ID_HASH_PEPPER` or
`FIELD_ENCRYPTION_KEY` casually: existing data depends on them.

```bash
for v in APP_SECRET AUTH_SESSION_SECRET ID_HASH_PEPPER CRON_SECRET SANDBOX_WEBHOOK_SECRET; do echo "$v=$(openssl rand -hex 32)"; done; echo "FIELD_ENCRYPTION_KEY=$(openssl rand -base64 32)"
```

```bash
npx web-push generate-vapid-keys
```

## 3. Vercel project

1. Push this repository to GitHub, then Vercel → Add New → Project → import it. Vercel reads `vercel.json`; leave the build settings as they are.
2. Settings → Environment Variables. The table below says which environment each one goes in.
3. Install the **Inngest** integration (Vercel Marketplace). It sets `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` and syncs `/api/inngest`. Without it, jobs run in-process (fine for staging). Inngest sweeps expired errands every 5 minutes; the cron in `vercel.json` is a once-a-day backstop (03:00 UTC), which the Hobby plan allows. On Pro you can make it more frequent, e.g. `*/15 * * * *`.

| Variable | Staging (Preview) | Production |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | the preview URL, e.g. `https://staging.errand.markets` | `https://errand.markets` |
| `DATABASE_URL_EU_WEST_2` | a **separate** staging Supabase project | production Supabase |
| `DEFAULT_DATA_REGION` | `eu-west-2` | `eu-west-2` |
| `APP_SECRET`, `AUTH_SESSION_SECRET`, `ID_HASH_PEPPER`, `FIELD_ENCRYPTION_KEY`, `CRON_SECRET` | generated (different from production) | generated |
| `AUTH_MODE` | `local` | `firebase` |
| `SANDBOX_WEBHOOK_SECRET` | generated | not needed |
| `STORAGE_MODE`, `LOCAL_STORAGE_DIR` | `local` and `/tmp/uploads` when Firebase isn't set up (Vercel can only write to `/tmp`, and uploads vanish between requests: photos and voice notes won't work reliably) | unset (Firebase) |
| `PROVIDER_MODE_NG`, `PROVIDER_MODE_VC` | `sandbox` | `live` |
| Firebase: `NEXT_PUBLIC_FIREBASE_*`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_STORAGE_BUCKET`, `AUTH_GOOGLE_ENABLED=1` | optional | required |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | optional | required |
| `NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY`, `GOOGLE_MAPS_SERVER_KEY` | optional | required |
| Market providers (`PAYSTACK_*_NG`, `DOJAH_*_NG`, `TERMII_*_NG`, `SCOTIA_*_VC`, `SUMSUB_*_VC`, `TWILIO_*_VC`, `PAYOUT_*_VC`) | not needed | required for each live market |

The full list with explanations is `.env.example`; where each value comes from is
[architecture/06](architecture/06-external-accounts.md).

### Staging URL

Production deploys come from `main`. For a stable staging address, create a `staging` branch, and in
Vercel → Settings → Domains add `staging.<your-domain>` assigned to that branch. Its deploys are
Preview deploys, so sandbox mode is allowed.

## 4. Domain

Vercel → Settings → Domains → add `errand.markets` (and `www`), then set the DNS records Vercel shows at
your registrar. Afterwards:

- Firebase → Authentication → Settings → Authorized domains: add the domain.
- Restrict the Maps browser key to `https://errand.markets/*`.
- Register the webhook URLs with each provider: `https://errand.markets/api/webhooks/<provider>/<market>`, e.g. `/api/webhooks/paystack/ng`, `/api/webhooks/dojah/ng`, `/api/webhooks/sumsub/vc`.

## 5. First admin

Sign in once on the site with your phone number, then from your computer:

```bash
DATABASE_URL_EU_WEST_2='postgres://…' pnpm admin:grant --phone +2348031234567 --market ALL --perms ops
```

## Checklist before production

- [ ] Supabase production project, PostGIS on, PITR on, `pnpm db:migrate` run
- [ ] Firebase project (Blaze), Google provider on, domain authorized, Storage rules deny all
- [ ] Inngest integration installed and synced
- [ ] Live keys for every market you open, `PROVIDER_MODE_<MARKET>=live`
- [ ] Termii sender ID approved (NG), Twilio geo permissions for +1 784 (VC)
- [ ] Webhook URLs registered with Paystack, Dojah, Sumsub, Scotiabank
- [ ] Terms and Privacy reviewed by a lawyer (they are drafts)
