import 'server-only';
import { formatMoney } from '@/lib/money';
import { parseAmountToMinor } from '@/modules/errands/domain/amount';
import type { MarketRecord } from '@/modules/markets/source';

/** Money in a market's currency, formatted for that market (precision + symbol from config). */
export const money = (market: Pick<MarketRecord, 'currency' | 'formatLocale'>, minor: bigint, trim = false) =>
  formatMoney(minor, market.currency, market.formatLocale, { trimZeroFraction: trim });

/** A user-typed amount in the market's currency precision and number format → minor units (null if invalid). */
export const parseMoney = (market: Pick<MarketRecord, 'currency' | 'formatLocale'>, raw: string) =>
  parseAmountToMinor(raw, market.currency.minorUnit, market.formatLocale);

/** Short time-zone label for a market, e.g. "WAT" / "AST", from Intl. */
export function tzLabel(timeZone: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value ?? timeZone;
}
