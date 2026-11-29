import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, rand, signIn } from './helpers';

for (const market of ['ng', 'vc'] as const) {
  test(`post → browse → question → reply → price change → accept — ${market.toUpperCase()}`, async ({ browser }) => {
    const m = MARKETS[market];
    const title = `Deliver envelope ${rand(5)}`;

    // ── Runner: sign up, profile, (KYC approved via DB shortcut)
    const runnerPhone = m.phone();
    const runner = await newPage(browser);
    await signIn(runner, market, runnerPhone, 'Rita Runner');
    await runner.getByRole('button', { name: 'Become a Runner' }).click();
    await runner.getByLabel(m.area).check();
    await runner.getByLabel('Motorbike').check();
    await runner.getByRole('button', { name: 'Save and continue' }).click();
    approveRunnerInDb(m.e164(runnerPhone));

    // ── Customer posts an errand with a photo
    const customer = await newPage(browser);
    await signIn(customer, market, m.phone(), 'Cora Customer');
    await customer.goto(`/en/${market}/errands/new`);
    await customer.getByLabel(/Deliveries/).check();
    await customer.getByLabel('Short title').fill(title);
    await customer.getByLabel('Details').fill('A4 envelope, fragile.');
    await customer.locator('#dropoff-area').selectOption({ label: m.area });
    await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
    await customer.getByLabel(/^Your price/).fill(market === 'ng' ? '2,500' : '25');
    // Live breakdown: price + 5% service fee
    await expect(customer.getByTestId('post-summary-total')).toHaveText(market === 'ng' ? '₦2,625.00' : 'EC$26.25');
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#4a7' } }).png().toBuffer();
    await customer.locator('input[type=file]').setInputFiles({ name: 'parcel.png', mimeType: 'image/png', buffer: png });
    await expect(customer.getByRole('button', { name: 'Remove photo' })).toBeVisible();
    await customer.getByRole('button', { name: 'Post errand' }).click();
    await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
    const errandUrl = customer.url().split('?')[0]!;
    await expect(customer.getByTestId('errand-summary-total')).toHaveText(market === 'ng' ? '₦2,625.00' : 'EC$26.25');

    // ── Runner finds it (area + price only), sees the photo, asks a question
    await runner.goto(`/en/${market}/runner/errands`);
    await runner.getByRole('link', { name: new RegExp(title) }).click();
    await expect(runner.getByText('Blue gate')).toHaveCount(0); // landmark hidden before acceptance/payment
    await expect(runner.getByTestId('runner-earns')).toHaveText(market === 'ng' ? '₦2,500.00' : 'EC$25.00'); // 0 commission
    const img = runner.locator('img[src^="/api/media/"]').first();
    await expect(img).toBeVisible();
    expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await runner.getByRole('button', { name: 'Ask a question' }).click();
    await runner.getByLabel('Write a message').fill('Is it heavy?');
    await runner.getByRole('button', { name: 'Send' }).click();
    // Shown at once (from the action's result, not the next poll) and the composer clears.
    await expect(runner.getByTestId('messages')).toContainText('Is it heavy?', { timeout: 2_000 });
    await expect(runner.getByLabel('Write a message')).toHaveValue('');
    await expect(runner.getByTestId('receipt')).toHaveText('Sent');

    // ── Customer gets a notification + an unread chat badge, sees the preview in the inbox
    await customer.goto(errandUrl);
    await expect(customer.getByTestId('unread-count').first()).toHaveText('1');
    await expect(customer.getByTestId('unread-chats').first()).toHaveText('1');
    await customer.goto(`/en/${market}/messages`);
    await expect(customer.getByTestId('inbox')).toContainText('Rita Runner');
    await expect(customer.getByTestId('preview').first()).toHaveText('Is it heavy?');
    await customer.getByRole('link', { name: /Rita Runner/ }).click();
    // Runner sees "Seen" once the customer opened it.
    await expect(runner.getByTestId('receipt')).toHaveText('Seen', { timeout: 10_000 });
    // Customer replies; Runner sees it live (polling). Then a one-tap quick reply.
    await customer.getByLabel('Write a message').fill('No, very light.');
    await customer.getByRole('button', { name: 'Send' }).click();
    await expect(runner.getByTestId('messages')).toContainText('No, very light.', { timeout: 10_000 });
    await customer.getByRole('group', { name: 'Quick replies' }).getByRole('button', { name: 'Thank you!' }).click();
    await expect(runner.getByTestId('messages')).toContainText('Thank you!', { timeout: 10_000 });
    // The asking Runner's inbox lists the question thread (with the errand title).
    await runner.goto(`/en/${market}/messages`);
    await expect(runner.getByTestId('inbox')).toContainText(title);
    await expect(runner.getByTestId('preview').first()).toHaveText('Thank you!');

    // ── Customer raises the price; Runner's stale page is refused, then accepts the new price
    await runner.goto(`/en/${market}/runner/errands`);
    await runner.getByRole('link', { name: new RegExp(title) }).click();
    await customer.goto(errandUrl);
    await customer.getByLabel(/Change price/).fill(market === 'ng' ? '3000' : '30');
    await customer.getByRole('button', { name: 'Save price' }).click();
    await expect(customer.getByText('Price updated.')).toBeVisible();
    await runner.getByRole('button', { name: /^Accept for/ }).click();
    await expect(runner.getByRole('main').getByRole('alert')).toContainText('just changed the price');
    await runner.reload();
    await runner.getByRole('button', { name: /^Accept for/ }).click();
    await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
    await expect(runner.getByText('Blue gate')).toHaveCount(0); // still hidden until payment (Stage 6)

    // ── Customer sees the acceptance + notification
    await customer.goto(errandUrl);
    await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
    await customer.goto(`/en/${market}/notifications`);
    await expect(customer.getByTestId('notifications')).toContainText('A Runner accepted your errand');
  });
}

test('an unverified Runner cannot see the marketplace', async ({ page }) => {
  await signIn(page, 'ng', MARKETS.ng.phone(), 'New Runner');
  await page.getByRole('button', { name: 'Become a Runner' }).click();
  await page.getByLabel('Wuse 2').check();
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await page.goto('/en/ng/runner/errands');
  await expect(page.getByText('Verify your identity to see and accept errands.')).toBeVisible();
});
