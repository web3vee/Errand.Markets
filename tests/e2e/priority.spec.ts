import { expect, test } from '@playwright/test';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

/** Priority errands (docs/architecture/26). Money flows are covered in priority.test.ts. */
const m = MARKETS.ng;

test('a customer posts an urgent errand; Runners see it at the top with the fee included — NG', async ({ browser }) => {
  const ritaPhone = m.phone();
  const rita = await newPage(browser);
  await signIn(rita, 'ng', ritaPhone, 'Rita Runner');
  await rita.getByRole('button', { name: 'Become a Runner' }).click();
  await rita.getByLabel(m.area).check();
  await rita.getByLabel('Motorbike').check();
  await rita.getByRole('button', { name: 'Save and continue' }).click();
  await expect(rita).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(ritaPhone));

  const cora = await newPage(browser);
  await signIn(cora, 'ng', m.phone(), 'Cora Customer');
  await cora.goto('/en/ng/errands/new');
  const title = `Urgent medicine ${rand(5)}`;
  await cora.getByLabel(/Deliveries/).check();
  await cora.getByLabel('Short title').fill(title);
  await cora.getByLabel('Details').fill('From the pharmacy, today please.');
  await cora.locator('#dropoff-area').selectOption({ label: m.area });
  await cora.locator('#dropoff-landmark').fill('Green gate by the bakery');
  await cora.getByLabel(/^Your price/).fill('2,500');
  await cora.getByLabel(/^Urgent: show it to Runners first/).check();
  // ₦2,500 + ₦500 urgent fee (20%) + ₦125 service fee (5% of the price).
  await expect(cora.getByTestId('post-summary')).toContainText('Urgent fee (20%)');
  await expect(cora.getByTestId('post-summary-total')).toHaveText('₦3,125.00');
  await cora.getByRole('button', { name: 'Post errand' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  await expect(cora.getByTestId('urgent-badge')).toHaveText('Urgent');
  await expect(cora.getByTestId('errand-summary-total')).toHaveText('₦3,125.00');

  await rita.goto('/en/ng/runner/errands?areas=all');
  const urgent = rita.getByTestId('urgent-errands');
  await expect(rita.getByRole('heading', { name: 'Urgent errands' })).toBeVisible();
  const row = urgent.getByRole('link', { name: new RegExp(title) });
  await expect(row).toContainText('₦3,000');
  await expect(row).toContainText('includes ₦500 urgent fee');
  await row.click();
  await expect(rita).toHaveURL(/runner\/errands\/[0-9a-f-]{36}/);
  await expect(rita.getByRole('heading', { level: 1 })).toHaveText(title);
  await expect(rita.getByTestId('urgent-badge')).toBeVisible();
  await expect(rita.getByTestId('runner-earns')).toHaveText('₦3,000.00');
});
