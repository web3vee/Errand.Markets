import { expect, test, type Browser } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Tips (docs/architecture/20) in the browser: after confirming, the customer picks a suggested tip and
 * pays it through checkout; the Runner sees it on the errand and on their Earnings page.
 */
const png = () => sharp({ create: { width: 640, height: 480, channels: 3, background: '#4a7' } }).png().toBuffer();
const m = MARKETS.ng;

async function runner(browser: Browser, name: string) {
  const phone = m.phone();
  const page = await newPage(browser);
  await signIn(page, 'ng', phone, name);
  await page.getByRole('button', { name: 'Become a Runner' }).click();
  await page.getByLabel(m.area).check();
  await page.getByLabel('Motorbike').check();
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(phone));
  return page;
}

test('tips: the customer tips after confirming, the Runner sees it in their earnings — NG', async ({ browser }) => {
  const rita = await runner(browser, 'Rita Runner');
  const customer = await newPage(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');

  const title = `Deliver envelope ${rand(5)}`;
  await customer.goto('/en/ng/errands/new');
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('Please be careful.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
  await customer.getByLabel(/^Your price/).fill('2,500');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const url = customer.url().split('?')[0]!;
  await rita.goto('/en/ng/runner/errands');
  await rita.getByRole('link', { name: new RegExp(title) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  await customer.goto(url);
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await rita.goto(url);
  await rita.getByRole('button', { name: 'Start errand' }).click();
  await rita.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
  await expect(rita.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await rita.getByRole('button', { name: 'Mark as done' }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');

  await customer.goto(url);
  await expect(customer.getByTestId('tip')).toHaveCount(0); // not until it's confirmed
  await customer.getByRole('button', { name: "Confirm it's done" }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'confirmed');

  // Suggested tips are 10/15/20% of ₦2,500; too much is refused.
  const tip = customer.getByTestId('tip');
  await expect(tip).toContainText('Add a tip for Rita Runner?');
  await expect(tip.getByLabel('₦250.00')).toBeChecked();
  await tip.getByLabel('Other amount', { exact: true }).check();
  await tip.getByLabel(/^Other amount \(up to/).fill('3,000');
  await tip.getByRole('button', { name: 'Pay tip' }).click();
  await expect(customer.getByText("That's more than the tip limit for this errand.")).toBeVisible();
  await customer.getByTestId('tip').getByLabel('₦375.00').check();
  await customer.getByTestId('tip').getByLabel('A note for Rita Runner (optional)').fill('You were quick, thank you');
  await customer.getByTestId('tip').getByRole('button', { name: 'Pay tip' }).click();
  await customer.getByRole('button', { name: 'Pay ₦375.00' }).click(); // sandbox checkout: the tip only, no fee
  await expect(customer.getByText('Thank you! Your tip is on its way to your Runner.')).toBeVisible();
  await expect(customer.getByTestId('tip-paid')).toContainText('You tipped Rita Runner ₦375.00');

  await rita.goto(url);
  await expect(rita.getByTestId('tip-paid')).toContainText('The customer tipped you ₦375.00');
  await expect(rita.getByTestId('tip-note')).toHaveText('“You were quick, thank you”');
  await rita.goto('/en/ng/runner/earnings');
  await expect(rita.getByTestId('tips-total')).toHaveText('₦375.00 from 1 errand');
  await expect(rita.getByTestId('tips')).toContainText('You were quick, thank you');
  await expect(rita.getByTestId('earnings-available')).toHaveText('₦2,875.00'); // ₦2,500 earned + the whole tip
});
