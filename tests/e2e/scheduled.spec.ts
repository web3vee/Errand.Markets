import { expect, test } from '@playwright/test';
import { MARKETS, newPage, rand, signIn } from './helpers';

/**
 * Scheduled errands (docs/architecture/19) in the browser: schedule a weekly errand and a one-off from
 * the post form, see them under Scheduled errands, then pause, resume, skip and stop. (Posting each run
 * is the sweep's job, covered by the integration tests.)
 */
const m = MARKETS.ng;

async function fill(page: import('@playwright/test').Page, title: string) {
  await page.goto('/en/ng/errands/new');
  await page.getByLabel(/Deliveries/).check();
  await page.getByLabel('Short title').fill(title);
  await page.getByLabel('Details').fill('From the usual bakery.');
  await page.locator('#dropoff-area').selectOption({ label: m.area });
  await page.locator('#dropoff-landmark').fill('Green gate by the pharmacy, Wuse 2');
  await page.getByLabel(/^Your price/).fill('1,500');
}

test('scheduled errands: weekly and one-off, then pause, resume, skip and stop — NG', async ({ browser }) => {
  const cora = await newPage(browser);
  await signIn(cora, 'ng', m.phone(), 'Cora Customer');

  // Weekly on Monday and Thursday at 09:00, done within 2 hours.
  const weekly = `Bread run ${rand(5)}`;
  await fill(cora, weekly);
  const goLive = cora.getByTestId('go-live');
  await goLive.getByLabel('Every week').check();
  await expect(cora.getByText("Photos can't be added to scheduled errands.")).toBeVisible();
  await expect(cora.getByRole('button', { name: 'Save as draft' })).toHaveCount(0);
  await expect(cora.getByRole('button', { name: 'Schedule errand' })).toBeDisabled(); // no days yet
  await goLive.getByLabel('Mon').check();
  await goLive.getByLabel('Thu').check();
  await cora.getByLabel(/^At \(/).fill('09:00');
  await cora.getByLabel('Needs doing').selectOption({ label: 'Within 2 hours of posting' });
  await cora.getByRole('button', { name: 'Schedule errand' }).click();
  await expect(cora).toHaveURL(/errands\/scheduled\?ok=created/);
  await expect(cora.getByText("Scheduled. We'll post it at the time you chose.")).toBeVisible();
  const item = cora.getByTestId('schedule').filter({ hasText: weekly });
  await expect(item.getByTestId('schedule-rule')).toContainText('Every Mon, Thu at 9:00');
  await expect(item.getByTestId('schedule-rule')).toContainText('₦1,500.00');
  await expect(item.getByTestId('schedule-next')).toContainText(/^Next: (Mon|Thu), /);
  const firstNext = await item.getByTestId('schedule-next').innerText();

  // Skip the next one, pause, resume, stop.
  await item.getByRole('button', { name: 'Skip next' }).click();
  await expect(cora.getByText('The next one is skipped.')).toBeVisible();
  await expect(item.getByTestId('schedule-next')).not.toHaveText(firstNext);
  await item.getByRole('button', { name: 'Pause' }).click();
  await expect(item.getByTestId('schedule-status')).toHaveAttribute('data-status', 'paused');
  await item.getByRole('button', { name: 'Resume' }).click();
  await expect(item.getByTestId('schedule-status')).toHaveAttribute('data-status', 'active');

  // A one-off: a time too soon is refused; then tomorrow at 10:00.
  const once = `Collect suit ${rand(5)}`;
  await fill(cora, once);
  await cora.getByTestId('go-live').getByLabel('Later').check();
  const pad = (n: number) => String(n).padStart(2, '0');
  const lagos = (d: Date) => new Date(d.getTime() + 3_600_000); // UTC+1, no DST
  const soon = lagos(new Date(Date.now() + 60_000));
  await cora.getByLabel(/^Post it at/).fill(`${soon.getUTCFullYear()}-${pad(soon.getUTCMonth() + 1)}-${pad(soon.getUTCDate())}T${pad(soon.getUTCHours())}:${pad(soon.getUTCMinutes())}`);
  await cora.getByRole('button', { name: 'Schedule errand' }).click();
  await expect(cora.getByText('Choose a time at least 5 minutes from now and within the next 30 days.')).toBeVisible();
  const tomorrow = lagos(new Date(Date.now() + 86_400_000));
  await cora.getByLabel(/^Post it at/).fill(`${tomorrow.getUTCFullYear()}-${pad(tomorrow.getUTCMonth() + 1)}-${pad(tomorrow.getUTCDate())}T10:00`);
  await cora.getByRole('button', { name: 'Schedule errand' }).click();
  await expect(cora).toHaveURL(/errands\/scheduled\?ok=created/);
  const oneOff = cora.getByTestId('schedule').filter({ hasText: once });
  await expect(oneOff.getByTestId('schedule-rule')).toContainText(/^Once, on .+10:00/);
  await expect(oneOff.getByRole('button', { name: 'Skip next' })).toHaveCount(0);

  await item.getByRole('button', { name: `Stop “${weekly}”` }).click();
  await expect(cora.getByText('Stopped. Errands already posted carry on.')).toBeVisible();
  await expect(item.getByTestId('schedule-status')).toHaveAttribute('data-status', 'ended');
  await expect(item.getByRole('button')).toHaveCount(0);

  // Reachable from My errands; nobody else sees them.
  await cora.goto('/en/ng/errands');
  await cora.getByRole('link', { name: 'Scheduled errands' }).click();
  await expect(cora.getByTestId('schedules')).toContainText(once);
  const eve = await newPage(browser);
  await signIn(eve, 'ng', m.phone(), 'Eve Other');
  await eve.goto('/en/ng/errands/scheduled');
  await expect(eve.getByText(/Nothing scheduled/)).toBeVisible();
});
