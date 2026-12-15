import { expect, test } from '@playwright/test';
import { grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Marketplace health (docs/architecture/16): an ops admin sees today's errand in the posted count,
 * the hero fill rate, the per-area table, the chart (hover + table view) and can switch the period.
 * Someone who is not an admin gets a 404.
 */
test('health dashboard: ops sees the market’s numbers; others get a 404 — NG', async ({ browser }) => {
  const m = MARKETS.ng;
  const customer = await newPage(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');
  await customer.goto('/en/ng/errands/new');
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(`Collect a parcel ${rand(5)}`);
  await customer.getByLabel('Details').fill('Small box at the front desk.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank');
  await customer.getByLabel(/^Your price/).fill('2,500');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');

  // Not an admin: the page does not exist.
  const res = await customer.goto('/en/admin/health');
  expect(res?.status()).toBe(404);

  const adminPhone = m.phone();
  const admin = await newPage(browser);
  await signIn(admin, 'ng', adminPhone, 'Ola Ops');
  grantAdmin(m.e164(adminPhone), 'NG', 'ops');
  await admin.goto('/en/admin/health');
  await expect(admin.getByRole('heading', { name: 'Marketplace health' })).toBeVisible();
  await expect(admin.getByTestId('health-hero')).toContainText('Fill rate');
  const posted = Number((await admin.getByTestId('tile-posted').locator('dd').first().innerText()).replace(/\D/g, ''));
  expect(posted).toBeGreaterThanOrEqual(1);
  await expect(admin.getByTestId('health-areas').getByRole('row', { name: new RegExp(m.area) })).toBeVisible();
  await expect(admin.getByTestId('tile-paid-in')).toContainText('₦');
  await expect(admin.getByTestId('tile-rehired')).toContainText('Rehired');
  await expect(admin.getByTestId('tile-tips')).toContainText(/₦[\d,.]+ in total/);

  // The chart: a tap (or hover) shows the day's numbers; the table view lists every day of the period.
  const chart = admin.getByRole('img', { name: 'Errands posted and filled, by day' });
  const box = (await chart.boundingBox())!;
  await chart.click({ position: { x: box.width * 0.85, y: box.height / 2 } }); // a tap on a phone
  await expect(admin.getByRole('status')).toContainText('Posted');
  await admin.getByText('Show as a table').click();
  await expect(admin.locator('figure table tbody tr')).toHaveCount(30);

  // Another period.
  await admin.getByLabel('Period').selectOption({ label: 'Last 7 days' });
  await admin.getByRole('button', { name: 'Apply' }).click();
  await expect(admin).toHaveURL(/days=7/);
  await admin.getByText('Show as a table').click();
  await expect(admin.locator('figure table tbody tr')).toHaveCount(7);
});
