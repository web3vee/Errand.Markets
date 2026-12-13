import { describe, expect, it } from 'vitest';
import {
  CHECK_IN_ANSWER_MINUTES, CHECK_IN_FIRST_AFTER_MINUTES, checkHandover, checkInStep, distanceAndEta, firstCheckInDue, HANDOVER_MAX_ATTEMPTS, handoverCode,
  isStale, LOCATION_STALE_MINUTES, mapLink, MIN_POINT_INTERVAL_SECONDS, nextCheckInDue, parsePoint, pointDue, SOS_STATUSES,
} from '@/modules/safety/domain/safety';
import { ERRAND_STATUSES } from '@/modules/errands/domain/state-machine';

const MIN = 60_000;
const t0 = new Date('2026-12-13T10:00:00Z');
const at = (minutes: number) => new Date(t0.getTime() + minutes * MIN);

describe('safety: who can ask for help, and when', () => {
  it('only once the errand is paid for and until it is done', () => {
    expect(SOS_STATUSES).toEqual(['funded', 'in_progress', 'completed_pending_confirmation', 'disputed']);
    for (const s of SOS_STATUSES) expect(ERRAND_STATUSES).toContain(s);
  });
});

describe('safety: check-ins', () => {
  it('first one comes 90 minutes after starting, or 30 minutes after a later deadline', () => {
    expect(firstCheckInDue({ startedAt: t0, windowEnd: null })).toEqual(at(CHECK_IN_FIRST_AFTER_MINUTES));
    expect(firstCheckInDue({ startedAt: t0, windowEnd: at(30) })).toEqual(at(90)); // deadline is sooner than 90 min
    expect(firstCheckInDue({ startedAt: t0, windowEnd: at(180) })).toEqual(at(210));
    expect(nextCheckInDue(t0)).toEqual(at(60));
  });

  it('asks when due, escalates when unanswered, otherwise waits', () => {
    expect(checkInStep({ dueAt: at(90), promptedAt: null, now: at(89) })).toBeNull();
    expect(checkInStep({ dueAt: at(90), promptedAt: null, now: at(90) })).toBe('prompt');
    expect(checkInStep({ dueAt: null, promptedAt: null, now: at(500) })).toBeNull();
    expect(checkInStep({ dueAt: at(90), promptedAt: at(90), now: at(90 + CHECK_IN_ANSWER_MINUTES - 1) })).toBeNull();
    expect(checkInStep({ dueAt: at(90), promptedAt: at(90), now: at(90 + CHECK_IN_ANSWER_MINUTES) })).toBe('escalate');
  });
});

describe('safety: location points', () => {
  it('accepts real coordinates and rejects anything else', () => {
    expect(parsePoint({ lat: 9.0765123456, lng: '7.47', accuracy: 12.6 })).toEqual({ lat: 9.076512, lng: 7.47, accuracyM: 13 });
    expect(parsePoint({ lat: 13.16, lng: -61.22 })).toEqual({ lat: 13.16, lng: -61.22, accuracyM: null });
    expect(parsePoint({ lat: 91, lng: 0 })).toBeNull();
    expect(parsePoint({ lat: 'x', lng: 1 })).toBeNull();
    expect(parsePoint({ lat: 0, lng: 0 })).toBeNull(); // "null island": a device with no fix
    expect(parsePoint({ lat: 1, lng: 1, accuracy: -5 })?.accuracyM).toBeNull();
  });

  it('keeps a point at most every few seconds, and calls old ones stale', () => {
    expect(pointDue(null, t0)).toBe(true);
    expect(pointDue(t0, new Date(t0.getTime() + (MIN_POINT_INTERVAL_SECONDS - 1) * 1000))).toBe(false);
    expect(pointDue(t0, new Date(t0.getTime() + MIN_POINT_INTERVAL_SECONDS * 1000))).toBe(true);
    expect(isStale(t0, at(LOCATION_STALE_MINUTES))).toBe(false);
    expect(isStale(t0, at(LOCATION_STALE_MINUTES + 1))).toBe(true);
  });

  it('gives a rough distance and travel time by vehicle', () => {
    const wuse2 = { lat: 9.0765, lng: 7.47 }, maitama = { lat: 9.088, lng: 7.495 };
    const walk = distanceAndEta(wuse2, maitama, 'none');
    const bike = distanceAndEta(wuse2, maitama, 'motorbike');
    expect(walk.km).toBeCloseTo(3.0, 0);
    expect(bike.minutes).toBeLessThan(walk.minutes);
    expect(distanceAndEta(wuse2, wuse2, 'car').minutes).toBe(1); // never "0 min"
    expect(distanceAndEta(wuse2, maitama, 'hovercraft').minutes).toBe(walk.minutes); // unknown → walking speed
    expect(mapLink(wuse2)).toBe('https://www.google.com/maps/search/?api=1&query=9.0765,7.47');
  });
});

describe('safety: handover code', () => {
  it('is always four digits', () => {
    expect(handoverCode(() => 7)).toBe('0007');
    expect(handoverCode(() => 9999)).toBe('9999');
    expect(handoverCode((max) => max - 1)).toMatch(/^\d{4}$/);
  });

  it('checks an entered code, then locks after too many wrong ones', () => {
    const base = { code: '0421', attempts: 0, verifiedAt: null };
    expect(checkHandover({ ...base, entered: '0421' })).toBe('verified');
    expect(checkHandover({ ...base, entered: ' 04 21 ' })).toBe('verified');
    expect(checkHandover({ ...base, entered: '421' })).toBe('wrong');
    expect(checkHandover({ ...base, attempts: HANDOVER_MAX_ATTEMPTS, entered: '0421' })).toBe('locked');
    expect(checkHandover({ ...base, verifiedAt: t0, entered: '9999' })).toBe('already_verified');
  });
});
