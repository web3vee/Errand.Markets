import { expect, test } from '@playwright/test';
import { MARKETS, newPage, rand, signIn } from './helpers';

/** Saved places (docs/architecture/31). Limits, privacy and the database rules are in places.test.ts. */
const m = MARKETS.ng;

test('a customer saves a place while posting, reuses it, and manages their saved places — NG', async ({ browser }) => {
  const cora = await newPage(browser);
  await signIn(cora, 'ng', m.phone(), 'Cora Customer');

  // Post an errand and save its drop-off as "Home".
  await cora.goto('/en/ng/errands/new');
  await expect(cora.getByTestId('dropoff-saved')).toHaveCount(0); // nothing saved yet: no picker
  await cora.getByLabel(/Deliveries/).check();
  await cora.getByLabel('Short title').fill(`Parcel ${rand(5)}`);
  await cora.getByLabel('Details').fill('A small box.');
  await cora.locator('#dropoff-area').selectOption({ label: m.area });
  await cora.locator('#dropoff-landmark').fill('White house behind the mosque, black gate');
  await cora.locator('#dropoff-cname').fill('Cora');
  await cora.getByTestId('dropoff-save').check();
  await cora.locator('#dropoff-save-label').fill('Home');
  await cora.getByLabel(/^Your price/).fill('2,000');
  await cora.getByRole('button', { name: 'Post errand' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');

  // It's in Saved places, and "Use for an errand" starts the drop-off from it.
  await cora.goto('/en/ng/account');
  await cora.getByRole('link', { name: 'Saved places' }).click();
  const list = cora.getByTestId('saved-places');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Home');
  await expect(list).toContainText('White house behind the mosque, black gate');
  await expect(list).toContainText(m.area);
  await expect(cora.getByTestId('recent-places')).toHaveCount(0); // its only past stop is saved
  await list.getByRole('link', { name: 'Use for an errand' }).click();
  await expect(cora.getByTestId('dropoff-saved')).toHaveValue(/[0-9a-f-]{36}/);
  await expect(cora.locator('#dropoff-landmark')).toHaveValue('White house behind the mosque, black gate');
  await expect(cora.locator('#dropoff-cname')).toHaveValue('Cora');
  await expect(cora.getByTestId('dropoff-save')).toHaveCount(0); // unchanged: nothing to save

  // Add a second place from the account page, then pick it for a pickup.
  await cora.goto('/en/ng/account/places/new');
  await cora.getByLabel('Name', { exact: true }).fill('Office');
  await cora.locator('#place-area').selectOption({ label: m.area });
  await cora.locator('#place-landmark').fill('Plaza with the blue roof, 3rd floor');
  await cora.getByRole('button', { name: 'Save place' }).click();
  await expect(cora.getByText('Place saved.')).toBeVisible();
  await expect(cora.getByTestId('saved-places').getByRole('listitem')).toHaveCount(2);

  await cora.goto('/en/ng/errands/new');
  await cora.getByLabel('The Runner needs to go somewhere first').check();
  await cora.getByTestId('pickup-saved').selectOption({ label: 'Office' });
  await expect(cora.locator('#pickup-landmark')).toHaveValue('Plaza with the blue roof, 3rd floor');
  await expect(cora.locator('#pickup-area')).toHaveValue(/[0-9a-f-]{36}/);
  // Changing a picked place offers to update it.
  await cora.locator('#pickup-landmark').fill('Plaza with the blue roof, 4th floor');
  await expect(cora.getByTestId('pickup-save')).toBeVisible();
  await expect(cora.getByText('Update “Office” with these details')).toBeVisible();

  // Edit and remove.
  await cora.goto('/en/ng/account/places');
  await cora.getByRole('link', { name: 'Edit Home' }).click();
  await cora.locator('#place-landmark').fill('White house behind the mosque, green gate');
  await cora.getByRole('button', { name: 'Save place' }).click();
  await expect(cora.getByTestId('saved-places')).toContainText('green gate');
  await cora.getByRole('button', { name: 'Remove Office' }).click();
  await expect(cora.getByText('Place removed.', { exact: false })).toBeVisible();
  await expect(cora.getByTestId('saved-places').getByRole('listitem')).toHaveCount(1);
});
