/** A language's own name, capitalised ("English", "Français"), from Intl — no hand-kept list. */
export function endonym(lang: string): string {
  const name = new Intl.DisplayNames([lang], { type: 'language' }).of(lang) ?? lang;
  return name.charAt(0).toLocaleUpperCase(lang) + name.slice(1);
}
