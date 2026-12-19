import { expect, test } from '@playwright/test';
import { MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Small follow-ups to scheduled errands (docs/architecture/19): "Post this again" and "Repeat every week"
 * from a finished errand fill in a new one; a schedule can be edited in place, places included.
 */
const m = MARKETS.ng;

test('post again, repeat weekly, then edit the schedule in place — NG', async ({ browser }) => {
  const cora = await newPage(browser);
  await signIn(cora, 'ng', m.phone(), 'Cora Customer');
  const title = `Bread run ${rand(5)}`;
  await cora.goto('/en/ng/errands/new');
  await cora.getByLabel(/Deliveries/).check();
  await cora.getByLabel('Short title').fill(title);
  await cora.getByLabel('Details').fill('From the usual bakery.');
  await cora.locator('#dropoff-area').selectOption({ label: m.area });
  await cora.locator('#dropoff-landmark').fill('Green gate by the pharmacy, Wuse 2');
  await cora.getByLabel(/^Your price/).fill('1,500');
  await cora.getByRole('button', { name: 'Post errand' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const first = cora.url().split('?')[0]!;
  await expect(cora.getByTestId('post-again')).toHaveCount(0); // not while it's open
  await cora.locator('summary', { hasText: 'Cancel errand' }).click();
  await cora.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'cancelled');

  // Post this again: the form comes filled in; posting makes a new errand.
  await cora.getByTestId('post-again').getByRole('link', { name: 'Post this again' }).click();
  await expect(cora.getByText(`Filled in from “${title}”.`, { exact: false })).toBeVisible();
  await expect(cora.getByLabel('Short title')).toHaveValue(title);
  await expect(cora.getByLabel('Details')).toHaveValue('From the usual bakery.');
  await expect(cora.getByLabel(/^Your price/)).toHaveValue('1500');
  await expect(cora.locator('#dropoff-landmark')).toHaveValue('Green gate by the pharmacy, Wuse 2');
  await cora.getByRole('button', { name: 'Post errand' }).click();
  await expect(cora.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  expect(cora.url().split('?')[0]).not.toBe(first);

  // Repeat every week, from the cancelled one.
  await cora.goto(first);
  await cora.getByTestId('post-again').getByRole('link', { name: 'Repeat every week' }).click();
  const goLive = cora.getByTestId('go-live');
  await expect(goLive.getByLabel('Every week')).toBeChecked();
  await goLive.getByLabel('Tue').check();
  await cora.getByLabel(/^At \(/).fill('08:00');
  await cora.getByRole('button', { name: 'Schedule errand' }).click();
  await expect(cora).toHaveURL(/errands\/scheduled\?ok=created/);
  const item = cora.getByTestId('schedule').filter({ hasText: title });
  await expect(item.getByTestId('schedule-rule')).toContainText('Every Tue at 8:00');

  // Edit it in place.
  await item.getByRole('link', { name: `Edit “${title}”` }).click();
  await expect(cora.getByRole('heading', { name: 'Edit scheduled errand' })).toBeVisible();
  await cora.getByLabel('Short title').fill(`${title} and milk`);
  await cora.getByLabel(/^Your price/).fill('2,000');
  await cora.getByLabel('Fri').check();
  await cora.getByLabel(/^At \(/).fill('18:30');
  await cora.getByRole('button', { name: 'Save changes' }).click();
  await expect(cora).toHaveURL(/errands\/scheduled\?ok=edited/);
  await expect(cora.getByText('Saved. The next one follows the new details.')).toBeVisible();
  const edited = cora.getByTestId('schedule').filter({ hasText: `${title} and milk` });
  await expect(edited.getByTestId('schedule-rule')).toContainText('Every Tue, Fri at 6:30 PM');
  await expect(edited.getByTestId('schedule-rule')).toContainText('₦2,000.00');
  await expect(edited.getByTestId('schedule-next')).toContainText(/^Next: (Tue|Fri), /);

  // Its places too: a new drop-off landmark and a stop first, kept when the edit form opens again.
  await edited.getByRole('link', { name: `Edit “${title} and milk”` }).click();
  await expect(cora.locator('#dropoff-landmark')).toHaveValue('Green gate by the pharmacy, Wuse 2');
  await cora.locator('#dropoff-landmark').fill('Blue door, flat 4, Wuse 2');
  await cora.getByLabel('The Runner needs to go somewhere first').check();
  await cora.locator('#pickup-area').selectOption({ label: m.area });
  await cora.locator('#pickup-landmark').fill('The usual bakery by the roundabout');
  await cora.getByRole('button', { name: 'Save changes' }).click();
  await expect(cora).toHaveURL(/errands\/scheduled\?ok=edited/);
  await cora.getByTestId('schedule').filter({ hasText: `${title} and milk` }).getByRole('link', { name: `Edit “${title} and milk”` }).click();
  await expect(cora.locator('#dropoff-landmark')).toHaveValue('Blue door, flat 4, Wuse 2');
  await expect(cora.locator('#pickup-landmark')).toHaveValue('The usual bakery by the roundabout');
});
