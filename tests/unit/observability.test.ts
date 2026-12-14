import * as Sentry from '@sentry/nextjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scrubDeep, scrubEvent, scrubText } from '@/lib/scrub';
import { sentryOptions } from '@/observability/sentry-options';
import { alert, monitored, reportError } from '@/server/observability';

describe('scrubText', () => {
  it.each([
    ['send to +2348031234567 failed', 'send to [phone] failed'],
    ['VC number +1 784 430 1234', 'VC number [phone]'],
    ['local 0803 123 4567 and 08031234567', 'local [phone] and [phone]'],
    ['account 2034567891 at GTB', 'account [number] at GTB'],
    ['account 0123456789 at GTB', 'account [phone] at GTB'], // a leading 0 reads as a local number; gone either way
    ['NIN 12345678901', 'NIN [number]'],
    ['mail ada.obi+test@gmail.com now', 'mail [email] now'],
    ['Authorization: Bearer abc.def-123', 'Authorization: Bearer [token]'],
    ['session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'session [token]'],
    ['key sk_live_abc123XYZ', 'key [key]'],
  ])('%s', (input, want) => expect(scrubText(input)).toBe(want));

  it('keeps ids, dates, times, amounts and short numbers', () => {
    const s = 'errand 0193a0f0-0000-7000-8000-000000000001 at 2026-12-08T10:15:00Z for 10500 minor (HTTP 503, attempt 3)';
    expect(scrubText(s)).toBe(s);
  });

  it('redacts secret-looking keys and walks nested values', () => {
    expect(scrubDeep({ a: { phone: '+2348031234567', note: 'call +2348031234567', list: ['x@y.com'] }, token: 'abc', code_hash: 'h', market: 'NG' }))
      .toEqual({ a: { phone: '[redacted]', note: 'call [phone]', list: ['[email]'] }, token: '[redacted]', code_hash: '[redacted]', market: 'NG' });
  });
});

describe('scrubEvent', () => {
  it('drops user, cookies, body, query string and most headers', () => {
    const e = scrubEvent({
      user: { id: 'u', email: 'a@b.co' }, message: 'OTP to +2348031234567',
      request: { url: 'https://errand.markets/en/ng/sign-in/verify?phone=%2B2348031234567', cookies: { em_session: 'x' }, data: '{"code":"123456"}', query_string: 'phone=1',
        headers: { cookie: 'em_session=x', authorization: 'Bearer t', 'user-agent': 'UA', 'x-forwarded-for': '1.2.3.4' } },
      exception: { values: [{ value: 'Termii rejected +2348031234567' }] },
      breadcrumbs: [{ message: 'fetch https://api.ng.termii.com?to=2348031234567' }],
      extra: { email: 'a@b.co' },
    });
    expect(e.user).toBeUndefined();
    expect(e.request).toEqual({ url: 'https://errand.markets/en/ng/sign-in/verify', headers: { 'user-agent': 'UA' } });
    expect(e.message).toBe('OTP to [phone]');
    expect(e.exception!.values![0]!.value).toBe('Termii rejected [phone]');
    expect(e.breadcrumbs).toEqual([{ message: 'fetch https://api.ng.termii.com?to=[number]' }]);
    expect(e.extra).toEqual({ email: '[redacted]' });
  });
});

describe('sentryOptions', () => {
  it('is off without a DSN; never collects user data, cookies, bodies or query strings', () => {
    expect(sentryOptions(undefined)).toBeNull();
    expect(sentryOptions('')).toBeNull();
    const o = sentryOptions('https://k@o1.ingest.sentry.io/1')!;
    expect(o.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false });
    expect(o.tracesSampleRate).toBe(0);
  });
});

describe('reportError / alert send scrubbed events to Sentry', () => {
  const sent: Record<string, unknown>[] = [];
  beforeAll(() => {
    const o = sentryOptions('https://public@o1.ingest.sentry.io/1')!;
    Sentry.init({
      ...o, defaultIntegrations: false,
      // Never touch the network: check-ins and client reports go nowhere.
      transport: () => ({ send: async () => ({}), flush: async () => true }),
      // Capture what would be sent instead of sending it.
      beforeSend: (event, hint) => { const out = o.beforeSend!(event, hint) as unknown as Record<string, unknown>; sent.push(out); return null; },
    });
  });
  afterAll(async () => { await Sentry.close(); });

  it('reportError: one event, grouped by name, with tags and scrubbed details', async () => {
    sent.length = 0;
    reportError('otp.send_failed', new Error('Termii 400 for +2348031234567'), { market: 'NG', provider: 'termii', to: '+2348031234567' });
    await Sentry.flush(1000);
    expect(sent).toHaveLength(1);
    const e = sent[0] as { tags: Record<string, string>; fingerprint: string[]; contexts: { details: Record<string, unknown> }; exception: { values: { value: string }[] } };
    expect(e.tags).toMatchObject({ event: 'otp.send_failed', market: 'NG', provider: 'termii' });
    expect(e.fingerprint).toEqual(['{{ default }}', 'otp.send_failed']);
    expect(e.exception.values[0]!.value).toBe('Termii 400 for [phone]');
    expect(e.contexts.details).toMatchObject({ market: 'NG', to: '[phone]' });
    expect(JSON.stringify(e)).not.toContain('8031234567');
  });

  it('alert: a message with the given level and fingerprint', async () => {
    sent.length = 0;
    alert('reconciliation.finding', { market: 'VC', kind: 'refund_stuck', subject: 'r1' }, { fingerprint: ['reconciliation', 'VC', 'refund_stuck', 'r1'] });
    alert('webhook.rejected', { provider: 'paystack', reason: 'bad_signature' }, { level: 'warning' });
    await Sentry.flush(1000);
    expect(sent.map((e) => [e.message, e.level, e.fingerprint])).toEqual([
      ['reconciliation.finding', 'error', ['reconciliation', 'VC', 'refund_stuck', 'r1']],
      ['webhook.rejected', 'warning', ['webhook.rejected']],
    ]);
  });

  it('monitored passes the job result through', async () => {
    expect(await monitored('test-monitor', '*/5 * * * *', async () => 42)).toBe(42);
  });
});
