import { expect, test, type Browser } from '@playwright/test';
import { approveRunnerInDb, grantAdmin, MARKETS, rand, signIn } from './helpers';

const withMic = async (browser: Browser) => (await browser.newContext({ permissions: ['microphone'] })).newPage();

test('typing indicator, voice notes, and support chat with an admin — NG', async ({ browser }) => {
  const market = 'ng' as const;
  const m = MARKETS[market];
  const title = `Collect parcel ${rand(5)}`;

  // ── A Runner, a customer with an open errand, and a question thread
  const runnerPhone = m.phone();
  const runner = await withMic(browser);
  await signIn(runner, market, runnerPhone, 'Rita Runner');
  await runner.getByRole('button', { name: 'Become a Runner' }).click();
  await runner.getByLabel(m.area).check();
  await runner.getByLabel('Motorbike').check();
  await runner.getByRole('button', { name: 'Save and continue' }).click();
  approveRunnerInDb(m.e164(runnerPhone));

  const customer = await withMic(browser);
  await signIn(customer, market, m.phone(), 'Cora Customer');
  await customer.goto(`/en/${market}/errands/new`);
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('Small parcel.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate');
  await customer.getByLabel(/^Your price/).fill('2,500');
  // A number in the details is refused (Runners see details before they're hired)
  await customer.getByLabel('Details').fill('Small parcel. Call me on 0803 123 4567');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByRole('alert').filter({ hasText: 'Please take out a phone number' })).toBeVisible();
  await customer.getByLabel('Details').fill('Small parcel.');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const errandUrl = customer.url().split('?')[0]!;

  await runner.goto(`/en/${market}/runner/errands`);
  await runner.getByRole('link', { name: new RegExp(title) }).click();
  await runner.getByRole('button', { name: 'Ask a question' }).click();
  await runner.getByLabel('Write a message').fill('Hello!');
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByTestId('messages')).toContainText('Hello!');
  const threadUrl = runner.url();

  // ── Contact details are refused before payment, with an explanation; prices pass
  await expect(runner.getByTestId('contact-guard')).toBeVisible();
  await runner.getByLabel('Write a message').fill('WhatsApp me on 0803 123 4567');
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByRole('alert').filter({ hasText: "contact details can't be shared" })).toContainText('a phone number');
  await expect(runner.getByTestId('messages')).not.toContainText('0803');
  await runner.getByLabel('Write a message').fill('I can do it for ₦2,500,000');
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByTestId('messages')).toContainText('₦2,500,000');

  // ── Typing indicator: shown while the customer types, gone once they stop
  await customer.goto(threadUrl);
  await customer.getByLabel('Write a message').pressSequentially('Let me ch', { delay: 40 });
  await expect(runner.getByTestId('typing')).toHaveText('Cora Customer is typing…', { timeout: 10_000 });
  await customer.getByLabel('Write a message').fill('');
  await expect(runner.getByTestId('typing')).toHaveText('', { timeout: 15_000 });

  // ── Voice note: record (fake mic), preview, send; the customer can play it, strangers can't fetch it
  await runner.getByRole('button', { name: 'Record voice note' }).click();
  await expect(runner.getByTestId('recorder')).toBeVisible();
  await runner.waitForTimeout(1500);
  await runner.getByRole('button', { name: 'Stop' }).click();
  await expect(runner.getByTestId('attachment').locator('audio')).toBeVisible();
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByTestId('messages').getByTestId('voice-note')).toHaveCount(1);
  await expect(customer.getByTestId('messages').getByTestId('voice-note')).toHaveCount(1, { timeout: 10_000 });
  const src = await customer.getByTestId('voice-note').locator('audio').getAttribute('src');
  const full = await customer.request.get(src!);
  expect(full.status()).toBe(200);
  expect(full.headers()['content-type']).toMatch(/^audio\/(webm|ogg|mp4)/);
  const part = await customer.request.get(src!, { headers: { range: 'bytes=0-9' } });
  expect(part.status()).toBe(206);
  expect((await part.body()).length).toBe(10);
  const stranger = await (await browser.newContext()).newPage();
  await signIn(stranger, market, m.phone(), 'Sam Stranger');
  expect((await stranger.request.get(src!)).status()).toBe(404);
  await customer.goto(`/en/${market}/messages`);
  await expect(customer.getByTestId('preview').first()).toHaveText('Voice note');

  // ── Support: the customer contacts support from the errand page
  await customer.goto(errandUrl);
  await customer.getByTestId('errand-help').click();
  await expect(customer.getByLabel('Which errand? (optional)')).toHaveValue(errandUrl.split('/').at(-1)!);
  await expect(customer.getByLabel('What is it about?')).toHaveValue('errand');
  await customer.getByLabel('Your message').fill('The Runner asked me to pay outside the app.');
  await customer.getByRole('button', { name: 'Send to support' }).click();
  await expect(customer).toHaveURL(/\/support\/[0-9a-f-]{36}$/);
  await expect(customer.getByTestId('messages')).toContainText('pay outside the app');
  await expect(customer.getByText(title)).toBeVisible();

  // ── An NG support admin picks it up
  const adminPhone = m.phone();
  const admin = await withMic(browser);
  await signIn(admin, market, adminPhone, 'Ada Agent');
  grantAdmin(m.e164(adminPhone), 'NG', 'support');
  await admin.goto('/en/admin/support');
  const row = admin.getByTestId('support-queue').getByRole('link', { name: /Cora Customer/ }).first();
  await expect(row).toContainText('Needs reply');
  await row.click();
  await expect(admin.getByTestId('support-context')).toContainText(title);
  await expect(admin.getByTestId('messages')).toContainText('pay outside the app');
  // Customer sees "Seen", then the agent typing, then the reply
  await expect(customer.getByTestId('receipt')).toHaveText('Seen', { timeout: 10_000 });
  await admin.getByLabel('Write a message').pressSequentially('Thanks for', { delay: 40 });
  await expect(customer.getByTestId('typing')).toHaveText('Errand.markets support is typing…', { timeout: 10_000 });
  await admin.getByLabel('Write a message').fill('Thanks for telling us. Never pay outside the app; we are looking into it.');
  await admin.getByRole('button', { name: 'Send' }).click();
  await expect(customer.getByTestId('messages')).toContainText('Never pay outside the app', { timeout: 10_000 });
  await expect(customer.getByTestId('messages')).toContainText('Support · Ada Agent');
  await admin.reload();
  await expect(admin.getByTestId('support-context')).toContainText('You'); // claimed by replying

  // Resolve; the customer's reply reopens it
  await admin.getByRole('button', { name: 'Mark resolved' }).click();
  await expect(admin.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await customer.reload();
  await expect(customer.getByText('We marked this as resolved.', { exact: false })).toBeVisible();
  await customer.getByLabel('Write a message').fill('Thank you');
  await customer.getByRole('button', { name: 'Send' }).click();
  await expect(customer.getByTestId('receipt')).toHaveText('Sent');
  await admin.reload();
  await expect(admin.getByRole('button', { name: 'Mark resolved' })).toBeVisible();

  // A Runner-only user can't open the support console
  await runner.goto('/en/admin/support');
  await expect(runner.getByRole('heading', { name: 'Support inbox' })).toHaveCount(0);
});
