import type { Money, PayoutProvider, ProviderContext } from '../types';

/**
 * Paystack Transfers: pay Runners from the platform's Paystack balance (decision Q2/Q9:
 * per errand on confirmation). Country-specific values (bank-list country, recipient type) and the
 * currency come from market config via the registry, never assumed here: Nigeria is
 * country "nigeria", type "nuban", NGN. Results arrive on the Paystack webhook as transfer.success / transfer.failed /
 * transfer.reversed (mapped in payments/paystack.ts). Transfers need OTP disabled on the Paystack account.
 * Not yet run against a Paystack account; follows https://paystack.com/docs/transfers/ .
 */
type Fetch = typeof fetch;
export class PaystackTransfers implements PayoutProvider {
  readonly key = 'paystack_transfers';
  readonly sandbox = false;
  readonly mode = 'automated' as const;
  private readonly base: string;
  private readonly fetch: Fetch;
  constructor(private readonly cfg: {
    secretKey: string;
    /** The market's currency (transfers and recipients are in it). */
    currency: string;
    /** Paystack's `country` for GET /bank, e.g. "nigeria". */
    bankCountry: string;
    /** Paystack's transfer recipient `type` for a bank account, e.g. "nuban". */
    recipientType: string;
    baseUrl?: string; fetch?: Fetch;
  }) {
    this.base = cfg.baseUrl ?? 'https://api.paystack.co';
    this.fetch = cfg.fetch ?? fetch;
  }
  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await this.fetch(`${this.base}${path}`, {
      method, headers: { authorization: `Bearer ${this.cfg.secretKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { status: boolean; message: string; data: T } | null;
    if (!res.ok || !json?.status) throw new Error(`paystack ${method} ${path} failed: ${res.status} ${json?.message ?? ''}`.trim());
    return json.data;
  }
  async listBanks() {
    const d = await this.call<{ code: string; name: string; active?: boolean }[]>('GET', `/bank?currency=${encodeURIComponent(this.cfg.currency)}&country=${encodeURIComponent(this.cfg.bankCountry)}&perPage=100`);
    return d.filter((b) => b.active !== false).map((b) => ({ code: b.code, name: b.name }));
  }
  async resolveAccount(_ctx: ProviderContext, a: { bankCode: string; accountNumber: string }) {
    const d = await this.call<{ account_name: string }>('GET', `/bank/resolve?account_number=${encodeURIComponent(a.accountNumber)}&bank_code=${encodeURIComponent(a.bankCode)}`);
    return { accountName: d.account_name };
  }
  async registerRecipient(_ctx: ProviderContext, a: { name: string; bankCode: string; accountNumber: string }) {
    const d = await this.call<{ recipient_code: string }>('POST', '/transferrecipient', { type: this.cfg.recipientType, name: a.name, account_number: a.accountNumber, bank_code: a.bankCode, currency: this.cfg.currency });
    return { recipientRef: d.recipient_code };
  }
  async initiate(_ctx: ProviderContext, p: { payoutId: string; recipientRef: string; amount: Money; narration: string }) {
    if (p.amount.currency !== this.cfg.currency) throw new Error(`paystack transfers: ${p.amount.currency} payout on a ${this.cfg.currency} account`);
    const d = await this.call<{ transfer_code?: string; status?: string }>('POST', '/transfer', {
      source: 'balance', amount: p.amount.amountMinor.toString(), recipient: p.recipientRef, reference: p.payoutId, reason: p.narration.slice(0, 100),
    });
    // 'success' can come back immediately; 'pending' / 'received' settle by webhook. 'otp' means OTP is still on.
    const status = d.status === 'success' ? 'paid' as const : d.status === 'failed' || d.status === 'otp' ? 'failed' as const : 'processing' as const;
    return { providerRef: d.transfer_code ?? null, status, reason: d.status === 'otp' ? 'paystack_otp_enabled' : undefined };
  }
}
