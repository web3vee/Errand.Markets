import { expect, test } from '@playwright/test';
import { grantAdmin, MARKETS, newPage, nudgeInDb, rand, signIn } from './helpers';

/**
 * Price guidance (docs/architecture/29): ops sets a starting range for deliveries; a customer posting
 * one sees it, is warned (not stopped) at a low price, takes the suggestion with one tap; later, told
 * nobody has taken it, raises it with one tap. Ops can turn guidance off.
 */
test('price guidance: starting range, warning, one-tap price, nudge and raise — NG', async ({ browser }) => {
  const m = MARKETS.ng;
  const adminPhone = m.phone();
  const admin = await newPage(browser);
  await signIn(admin, 'ng', adminPhone, 'Ola Ops');
  grantAdmin(m.e164(adminPhone), 'NG', 'ops');
  await admin.goto('/en/admin/pricing?market=ng');
  await expect(admin.getByRole('heading', { name: 'Price guidance' })).toBeVisible();
  const row = admin.locator('[data-testid="guide-category"][data-key="delivery"]');
  await row.getByLabel(/Starting range from/).fill('2,000');
  await row.getByLabel(/^to/).fill('4,000');
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(admin.getByText('Saved.')).toBeVisible();
  await expect(admin.locator('[data-testid="guide-category"][data-key="delivery"]').getByTestId('guide-shown')).toContainText('₦2,000');

  const customer = await newPage(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');
  await customer.goto('/en/ng/errands/new');
  await expect(customer.getByTestId('price-guide')).toHaveCount(0); // no kind of errand chosen yet
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(`Collect a parcel ${rand(5)}`);
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank');
  const guide = customer.getByTestId('price-guide');
  await expect(guide).toContainText('Usually ₦2,000 – ₦4,000.');
  await expect(guide).toHaveAttribute('data-source', 'starting');

  // A low price: warned, not stopped. One tap takes the suggestion.
  await customer.getByLabel(/^Your price/).fill('1,000');
  await expect(customer.getByTestId('price-guide-low')).toContainText('often not taken in time');
  await customer.getByTestId('price-guide-use').click();
  await expect(customer.getByLabel(/^Your price/)).toHaveValue('3000');
  await expect(guide).toHaveAttribute('data-position', 'within');
  // Back to a low price, and post it anyway.
  await customer.getByLabel(/^Your price/).fill('1,500');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  await expect(customer.getByTestId('errand-guide')).toContainText('₦2,000 – ₦4,000');
  await expect(customer.getByTestId('price-nudge')).toHaveCount(0);

  // Nobody takes it; the sweep suggests ₦3,000. One tap raises it.
  const errandId = customer.url().match(/errands\/([0-9a-f-]{36})/)![1]!;
  nudgeInDb(errandId, 300000n);
  await customer.reload();
  await expect(customer.getByTestId('price-nudge')).toContainText('usually go for about ₦3,000');
  await customer.getByRole('button', { name: 'Raise to ₦3,000' }).click();
  await expect(customer.getByText('Price updated')).toBeVisible();
  await expect(customer.getByTestId('errand-price')).toHaveText('₦3,000.00');
  await expect(customer.getByTestId('price-nudge')).toHaveCount(0);

  // Ops turns guidance off: the form shows no range. Then back on, and the starting range removed.
  await admin.reload();
  await admin.getByRole('button', { name: 'Turn off' }).click();
  await expect(admin.getByTestId('guide-switch')).toHaveAttribute('data-enabled', '0');
  await customer.goto('/en/ng/errands/new?category=delivery');
  await expect(customer.getByLabel(/Deliveries/)).toBeChecked();
  await expect(customer.getByTestId('price-guide')).toHaveCount(0);
  await admin.getByRole('button', { name: 'Turn on' }).click();
  await expect(admin.getByTestId('guide-switch')).toHaveAttribute('data-enabled', '1');
  await admin.locator('[data-testid="guide-category"][data-key="delivery"]').getByRole('button', { name: 'Remove' }).click();
  await expect(admin.locator('[data-testid="guide-category"][data-key="delivery"]').getByTestId('guide-shown')).toHaveCount(0);
});
