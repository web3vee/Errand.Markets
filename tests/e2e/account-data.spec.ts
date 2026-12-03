import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { MARKETS, signIn } from './helpers';

test.describe('your data: legal pages, download, delete', () => {
  for (const market of ['ng', 'vc'] as const) {
    test(`${market}: terms and privacy are linked from the homepage and sign-in`, async ({ page }) => {
      await page.goto(`/en/${market}`);
      await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible();
      await expect(page.getByRole('note')).toContainText('Draft for legal review');
      await page.getByRole('link', { name: 'How long we keep it' }).click();
      await expect(page).toHaveURL(/#keep$/);
      await page.goto(`/en/${market}/sign-in`);
      await page.getByRole('link', { name: 'Terms of Service' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Terms of Service' })).toBeVisible();
    });

    test(`${market}: download my data, then delete the account`, async ({ page }) => {
      const phone = MARKETS[market].phone();
      await signIn(page, market, phone, 'Dana Delete');
      await page.goto(`/en/${market}/account`);

      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download my data' }).click()]);
      expect(download.suggestedFilename()).toMatch(/^errand-markets-data-\d{4}-\d{2}-\d{2}\.json$/);
      const data = JSON.parse(readFileSync((await download.path())!, 'utf8'));
      expect(data.profile).toMatchObject({ name: 'Dana Delete', phone: MARKETS[market].e164(phone) });

      await page.getByRole('link', { name: 'Delete account' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Delete your account' })).toBeVisible();
      await page.getByRole('button', { name: 'Delete my account' }).click(); // box not ticked: the browser stops it
      await expect(page).toHaveURL(/account\/delete$/);
      await page.getByLabel('I understand that my account will be closed for good.').check();
      await page.getByRole('button', { name: 'Delete my account' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Your account is deleted' })).toBeVisible();

      // Signed out: the account page asks for sign-in again.
      await page.goto(`/en/${market}/account`);
      await expect(page).toHaveURL(/sign-in/);
    });
  }
});
