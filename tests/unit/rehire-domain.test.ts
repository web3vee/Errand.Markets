import { describe, expect, it } from 'vitest';
import { checkAccept } from '@/modules/errands/domain/state-machine';
import { heldForSomeoneElse, holdEndsAt, minutesLeft, REHIRE_FIRST_MINUTES, reservationActive } from '@/modules/rehire/domain/rehire';

const now = new Date('2026-12-13T12:00:00Z');
const later = new Date(now.getTime() + 5 * 60_000);
const earlier = new Date(now.getTime() - 60_000);
const held = { reservedFor: 'rita', reservedUntil: later, reservationEndedAt: null, status: 'open' };

describe('rehire: holds', () => {
  it('a hold runs for the set minutes from publishing', () => {
    expect(holdEndsAt(now).getTime() - now.getTime()).toBe(REHIRE_FIRST_MINUTES * 60_000);
  });

  it('is active only while open, before its time, and not ended', () => {
    expect(reservationActive(held, now)).toBe(true);
    expect(reservationActive({ ...held, reservedUntil: earlier }, now)).toBe(false);
    expect(reservationActive({ ...held, reservedUntil: now }, now)).toBe(false); // the end instant is already open
    expect(reservationActive({ ...held, reservationEndedAt: earlier }, now)).toBe(false);
    expect(reservationActive({ ...held, status: 'offer_accepted' }, now)).toBe(false);
    expect(reservationActive({ ...held, reservedFor: null }, now)).toBe(false);
    expect(reservationActive({ ...held, reservedUntil: null }, now)).toBe(false); // a draft: not published yet
  });

  it('only other Runners are held back', () => {
    expect(heldForSomeoneElse(held, 'rita', now)).toBe(false);
    expect(heldForSomeoneElse(held, 'sam', now)).toBe(true);
    expect(heldForSomeoneElse({ ...held, reservedUntil: earlier }, 'sam', now)).toBe(false);
  });

  it('minutes left round up and never go below zero', () => {
    expect(minutesLeft(new Date(now.getTime() + 61_000), now)).toBe(2);
    expect(minutesLeft(later, now)).toBe(5);
    expect(minutesLeft(earlier, now)).toBe(0);
  });
});

describe('rehire: accepting', () => {
  const base = {
    errand: { status: 'open' as const, marketId: 'm', customerId: 'c', reviewState: 'none' },
    runner: { id: 'sam', marketId: 'm', kycStatus: 'approved', hasRunnerRole: true, activeCount: 0 },
    maxConcurrent: 3, blocked: false,
  };
  it('another Runner cannot accept while it is held', () => {
    expect(checkAccept({ ...base, heldForSomeoneElse: true })).toEqual({ ok: false, reason: 'reserved' });
    expect(checkAccept({ ...base, heldForSomeoneElse: false })).toEqual({ ok: true });
    expect(checkAccept(base)).toEqual({ ok: true });
  });
});
