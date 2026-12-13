import { expect, test } from '@playwright/test';
import { MARKETS, signIn } from './helpers';

// The homepage is prerendered, so the header learns about the session in the browser.
test('homepage header: "Sign in" when signed out, account links when signed in — NG', async ({ page }) => {
  await page.goto('/en/ng');
  const menu = page.getByRole('banner').locator('details').last();
  await menu.locator('summary').click();
  await expect(menu.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Account' })).toHaveCount(0);

  await signIn(page, 'ng', MARKETS.ng.phone(), 'Hana Home');
  await page.goto('/en/ng');
  await page.getByRole('banner').locator('details').last().locator('summary').click();
  const open = page.getByRole('banner').locator('details').last();
  await expect(open.getByRole('link', { name: 'Account' })).toBeVisible();
  await expect(open.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
  await open.getByRole('link', { name: 'My errands' }).click();
  await expect(page).toHaveURL(/\/en\/ng\/errands$/);

  // The legal pages share the header.
  await page.goto('/en/ng/terms');
  await page.getByRole('banner').locator('details').last().locator('summary').click();
  await expect(page.getByRole('banner').locator('details').last().getByRole('link', { name: 'Account' })).toBeVisible();
});
