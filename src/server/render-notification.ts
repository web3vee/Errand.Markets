import 'server-only';
import { createTranslator } from 'next-intl';
import { formatLocaleFor } from '@/lib/i18n-direction';
import { formatMoney } from '@/lib/money';
import en from '../../messages/en.json';
import fr from '../../messages/fr.json';

/** Render a notification's text in the recipient's language (outside a request, e.g. in a job). */
const CATALOGS: Record<string, typeof en> = { en, fr };

export function renderNotification(locale: string, type: string, payload: Record<string, unknown>) {
  const lang = CATALOGS[new Intl.Locale(locale).language] ? new Intl.Locale(locale).language : 'en';
  const t = createTranslator({ locale: lang, messages: CATALOGS[lang]! });
  // Numbers and dates in the recipient's language, with the market's region (fr + en-NG → fr-NG).
  const fmtLocale = typeof payload.formatLocale === 'string' ? formatLocaleFor(lang, payload.formatLocale) : lang;
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload)) if (typeof v === 'string' || typeof v === 'number') values[k] = String(v);
  if (payload.priceMinor && payload.currency && payload.minorUnit !== undefined) {
    values.price = formatMoney(BigInt(String(payload.priceMinor)), { code: String(payload.currency), minorUnit: Number(payload.minorUnit), displaySymbol: (payload.displaySymbol as string) ?? null }, fmtLocale);
  }
  // Times travel as ISO + the market's time zone, and are formatted here for the recipient.
  if (typeof payload.whenAt === 'string' && typeof payload.timeZone === 'string') {
    values.when = new Intl.DateTimeFormat(fmtLocale, { dateStyle: 'medium', timeStyle: 'short', timeZone: payload.timeZone }).format(new Date(payload.whenAt));
  }
  const title = t(`notify.${type}.title` as never, values as never) as string;
  const body = t(`notify.${type}.body` as never, values as never) as string;
  return { title, body, sms: t('notify.sms', { title, body }) as string };
}

/** Render one catalog message (outside a request), e.g. an SMS to someone who isn't a user. */
export function renderMessage(locale: string, key: string, values: Record<string, string>) {
  const lang = CATALOGS[new Intl.Locale(locale).language] ? new Intl.Locale(locale).language : 'en';
  const t = createTranslator({ locale: lang, messages: CATALOGS[lang]! });
  return t(key as never, values as never) as string;
}

const esc = (x: string) => x.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A notification as an email (26): the same words, a link to the page, and why they got it. */
export function renderEmail(locale: string, text: { title: string; body: string }, link: string) {
  const lang = CATALOGS[new Intl.Locale(locale).language] ? new Intl.Locale(locale).language : 'en';
  const t = createTranslator({ locale: lang, messages: CATALOGS[lang]! });
  const open = t('notify.emailOpen' as never) as string;
  const footer = t('notify.emailFooter' as never) as string;
  return {
    subject: text.title,
    text: `${text.body}\n\n${open}: ${link}\n\n${footer}`,
    html: `<!doctype html><html lang="${lang}"><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#111;max-width:36rem">`
      + `<h1 style="font-size:20px">${esc(text.title)}</h1><p>${esc(text.body)}</p>`
      + `<p><a href="${esc(link)}">${esc(open)}</a></p><hr><p style="font-size:12px;color:#555">${esc(footer)}</p></body></html>`,
  };
}
