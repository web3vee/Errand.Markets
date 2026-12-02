import 'server-only';
import { routing } from '@/i18n/routing';

/**
 * Locale choices for things made outside a request (notifications, webhooks, jobs), in one place.
 * Notification deep links use the default UI language; the page they open re-renders in whatever
 * language the reader's URL/cookie selects.
 */
export const DEFAULT_LOCALE = routing.defaultLocale;

/** A market's primary UI language (first of `markets.ui_languages`). */
export const marketLanguage = (market: { uiLanguages: readonly string[] }) => market.uiLanguages[0] ?? DEFAULT_LOCALE;

/** Path inside a market's app, e.g. marketLink('ng', '/errands/123') → '/en/ng/errands/123'. */
export const marketLink = (marketSlug: string | undefined, rest: string) => `/${DEFAULT_LOCALE}/${marketSlug ?? ''}${rest}`;

/** Path inside the (market-independent) admin area. */
export const adminLink = (rest: string) => `/${DEFAULT_LOCALE}/admin${rest}`;
