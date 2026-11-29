'use server';

import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { PayoutError, saveBankAccount } from '@/modules/payments/payouts';
import { payoutFor, providerContext } from '@/providers/registry';
import { defaultDb } from '@/server/context';
import { payRunnerIfAutomated } from '@/server/payouts';
import { requireVerifiedRunner } from '@/server/runner-guard';

export type BankState = { error?: string } | null;

/**
 * Save the Runner's bank account. Where the rail supports it (NG), the account name comes from the
 * bank (name enquiry) and a transfer recipient is registered; otherwise the Runner types the name.
 */
export async function saveBankAction(locale: string, slug: string, _prev: BankState, form: FormData): Promise<BankState> {
  const { account, market } = await requireVerifiedRunner(locale, slug, `/${locale}/${slug}/runner/earnings`);
  const t = await getTranslations({ locale });
  const provider = payoutFor(market);
  const ctx = providerContext(market, locale);
  const accountNumber = String(form.get('accountNumber') ?? '').replace(/\s+/g, '');
  let input;
  try {
    if (provider.resolveAccount && provider.registerRecipient) {
      const bankCode = String(form.get('bankCode') ?? '');
      const banks = await provider.listBanks(ctx);
      const bank = banks.find((b) => b.code === bankCode);
      if (!bank) return { error: t('earnings.errors.bank_required') };
      if (!/^\d{10}$/.test(accountNumber)) return { error: t('earnings.errors.invalid_account_number') };
      const { accountName } = await provider.resolveAccount(ctx, { bankCode, accountNumber }).catch(() => { throw new PayoutError('account_not_found'); });
      const { recipientRef } = await provider.registerRecipient(ctx, { name: accountName, bankCode, accountNumber });
      input = { bankCode, bankName: bank.name, branchCode: null, accountName, nameVerified: true, recipientRef };
    } else {
      input = { bankCode: null, bankName: String(form.get('bankName') ?? ''), branchCode: String(form.get('branchCode') ?? '') || null,
        accountName: String(form.get('accountName') ?? ''), nameVerified: false, recipientRef: null };
    }
    await saveBankAccount(defaultDb(), { userId: account.id, marketId: market.id, accountNumber, ...input });
  } catch (e) {
    if (e instanceof PayoutError) return { error: t.has(`earnings.errors.${e.code}`) ? t(`earnings.errors.${e.code}` as never) : t('common.error') };
    throw e;
  }
  await payRunnerIfAutomated(account.id, market.id); // anything already owed goes out now (NG)
  redirect(`/${locale}/${slug}/runner/earnings?saved=1`);
}
