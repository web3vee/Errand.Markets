/**
 * Safety rules (docs/architecture/15-safety.md). Pure functions: no I/O.
 * Every number here is a recommended default awaiting confirmation (09: Q24–Q28).
 */
import type { ErrandStatus } from '@/modules/errands/domain/state-machine';
import { haversineKm, isValidLatLng, type LatLng } from '@/modules/errands/domain/geo';

const MIN = 60_000;

/** Statuses in which either side can press "Get help": they've paid, so they're about to meet or have met. */
export const SOS_STATUSES: ErrandStatus[] = ['funded', 'in_progress', 'completed_pending_confirmation', 'disputed'];
/** The Runner's location is shared (and the customer can see it) only while the errand is in progress. */
export const TRACKING_STATUS: ErrandStatus = 'in_progress';

/** Q24: the Runner's device sends a point at most this often; faster ones are dropped (not an error). */
export const MIN_POINT_INTERVAL_SECONDS = 20;
/** How often the Runner's page sends a point, and the customer's page asks for one. */
export const SHARE_INTERVAL_SECONDS = 30;
/** A point older than this is shown as "may be out of date". */
export const LOCATION_STALE_MINUTES = 10;
/** Q25: points are deleted this long after they were recorded (alerts keep their own snapshot). */
export const LOCATION_RETENTION_DAYS = 30;

/** Q26: first "Are you OK?" this long after starting (or after the deadline, for errands with one). */
export const CHECK_IN_FIRST_AFTER_MINUTES = 90;
export const CHECK_IN_AFTER_DEADLINE_MINUTES = 30;
/** Then again this long after each answer. */
export const CHECK_IN_REPEAT_MINUTES = 60;
/** Q27: no answer within this long → an alert for staff. */
export const CHECK_IN_ANSWER_MINUTES = 15;

/** Wrong handover codes allowed before the Runner has to finish without one (then it shows as not verified). */
export const HANDOVER_MAX_ATTEMPTS = 5;
export const NOTE_MAX = 500;

export type SafetyParty = 'customer' | 'runner';

/** When the first check-in is due after the Runner starts. */
export function firstCheckInDue(input: { startedAt: Date; windowEnd: Date | null }): Date {
  const afterStart = input.startedAt.getTime() + CHECK_IN_FIRST_AFTER_MINUTES * MIN;
  const afterDeadline = input.windowEnd ? input.windowEnd.getTime() + CHECK_IN_AFTER_DEADLINE_MINUTES * MIN : 0;
  return new Date(Math.max(afterStart, afterDeadline));
}

export const nextCheckInDue = (answeredAt: Date) => new Date(answeredAt.getTime() + CHECK_IN_REPEAT_MINUTES * MIN);

/** What the sweep does for an in-progress errand: ask the Runner, escalate to staff, or nothing yet. */
export function checkInStep(input: { dueAt: Date | null; promptedAt: Date | null; now: Date }): 'prompt' | 'escalate' | null {
  if (input.promptedAt) return input.now.getTime() >= input.promptedAt.getTime() + CHECK_IN_ANSWER_MINUTES * MIN ? 'escalate' : null;
  if (input.dueAt && input.now.getTime() >= input.dueAt.getTime()) return 'prompt';
  return null;
}

export type LocationPoint = { lat: number; lng: number; accuracyM: number | null };

/** A point from a device, or null if it isn't one (out of range, not a number, the 0,0 "null island"). */
export function parsePoint(input: { lat: unknown; lng: unknown; accuracy?: unknown }): LocationPoint | null {
  const lat = Number(input.lat), lng = Number(input.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !isValidLatLng({ lat, lng })) return null;
  if (lat === 0 && lng === 0) return null;
  const acc = input.accuracy === undefined || input.accuracy === null || input.accuracy === '' ? null : Number(input.accuracy);
  const accuracyM = acc !== null && Number.isFinite(acc) && acc >= 0 ? Math.min(Math.round(acc), 100_000) : null;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, accuracyM };
}

/** Whether a new point is far enough after the last one to keep. */
export const pointDue = (last: Date | null, now: Date) => !last || now.getTime() - last.getTime() >= MIN_POINT_INTERVAL_SECONDS * 1000;
export const isStale = (recordedAt: Date, now: Date) => now.getTime() - recordedAt.getTime() > LOCATION_STALE_MINUTES * MIN;

/**
 * Q28: rough city speeds by vehicle (km/h) and a factor for roads not being straight lines.
 * Used only for "about N min away"; never for pricing.
 */
export const CITY_SPEED_KMH = { none: 4.5, bicycle: 12, motorbike: 22, car: 18 } as const;
const ROAD_FACTOR = 1.3;

/** Straight-line distance and a rough travel time from the Runner to where they're going. */
export function distanceAndEta(from: LatLng, to: LatLng, vehicle: keyof typeof CITY_SPEED_KMH | string) {
  const km = haversineKm(from, to);
  const speed = CITY_SPEED_KMH[vehicle as keyof typeof CITY_SPEED_KMH] ?? CITY_SPEED_KMH.none;
  const minutes = Math.max(1, Math.ceil(((km * ROAD_FACTOR) / speed) * 60));
  return { km: Math.round(km * 10) / 10, minutes };
}

/** A four-digit handover code from a source of random integers in [0, max). */
export const handoverCode = (randomInt: (max: number) => number) => randomInt(10_000).toString().padStart(4, '0');

export type HandoverCheck = 'verified' | 'wrong' | 'locked' | 'already_verified';

/** Check an entered code. Spaces are ignored; anything that isn't four digits is simply wrong. */
export function checkHandover(input: { code: string; entered: string; attempts: number; verifiedAt: Date | null }): HandoverCheck {
  if (input.verifiedAt) return 'already_verified';
  if (input.attempts >= HANDOVER_MAX_ATTEMPTS) return 'locked';
  return input.entered.replace(/\s+/g, '') === input.code ? 'verified' : 'wrong';
}

/** A link that opens the point in the phone's map app (no map SDK or key needed). */
export const mapLink = (p: LatLng) => `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}`;
