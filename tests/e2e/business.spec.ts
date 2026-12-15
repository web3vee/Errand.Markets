import { expect, test } from '@playwright/test';
import { MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Business accounts (docs/architecture/18) in the browser: an admin starts a team, sets limits and
 * invites a colleague by number; the colleague joins and posts for the team within its limits; the
 * admin sees it on the team page and the monthly statement, and downloads the CSV.
 */
const m = MARKETS.ng;

test('business account: create, invite, join, post within limits, statement — NG', async ({ browser }) => {
  const ada = await newPage(browser);
  await signIn(ada, 'ng', m.phone(), 'Ada Admin');
  const patPhone = m.phone();
  const name = `Kola Foods ${rand(4)}`;

  await ada.goto('/en/ng/account');
  await ada.getByRole('link', { name: 'Business accounts' }).click();
  await ada.getByLabel('Business name').fill(name);
  await ada.getByRole('button', { name: 'Create' }).click();
  await expect(ada.getByRole('heading', { level: 1 })).toHaveText(name);
  await expect(ada.getByTestId('my-role')).toHaveText('Admin');

  await ada.getByLabel('Monthly budget (NGN)').fill('5,000');
  await ada.getByLabel('Most one errand can be worth (NGN)').fill('3,000');
  await ada.getByRole('button', { name: 'Save settings' }).click();
  await expect(ada.getByText('Settings saved.')).toBeVisible();
  await expect(ada.getByText('Each errand can be worth up to ₦3,000.00.')).toBeVisible();

  await ada.getByLabel('Invite by mobile number').fill(patPhone);
  await ada.getByLabel('Role', { exact: true }).selectOption('poster');
  await ada.getByRole('button', { name: 'Invite' }).click();
  await expect(ada.getByText(/^Invitation sent/)).toBeVisible();
  await expect(ada.getByTestId('pending-invites')).toContainText('Poster');

  // Pat signs up with that number and finds the invitation waiting.
  const pat = await newPage(browser);
  await signIn(pat, 'ng', patPhone, 'Pat Poster');
  await pat.goto('/en/ng/account/business');
  await expect(pat.getByTestId('business-invites')).toContainText(`${name}`);
  await expect(pat.getByTestId('business-invites')).toContainText('Ada Admin invited you as Poster');
  await pat.getByRole('button', { name: 'Join' }).click();
  await expect(pat.getByText("You've joined the team.")).toBeVisible();
  await expect(pat.getByTestId('team-members')).toContainText('Ada Admin');

  // Posting for the team: the form shows the limits and the server enforces them.
  await pat.getByRole('link', { name: 'Post an errand for the team' }).click();
  await expect(pat.getByLabel('Post for')).toHaveValue(/[0-9a-f-]{36}/);
  await expect(pat.getByText("Up to ₦3,000.00 per errand. ₦5,000.00 left in this month's budget.", { exact: false })).toBeVisible();
  const title = `Restock printer paper ${rand(5)}`;
  await pat.getByLabel(/Deliveries/).check();
  await pat.getByLabel('Short title').fill(title);
  await pat.getByLabel('Details').fill('Two boxes from the usual shop.');
  await pat.locator('#dropoff-area').selectOption({ label: m.area });
  await pat.locator('#dropoff-landmark').fill('Kola Foods office, reception, 3rd floor');
  await pat.getByLabel(/^Your price/).fill('4,000');
  await expect(pat.getByRole('status').filter({ hasText: 'worth more than the team allows' })).toBeVisible();
  await pat.getByRole('button', { name: 'Post errand' }).click();
  // The server says the same (the hint under the field, and the form's error at the top).
  await expect(pat.getByText(/worth more than the team allows per errand/)).toHaveCount(2);
  await expect(pat).toHaveURL(/errands\/new/);
  await pat.getByLabel(/^Your price/).fill('2,500');
  await pat.getByRole('button', { name: 'Post errand' }).click();
  await expect(pat.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  await expect(pat.getByTestId('team-errand')).toHaveText(new RegExp(`Posted for ${name}`));
  const errandUrl = pat.url().split('?')[0]!;

  // Ada sees it on the team page and can open it, and on the statement.
  await ada.reload();
  await expect(ada.getByTestId('month-spent')).toHaveText('₦2,500.00');
  await expect(ada.getByTestId('team-errands')).toContainText(title);
  await expect(ada.getByTestId('team-errands')).toContainText('Posted by Pat Poster');
  await ada.goto(errandUrl);
  await expect(ada.getByTestId('team-errand')).toContainText(`Posted for ${name} by Pat Poster`);
  // As the team's admin she could cancel it for Pat (she doesn't yet).
  await expect(ada.getByTestId('team-admin-panel')).toContainText('Pat Poster posted this for the team.');

  await ada.getByRole('link', { name: 'View team' }).click();
  await ada.getByRole('link', { name: 'Monthly statement' }).click();
  await expect(ada.getByTestId('statement-rows')).toContainText(title);
  await expect(ada.getByTestId('statement-net')).toHaveText('₦0.00'); // posted, not paid yet
  const csvHref = await ada.getByRole('link', { name: 'Download CSV' }).getAttribute('href');
  const res = await ada.request.get(csvHref!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toContain('text/csv');
  const csv = await res.text();
  expect(csv).toContain('Date,Errand ID,Errand,Posted by,Status,Currency,Value,Paid,Refunded');
  expect(csv).toContain(`${title},Pat Poster,Open,NGN,2500.00,0.00,0.00`);

  // Ada cancels Pat's errand as the team's admin.
  await ada.goto(errandUrl);
  await ada.getByTestId('team-admin-panel').getByText('Cancel errand').click();
  await ada.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(ada.getByTestId('errand-status')).toHaveAttribute('data-status', 'cancelled');
  await expect(ada.getByTestId('team-admin-panel')).toHaveCount(0);

  // Someone outside the team gets nothing.
  const eve = await newPage(browser);
  await signIn(eve, 'ng', m.phone(), 'Eve Outsider');
  expect((await eve.request.get(csvHref!)).status()).toBe(404);
  const resp = await eve.goto(ada.url().replace(/\/statement.*$/, ''));
  expect(resp?.status()).toBe(404);
});
