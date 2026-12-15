import { expect, test, type Browser, type Page } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Tips (docs/architecture/20) in the browser: after confirming, the customer tips their Runner through
 * the sandbox checkout; the Runner sees the tip and its note on the errand and on their earnings page.
 */
const png = () => sharp({ create: { width: 640, height: 480, channels: 3, background: '#4a7' } }).png().toBuffer();

async function runner(browser: Browser, market: 'ng' | 'vc') {
  const m = MARKETS[market];
  const phone = m.phone();
  const page = await newPage(browser);
  await signIn(page, market, phone, 'Rita Runner');
  await page.getByRole('button', { name: 'Become a Runner' }).click();
  await page.getByLabel(m.area).check();
  await page.getByLabel('Motorbike').check();
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(phone));
  return page;
}

/** Post → accept → pay → start → proof → confirm. Returns both pages and the errand URL. */
async function confirmedErrand(browser: Browser, market: 'ng' | 'vc') {
  const m = MARKETS[market];
  const rita = await runner(browser, market);
  const customer = await newPage(browser);
  await signIn(customer, market, m.phone(), 'Cora Customer');
  const title = `Deliver envelope ${rand(5)}`;
  await customer.goto(`/en/${market}/errands/new`);
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('Please be careful.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
  await customer.getByLabel(/^Your price/).fill(market === 'ng' ? '2,500' : '25');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const url = customer.url().split('?')[0]!;

  await rita.goto(`/en/${market}/runner/errands`);
  await rita.getByRole('link', { name: new RegExp(title) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  const total = market === 'ng' ? '₦2,625.00' : 'EC$26.25';
  await customer.goto(url);
  await customer.getByRole('button', { name: `Pay ${total}` }).click();
  await customer.getByRole('button', { name: `Pay ${total}` }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await expect(customer.getByTestId('tip-form')).toHaveCount(0); // not before it's done and confirmed

  await rita.goto(url);
  await rita.getByRole('button', { name: 'Start errand' }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await rita.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
  await expect(rita.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await rita.getByRole('button', { name: 'Mark as done' }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');
  await customer.goto(url);
  await customer.getByRole('button', { name: "Confirm it's done" }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'confirmed');
  return { customer, rita, url };
}

/** Pay the tip on the sandbox checkout page and land back on the errand. */
async function payTip(customer: Page, amount: string) {
  await expect(customer).toHaveURL(/\/pay\/sandbox\?i=/);
  await expect(customer.getByTestId('checkout-amount')).toHaveText(amount);
  await customer.getByRole('button', { name: `Pay ${amount}` }).click();
  await expect(customer.getByText('Thank you! Your tip is on its way to your Runner.')).toBeVisible();
}

test('tips: the customer picks a preset and adds a note; the Runner sees it — NG', async ({ browser }) => {
  const { customer, rita, url } = await confirmedErrand(browser, 'ng');
  const form = customer.getByTestId('tip-form');
  await expect(form).toContainText('Thank Rita Runner with a tip');
  await expect(form).toContainText('Up to ₦50,000.00.');
  await form.getByLabel('₦1,000.00').check();
  await form.getByLabel('A note for Rita Runner (optional)').fill('You were quick, thank you');
  await form.getByRole('button', { name: 'Add tip' }).click();
  await payTip(customer, '₦1,000.00');
  await expect(customer.getByTestId('tip-given')).toHaveText('You tipped Rita Runner ₦1,000.00. Thank you!');
  await expect(customer.getByTestId('tip-form')).toHaveCount(0); // one tip per errand

  await rita.goto(url);
  await expect(rita.getByTestId('tip-received')).toHaveText('Cora Customer tipped you ₦1,000.00.');
  await expect(rita.getByText('“You were quick, thank you”')).toBeVisible();
  await rita.goto('/en/ng/runner/earnings');
  await expect(rita.getByTestId('tips-total')).toHaveText('₦1,000.00');
  await expect(rita.getByTestId('earnings-tips')).toContainText('You were quick, thank you');
  // No bank account yet, so the tip waits with the earnings.
  await expect(rita.getByTestId('earnings-available')).toHaveText('₦3,500.00');
});

test('tips: a typed amount, and one above the maximum is refused — VC', async ({ browser }) => {
  const { customer, rita, url } = await confirmedErrand(browser, 'vc');
  const form = customer.getByTestId('tip-form');
  await form.getByLabel(/Or another amount/).fill('600');
  await form.getByRole('button', { name: 'Add tip' }).click();
  await expect(customer.getByText('That’s more than a tip can be here. Choose a smaller amount.')).toBeVisible();

  await customer.getByTestId('tip-form').getByLabel(/Or another amount/).fill('7.50');
  await customer.getByTestId('tip-form').getByRole('button', { name: 'Add tip' }).click();
  await payTip(customer, 'EC$7.50');
  await expect(customer.getByTestId('tip-given')).toContainText('EC$7.50');

  await rita.goto(url);
  await expect(rita.getByTestId('tip-received')).toContainText('EC$7.50');
  await rita.goto('/en/vc/runner/earnings');
  await expect(rita.getByTestId('tips-total')).toHaveText('EC$7.50');
});
