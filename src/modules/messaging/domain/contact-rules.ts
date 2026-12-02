/**
 * Market data for the contact guard (contact-guard.ts holds the logic). A market with no entry here
 * still gets full libphonenumber detection for its phone region; an entry only adds the
 * "number split up by words" heuristic. Keyed by phone region (markets.phone_region).
 */

/** Mobile numbers per phone region, matched against all of a message's digits joined together. */
export const JOINED_MOBILE_PATTERNS: Readonly<Record<string, RegExp>> = {
  NG: /(?:0|234)[789][01]\d{8}/,
  VC: /(?:1)?784[45]\d{6}/,
};

/**
 * Currency markers that, right before a digit run, mean it is a price rather than a phone number.
 * Applied in every market (a Nigerian user may still type "$"). Matched case-insensitively.
 */
export const MONEY_MARKERS: readonly string[] = ['₦', 'ngn', 'naira', 'n', 'ec$', 'xcd', '$', 'usd'];
