import { describe, expect, it } from 'vitest';
import { ALERT_KINDS, cleanSettings, decide, defaultChannels, defaultSettings, isProblem, KINDS, REMIND_HOURS, setupFinding } from '@/modules/alerts/domain/alerts';

const H = 3_600_000;
const now = new Date('2026-12-19T12:00:00Z');
const s = { enabled: true, minutes: 60, minCount: 3 };
const found = (count: number) => ({ count, oldestAt: null });
const open = (p: Partial<{ lastNotifiedAt: Date | null; acknowledgedAt: Date | null; snoozedUntil: Date | null }> = {}) =>
  ({ lastNotifiedAt: new Date(now.getTime() - H), acknowledgedAt: null, snoozedUntil: null, ...p });

describe('staff alerts (32)', () => {
  it('a problem is enough things, with the kind switched on', () => {
    expect(isProblem(found(3), s)).toBe(true);
    expect(isProblem(found(2), s)).toBe(false);
    expect(isProblem(null, s)).toBe(false);
    expect(isProblem(found(9), { ...s, enabled: false })).toBe(false);
  });

  it('opens once, then only updates, reminds every few hours, and resolves when it clears', () => {
    expect(decide(found(3), s, null, now)).toBe('open');
    expect(decide(found(1), s, null, now)).toBe('none');
    expect(decide(found(5), s, open(), now)).toBe('update');
    expect(decide(found(5), s, open({ lastNotifiedAt: new Date(now.getTime() - REMIND_HOURS * H) }), now)).toBe('remind');
    expect(decide(found(1), s, open(), now)).toBe('resolve');
    expect(decide(null, s, open(), now)).toBe('resolve');
    expect(decide(found(5), { ...s, enabled: false }, open(), now)).toBe('resolve');
  });

  it('no reminders once someone is on it, or while snoozed', () => {
    const old = new Date(now.getTime() - 10 * H);
    expect(decide(found(5), s, open({ lastNotifiedAt: old, acknowledgedAt: old }), now)).toBe('update');
    expect(decide(found(5), s, open({ lastNotifiedAt: old, snoozedUntil: new Date(now.getTime() + H) }), now)).toBe('update');
    expect(decide(found(5), s, open({ lastNotifiedAt: old, snoozedUntil: new Date(now.getTime() - 1) }), now)).toBe('remind');
  });

  it('defaults: thresholds per kind; SMS only for urgent kinds', () => {
    expect(defaultSettings('unfilled_errands')).toEqual({ enabled: true, minutes: 60, minCount: 3 });
    expect(defaultChannels('recon_issues')).toEqual({ push: true, sms: true, email: true });
    expect(defaultChannels('support_waiting')).toEqual({ push: true, sms: false, email: true });
    for (const k of KINDS) expect(['ops', 'support', 'finance', 'config']).toContain(ALERT_KINDS[k].perm);
  });

  it('checks thresholds from the admin page', () => {
    expect(cleanSettings('unfilled_errands', { enabled: true, minutes: 90.4, minCount: 2 })).toEqual({ enabled: true, minutes: 90, minCount: 2 });
    expect(cleanSettings('unfilled_errands', { enabled: true, minutes: -1, minCount: 2 })).toBeNull();
    expect(cleanSettings('unfilled_errands', { enabled: true, minutes: 60, minCount: 0 })).toBeNull();
    expect(cleanSettings('unfilled_errands', { enabled: true, minutes: Number.NaN, minCount: 1 })).toBeNull();
    // Kinds that count only things that already failed ignore the waiting time.
    expect(cleanSettings('payouts_failed', { enabled: false, minutes: 500, minCount: 1 })).toEqual({ enabled: false, minutes: 0, minCount: 1 });
  });

  it('a setup check finding counts the failing checks only', () => {
    expect(setupFinding([{ status: 'ok', code: 'a' }, { status: 'warn', code: 'b' }])).toBeNull();
    expect(setupFinding([{ status: 'fail', code: 'termii.balance' }, { status: 'fail', code: 'termii.balance' }, { status: 'info', code: 'c' }]))
      .toEqual({ count: 2, oldestAt: null, detail: { codes: ['termii.balance'] } });
  });
});
