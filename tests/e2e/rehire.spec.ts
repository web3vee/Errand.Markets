import { expect, test, type Browser } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Rehire (docs/architecture/17) in the browser: after a finished errand the customer saves the Runner,
 * offers them the next errand first (other Runners can't see it), the Runner passes, it opens to all.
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
async function fillErrand(page: import('@playwright/test').Page, title: string) {
  await page.getByLabel(/Deliveries/).check();
  await page.getByLabel('Short title').fill(title);
  await page.getByLabel('Details').fill('Please be careful.');
  await page.locator('#dropoff-area').selectOption({ label: m.area });
  await page.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
  await page.getByLabel(/^Your price/).fill('2,500');
}

test('rehire: save the Runner, offer them the next errand first, they pass, it opens to all — NG', async ({ browser }) => {
  const rita = await runner(browser, 'Rita Runner');
  const customer = await newPage(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');

  // A first errand with Rita, done and confirmed.
  const first = `Deliver envelope ${rand(5)}`;
  await customer.goto('/en/ng/errands/new');
  await expect(customer.getByLabel('Offer it first to')).toHaveCount(0); // no saved Runners yet
  await fillErrand(customer, first);
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const firstUrl = customer.url().split('?')[0]!;
  await rita.goto('/en/ng/runner/errands');
  await rita.getByRole('link', { name: new RegExp(first) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  await customer.goto(firstUrl);
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await rita.goto(firstUrl);
  await rita.getByRole('button', { name: 'Start errand' }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await rita.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
  await expect(rita.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await rita.getByRole('button', { name: 'Mark as done' }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');
  await customer.goto(firstUrl);
  await expect(customer.getByTestId('rehire-save')).toHaveCount(0); // not until it's confirmed
  await customer.getByRole('button', { name: "Confirm it's done" }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'confirmed');

  // Save Rita, then post the next errand for her.
  await customer.getByRole('button', { name: 'Save Rita Runner' }).click();
  await expect(customer.getByText('Saved to your Runners.')).toBeVisible();
  await customer.getByRole('link', { name: 'Post an errand for Rita Runner' }).click();
  await expect(customer.getByLabel('Offer it first to')).toHaveValue(/[0-9a-f-]{36}/);
  const second = `Collect parcel ${rand(5)}`;
  await fillErrand(customer, second);
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  await expect(customer.getByTestId('rehire-held')).toContainText('Offered to Rita Runner first');

  // Another Runner in the same area can't see it yet; Rita sees it marked for her.
  const sam = await runner(browser, 'Sam Runner');
  await sam.goto('/en/ng/runner/errands');
  await expect(sam.getByRole('link', { name: new RegExp(second) })).toHaveCount(0);
  await rita.goto('/en/ng/runner/errands');
  const card = rita.getByRole('link', { name: new RegExp(second) });
  await expect(card.getByTestId('asked-for-you')).toBeVisible();
  await card.click();
  await expect(rita.getByTestId('offered-to-me')).toContainText('asked for you first');

  // She can't take it: it opens to everyone.
  await rita.getByRole('button', { name: 'I can’t take it' }).click();
  await expect(rita.getByText('Passed. Other Runners can take it now.')).toBeVisible();
  await sam.reload();
  await expect(sam.getByRole('link', { name: new RegExp(second) })).toBeVisible();
  await customer.reload();
  await expect(customer.getByTestId('rehire-held')).toHaveCount(0);

  // "Your Runners": listed with the errand done together; removing her empties the list.
  await customer.goto('/en/ng/account/runners');
  await expect(customer.getByTestId('saved-runners')).toContainText('Rita Runner');
  await expect(customer.getByTestId('saved-runners')).toContainText('1 errand together');
  await customer.getByRole('button', { name: 'Remove Rita Runner' }).click();
  await expect(customer.getByText('Removed from your Runners.')).toBeVisible();
  await expect(customer.getByTestId('saved-runners')).toHaveCount(0);
});
