import { describe, expect, it } from 'vitest';
import { channelsFor, DEFAULT_PREFS, digestDue, isSwitchable, quietUntil, type Prefs, type TypeSpec } from '@/modules/notifications/domain/preferences';
import { NOTIFICATION_TYPES } from '@/modules/notifications/service';

const errandUpdate: TypeSpec = { push: true, sms: true, category: 'errands', urgent: false };
const payment: TypeSpec = { push: true, sms: true, category: 'money', urgent: true };
const nearby: TypeSpec = { push: true, sms: false, category: 'jobs', urgent: false };
const p = (o: Partial<Prefs>): Prefs => ({ ...DEFAULT_PREFS, ...o });
const LAGOS = 'Africa/Lagos'; // UTC+1, no DST

describe('notification settings', () => {
  it('channels: switched-off categories lose push or SMS; locked ones never do', () => {
    expect(channelsFor(errandUpdate, DEFAULT_PREFS)).toEqual({ push: true, sms: true, email: false });
    expect(channelsFor(errandUpdate, p({ smsOff: ['errands'] }))).toEqual({ push: true, sms: false, email: false });
    expect(channelsFor(errandUpdate, p({ pushOff: ['errands'], smsOff: ['errands'] }))).toEqual({ push: false, sms: false, email: false });
    expect(channelsFor(payment, p({ pushOff: ['money'], smsOff: ['money'] }))).toEqual({ push: true, sms: true, email: false });
    expect(channelsFor(nearby, p({ jobsMode: 'digest' }))).toEqual({ push: false, sms: false, email: false });
    expect(channelsFor(nearby, p({ jobsMode: 'off' })).push).toBe(false);
    // Email (25): receipts and invoices; only 'money' email can be switched off.
    const receipt: TypeSpec = { push: false, sms: false, email: true, category: 'money', urgent: false };
    expect(channelsFor(receipt, DEFAULT_PREFS)).toEqual({ push: false, sms: false, email: true });
    expect(channelsFor(receipt, p({ emailOff: ['money'] })).email).toBe(false);
    expect(isSwitchable('errands')).toBe(true);
    expect(['money', 'safety', 'account', 'nonsense'].some(isSwitchable)).toBe(false);
  });

  it('every notification type has a category; payment, safety and account ones are locked', () => {
    for (const k of ['errand_accepted', 'errand_paid', 'topup_requested', 'payout_failed', 'errand_disputed', 'tip_received'] as const) expect(NOTIFICATION_TYPES[k].category).toBe('money');
    for (const k of ['safety_alert', 'safety_check_in'] as const) expect(NOTIFICATION_TYPES[k]).toMatchObject({ category: 'safety', urgent: true });
    expect(NOTIFICATION_TYPES.kyc_rejected.category).toBe('account');
  });

  it('quiet hours: held until they end (overnight, market time); urgent ones never wait', () => {
    const q = p({ quietStart: '22:00', quietEnd: '07:00' });
    expect(quietUntil(new Date('2027-03-01T20:59Z'), q, LAGOS)).toBeNull(); // 21:59 local
    expect(quietUntil(new Date('2027-03-01T21:00Z'), q, LAGOS)).toEqual(new Date('2027-03-02T06:00Z')); // 22:00 → 07:00 next day
    expect(quietUntil(new Date('2027-03-02T02:30Z'), q, LAGOS)).toEqual(new Date('2027-03-02T06:00Z')); // 03:30 → 07:00 today
    expect(quietUntil(new Date('2027-03-02T06:00Z'), q, LAGOS)).toBeNull(); // 07:00: over
    expect(quietUntil(new Date('2027-03-01T23:00Z'), q, LAGOS, true)).toBeNull(); // urgent
    expect(quietUntil(new Date('2027-03-01T23:00Z'), DEFAULT_PREFS, LAGOS)).toBeNull();
    // A daytime window too.
    const nap = p({ quietStart: '13:00', quietEnd: '15:00' });
    expect(quietUntil(new Date('2027-03-01T12:30Z'), nap, LAGOS)).toEqual(new Date('2027-03-01T14:00Z'));
    expect(quietUntil(new Date('2027-03-01T14:30Z'), nap, LAGOS)).toBeNull();
  });

  it('daily summary: once a day, at 08:00 or when quiet hours end', () => {
    const d = p({ jobsMode: 'digest' });
    expect(digestDue(new Date('2027-03-01T06:59Z'), d, null, LAGOS)).toBe(false); // 07:59 local
    expect(digestDue(new Date('2027-03-01T07:00Z'), d, null, LAGOS)).toBe(true);
    expect(digestDue(new Date('2027-03-01T15:00Z'), d, new Date('2027-03-01T07:05Z'), LAGOS)).toBe(false); // already today
    expect(digestDue(new Date('2027-03-02T07:00Z'), d, new Date('2027-03-01T07:05Z'), LAGOS)).toBe(true);
    const late = p({ jobsMode: 'digest', quietStart: '23:00', quietEnd: '09:30' });
    expect(digestDue(new Date('2027-03-01T08:00Z'), late, null, LAGOS)).toBe(false); // 09:00 local
    expect(digestDue(new Date('2027-03-01T08:30Z'), late, null, LAGOS)).toBe(true);
    expect(digestDue(new Date('2027-03-01T08:30Z'), p({ jobsMode: 'instant' }), null, LAGOS)).toBe(false);
  });
});
