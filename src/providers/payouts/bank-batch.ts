import type { BatchItem, PayoutProvider, ProviderContext } from '../types';

/**
 * Bank batch payouts (Saint Vincent): no API. We build a file that a finance admin uploads in the
 * bank's business portal, then marks each line paid or failed.
 *
 * Format `generic_csv_v1` is a PLACEHOLDER until Scotiabank's bulk-payment file spec arrives
 * (docs/architecture/06). The format is pluggable, so the real one replaces this without other changes.
 */
const csv = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
// Spreadsheet apps execute cells starting with = + - @; prefix them so the file can't carry formulas.
const safe = (v: string) => csv(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

export class BankBatchPayouts implements PayoutProvider {
  readonly key = 'bank_batch';
  readonly mode = 'batch_file' as const;
  constructor(readonly sandbox: boolean) {}
  async listBanks() {
    return []; // the Runner types their bank's name; no list is assumed
  }
  async buildBatchFile(ctx: ProviderContext, b: { batchId: string; items: BatchItem[] }) {
    const unit = 10 ** ctx.market.minorUnit;
    const amount = (m: bigint) => (ctx.market.minorUnit ? `${m / BigInt(unit)}.${(m % BigInt(unit)).toString().padStart(ctx.market.minorUnit, '0')}` : m.toString());
    const rows = [
      ['reference', 'beneficiary_name', 'bank_name', 'bank_code', 'branch_code', 'account_number', 'amount', 'currency'],
      ...b.items.map((i) => [i.payoutId, i.beneficiaryName, i.bankName, i.bankCode ?? '', i.branchCode ?? '', i.accountNumber, amount(i.amount.amountMinor), i.amount.currency]),
    ];
    const text = rows.map((r) => r.map(safe).join(',')).join('\r\n') + '\r\n';
    return { filename: `payouts-${ctx.market.code.toLowerCase()}-${b.batchId}.csv`, contentType: 'text/csv', bytes: new TextEncoder().encode(text) };
  }
}
