import 'server-only';
import { getAuth } from 'firebase-admin/auth';
import {
  checkEncryptionKey, checkFirebaseAuth, checkPresent, checkStorage, worst, type CheckResult, type CheckStatus,
} from '@/providers/checks';
import { firebaseAdmin, firebaseAdminConfigured } from '@/providers/firebase';
import { marketProviderChecks, objectStore, paymentWebhookKey, kycWebhookKey, type CheckGroup } from '@/providers/registry';
import { marketSource } from '@/modules/markets/source';

/**
 * Provider check (docs/architecture/21): everything the app needs from outside, checked in one go.
 * Platform-wide settings first, then each market's providers. Run from /admin/setup or
 * `pnpm providers:check`. Read-only apart from a storage test file that is deleted again.
 */
export type PlatformGroup = { key: 'app' | 'storage' | 'firebase' | 'jobs' | 'push' | 'monitoring'; results: CheckResult[] };
export type MarketReport = { code: string; name: string; groups: CheckGroup[]; webhooks: { kind: 'payment' | 'kyc'; url: string }[] };
export type ProviderReport = { at: Date; production: boolean; platform: PlatformGroup[]; markets: MarketReport[]; overall: CheckStatus };

export async function platformChecks(env: Record<string, string | undefined> = process.env): Promise<PlatformGroup[]> {
  const production = env.VERCEL_ENV === 'production';
  const needed: 'fail' | 'warn' = production ? 'fail' : 'warn';
  const groups: PlatformGroup[] = [];

  groups.push({ key: 'app', results: [
    ...checkPresent(env, ['NEXT_PUBLIC_APP_URL', 'APP_SECRET', 'ID_HASH_PEPPER', 'AUTH_SESSION_SECRET']),
    ...checkEncryptionKey(env.FIELD_ENCRYPTION_KEY),
  ] });

  let storage: CheckResult[];
  try {
    storage = await checkStorage(objectStore(), production);
  } catch {
    storage = [{ status: 'fail', code: 'storage.not_configured' }];
  }
  groups.push({ key: 'storage', results: storage });

  const googleOn = env.AUTH_GOOGLE_ENABLED === '1';
  if (firebaseAdminConfigured()) {
    const results = await checkFirebaseAuth((uid) => getAuth(firebaseAdmin()).getUser(uid));
    if (googleOn) results.push(...checkPresent(env, ['NEXT_PUBLIC_FIREBASE_API_KEY', 'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID']));
    else results.push({ status: 'info', code: 'firebase.google_off' });
    groups.push({ key: 'firebase', results });
  } else {
    groups.push({ key: 'firebase', results: [googleOn ? { status: 'fail', code: 'firebase.admin_missing' } : { status: needed, code: 'firebase.off' }] });
  }

  groups.push({ key: 'jobs', results: checkPresent(env, ['INNGEST_EVENT_KEY', 'INNGEST_SIGNING_KEY', 'CRON_SECRET'], needed) });
  groups.push({ key: 'push', results: checkPresent(env, ['NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'], needed) });
  groups.push({ key: 'monitoring', results: checkPresent(env, ['SENTRY_DSN', 'NEXT_PUBLIC_SENTRY_DSN'], 'warn') });
  return groups;
}

/** The full report. `marketCodes` limits it to the markets an admin may see (null: all of them). */
export async function providerReport(marketCodes: string[] | null, opts: { platform: boolean; fetch?: typeof fetch } = { platform: true }): Promise<ProviderReport> {
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '');
  // Not context.ts's listMarkets: this also runs outside Next.js (pnpm providers:check).
  const markets = (await marketSource().list()).filter((m) => m.id !== null && (!marketCodes || marketCodes.includes(m.code)));
  const platform = opts.platform ? await platformChecks() : [];
  const reports: MarketReport[] = [];
  for (const m of markets) {
    const groups = await marketProviderChecks(m, opts.fetch);
    reports.push({
      code: m.code, name: m.code, groups,
      webhooks: process.env[`PROVIDER_MODE_${m.code}`] === 'live'
        ? [
          ...(m.providers.payment === 'paystack' ? [{ kind: 'payment' as const, url: `${appUrl}/api/webhooks/${paymentWebhookKey(m)}/${m.slug}` }] : []),
          { kind: 'kyc' as const, url: `${appUrl}/api/webhooks/${kycWebhookKey(m)}/${m.slug}` },
        ]
        : [],
    });
  }
  const all = [...platform.flatMap((g) => g.results), ...reports.flatMap((r) => r.groups.flatMap((g) => g.results))];
  return { at: new Date(), production: process.env.VERCEL_ENV === 'production', platform, markets: reports, overall: worst(all) };
}
