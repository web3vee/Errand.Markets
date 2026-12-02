import { expect, test } from '@playwright/test';
import { approveRunnerInDb, grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

test('report from a chat → auto-flag → admin reviews, suspends, reinstates and resolves — VC', async ({ browser }) => {
  const market = 'vc' as const;
  const m = MARKETS[market];
  const title = `Pick up keys ${rand(5)}`;
  const rex = `Rex ${rand(5)}`; // unique per run: the list is shared across runs

  const runnerPhone = m.phone();
  const runner = await newPage(browser);
  await signIn(runner, market, runnerPhone, rex);
  await runner.getByRole('button', { name: 'Become a Runner' }).click();
  await runner.getByLabel(m.area).check();
  await runner.getByLabel('Motorbike').check();
  await runner.getByRole('button', { name: 'Save and continue' }).click();
  approveRunnerInDb(m.e164(runnerPhone));

  const customer = await newPage(browser);
  await signIn(customer, market, m.phone(), 'Cleo Customer');
  await customer.goto(`/en/${market}/errands/new`);
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('A set of keys.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Green door');
  await customer.getByLabel(/^Your price/).fill('25');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');

  await runner.goto(`/en/${market}/runner/errands`);
  await runner.getByRole('link', { name: new RegExp(title) }).click();
  await runner.getByRole('button', { name: 'Ask a question' }).click();
  await runner.getByLabel('Write a message').fill('Pay me cash directly, cheaper for you');
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByTestId('messages')).toContainText('Pay me cash directly');
  // Three blocked attempts to share a number → the system files a report
  for (const n of ['784 430 1111', '784 430 2222', '784 430 3333']) {
    await runner.getByLabel('Write a message').fill(`call ${n}`);
    await runner.getByRole('button', { name: 'Send' }).click();
    await expect(runner.getByRole('alert').filter({ hasText: "contact details can't be shared" })).toBeVisible();
  }
  const threadUrl = runner.url();

  // The customer reports the Runner from the chat
  await customer.goto(threadUrl);
  await customer.getByText('Report / Block').click();
  await customer.getByLabel('Reason').selectOption({ label: 'Scam or fraud' });
  await customer.getByLabel('What happened? (optional)').fill('He wants me to pay him outside the app.');
  await customer.getByRole('button', { name: 'Send report' }).click();
  await expect(customer.getByText('our team will look into it')).toBeVisible();

  // A VC support admin reviews
  const adminPhone = m.phone();
  const admin = await newPage(browser);
  await signIn(admin, market, adminPhone, 'Ava Admin');
  grantAdmin(m.e164(adminPhone), 'VC', 'support');
  await admin.goto('/en/admin/reports');
  const list = admin.getByTestId('reports');
  await expect(list.getByRole('link', { name: new RegExp(`${rex} · Scam or fraud`) })).toContainText('2 open reports on this person');
  await expect(list.getByRole('link', { name: new RegExp(`${rex} · Sharing contact details before payment`) })).toContainText('Flagged automatically');
  await list.getByRole('link', { name: new RegExp(`${rex} · Scam or fraud`) }).click();
  await expect(admin.getByTestId('report-details')).toHaveText('He wants me to pay him outside the app.');
  await expect(admin.getByTestId('subject')).toContainText(rex);
  await expect(admin.getByTestId('transcript')).toContainText('Pay me cash directly');
  await expect(admin.getByTestId('transcript')).not.toContainText('784 430'); // blocked messages were never sent
  await expect(admin.getByTestId('history')).toContainText('Sharing contact details before payment');

  // Suspend → the Runner is locked out; reinstate → back in
  await admin.getByLabel('Reason (kept in the audit log)').fill('Repeated off-platform payment requests');
  await admin.getByRole('button', { name: 'Suspend account' }).click();
  await expect(admin.getByText('Account suspended.')).toBeVisible();
  await expect(admin.getByTestId('subject')).toContainText('Suspended');
  await runner.goto(`/en/${market}/runner/errands`);
  await expect(runner).toHaveURL(/account\/suspended/);
  await admin.getByLabel('Reason (kept in the audit log)').fill('Spoke to him; final warning');
  await admin.getByRole('button', { name: 'Reinstate account' }).click();
  await expect(admin.getByText('Account reinstated.')).toBeVisible();
  await expect(admin.getByTestId('account-history')).toContainText('Suspended');
  await runner.goto(`/en/${market}/runner/errands`);
  await expect(runner).not.toHaveURL(/account\/suspended/);

  // Resolve with a note
  await admin.getByLabel('Note').fill('Warned and reinstated after a call.');
  await admin.getByRole('button', { name: 'Action taken', exact: true }).click();
  await expect(admin.getByText('Report closed: action taken.')).toBeVisible();
  await expect(admin.getByTestId('resolution')).toContainText('Warned and reinstated after a call.');

  // Not visible to people without the support permission
  await customer.goto('/en/admin/reports');
  await expect(customer.getByRole('heading', { name: 'Reports' })).toHaveCount(0);
});
