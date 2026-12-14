import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKET_SEED } from '../../db/seed/markets';
import { providersFor } from '@/server/context';
import type { MarketRecord } from '@/modules/markets/source';

const ng = { ...MARKET_SEED.find((m) => m.code === 'NG')!, id: '00000000-0000-0000-0000-000000000001' } as unknown as MarketRecord;

describe('providersFor', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('builds only the provider asked for: SMS works on a live market with no KYC keys', () => {
    vi.stubEnv('PROVIDER_MODE_NG', 'live');
    vi.stubEnv('TERMII_API_KEY_NG', 'key');
    vi.stubEnv('TERMII_SENDER_ID_NG', 'Errand');
    for (const k of ['APP_ID', 'PUBLIC_KEY', 'SECRET_KEY', 'WIDGET_ID']) vi.stubEnv(`DOJAH_${k}_NG`, '');
    const { sms, ctx } = providersFor(ng, 'en');
    expect(sms.key).toBe('termii');
    expect(ctx.mode).toBe('live');
    expect(() => providersFor(ng, 'en').kyc).toThrow(/DOJAH_APP_ID_NG/);
  });

  it('still refuses sandbox mode on a production deploy when a provider is used', () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('PROVIDER_MODE_NG', 'sandbox');
    const p = providersFor(ng, 'en');
    expect(() => p.sms).toThrow(/sandbox mode on a production deploy/);
  });
});
