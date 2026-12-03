/**
 * Weekday numbers (0 = Sunday … 6 = Saturday) as a list in the reader's language, from Intl:
 * [1, 4] → "Monday and Thursday" (en) / "lundi et jeudi" (fr).
 */
export function weekdayList(weekdays: readonly number[], locale: string): string {
  const sunday = Date.UTC(2023, 0, 1); // a known Sunday
  const name = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
  const names = [...weekdays].sort((a, b) => a - b).map((d) => name.format(new Date(sunday + d * 86_400_000)));
  return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names);
}
