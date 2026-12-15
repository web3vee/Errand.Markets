import type { EmailProvider } from '../types';

/** SANDBOX EMAIL — sends nothing. Written to `sandbox_outbox` (channel 'email') and logged. */
export class SandboxEmail implements EmailProvider {
  readonly key = 'sandbox';
  readonly sandbox = true;
  constructor(private readonly write: (m: { to: string; body: string; channel: 'email' }) => Promise<number>) {}
  async send(m: Parameters<EmailProvider['send']>[0]) {
    const id = await this.write({ to: m.to, body: `${m.subject}\n\n${m.text}`, channel: 'email' });
    console.info(`[SANDBOX EMAIL] to ${m.to}: ${m.subject}`);
    return { providerRef: `sandbox-${id}` };
  }
}
