import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

/** Profile photo, skills and profile strength (docs/architecture/30). Access rules are covered in profile.test.ts. */
const m = MARKETS.ng;

test('a Runner adds a photo and skills; their customer sees them — NG', async ({ browser }) => {
  const ritaPhone = m.phone();
  const rita = await newPage(browser);
  await signIn(rita, 'ng', ritaPhone, 'Rita Runner');
  await rita.getByRole('button', { name: 'Become a Runner' }).click();
  await expect(rita.getByTestId('completeness')).toContainText('0 of 5 done');
  await expect(rita.getByTestId('avatar-initials').first()).toHaveText('RR');

  const png = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#c98d5a' } }).png().toBuffer();
  await rita.getByTestId('photo-input').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png });
  await expect(rita.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await expect(rita.getByTestId('completeness')).toContainText('1 of 5 done');

  await rita.getByLabel(m.area).check();
  await rita.getByLabel('Motorbike').check();
  await rita.getByLabel('Shopping').check();
  await rita.locator('#bio').fill('Lived in Wuse for ten years, quick and careful.');
  await rita.getByRole('button', { name: 'Save and continue' }).click();
  await expect(rita).toHaveURL(/runner\/verify/);
  approveRunnerInDb(m.e164(ritaPhone));
  await rita.goto('/en/ng/runner/profile');
  await expect(rita.getByTestId('completeness')).toContainText('4 of 5 done');
  await rita.goto('/en/ng/account');
  await expect(rita.getByTestId('account-strength')).toContainText('4 of 5 done');

  // A customer whose errand she takes sees her photo and skills.
  const cora = await newPage(browser);
  await signIn(cora, 'ng', m.phone(), 'Cora Customer');
  await cora.goto('/en/ng/errands/new');
  const title = `Collect parcel ${rand(5)}`;
  await cora.getByLabel(/Deliveries/).check();
  await cora.getByLabel('Short title').fill(title);
  await cora.getByLabel('Details').fill('At the front desk.');
  await cora.locator('#dropoff-area').selectOption({ label: m.area });
  await cora.locator('#dropoff-landmark').fill('Blue gate');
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
  await expect(cora.getByTestId('skills')).toHaveText('Shopping');
  const photo = cora.getByTestId('runner-profile').getByTestId('avatar-photo');
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(512);
});
