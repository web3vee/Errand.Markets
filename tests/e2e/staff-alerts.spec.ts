import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { grantAdmin, MARKETS, newPage, signIn } from './helpers';

/**
 * Staff alerts (docs/architecture/32): finance sees an open alert, takes it, snoozes it, chooses how
 * they hear about alerts and changes a threshold. How the sweep opens and clears alerts is covered in
 * staff-alerts.test.ts; here the alert is put in the LOCAL database directly.
 */
const DB = process.env.E2E_DATABASE_URL ?? 'postgres://errand:errand@localhost:5432/errand_dev';
const m = MARKETS.ng;

function openReconAlertInDb() {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  execFileSync('psql', [DB, '-qc', `
    update staff_alerts set status = 'resolved', resolved_at = now() where kind = 'recon_issues' and status = 'open';
    insert into staff_alerts (id, market_id, kind, count, oldest_at, opened_at, last_notified_at)
      select gen_random_uuid(), id, 'recon_issues', 2, now() - interval '3 hours', now(), now() from markets where code = 'NG';`]);
}

test('staff alerts: finance takes an open alert, snoozes it, and sets how they hear — NG', async ({ browser }) => {
  // Not staff: no page.
  const customer = await newPage(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');
  expect((await customer.goto('/en/admin/alerts'))?.status()).toBe(404);

  const phone = m.phone();
  const fin = await newPage(browser);
  await signIn(fin, 'ng', phone, 'Femi Finance');
  grantAdmin(m.e164(phone), 'NG', 'finance');
  openReconAlertInDb();

  await fin.goto('/en/admin/alerts');
  await expect(fin.getByRole('heading', { level: 1, name: 'Staff alerts' })).toBeVisible();
  await expect(fin.getByTestId('open-alerts').first()).toHaveText(/\d+/); // the count in the header
  const alert = fin.getByTestId('open-alerts-list').getByTestId('alert-recon_issues');
  await expect(alert).toContainText('Payments that don’t match the books');
  await expect(alert).toContainText('NG');
  await expect(alert).toContainText('Urgent');
  await expect(alert).toContainText('2 to deal with');
  await expect(alert).toContainText('oldest 3 hours ago');
  await expect(alert.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/en/admin/payouts');
  // Ops-only kinds aren't shown to finance.
  await expect(fin.getByTestId('settings-unfilled_errands')).toHaveCount(0);

  await alert.getByRole('button', { name: 'I’m on it' }).click();
  await expect(fin.getByText('Marked as yours. No more reminders for this alert.')).toBeVisible();
  await expect(fin.getByTestId('open-alerts-list').getByTestId('alert-recon_issues')).toContainText('Femi Finance is on it');
  await fin.getByTestId('open-alerts-list').getByTestId('alert-recon_issues').getByRole('button', { name: 'Snooze' }).click();
  await expect(fin.getByText('Snoozed. No reminders until then.')).toBeVisible();
  await expect(fin.getByTestId('open-alerts-list').getByTestId('alert-recon_issues')).toContainText('Snoozed until');

  // How they hear: no texts for failed payouts.
  const subs = fin.getByTestId('alert-subscriptions');
  const sms = subs.getByRole('checkbox', { name: 'Text message for Failed payouts' });
  await expect(sms).toBeChecked(); // urgent kinds text by default
  await sms.uncheck();
  await subs.getByRole('button', { name: 'Save how I hear' }).click();
  await expect(fin.getByText('Saved how you hear about alerts.')).toBeVisible();
  await expect(fin.getByTestId('alert-subscriptions').getByRole('checkbox', { name: 'Text message for Failed payouts' })).not.toBeChecked();

  // A threshold: refunds count as stuck after 2 hours in NG.
  const refunds = fin.getByTestId('settings-refunds_stuck');
  await refunds.getByLabel('Waiting at least (minutes)').fill('120');
  await refunds.getByRole('button', { name: 'Save Refunds stuck' }).click();
  await expect(fin.getByText('Thresholds saved.', { exact: false })).toBeVisible();
  await expect(fin.getByTestId('settings-refunds_stuck').getByLabel('Waiting at least (minutes)')).toHaveValue('120');
  // Put it back for other runs.
  await fin.getByTestId('settings-refunds_stuck').getByLabel('Waiting at least (minutes)').fill('1440');
  await fin.getByTestId('settings-refunds_stuck').getByRole('button', { name: 'Save Refunds stuck' }).click();
  await expect(fin.getByText('Thresholds saved.', { exact: false })).toBeVisible();
});
