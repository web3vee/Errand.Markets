import { expect, test } from '@playwright/test';
import { MARKETS, newPage, rand, signIn } from './helpers';

/** Notification settings (docs/architecture/21): switch categories off, set quiet hours, Runners choose a daily summary. */
const m = MARKETS.ng;

test('notification settings: switch off, quiet hours, daily summary — NG', async ({ browser }) => {
  const page = await newPage(browser);
  await signIn(page, 'ng', m.phone(), 'Cora Customer');
  await page.goto('/en/ng/notifications');
  await page.getByRole('link', { name: 'Notification settings' }).click();
  await expect(page.getByRole('heading', { name: 'Notification settings' })).toBeVisible();
  const form = page.getByTestId('notify-settings');
  await expect(form.getByTestId('cat-locked')).toContainText('Payments and disputes, Safety, Your account and verification');
  await expect(form.getByText('New errands near you')).toHaveCount(0); // not a Runner

  await form.getByTestId('cat-errands').getByLabel('Text message').uncheck();
  await form.getByTestId('cat-team').getByLabel('Push').uncheck();
  await form.getByLabel('Use quiet hours').check();
  await form.getByLabel(/^From/).fill('21:30');
  await form.getByLabel(/^Until/).fill('06:45');
  await form.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await page.reload();
  await expect(form.getByTestId('cat-errands').getByLabel('Text message')).not.toBeChecked();
  await expect(form.getByTestId('cat-errands').getByLabel('Push')).toBeChecked();
  await expect(form.getByTestId('cat-team').getByLabel('Push')).not.toBeChecked();
  await expect(form.getByLabel('Use quiet hours')).toBeChecked();
  await expect(form.getByLabel(/^From/)).toHaveValue('21:30');

  // Runners also choose how they hear about new errands.
  await page.goto('/en/ng/account');
  await page.getByRole('button', { name: 'Become a Runner' }).click();
  await page.getByLabel(m.area).check();
  await page.getByLabel('Motorbike').check();
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page).toHaveURL(/runner\/verify/);
  await page.goto('/en/ng/notifications/settings');
  await form.getByLabel('One summary a day').check();
  await form.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(form.getByLabel('One summary a day')).toBeChecked();
  await expect(form.getByTestId('cat-errands').getByLabel('Text message')).not.toBeChecked(); // kept
});

test('mute one errand, a daily summary for a category, and email — NG', async ({ browser }) => {
  const page = await newPage(browser);
  await signIn(page, 'ng', m.phone(), 'Cora Customer');
  // Post an errand, then mute it from its page.
  await page.goto('/en/ng/errands/new');
  await page.getByLabel(/Deliveries/).check();
  const title = `Parcel ${rand(5)}`;
  await page.getByLabel('Short title').fill(title);
  await page.getByLabel('Details').fill('A small box.');
  await page.locator('#dropoff-area').selectOption({ label: m.area });
  await page.locator('#dropoff-landmark').fill('Black gate by the pharmacy');
  await page.locator('#dropoff-cname').fill('Cora');
  await page.getByLabel(/^Your price/).fill('2,000');
  await page.getByRole('button', { name: 'Post errand' }).click();
  await expect(page.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const mute = page.getByTestId('errand-mute');
  await mute.getByRole('button', { name: 'Mute this errand' }).click();
  await expect(mute).toContainText('Muted.');
  await expect(mute.getByRole('button', { name: 'Unmute' })).toBeVisible();

  // It's listed in the settings, where it can be unmuted.
  await page.goto('/en/ng/notifications/settings');
  const muted = page.getByTestId('muted-errands');
  await expect(muted.getByRole('link', { name: title })).toBeVisible();

  // A phone-only account: no email boxes, just how to get email. Messages can't wait for the summary.
  const form = page.getByTestId('notify-settings');
  await expect(page.getByTestId('email-settings')).toContainText('Sign in with Google');
  await expect(form.getByTestId('cat-errands').getByLabel('Email')).toHaveCount(0);
  await expect(form.getByTestId('cat-messages').getByLabel('Daily summary instead')).toHaveCount(0);
  await form.getByTestId('cat-scheduled').getByLabel('Daily summary instead').check();
  await form.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(form.getByTestId('cat-scheduled').getByLabel('Daily summary instead')).toBeChecked();
  await expect(form.getByTestId('cat-errands').getByLabel('Daily summary instead')).not.toBeChecked();

  await muted.getByRole('button', { name: 'Unmute' }).click();
  await expect(page.getByTestId('muted-errands')).toContainText('No muted errands');
});
