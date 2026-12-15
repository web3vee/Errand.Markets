import { describe, expect, it } from 'vitest';
import { ResendEmail } from '@/providers/email/resend';
import { SandboxEmail } from '@/providers/email/sandbox';

describe('email providers', () => {
  it('sandbox writes to the outbox and sends nothing', async () => {
    const written: unknown[] = [];
    const e = new SandboxEmail(async (m) => { written.push(m); return 7; });
    expect(await e.send({ to: 'a@example.com', subject: 'Receipt R-1', text: 'Body', html: '<p>Body</p>' })).toEqual({ providerRef: 'sandbox-7' });
    expect(written).toEqual([{ to: 'a@example.com', body: 'Receipt R-1\n\nBody', channel: 'email' }]);
  });
  it('Resend: posts the message with the key, and fails loudly without an id', async () => {
    const calls: [string, RequestInit][] = [];
    const ok = (async (url: string, init: RequestInit) => { calls.push([url, init]); return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 }); }) as unknown as typeof fetch;
    const r = new ResendEmail({ apiKey: 'k', from: 'Errand.markets <no-reply@example.com>', fetchImpl: ok });
    expect(await r.send({ to: 'a@example.com', subject: 'S', text: 'T', html: '<p>T</p>' })).toEqual({ providerRef: 'em_1' });
    expect(calls[0]![0]).toBe('https://api.resend.com/emails');
    expect((calls[0]![1].headers as Record<string, string>).Authorization).toBe('Bearer k');
    expect(JSON.parse(String(calls[0]![1].body))).toMatchObject({ to: ['a@example.com'], subject: 'S', from: 'Errand.markets <no-reply@example.com>' });
    const bad = (async () => new Response(JSON.stringify({ message: 'invalid from' }), { status: 422 })) as unknown as typeof fetch;
    await expect(new ResendEmail({ apiKey: 'k', from: 'x', fetchImpl: bad }).send({ to: 'a@example.com', subject: 'S', text: 'T', html: 'T' })).rejects.toThrow('resend 422: invalid from');
  });
});
