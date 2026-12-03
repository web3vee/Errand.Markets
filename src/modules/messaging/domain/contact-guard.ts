import { findPhoneNumbersInText, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';

/**
 * Off-platform contact detection (Q10: no phone numbers or contact details until the errand is paid for).
 * Sharing a number before payment is how "pay me directly" scams start, so errand chats refuse
 * messages that contain one. Pure; tolerant of the usual disguises (spaces, dots, "zero eight…", "08o3",
 * "name at gmail dot com"), and careful not to flag prices ("₦2,500,000"), times or short references.
 */
export type ContactKind = 'phone' | 'email' | 'link' | 'bank';

const DIGIT_WORDS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const LINK = /\b(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|t\.me|telegram\.me|m\.me|instagram\.com|facebook\.com|fb\.com|snapchat\.com|tiktok\.com)\b/i;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
const SPELLED_EMAIL = /\b[a-z0-9._%+-]{2,}\s*(?:\(at\)|\[at\]|\sat\s)\s*[a-z0-9-]+\s*(?:\(dot\)|\[dot\]|\sdot\s|\.)\s*(?:com|net|org|ng|co|vc|io|me)\b/i;
const BANK_WORDS = /\b(?:acct|account|a\/c|bank|transfer|opay|palmpay|moniepoint|kuda|nuban|iban|routing)\b/i;
// A run of digits possibly broken up by spaces, dots, dashes, slashes or brackets.
const DIGIT_RUN = /\+?\(?\d(?:[\s.\-/()]{0,3}\d){6,}/g;
// Money: thousands separators ("2,500,000") or a currency marker right before the number.
const MONEY_BEFORE = /(?:₦|ngn|naira|n|ec\$|xcd|\$|usd)\s*$/i;
// Mobile numbers per launch market, matched against ALL the message's digits joined together,
// to catch a number split across words ("0803 123 then 4567"). Other phone regions use
// libphonenumber's own mobile ranges instead (see splitMobile), so a new market needs no pattern here.
const MOBILE_JOINED: Record<string, RegExp> = { NG: /(?:0|234)[789][01]\d{8}/, VC: /(?:1)?784[45]\d{6}/ };

/** Any window of the joined digits that is a valid mobile number in this region (libphonenumber data). */
function splitMobile(joined: string, region: string): boolean {
  for (let len = 8; len <= 13; len++) {
    for (let i = 0; i + len <= joined.length; i++) {
      const n = parsePhoneNumberFromString(joined.slice(i, i + len), region as CountryCode);
      if (n?.isValid() && ['MOBILE', 'FIXED_LINE_OR_MOBILE'].includes(n.getType() ?? '')) return true;
    }
  }
  return false;
}

/** Undo common disguises so numbers can be found: number words → digits, "o"/"O" inside digit runs → 0. */
export function normaliseForContacts(text: string): string {
  let s = text.normalize('NFKC');
  s = s.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/gi, (w) => DIGIT_WORDS[w.toLowerCase()]!);
  for (let i = 0; i < 2; i++) s = s.replace(/(\d[\s.\-]?)[oO](?=[\s.\-]?\d)/g, '$10');
  return s;
}

/**
 * `regions`: the market's phone countries (market config `phoneRegions`, primary first). A single
 * region string is accepted too. Numbers are read against each of them.
 */
export function findContactDetails(text: string, regions: string | readonly string[]): ContactKind[] {
  const list = typeof regions === 'string' ? [regions] : regions;
  const found = new Set<ContactKind>();
  for (const region of list) for (const k of findForRegion(text, region)) found.add(k);
  return [...found];
}

function findForRegion(text: string, region: string): ContactKind[] {
  const found = new Set<ContactKind>();
  if (LINK.test(text)) found.add('link');
  if (EMAIL.test(text) || SPELLED_EMAIL.test(text)) found.add('email');

  const s = normaliseForContacts(text);
  // 1. libphonenumber on the text as written (catches "+234 803 123 4567", "(784) 430-1234").
  for (const n of findPhoneNumbersInText(s, { defaultCountry: region as CountryCode })) {
    if (n.number.isValid()) found.add('phone');
  }
  // 2. Long digit runs, separators removed (catches "0 8 0 3 . 1 2 3 …" and numbers libphonenumber skips).
  for (const m of s.matchAll(DIGIT_RUN)) {
    const raw = m[0];
    const before = s.slice(Math.max(0, m.index! - 6), m.index!);
    if (/\d,\d{3}/.test(raw) || MONEY_BEFORE.test(before)) continue;
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 7) continue;
    const asPhone = parsePhoneNumberFromString(raw.trim().startsWith('+') ? `+${digits}` : digits, region as CountryCode);
    const intl = digits.length >= 11 ? parsePhoneNumberFromString(`+${digits}`) : undefined;
    if (asPhone?.isValid() || intl?.isValid()) found.add('phone');
    else if (digits.length === 10 || (digits.length >= 8 && BANK_WORDS.test(text))) found.add('bank'); // NUBAN is 10 digits
    else if (digits.length >= 9) found.add('phone'); // long unparseable run: likely a number with a typo or split on purpose
  }
  // 3. A mobile number split up by words.
  if (!found.has('phone')) {
    const joined = s.replace(/\d{1,3}(?:,\d{3})+(?:\.\d+)?/g, ' ').replace(/\D/g, '');
    const pattern = MOBILE_JOINED[region];
    if (pattern ? pattern.test(joined) : splitMobile(joined, region)) found.add('phone');
  }
  return [...found];
}

/** Contact details stay private until the errand is paid for, and always for a Runner who wasn't chosen. */
export function contactGuardApplies(errandStatus: string, conversationRunnerId: string, errandRunnerId: string | null, revealedStatuses: readonly string[]) {
  return !(errandRunnerId === conversationRunnerId && revealedStatuses.includes(errandStatus));
}
