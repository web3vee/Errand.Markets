import 'server-only';
import { desc, eq } from 'drizzle-orm';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { asSystem, defaultDb } from '../../db/client';
import { sandboxOutbox } from '../../db/schema';
import { adminScope, type AdminPermission } from '@/modules/identity/domain/policy';
import { isDeletedAccount } from '@/modules/identity/deletion';
import { ensureUser, getAccount, updateLocale, type Account } from '@/modules/identity/service';
import { PSEUDO_LOCALES } from '@/i18n/routing';
import { formatLocaleFor } from '@/lib/i18n-direction';
import { marketSource, type MarketRecord } from '@/modules/markets/source';
import { kycFor, paymentFor, providerContext, smsFor } from '@/providers/registry';
import { auth } from './auth';

export { defaultDb } from '../../db/client';

export const getMarket = cache(async (slug: string) => marketSource().bySlug(slug));
export const getMarketById = cache(async (id: string) => (await marketSource().list()).find((m) => m.id === id) ?? null);
/** Every configured market that exists in the database (has an id). */
export const listMarkets = cache(async () => (await marketSource().list()).filter((m): m is MarketRecord & { id: string } => m.id !== null));

export async function requireMarket(slug: string): Promise<MarketRecord & { id: string }> {
  const m = await getMarket(slug);
  if (!m || !m.id) notFound();
  return m as MarketRecord & { id: string };
}

export function providerDeps(market: MarketRecord, locale: string) {
  return {
    writeOutbox: async (m: { to: string; body: string; marketCode: string; channel?: 'sms' | 'email' }) =>
      asSystem(defaultDb(), 'sandbox outbox', async (tx) => {
        const [row] = await tx.insert(sandboxOutbox).values({ channel: m.channel ?? 'sms', toAddress: m.to, body: m.body, marketCode: m.marketCode }).returning({ id: sandboxOutbox.id });
        return row!.id;
      }),
    sandboxKycLaunchUrl: (verificationId: string) => `/${locale}/${market.slug}/runner/verify/sandbox?v=${verificationId}`,
    sandboxCheckoutUrl: (intentId: string) => `/${locale}/${market.slug}/pay/sandbox?i=${intentId}`,
  };
}

/**
 * A market's providers, each built only when it is used (destructure what you need), so a missing
 * credential for one (say KYC) can't break another (say the sign-in SMS).
 */
export function providersFor(market: MarketRecord, locale: string) {
  const deps = providerDeps(market, locale);
  return {
    get ctx() { return providerContext(market, locale); },
    get sms() { return smsFor(market, deps); },
    get kyc() { return kycFor(market, deps); },
    payment: () => paymentFor(market, deps),
  };
}

/** SANDBOX ONLY: most recent outbox message to a phone (shown on the code screen so testers can sign in). */
export async function latestSandboxSms(phone: string) {
  const [row] = await defaultDb().select().from(sandboxOutbox).where(eq(sandboxOutbox.toAddress, phone)).orderBy(desc(sandboxOutbox.id)).limit(1);
  return row ?? null;
}

/**
 * The signed-in user, or null. A deleted account counts as signed out everywhere, including a session
 * still open on another device (its token stays valid until it expires), so no page or action can act
 * for it. Suspended accounts still get a session: requireAccount shows them the suspended page.
 */
export const getSession = cache(async () => {
  const s = await auth().getSession();
  if (!s) return null;
  return (await isDeletedAccount(defaultDb(), s.userId)) ? null : s;
});

export const currentAccount = cache(async (): Promise<Account | null> => {
  const s = await getSession();
  if (!s) return null;
  return getAccount(defaultDb(), s.claims);
});

/**
 * Guard for signed-in pages under /{locale}/{market}/…
 * - no session → sign-in (with ?next)
 * - session but no profile yet (first sign-in: the identity exists, the profile doesn't) → create it
 * - account in another market → same page in the user's own market
 * - no name yet → onboarding
 */
