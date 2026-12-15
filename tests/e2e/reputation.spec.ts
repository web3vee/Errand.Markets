import { expect, test } from '@playwright/test';
import { approveRunnerInDb, grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

/** Runner profiles and the ops watchlist (docs/architecture/25). Ratings and badges are covered in reputation.test.ts. */
const m = MARKETS.ng;

test('a customer opens their Runner’s profile; ops opens the watchlist — NG', async ({ browser }) => {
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
  const title = `Pick up keys ${rand(5)}`;
  await cora.getByLabel(/Deliveries/).check();
  await cora.getByLabel('Short title').fill(title);
  await cora.getByLabel('Details').fill('Keys at the front desk.');
  await cora.locator('#dropoff-area').selectOption({ label: m.area });
  await cora.locator('#dropoff-landmark').fill('Green gate by the bakery');
  await cora.getByLabel(/^Your price/).fill('2,500');
  await cora.getByRole('button', { name: 'Post errand' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const url = cora.url().split('?')[0]!;
  await rita.goto('/en/ng/runner/errands');
  await rita.getByRole('link', { name: new RegExp(title) }).click();
  await rita.getByRole('button', { name: /^Accept for/ }).click();
  await expect(rita.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');

  await cora.goto(url);
  await cora.getByTestId('runner-profile-link').click();
  await expect(cora.getByRole('heading', { level: 1 })).toHaveText('Rita Runner');
  await expect(cora.getByTestId('badges')).toContainText('New Runner');
  await expect(cora.getByTestId('profile-completed')).toHaveText('0');
  await expect(cora.getByText('Motorbike')).toBeVisible();
  const profileUrl = cora.url();

  // Someone else can't see it.
  const sam = await newPage(browser);
  await signIn(sam, 'ng', m.phone(), 'Sam Stranger');
  const res = await sam.goto(profileUrl);
  expect(res?.status()).toBe(404);

  // Rita sees her own.
  await rita.goto('/en/ng/runner/profile');
  await rita.getByRole('link', { name: 'See your profile as customers see it' }).click();
  await expect(rita.getByText('This is how customers who’ve had an errand with you see your profile.')).toBeVisible();

  const opsPhone = m.phone();
  const ops = await newPage(browser);
  await signIn(ops, 'ng', opsPhone, 'Olu Ops');
  grantAdmin(m.e164(opsPhone), 'NG', 'ops');
  await ops.goto('/en/admin/watchlist');
  await expect(ops.getByRole('heading', { name: 'Runners to look at' })).toBeVisible();
});
