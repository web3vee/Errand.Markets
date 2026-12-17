import { expect, test, type Browser } from '@playwright/test';
import sharp from 'sharp';
import { approveRunnerInDb, grantAdmin, MARKETS, promptCheckInInDb, rand, signIn } from './helpers';

/**
 * Safety in the browser (docs/architecture/15): handover code, live location (faked GPS), "Get help"
 * seen only by staff, staff handling the alert, and finishing with the handover code.
 */
const WUSE_2 = { latitude: 9.0765, longitude: 7.47 };
const png = () => sharp({ create: { width: 640, height: 480, channels: 3, background: '#4a7' } }).png().toBuffer();
const ctx = (browser: Browser, gps?: { latitude: number; longitude: number }) =>
  browser.newContext(gps ? { permissions: ['geolocation'], geolocation: { ...gps, accuracy: 20 } } : {}).then((c) => c.newPage());

test('safety: handover code, live location, "Get help" → staff, verified handover — NG', async ({ browser }) => {
  const m = MARKETS.ng;
  const title = `Deliver documents ${rand(5)}`;

  // Runner (phone GPS ~1.1 km north of the drop-off), with an emergency contact.
  const runnerPhone = m.phone();
  const runner = await ctx(browser, { latitude: WUSE_2.latitude + 0.01, longitude: WUSE_2.longitude });
  await signIn(runner, 'ng', runnerPhone, 'Rita Runner');
  await runner.getByRole('button', { name: 'Become a Runner' }).click();
  await runner.getByLabel(m.area).check();
  await runner.getByLabel('Motorbike').check();
  await runner.getByRole('button', { name: 'Save and continue' }).click();
  approveRunnerInDb(m.e164(runnerPhone));
  await runner.goto('/en/ng/runner/profile');
  await runner.locator('#emergencyName').fill('Mum');
  await runner.locator('#emergencyPhone').fill(m.phone());
  // A verified Runner editing their profile stays on it.
  await runner.getByRole('button', { name: 'Save changes' }).click();
  await expect(runner).toHaveURL(/runner\/profile\?saved=1/);

  // Customer posts, Runner accepts, customer pays.
  const customer = await ctx(browser);
  await signIn(customer, 'ng', m.phone(), 'Cora Customer');
  await customer.goto('/en/ng/errands/new');
  await customer.getByLabel(/Deliveries/).check();
  await customer.getByLabel('Short title').fill(title);
  await customer.getByLabel('Details').fill('Envelope, please keep it dry.');
  await customer.locator('#dropoff-area').selectOption({ label: m.area });
  await customer.locator('#dropoff-landmark').fill('Blue gate opposite the bank');
  await customer.getByLabel(/^Your price/).fill('2,500');
  await customer.getByRole('button', { name: 'Post errand' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'open');
  const errandUrl = customer.url().split('?')[0]!;
  await runner.goto('/en/ng/runner/errands');
  await runner.getByRole('link', { name: new RegExp(title) }).click();
  await runner.getByRole('button', { name: /^Accept for/ }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'offer_accepted');
  await customer.goto(errandUrl);
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await customer.getByRole('button', { name: 'Pay ₦2,625.00' }).click();
  await expect(customer.getByTestId('errand-status')).toHaveAttribute('data-status', 'funded');

  // Paid: "Get help" and the emergency number appear for both. Runner starts → the customer gets a code.
  await expect(customer.getByTestId('emergency-numbers')).toContainText('112');
  await runner.goto(errandUrl);
  await expect(runner.getByTestId('sos')).toBeVisible();
  await runner.getByRole('button', { name: 'Start errand' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'in_progress');
  await customer.reload();
  const code = (await customer.getByTestId('handover-code').innerText()).match(/\d{4}/)![0];
  await expect(runner.getByTestId('handover-code')).toHaveCount(0);

  // Runner shares their location → the customer sees roughly how far away they are.
  await runner.getByTestId('share-start').click();
  await expect(runner.getByTestId('location-sharer')).toHaveAttribute('data-state', 'on');
  await expect(runner.getByText(/last sent/)).toBeVisible();
  await customer.reload();
  await expect(customer.getByTestId('live-eta')).toContainText(/About 1(\.\d)? km from the drop-off/);

  // The errand runs long: "Are you OK?" shows at the top of the Runner's page (above "Mark as done"), not the customer's.
  promptCheckInInDb(errandUrl.split('/').pop()!);
  await runner.reload();
  const checkIn = runner.getByTestId('check-in');
  await expect(checkIn).toBeVisible();
  const [promptTop, doneTop] = await Promise.all([checkIn, runner.getByRole('button', { name: 'Mark as done' })].map(async (l) => (await l.boundingBox())!.y));
  expect(promptTop).toBeLessThan(doneTop!);
  await customer.reload();
  await expect(customer.getByTestId('check-in')).toHaveCount(0);
  await runner.getByTestId('check-in-ok').click();
  await expect(runner.getByTestId('check-in')).toHaveCount(0);
  await expect(runner.getByText("Thanks. We'll check in again later.")).toBeVisible();

  // Runner asks for help. Only staff hear about it; the customer sees nothing different.
  await runner.getByText('Get help').click();
  await runner.getByLabel(/What's happening/).fill('Dog at the gate, feels unsafe');
  await runner.getByTestId('sos-confirm').click();
  await expect(runner.getByTestId('my-alert')).toHaveAttribute('data-status', 'open');
  await customer.reload();
  await expect(customer.getByTestId('my-alert')).toHaveCount(0);
  await expect(customer.getByTestId('sos')).toBeVisible();

  // Staff: the alert, who to call, where they were; pick it up and close it.
  const adminPhone = m.phone();
  const admin = await ctx(browser);
  await signIn(admin, 'ng', adminPhone, 'Ola Ops');
  grantAdmin(m.e164(adminPhone), 'NG', 'support');
  await admin.goto('/en/admin/safety');
  await admin.getByRole('link', { name: new RegExp(`Help requested · ${title}`) }).click();
  await expect(admin.getByText('Dog at the gate, feels unsafe')).toBeVisible();
  await expect(admin.getByTestId('contact-runner')).toContainText('Rita Runner');
  await expect(admin.getByTestId('contact-emergency')).toContainText('Mum');
  await expect(admin.getByTestId('alert-map')).toBeVisible();
  await expect(admin.getByTestId('location-trail').locator('li')).toHaveCount(1);
  await admin.getByTestId('alert-ack').click();
  await expect(admin.getByTestId('alert-status')).toHaveAttribute('data-status', 'acknowledged');
  await runner.reload();
  await expect(runner.getByTestId('my-alert')).toHaveAttribute('data-status', 'acknowledged');
  await admin.getByLabel(/What happened/).fill('Called Rita; owner tied the dog up. All fine.');
  await admin.getByTestId('alert-resolve').click();
  await expect(admin.getByTestId('alert-status')).toHaveAttribute('data-status', 'resolved');

  // Finishing: a wrong code is refused with tries left; the right one confirms the handover.
  await runner.reload();
  await runner.getByTestId('share-stop').click();
  await runner.getByTestId('proof-input').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: await png() });
  await expect(runner.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await runner.getByTestId('handover-input').fill(code === '0000' ? '1111' : '0000');
  await runner.getByRole('button', { name: 'Mark as done' }).click();
  await expect(runner.getByRole('alert').filter({ hasText: /That code isn't right\. 4 tries left\./ })).toBeVisible();
  await runner.getByTestId('handover-input').fill(code);
  await runner.getByRole('button', { name: 'Mark as done' }).click();
  await expect(runner.getByTestId('errand-status')).toHaveAttribute('data-status', 'completed_pending_confirmation');
  await customer.reload();
  await expect(customer.getByTestId('handover-result')).toHaveAttribute('data-verified', 'true');
  await expect(customer.getByTestId('live-location')).toHaveCount(0); // sharing is over
});
