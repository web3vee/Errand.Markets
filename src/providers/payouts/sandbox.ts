import type { PayoutProvider, ProviderContext } from '../types';

/**
 * SANDBOX automated payouts (stands in for Paystack Transfers). No money moves. Transfers to an
 * account number ending in 0000 fail, so the failure path can be tested; everything else is paid at once.
 */
export class SandboxTransfers implements PayoutProvider {
  readonly key = 'sandbox-transfers';
  readonly sandbox = true;
  readonly mode = 'automated' as const;
  async listBanks() {
    return [{ code: 'SBX001', name: 'Sandbox Bank A' }, { code: 'SBX002', name: 'Sandbox Bank B' }];
  }
  async resolveAccount(_ctx: ProviderContext, a: { bankCode: string; accountNumber: string }) {
    if (!/^\d{10}$/.test(a.accountNumber)) throw new Error('account_not_found');
    return { accountName: `SANDBOX HOLDER ${a.accountNumber.slice(-4)}` };
  }
  async registerRecipient(_ctx: ProviderContext, a: { accountNumber: string }) {
    return { recipientRef: `sbx-rcp-${a.accountNumber.slice(-4)}-${Date.now().toString(36)}` };
  }
  async initiate(_ctx: ProviderContext, p: { payoutId: string; recipientRef: string }) {
    if (p.recipientRef.includes('-0000-')) return { providerRef: `sbx-trf-${p.payoutId}`, status: 'failed' as const, reason: 'sandbox_declined' };
    return { providerRef: `sbx-trf-${p.payoutId}`, status: 'paid' as const };
  }
}
