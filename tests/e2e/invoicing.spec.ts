import { expect, test } from '@playwright/test';
import { approveRunnerInDb, grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Business invoicing (docs/architecture/22) in the browser: finance turns monthly invoicing on for a
 * team; its admin charges an accepted errand to the team instead of paying by card, and sees what the
 * team owes. Issuing invoices and marking them paid are covered in invoicing.test.ts (they need a new month).
 */
const m = MARKETS.ng;

test('invoice billing: finance turns it on, the team charges an errand to its account — NG', async ({ browser }) => {
  const ada = await newPage(browser);
  await signIn(ada, 'ng', m.phone(), 'Ada Admin');
  const name = `Kola Foods ${rand(5)}`;
  await ada.goto('/en/ng/account/business');
  await ada.getByLabel('Business name').fill(name);
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByRole('heading', { level: 1 })).toHaveText(name);
  await expect(ada.getByTestId('billing')).toContainText('Each errand is paid by card');
  const teamUrl = ada.url().split('?')[0]!;

  const finPhone = m.phone();
  const fin = await newPage(browser);
  await signIn(fin, 'ng', finPhone, 'Fola Finance');
  grantAdmin(m.e164(finPhone), 'NG', 'finance');
  await fin.goto('/en/admin/business');
  await expect(fin.getByRole('heading', { name: 'Business billing' })).toBeVisible();
  const row = fin.getByTestId('admin-business').filter({ hasText: name });
  await row.getByText('Change billing').click();
  await row.getByLabel('Billing').selectOption('invoice');
  await row.getByLabel('Credit limit (NGN)').fill('100,000');
  await row.getByLabel('Payment terms').selectOption('7');
  await row.getByRole('button', { name: 'Save billing' }).click();
  await expect(fin.getByText('Billing saved.')).toBeVisible();
  await expect(fin.getByTestId('admin-business').filter({ hasText: name })).toContainText('Invoiced monthly');
  await expect(fin.getByTestId('admin-business').filter({ hasText: name })).toContainText('Owes ₦0.00 · limit ₦100,000.00 · 7 days to pay');

  // Ada posts for the team; a Runner accepts.
  const ritaPhone = m.phone();
  const rita = await newPage(browser);
  await signIn(rita, 'ng', ritaPhone, 'Rita Runner');
  await rita.getByRole('button', { name: 'Become a Runner' }).click();
  await rita.getByLabel(m.area).check();
  await rita.getByLabel('Motorbike').check();
  await rita.getByRole('button', { name: 'Save and continue' }).click();
  await expect(rita).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(ritaPhone));

  await ada.goto(teamUrl);
  await expect(ada.getByTestId('billing')).toContainText('one invoice a month, due 7 days after');
  await ada.getByRole('link', { name: 'Post an errand for the team' }).click();
  const title = `Office supplies ${rand(5)}`;
  await ada.getByLabel(/Deliveries/).check();
  await ada.getByLabel('Short title').fill(title);
  await ada.getByLabel('Details').fill('Two boxes from the usual shop.');
  await ada.locator('#dropoff-area').selectOption({ label: m.area });
  await ada.locator('#dropoff-landmark').fill('Kola Foods office, reception, 3rd floor');
  await ada.getByLabel(/^Your price/).fill('2,500');
  await ada.getByRole('button', { name: 'Post errand' }).click();
  await expect(ada.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const url = ada.url().split('?')[0]!;
  await rita.goto('/en/ng/runner/errands');
  await rita.getByRole('link', { name: new RegExp(title) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');

  // Charged to the team instead of a card: funded at once, and on the team's account.
  await ada.goto(url);
  await expect(ada.getByRole('button', { name: 'Pay ₦2,625.00' })).toBeVisible();
  await ada.getByTestId('charge-business').click();
  await expect(ada.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await expect(ada.getByText(`Charged to ${name}’s account.`, { exact: false })).toBeVisible();
  await ada.goto(teamUrl);
  await expect(ada.getByTestId('owed')).toHaveText('₦2,625.00');
  await expect(ada.getByTestId('billing')).toContainText('No invoices yet');

  await rita.goto(url);
  await expect(rita.getByRole('button', { name: 'Start errand' })).toBeVisible();
});
