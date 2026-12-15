import { expect, test } from '@playwright/test';
import { grantAdmin, MARKETS, newPage, signIn } from './helpers';

test('setup check: platform admins see every check; a market admin sees only their market', async ({ browser }) => {
  const phone = MARKETS.ng.phone();
  const admin = await newPage(browser);
  await signIn(admin, 'ng', phone, 'Config Cleo');
  grantAdmin(MARKETS.ng.e164(phone), 'ALL', 'config');
  await admin.goto('/en/ng/errands');
  await expect(admin.getByRole('link', { name: 'Setup check', includeHidden: true }).first()).toHaveAttribute('href', '/en/admin/setup');
  await admin.goto('/en/admin/setup');
  await expect(admin.getByRole('heading', { level: 1, name: 'Setup check' })).toBeVisible();
  await expect(admin.getByTestId('not-run')).toBeVisible();

  await admin.getByRole('button', { name: 'Run the check' }).click();
  const report = admin.getByTestId('report');
  await expect(report).toBeVisible();
  // The test deploy runs both markets in sandbox mode: no provider is called, and it says how to check them.
  await expect(admin.getByTestId('group-storage').getByTestId('check-result').filter({ hasText: 'written, read back and deleted' })).toHaveAttribute('data-status', 'ok');
  await expect(admin.getByTestId('group-NG-mode')).toContainText('Set PROVIDER_MODE_NG to live');
  await expect(admin.getByTestId('group-VC-mode')).toContainText('Set PROVIDER_MODE_VC to live');
  await expect(admin.getByRole('button', { name: 'Run again' })).toBeVisible();

  // A config admin for one market: their market only, no platform-wide settings.
  const p2 = MARKETS.vc.phone();
  const local = await newPage(browser);
  await signIn(local, 'vc', p2, 'Config Vic');
  grantAdmin(MARKETS.vc.e164(p2), 'VC', 'config');
  await local.goto('/en/admin/setup?run=1');
  await expect(local.getByTestId('market-VC')).toBeVisible();
  await expect(local.getByTestId('market-NG')).toHaveCount(0);
  await expect(local.getByTestId('group-storage')).toHaveCount(0);
  await expect(local.getByText('Platform-wide settings are shown to admins for all markets.')).toBeVisible();
});

test('setup check is not there for anyone without the config permission', async ({ browser }) => {
  const phone = MARKETS.vc.phone();
  const ops = await newPage(browser);
  await signIn(ops, 'vc', phone, 'Ops Otto');
  grantAdmin(MARKETS.vc.e164(phone), 'VC', 'ops');
  const res = await ops.goto('/en/admin/setup');
  expect(res?.status()).toBe(404);
});
