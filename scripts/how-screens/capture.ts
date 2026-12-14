import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, MARKETS, newPage, signIn } from '../../tests/e2e/helpers';

/** Walks one real errand through the app (sandbox mode) and screenshots each "How it works" step. */
const OUT = 'public/how';
const market = 'ng' as const;
const m = MARKETS[market];

const shot = async (page: Page, name: string) => {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Visitors never see sandbox notices or the dev-mode badge: leave them out of the picture.
    document.querySelectorAll('nextjs-portal').forEach((el) => el.remove());
    document.querySelectorAll('p, div').forEach((el) => {
      if (el.children.length === 0 && /^Sandbox\b/.test(el.textContent?.trim() ?? '')) (el as HTMLElement).style.display = 'none';
    });
  });
  // Light and dark versions of the same moment (the app follows the device's colour scheme).
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const png = await page.screenshot({ animations: 'disabled', caret: 'hide' });
    // A phone-shaped (9:16) crop from the top, small enough for the home page.
    const { width = 0 } = await sharp(png).metadata();
    await sharp(png).extract({ left: 0, top: 0, width, height: Math.round((width * 16) / 9) })
      .resize({ width: 540 }).webp({ quality: 82 }).toFile(`${OUT}/${name}${scheme === 'dark' ? '-dark' : ''}.webp`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
};
/** Scroll so `el` sits `gap` px below the top of the screen. */
const scrollTo = async (page: Page, selector: string, gap = 24) => {
  await page.locator(selector).first().evaluate((el, g) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - g), gap);
};

// A stand-in proof photo: a parcel on a doorstep.
const proofPhoto = () => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600">
  <rect width="800" height="600" fill="#d9cbb3"/><rect y="420" width="800" height="180" fill="#9c8a6e"/>
  <rect x="80" y="40" width="260" height="380" fill="#3f6b55"/><circle cx="300" cy="240" r="10" fill="#e8d9a8"/>
  <rect x="380" y="330" width="300" height="170" rx="6" fill="#c69c6d"/><rect x="380" y="330" width="300" height="40" fill="#b48a5c"/>
  <rect x="515" y="330" width="30" height="170" fill="#e9dcc4"/><rect x="420" y="400" width="90" height="50" fill="#f4efe6"/>
</svg>`)).png().toBuffer();

test('capture How it works screens', async ({ browser }) => {
  const runnerPhone = m.phone();
  const runner = await newPage(browser);
  await signIn(runner, market, runnerPhone, 'Tunde A.');
  await runner.getByRole('button', { name: 'Become a Runner' }).click();
  await runner.getByLabel(m.area).check();
  await runner.getByLabel('Motorbike').check();
  await runner.getByRole('button', { name: 'Save and continue' }).click();
  approveRunnerInDb(m.e164(runnerPhone));

  const customer = await newPage(browser);
  await signIn(customer, market, m.phone(), 'Amaka O.');

  // 1 — Post your errand
  await customer.goto(`/en/${market}/errands/new`);
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill('Collect documents from the office');
  await customer.getByLabel('Details').fill('A brown envelope at reception, under my name.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank, 2nd floor');
  await customer.getByLabel(/^Your price/).fill('2,500');
  await scrollTo(customer, 'label:has-text("Short title")');
  await shot(customer, 'post');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const errandUrl = customer.url().split('?')[0]!;

  // 2 — A Runner accepts
  await runner.goto(`/en/${market}/runner/errands`);
  await runner.getByRole('link', { name: /Collect documents from the office/ }).click();
  await runner.getByRole('button', { name: /^Accept for/ }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  await customer.goto(errandUrl);
  await shot(customer, 'offers');

  // 3 — Pay upfront: the errand once paid, with the money held (the checkout itself is the provider's page)
  await customer.getByRole('button', { name: /^Pay / }).click();
  await expect(customer).toHaveURL(/\/pay\/sandbox\?i=/);
  await customer.getByRole('button', { name: /^Pay / }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');
  await shot(customer, 'pay');

  // 4 — Track and chat
  await runner.goto(errandUrl);
  await runner.getByRole('button', { name: 'Start errand' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await customer.reload();
  await customer.getByRole('link', { name: 'Message', exact: true }).first().click();
  await expect(customer).toHaveURL(/\/messages\//);
  const threadUrl = customer.url();
  await customer.getByLabel('Write a message').fill('Hi Tunde, the envelope is at reception.');
  await customer.getByRole('button', { name: 'Send' }).click();
  await expect(customer.getByTestId('messages')).toContainText('at reception');
  await runner.goto(threadUrl);
  await runner.getByLabel('Write a message').fill('Got it. On my way now, there in 20 minutes.');
  await runner.getByRole('button', { name: 'Send' }).click();
  await expect(runner.getByTestId('messages')).toContainText('On my way');
  await customer.reload();
  await expect(customer.getByTestId('messages')).toContainText('On my way');
  await shot(customer, 'track');

  // 5 — Confirm
  await runner.goto(errandUrl);
  await runner.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await proofPhoto() });
  await expect(runner.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await runner.getByRole('button', { name: 'Mark as done' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');
  await customer.goto(errandUrl);
  await expect(customer.getByTestId('proof-section').locator('img').first()).toBeVisible();
  await shot(customer, 'confirm');
});
