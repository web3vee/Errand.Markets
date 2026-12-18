/**
 * Saved places (docs/architecture/31), the pure half: limits, label cleaning and how a saved place
 * becomes a stop on the post form. No database here.
 */

/** Saved places per person (also enforced in the database). */
export const MAX_SAVED_PLACES = 10;
export const PLACE_LABEL_MAX = 40;
export const PLACE_LANDMARK_MIN = 3;
export const PLACE_LANDMARK_MAX = 200;
/** How many recent places from past errands to offer for saving. */
export const RECENT_PLACES = 5;

export type PinSource = 'area_center' | 'device' | 'map';

/** Trim and collapse whitespace; null when nothing is left. Long labels are cut, not refused. */
export function cleanPlaceLabel(raw: string | null | undefined): string | null {
  const s = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, PLACE_LABEL_MAX).trim();
  return s.length ? s : null;
}

/** Same label, ignoring case and spacing: "home" and " Home " are one place. */
export function sameLabel(a: string, b: string): boolean {
  return (cleanPlaceLabel(a) ?? '').toLocaleLowerCase() === (cleanPlaceLabel(b) ?? '').toLocaleLowerCase();
}

/** A pin taken from the area's centre is stored as "no pin", so a moved area centre follows. */
export function normalisePin(p: { lat: number | null; lng: number | null; pinSource: PinSource }): { lat: number | null; lng: number | null; pinSource: PinSource } {
  if (p.lat === null || p.lng === null || p.pinSource === 'area_center') return { lat: null, lng: null, pinSource: 'area_center' };
  return { lat: Number(p.lat.toFixed(6)), lng: Number(p.lng.toFixed(6)), pinSource: p.pinSource };
}

/** Is this past stop the same place as one already saved (same area, same landmark text)? */
export function samePlace(a: { serviceAreaId: string; landmark: string }, b: { serviceAreaId: string; landmark: string }): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  return a.serviceAreaId === b.serviceAreaId && norm(a.landmark) === norm(b.landmark);
}
