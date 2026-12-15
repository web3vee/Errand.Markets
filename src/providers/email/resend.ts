import type { EmailProvider } from '../types';

/** Resend (https://resend.com/docs/api-reference/emails/send-email). One sender for every market. */
export class ResendEmail implements EmailProvider {
  readonly key = 'resend';
  readonly sandbox = false;
  constructor(private readonly cfg: { apiKey: string; from: string; replyTo?: string | null; fetchImpl?: typeof fetch }) {}
  async send(m: Parameters<EmailProvider['send']>[0]) {
    const res = await (this.cfg.fetchImpl ?? fetch)('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.cfg.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.cfg.from, to: [m.to], subject: m.subject, text: m.text, html: m.html, ...(this.cfg.replyTo ? { reply_to: this.cfg.replyTo } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok || !body.id) throw new Error(`resend ${res.status}: ${body.message ?? 'no id'}`);
    return { providerRef: body.id };
  }
}
