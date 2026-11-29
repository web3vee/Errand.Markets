/**
 * Which UI language to show a market in. A market lists the languages it offers in `uiLanguages`,
 * default first: English-only markets list ['en']; a French-speaking market lists ['fr', 'en'] so
 * French is the default and English stays available. Visitors choose with the language switcher;
 * a language the market doesn't offer falls back to the market's default. Pure: no I/O, unit-tested.
 */
export function languageForMarket(market: { uiLanguages: readonly string[] }, requested: string, pseudoLocales: readonly string[] = []): string {
  if (pseudoLocales.includes(requested)) return requested; // layout QA only
  return market.uiLanguages.includes(requested) ? requested : market.uiLanguages[0] ?? 'en';
}
