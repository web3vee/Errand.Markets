import createMiddleware from 'next-intl/middleware';
import { NextResponse, type NextRequest } from 'next/server';
import { PSEUDO_LOCALES, routing } from './i18n/routing';
import { languageForMarket } from './modules/markets/domain/language';
import { resolveMarket } from './modules/markets/domain/resolve';
import { activeMarketRouting } from './modules/markets/static-routing';

import { MARKET_COOKIE } from './modules/markets/cookie';
import { SIGNED_IN_HINT_COOKIE } from './lib/signed-in-hint';
const intl = createMiddleware(routing);
const markets = activeMarketRouting();

export default async function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  // "/en" → show the visitor's market homepage without a redirect round-trip (matters on 3G).
  const root = pathname.match(/^\/([^/]+)\/?$/);
  if (root && (routing.locales as readonly string[]).includes(root[1]!)) {
    const market = resolveMarket(markets, {
      cookie: req.cookies.get(MARKET_COOKIE)?.value,
      geoCountry: req.headers.get('x-vercel-ip-country'),
    });
    const m = market ? markets.find((x) => x.slug === market) : undefined;
    if (!m) return NextResponse.rewrite(new URL(`/${root[1]}/markets${search}`, req.url));
    // Their market may not offer this language (French browser, English-only market): go to its default.
    const lang = languageForMarket(m, root[1]!, PSEUDO_LOCALES);
    if (lang !== root[1]) return NextResponse.redirect(new URL(`/${lang}/${m.slug}${search}`, req.url));
    return NextResponse.rewrite(new URL(`/${lang}/${m.slug}${search}`, req.url));
  }

  // A market only shows the languages it offers: /fr/ng when Nigeria has no French → /en/ng
  // (also when no market offers that language at all, instead of a 404).
  const lm = pathname.match(/^\/([a-z]{2,3}(?:-[A-Za-z]{2,4})?)\/([a-z]{2})(\/.*)?$/);
  const lmMarket = lm ? markets.find((m) => m.slug === lm[2]) : undefined;
  if (lm && lmMarket && languageForMarket(lmMarket, lm[1]!, PSEUDO_LOCALES) !== lm[1]) {
    return NextResponse.redirect(new URL(`/${languageForMarket(lmMarket, lm[1]!)}/${lm[2]}${lm[3] ?? ''}${search}`, req.url));
  }

  const res = intl(req);

  // Visiting /{locale}/{market}/… remembers the choice (works without JavaScript).
  const seg = pathname.match(/^\/[^/]+\/([a-z]{2})(?:\/|$)/);
  if (seg && markets.some((m) => m.slug === seg[1])) {
    res.cookies.set(MARKET_COOKIE, seg[1]!, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' });
  }
  // Keep the signed-in hint in step with the session cookie (sessions from before the hint existed, expiry).
  const hasSession = req.cookies.has('em_session');
  const hasHint = req.cookies.get(SIGNED_IN_HINT_COOKIE)?.value === '1';
  if (hasSession && !hasHint) res.cookies.set(SIGNED_IN_HINT_COOKIE, '1', { path: '/', maxAge: 12 * 3600, sameSite: 'lax' });
  if (!hasSession && hasHint) res.cookies.delete(SIGNED_IN_HINT_COOKIE);
  return res;
}

export const config = {
  matcher: ['/((?!api|_next|_vercel|brand|icons|manifest.webmanifest|.*\\..*).*)'],
};
