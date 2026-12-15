import { expect, test } from '@playwright/test';
import { approveRunnerInDb, grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Promo codes and invites (docs/architecture/23) in the browser: finance opens invites and makes a code;
 * a new customer follows an invite link, claims it, and sees the code taken off the price at checkout.
 * Rewards on confirmation, credit and refunds are covered in growth.test.ts; receipts in receipts.test.ts.
 */
const m = MARKETS.ng;

test('invites and promo codes — NG', async ({ browser }) => {
  const finPhone = m.phone();
  const fin = await newPage(browser);
  await signIn(fin, 'ng', finPhone, 'Fola Finance');
  grantAdmin(m.e164(finPhone), 'NG', 'finance');
  await fin.goto('/en/admin/promos');
  await expect(fin.getByRole('heading', { name: 'Promo codes and invites' })).toBeVisible();
  const prog = fin.getByTestId('referral-program').filter({ hasText: 'Nigeria' });
  await prog.getByLabel('Invites open in this market').check();
  await prog.getByLabel('Credit for both people (NGN)').fill('500');
  await prog.getByRole('button', { name: 'Save invite rewards' }).click();
  await expect(fin.getByText('Saved.')).toBeVisible();
  const code = `E2E${rand(6).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`;
  const form = fin.getByTestId('new-promo');
  await form.getByLabel('Code (letters and digits)').fill(code.toLowerCase());
  await form.getByLabel('Amount (fixed)').fill('300');
  await form.getByRole('button', { name: 'Create code' }).click();
  await expect(fin.getByText('Promo code created.')).toBeVisible();
  await expect(fin.getByTestId('promo-code').filter({ hasText: code })).toContainText('₦300.00');

  // Ada shares her link.
  const ada = await newPage(browser);
  await signIn(ada, 'ng', m.phone(), 'Ada Okafor');
  await ada.goto('/en/ng/account');
  await ada.getByRole('link', { name: 'Invite friends' }).click();
  await expect(ada.getByText('you both get ₦500.00 credit', { exact: false })).toBeVisible();
  const link = await ada.getByTestId('my-link').inputValue();
  const path = link.slice(link.indexOf('/en/ng/invite/'));

  // Ben follows it, signs in and claims it.
  const ben = await newPage(browser);
  await ben.goto(path);
  await expect(ben.getByRole('heading', { level: 1 })).toHaveText('Ada invited you to Errand.markets');
  await ben.getByRole('link', { name: 'Get started' }).click();
  await signIn(ben, 'ng', m.phone(), 'Ben Bello', { skipGoto: true });
  await expect(ben).toHaveURL(/account\/invite\?code=/);
  await ben.getByRole('button', { name: 'Use this code' }).click();
  await expect(ben.getByText('Done. You’ll both get credit')).toBeVisible();
  await expect(ben.getByTestId('invited-by')).toContainText('Ada Okafor invited you');

  // Ben posts; a Runner accepts; Ben applies the promo code.
  const ritaPhone = m.phone();
  const rita = await newPage(browser);
  await signIn(rita, 'ng', ritaPhone, 'Rita Runner');
  await rita.getByRole('button', { name: 'Become a Runner' }).click();
  await rita.getByLabel(m.area).check();
  await rita.getByLabel('Motorbike').check();
  await rita.getByRole('button', { name: 'Save and continue' }).click();
  await expect(rita).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(ritaPhone));

  await ben.goto('/en/ng/errands/new');
  const title = `Parcel run ${rand(5)}`;
  await ben.getByLabel(/Deliveries/).check();
  await ben.getByLabel('Short title').fill(title);
  await ben.getByLabel('Details').fill('One small box.');
  await ben.locator('#dropoff-area').selectOption({ label: m.area });
  await ben.locator('#dropoff-landmark').fill('Blue gate opposite the pharmacy');
  await ben.getByLabel(/^Your price/).fill('2,500');
  await ben.getByRole('button', { name: 'Post errand' }).click();
  await expect(ben.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const url = ben.url().split('?')[0]!;
  await rita.goto('/en/ng/runner/errands');
  await rita.getByRole('link', { name: new RegExp(title) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');

  await ben.goto(url);
  await expect(ben.getByRole('button', { name: 'Pay ₦2,625.00' })).toBeVisible();
  await ben.getByLabel('Promo code').fill('nope99');
  await ben.getByRole('button', { name: 'Apply' }).click();
  await expect(ben.getByText('We don’t know that code.')).toBeVisible();
  await ben.getByLabel('Promo code').fill(code.toLowerCase());
  await ben.getByRole('button', { name: 'Apply' }).click();
  await expect(ben.getByText(`${code} takes ₦300.00 off.`)).toBeVisible();
  await expect(ben.getByTestId('pay-breakdown')).toContainText('₦2,625.00');
  await expect(ben.getByRole('button', { name: 'Pay ₦2,325.00' })).toBeVisible();

  // Pay the discounted amount (sandbox checkout); the receipt (25) shows the code.
  await ben.getByRole('button', { name: 'Pay ₦2,325.00' }).click();
  await expect(ben).toHaveURL(/\/pay\/sandbox\?i=/);
  await expect(ben.getByTestId('checkout-amount')).toHaveText('₦2,325.00');
  await ben.getByRole('button', { name: 'Pay ₦2,325.00' }).click();
  await expect(ben.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await ben.getByTestId('receipt-link').click();
  await expect(ben.getByRole('heading', { name: 'Receipt' })).toBeVisible();
  const paid = ben.getByTestId('receipt-payment');
  await expect(paid).toContainText('Errand price');
  await expect(paid).toContainText('₦2,500.00');
  await expect(paid).toContainText('Promo code');
  await expect(paid).toContainText('−₦300.00');
  await expect(ben.getByTestId('receipt-net')).toHaveText('₦2,325.00');
  await expect(ben.getByTestId('print')).toBeVisible();
});
