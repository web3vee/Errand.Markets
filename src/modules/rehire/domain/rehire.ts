/**
 * Rehire (docs/architecture/17), the pure half: how long a saved Runner gets first, and whether a
 * hold is still on. No database here.
 */

/** Minutes a saved Runner has to accept before the errand opens to everyone (Q34). */
export const REHIRE_FIRST_MINUTES = 10;
/** Saved Runners per customer (also enforced in the database). */
export const MAX_SAVED_RUNNERS = 50;
/** Errand statuses after which the customer may save the Runner who did it. */
export const SAVEABLE_STATUSES = ['confirmed', 'paid_out'] as const;

export type Reservation = { reservedFor: string | null; reservedUntil: Date | null; reservationEndedAt: Date | null; status: string };

/** Is the errand still held for its saved Runner? Only while open, before the time is up, and not ended. */
export function reservationActive(e: Reservation, now: Date): boolean {
  return e.status === 'open' && !!e.reservedFor && !e.reservationEndedAt && !!e.reservedUntil && e.reservedUntil.getTime() > now.getTime();
}

/** Held for someone other than this Runner: they can't see or accept it yet. */
export function heldForSomeoneElse(e: Reservation, runnerId: string, now: Date): boolean {
  return reservationActive(e, now) && e.reservedFor !== runnerId;
}

export function holdEndsAt(publishedAt: Date): Date {
  return new Date(publishedAt.getTime() + REHIRE_FIRST_MINUTES * 60_000);
}

/** Whole minutes left (rounded up, never below 0), for "8 min left". */
export function minutesLeft(until: Date, now: Date): number {
  return Math.max(0, Math.ceil((until.getTime() - now.getTime()) / 60_000));
}
