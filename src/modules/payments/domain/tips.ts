/**
 * Tip rules (docs/architecture/20). Pure: no database, no clock of its own.
 */
import { RATING_WINDOW_DAYS } from '../../errands/domain/fulfilment';

/** A market's tip settings (market config `tips`), in the currency's minor units. */
export type TipSettings = { presetsMinor: number[]; maxMinor: number };

/** Q47 default: a customer can tip for as long as they can rate (7 days after confirmation). */
export const TIP_WINDOW_DAYS = RATING_WINDOW_DAYS;
export const TIP_NOTE_MAX = 200;
const DAY = 24 * 3_600_000;

export const tipWindowEnds = (confirmedAt: Date) => new Date(confirmedAt.getTime() + TIP_WINDOW_DAYS * DAY);
export const tipWindowOpen = (confirmedAt: Date | null, now: Date) => !!confirmedAt && now.getTime() < tipWindowEnds(confirmedAt).getTime();

/** Which statuses an errand can be tipped in: done and confirmed (whether or not the Runner has been paid yet). */
export const TIPPABLE_STATUSES = ['confirmed', 'paid_out'] as const;

export type TipAmountError = 'tips_off' | 'invalid_amount' | 'tip_too_large';

/** Checks an amount against the market's settings. Returns null when it's fine. */
export function tipAmountError(amountMinor: bigint | null, settings: TipSettings | null | undefined): TipAmountError | null {
  if (!settings) return 'tips_off';
  if (amountMinor === null || amountMinor <= 0n) return 'invalid_amount';
  if (amountMinor > BigInt(settings.maxMinor)) return 'tip_too_large';
  return null;
}

/** Trim a thank-you note to what we keep; empty becomes null. */
export const cleanTipNote = (note: string | null | undefined) => note?.trim().replace(/\s+/g, ' ').slice(0, TIP_NOTE_MAX) || null;
