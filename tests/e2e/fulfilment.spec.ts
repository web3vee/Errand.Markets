import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, grantAdmin, MARKETS, newPage, rand, signIn } from './helpers';

/** Stage 5 in the browser: pay (sandbox) → start → proof photos → confirm → blind ratings; and a dispute resolved by an admin. */
async function acceptedErrand(browser: import('@playwright/test').Browser, market: 'ng' | 'vc', opts: { purchase?: boolean } = {}) {
  const m = MARKETS[market];
  const title = `${opts.purchase ? 'Buy bread' : 'Deliver envelope'} ${rand(5)}`;
  const runnerPhone = m.phone();
  const runner = await newPage(browser);
  await signIn(runner, market, runnerPhone, 'Rita Runner');
  await runner.getByRole('button', { name: 'Become a Runner' }).click();
  await runner.getByLabel(m.area).check();
  await runner.getByLabel('Motorbike').check();
  await runner.getByRole('button', { name: 'Save and continue' }).click();
  approveRunnerInDb(m.e164(runnerPhone));

  const customer = await newPage(browser);
  await signIn(customer, market, m.phone(), 'Cora Customer');
  await customer.goto(`/en/${market}/errands/new`);
  if (opts.purchase) {
    await customer.getByLabel(/Shopping/).check();
    await customer.getByLabel('The Runner needs to buy things for me').check();
    await customer.locator('#item-0-name').fill('Bread');
    await customer.locator('#item-0-price').fill(market === 'ng' ? '1,000' : '10');
  } else {
    await customer.getByLabel(/Deliveries/).check();
  }
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('Please be careful.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
  await customer.getByLabel(/^Your price/).fill(market === 'ng' ? '2,500' : '25');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const errandUrl = customer.url().split('?')[0]!;

  await runner.goto(`/en/${market}/runner/errands`);
  await runner.getByRole('link', { name: new RegExp(title) }).click();
  await runner.getByRole('button', { name: /^Accept for/ }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  return { customer, runner, errandUrl, title, runnerPhone };
}
/** Customer pays through the sandbox checkout page (signed webhook → ledger), landing back on the errand. */
async function pay(customer: import('@playwright/test').Page, errandUrl: string, total: string, opts: { manualRefunds?: boolean } = {}) {
  await customer.goto(errandUrl);
  await customer.getByRole('button', { name: `Pay ${total}` }).click();
  await expect(customer).toHaveURL(/\/pay\/sandbox\?i=/);
  await expect(customer.getByTestId('checkout-amount')).toHaveText(total);
  if (opts.manualRefunds) await customer.getByLabel(/Refunds of this payment need staff/).check();
  await customer.getByRole('button', { name: `Pay ${total}` }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
}
const png = () => sharp({ create: { width: 640, height: 480, channels: 3, background: '#4a7' } }).png().toBuffer();

for (const market of ['ng', 'vc'] as const) {
  // NG: a delivery. VC: a shopping errand, so the Runner also adds a receipt and what they spent.
  const purchase = market === 'vc';
  test(`fulfilment: pay → start → proof → confirm → ratings — ${market.toUpperCase()}${purchase ? ' (shopping)' : ''}`, async ({ browser }) => {
    const { customer, runner, errandUrl } = await acceptedErrand(browser, market, { purchase });

    // Customer pays (sandbox) → Runner sees the exact location and can start.
    // NG: ₦2,500 + 5% = ₦2,625. VC shopping: EC$25 + 5% + EC$10 items = EC$36.25.
    await pay(customer, errandUrl, market === 'ng' ? '₦2,625.00' : 'EC$36.25');
    await runner.goto(errandUrl);
    await expect(runner.getByText('Blue gate opposite the bank')).toBeVisible();
    await runner.getByRole('button', { name: 'Start errand' }).click();
    await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');

    // Can't finish without a proof photo.
    await runner.getByRole('button', { name: 'Mark as done' }).click();
    await expect(runner.getByRole('alert').filter({ hasText: 'Add at least one proof photo.' })).toBeVisible();
    await runner.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
    await expect(runner.getByRole('button', { name: 'Remove photo' })).toBeVisible();
    if (purchase) {
      await runner.getByTestId('receipt-input').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: await png() });
      await expect(runner.getByRole('button', { name: 'Remove photo' })).toHaveCount(2);
      await runner.getByLabel(/Amount spent on items/).fill('12');
    }
    await runner.getByRole('button', { name: 'Mark as done' }).click();
    await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');

    // Customer sees the proof and confirms.
    await customer.goto(errandUrl);
    const proof = customer.getByTestId('proof-section').locator('img').first();
    await expect(proof).toBeVisible();
    expect(await proof.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    if (purchase) await expect(customer.getByTestId('proof-section')).toContainText('EC$2.00 more than the estimate');
    await customer.getByRole('button', { name: "Confirm it's done" }).click();
    await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'confirmed');

    // Blind ratings: the Runner can't see the customer's rating until they rate back.
    await customer.getByText('5 stars').click();
    await customer.getByLabel('Comment').fill('Fast and careful');
    await customer.getByRole('button', { name: 'Send rating' }).click();
    await expect(customer.getByTestId('my-rating')).toContainText('Fast and careful');
    await runner.goto(errandUrl);
    await expect(runner.getByText('Cora Customer rated you. Rate them to see it.')).toBeVisible();
    await expect(runner.getByTestId('their-rating')).toHaveCount(0);
    await runner.getByText('4 stars').click();
    await runner.getByRole('button', { name: 'Send rating' }).click();
    await expect(runner.getByTestId('their-rating')).toContainText('Fast and careful');
    await customer.reload();
    await expect(customer.getByTestId('their-rating')).toContainText('★★★★☆');
    await expect(customer.getByTestId('runner-rating')).toContainText('★ 5.0 (1)');
  });
}

test('dispute: customer reports a problem, admin refunds — NG', async ({ browser }) => {
  const { customer, runner, errandUrl, title } = await acceptedErrand(browser, 'ng');
  await pay(customer, errandUrl, '₦2,625.00');
  await runner.goto(errandUrl);
  await runner.getByRole('button', { name: 'Start errand' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');

  await customer.goto(errandUrl);
  await customer.locator('summary', { hasText: 'Report a problem' }).click();
  await customer.getByLabel('What went wrong?').selectOption('not_done');
  await customer.getByLabel('Details').fill('Runner stopped replying');
  await customer.getByRole('button', { name: 'Report problem' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'disputed');

  const adminPhone = MARKETS.ng.phone();
  const admin = await newPage(browser);
  await signIn(admin, 'ng', adminPhone, 'Market Admin');
  grantAdmin(MARKETS.ng.e164(adminPhone), 'NG');
  await admin.goto('/en/admin/disputes');
  await admin.getByRole('link', { name: new RegExp(title) }).click();
  await expect(admin.getByText('Runner stopped replying')).toBeVisible();
  await admin.getByLabel('Refund the customer').check();
  await admin.getByRole('button', { name: 'Save decision' }).click();
  await expect(admin.getByText('Decision saved.')).toBeVisible();

  await customer.reload();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'refunded');
});

test('a Runner who backs out before payment puts the errand back on the market — VC', async ({ browser }) => {
  const { customer, runner, errandUrl } = await acceptedErrand(browser, 'vc');
  await runner.goto(errandUrl);
  await runner.locator('summary', { hasText: "I can't do this errand" }).click();
  await runner.getByRole('button', { name: "I can't do this errand" }).click();
  await expect(runner.getByText('The errand is open to other Runners again.')).toBeVisible();
  await customer.goto(errandUrl);
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
});

test('customer cancels after paying and is refunded — VC', async ({ browser }) => {
  const { customer, errandUrl } = await acceptedErrand(browser, 'vc');
  await pay(customer, errandUrl, 'EC$26.25');
  await customer.locator('summary', { hasText: 'Cancel errand' }).click();
  await expect(customer.getByText('If you cancel now, you get a full refund.')).toBeVisible();
  await customer.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'refunded');
  await expect(customer.getByTestId('refunds')).toContainText('EC$26.25');
  await expect(customer.getByTestId('refunds')).toContainText('Refunded');
});

test('a refund the provider can\'t make goes to finance, who confirm it by hand — VC', async ({ browser }) => {
  const { customer, errandUrl, title } = await acceptedErrand(browser, 'vc');
  await pay(customer, errandUrl, 'EC$26.25', { manualRefunds: true });
  await customer.locator('summary', { hasText: 'Cancel errand' }).click();
  await customer.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'cancelled');
  await expect(customer.getByTestId('refunds')).toContainText('Being processed by our team');

  const phone = MARKETS.vc.phone();
  const finance = await newPage(browser);
  await signIn(finance, 'vc', phone, 'Finance Fay');
  grantAdmin(MARKETS.vc.e164(phone), 'VC', 'finance');
  await finance.goto('/en/admin/refunds');
  const row = finance.getByTestId('refund').filter({ hasText: title });
  await expect(row).toContainText('EC$26.25');
  await expect(row).toContainText('Refund by hand');
  await expect(row).toContainText('Customer cancelled after paying');
  await expect(row.getByRole('button', { name: 'Try again now' })).toHaveCount(0);
  await row.locator('summary', { hasText: 'Mark as done' }).click();
  await row.getByLabel(/^Reference/).fill('SCOTIA-TRF-0042');
  await row.getByLabel(/^Note/).fill('Paid by bank transfer');
  await row.getByRole('button', { name: 'Confirm refund done' }).click();
  await expect(finance.getByText('Refund marked as done.')).toBeVisible();
  await expect(finance.getByTestId('refund').filter({ hasText: title })).toHaveCount(0);

  await customer.goto(errandUrl);
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'refunded');
  await expect(customer.getByTestId('refunds')).toContainText('Refunded');
});