export async function requireAccount(locale: string, marketSlug: string, path: string, opts: { allowNoName?: boolean } = {}) {
  const session = await getSession();
  if (!session) redirect(`/${locale}/${marketSlug}/sign-in?next=${encodeURIComponent(path)}`);
  let account = await currentAccount();
  if (!account) {
    const market = await requireMarket(marketSlug);
    await ensureUser(defaultDb(), { authUserId: session.userId, phoneE164: session.phoneE164, email: session.email, displayName: session.name, marketId: market.id, locale });
    account = await getAccount(defaultDb(), session.claims);
    if (!account) redirect(`/${locale}/${marketSlug}/sign-in`);
  }
  if (account.status !== 'active') redirect(`/${locale}/${marketSlug}/account/suspended`);
  // Notifications follow the language the user is browsing in (never a QA pseudo-locale).
  if (account.locale !== locale && !(PSEUDO_LOCALES as readonly string[]).includes(locale)) {
    await updateLocale(defaultDb(), session.claims, locale);
    account = { ...account, locale };
  }
  const own = await getMarketById(account.marketId);
  if (own && own.slug !== marketSlug) redirect(path.replace(`/${locale}/${marketSlug}/`, `/${locale}/${own.slug}/`));
  if (!account.displayName && !opts.allowNoName) redirect(`/${locale}/${marketSlug}/onboarding?next=${encodeURIComponent(path)}`);
  const base = await requireMarket(marketSlug);
  // For this request, numbers, money and dates are read and shown in the UI language with the
  // market's region (en + en-NG → en-NG; fr + en-NG → fr-NG, so "1 500,50" parses as 1500.50).
  const market = { ...base, formatLocale: formatLocaleFor(locale, base.formatLocale) };
  return { session, account, market };
}

/**
 * For actions that need a reachable user (posting an errand, becoming or working as a Runner):
 * a Google account without a verified phone is sent to add one first, then back to `path`.
 */
export async function requireVerifiedPhone(locale: string, marketSlug: string, path: string) {
  const ctx = await requireAccount(locale, marketSlug, path);
  if (!ctx.account.phoneE164) redirect(`/${locale}/${marketSlug}/account/phone?next=${encodeURIComponent(path)}`);
  return { ...ctx, account: { ...ctx.account, phoneE164: ctx.account.phoneE164 } };
}

/** Admin pages: 404 for anyone without the permission (don't reveal the admin area exists). */
export async function requireAdmin(perm: AdminPermission) {
  const session = await getSession();
  if (!session) notFound();
  const account = await currentAccount();
  if (!account) notFound();
  const scope = adminScope(account.roles, account.adminGrants, perm);
  if (scope !== 'all' && scope.length === 0) notFound();
  return { session, account, scope };
}

/** Admin pages open to several permissions (e.g. safety: ops or support). Scope is the union of them. */
export async function requireAdminAnyOf(perms: AdminPermission[]) {
  const session = await getSession();
  if (!session) notFound();
  const account = await currentAccount();
  if (!account) notFound();
  const scopes = perms.map((p) => adminScope(account.roles, account.adminGrants, p));
  const scope: 'all' | string[] = scopes.includes('all') ? 'all' : [...new Set(scopes.flatMap((s) => (s === 'all' ? [] : s)))];
  if (scope !== 'all' && scope.length === 0) notFound();
  return { session, account, scope };
}

/** The admin area itself: any admin permission. Each page then checks its own permission with requireAdmin. */
export async function requireAnyAdmin() {
  const session = await getSession();
  if (!session) notFound();
  const account = await currentAccount();
  if (!account) notFound();
  const perms: AdminPermission[] = ['ops', 'support', 'finance', 'config'];
  const allowed = perms.filter((p) => { const s = adminScope(account.roles, account.adminGrants, p); return s === 'all' || s.length > 0; });
  if (!allowed.length) notFound();
  return { session, account, perms: allowed };
}

export async function clientIp(): Promise<string> {
  const h = await headers();
  return h.get('x-real-ip') ?? h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
}