test('a declined payment can be retried — NG', async ({ browser }) => {
  const { customer, errandUrl } = await acceptedErrand(browser, 'ng');
  await customer.goto(errandUrl);
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await customer.getByRole('button', { name: 'Decline payment' }).click();
  await expect(customer.getByText("The payment didn't go through. You can try again.")).toBeVisible();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  await pay(customer, errandUrl, '₦2,625.00');
});

/** Runner delivers, customer confirms (errand ends `confirmed`, Runner is owed the price). */
async function confirmedErrand(browser: import('@playwright/test').Browser, market: 'ng' | 'vc') {
  const a = await acceptedErrand(browser, market);
  await pay(a.customer, a.errandUrl, market === 'ng' ? '₦2,625.00' : 'EC$26.25');
  await a.runner.goto(a.errandUrl);
  await a.runner.getByRole('button', { name: 'Start errand' }).click();
  await expect(a.runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await a.runner.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
  await expect(a.runner.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await a.runner.getByRole('button', { name: 'Mark as done' }).click();
  await expect(a.runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');
  await a.customer.goto(a.errandUrl);
  await a.customer.getByRole('button', { name: "Confirm it's done" }).click();
  await expect(a.customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'confirmed');
  return a;
}

test('payouts NG: Runner adds a bank account and is paid automatically', async ({ browser }) => {
  const { runner, errandUrl } = await confirmedErrand(browser, 'ng');
  await runner.goto('/en/ng/runner/earnings');
  await expect(runner.getByTestId('earnings-available')).toHaveText('₦2,500.00');
  await runner.getByLabel('Bank', { exact: true }).selectOption({ label: 'Sandbox Bank A' });
  // A server-side error keeps what was entered (no React form reset)
  await runner.getByLabel('Account number').fill('12345');
  await runner.getByRole('button', { name: 'Save bank account' }).click();
  await expect(runner.getByRole('main').getByRole('alert')).toBeVisible();
  await expect(runner.getByLabel('Bank', { exact: true })).not.toHaveValue('');
  await expect(runner.getByLabel('Account number')).toHaveValue('12345');
  await runner.getByLabel('Account number').fill('0123456789');
  await runner.getByRole('button', { name: 'Save bank account' }).click();
  await expect(runner.getByText('Bank account saved.')).toBeVisible();
  await expect(runner.getByTestId('bank-account')).toContainText('SANDBOX HOLDER 6789');
  await expect(runner.getByTestId('earnings-available')).toHaveText('₦0.00');
  await expect(runner.getByTestId('payout-history')).toContainText('₦2,500.00');
  await expect(runner.getByTestId('payout-history')).toContainText('Paid');
  await runner.goto(errandUrl);
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'paid_out');
});

test('payouts VC: batch approved by two finance admins, file made, marked paid', async ({ browser }) => {
  const { runner } = await confirmedErrand(browser, 'vc');
  await runner.goto('/en/vc/runner/earnings');
  await runner.getByLabel('Bank name').fill('Test Bank SVG');
  await runner.getByLabel('Account number').fill('100200300');
  await runner.getByLabel('Name on the account').fill('Rita Runner');
  await runner.getByRole('button', { name: 'Save bank account' }).click();
  await expect(runner.getByText('Bank account saved.')).toBeVisible();
  await expect(runner.getByTestId('earnings-available')).toHaveText('EC$25.00'); // waits for the batch

  const finance = async (name: string) => {
    const phone = MARKETS.vc.phone();
    const p = await newPage(browser);
    await signIn(p, 'vc', phone, name);
    grantAdmin(MARKETS.vc.e164(phone), 'VC', 'finance');
    return p;
  };
  const a1 = await finance('Finance One');
  const a2 = await finance('Finance Two');
  await a1.goto('/en/admin/payouts');
  await a1.getByRole('button', { name: /Create batch now/ }).click();
  await expect(a1.getByText('Batch created.')).toBeVisible();
  const batchUrl = a1.url().split('?')[0]!;
  await expect(a1.getByTestId('batch-lines')).toContainText('Rita Runner');
  // Creating it counts as Finance One's approval; they can't approve again.
  await expect(a1.getByTestId('approvals')).toHaveText('Approvals: 1/2');
  await expect(a1.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await a2.goto(batchUrl);
  await a2.getByRole('button', { name: 'Approve' }).click();
  await expect(a2.getByTestId('batch-status')).toHaveAttribute('data-status', 'approved');
  await a2.getByRole('button', { name: 'Make bank file' }).click();
  const download = a2.waitForEvent('download');
  await a2.getByTestId('download').click();
  const csv = await (await download).path().then((p) => import('node:fs/promises').then((fs) => fs.readFile(p!, 'utf8')));
  expect(csv).toContain('100200300');
  expect(csv).toContain(',25.00,XCD');
  await a2.getByRole('button', { name: "I've uploaded it to the bank" }).click();
  await expect(a2.getByTestId('batch-status')).toHaveAttribute('data-status', 'submitted');
  // Mark every line in the batch paid (other test Runners may be in it too), waiting for each to update.
  const paidButtons = a2.getByRole('button', { name: 'Paid', exact: true });
  for (let n = await paidButtons.count(); n > 0; n--) {
    await paidButtons.first().click();
    await expect(paidButtons).toHaveCount(n - 1);
  }
  await expect(a2.getByTestId('batch-status')).toHaveAttribute('data-status', 'settled');
  await runner.reload();
  await expect(runner.getByTestId('payout-history')).toContainText('Paid');
});

test('top-up: Runner asks for more item money, customer pays it — VC shopping', async ({ browser }) => {
  const { customer, runner, errandUrl } = await acceptedErrand(browser, 'vc', { purchase: true });
  await pay(customer, errandUrl, 'EC$36.25');
  await runner.goto(errandUrl);
  await runner.getByRole('button', { name: 'Start errand' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await runner.locator('summary', { hasText: 'Items cost more than the estimate?' }).click();
  await runner.getByLabel(/Extra needed/).fill('4');
  await runner.getByLabel(/What changed/).fill('Bread went up');
  await runner.getByRole('button', { name: 'Ask the customer' }).click();
  await expect(runner.getByText('Waiting for the customer to approve EC$4.00 extra.')).toBeVisible();

  await customer.goto(errandUrl);
  await expect(customer.getByTestId('topup-request')).toContainText('Bread went up');
  await customer.getByRole('button', { name: 'Pay EC$4.00 extra' }).click();
  await expect(customer.getByTestId('checkout-amount')).toHaveText('EC$4.00');
  await customer.getByRole('button', { name: 'Pay EC$4.00' }).click();
  await expect(customer.getByText('You added EC$4.00 for items.')).toBeVisible();
  await runner.reload();
  await expect(runner.getByText('The customer added EC$4.00 for items.')).toBeVisible();
});

test('Runner backs out after payment: money stays held, customer cancels for a full refund — NG', async ({ browser }) => {
  const { customer, runner, errandUrl } = await acceptedErrand(browser, 'ng');
  await pay(customer, errandUrl, '₦2,625.00');
  await runner.goto(errandUrl);
  await runner.locator('summary', { hasText: "I can't do this errand" }).click();
  await expect(runner.getByText(/counts as a strike/)).toBeVisible();
  await runner.getByRole('button', { name: "I can't do this errand" }).click();
  await expect(runner.getByText('The errand is open to other Runners again.')).toBeVisible();
  await customer.goto(errandUrl);
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  await expect(customer.getByText(/Your payment is safe/)).toBeVisible();
  await customer.locator('summary', { hasText: 'Cancel errand' }).click();
  await expect(customer.getByText('Nobody is doing this errand right now, so you get a full refund.')).toBeVisible();
  await customer.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'refunded');
  await expect(customer.getByTestId('refunds')).toContainText('₦2,625.00');
});
