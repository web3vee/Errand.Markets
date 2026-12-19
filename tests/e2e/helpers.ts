import { execFileSync } from 'node:child_process';
import { expect, type Browser, type Page } from '@playwright/test';

export const rand = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
export const MARKETS = {
  ng: { phone: () => unused(() => `0803 ${rand(3)} ${rand(4)}`, (p) => `+234${p.replace(/\D/g, '').slice(1)}`), e164: (p: string) => `+234${p.replace(/\D/g, '').slice(1)}`, area: 'Wuse 2', other: 'vc' as const },
  vc: { phone: () => unused(() => `784 430 ${rand(4)}`, (p) => `+1${p.replace(/\D/g, '')}`), e164: (p: string) => `+1${p.replace(/\D/g, '')}`, area: 'Kingstown', other: 'ng' as const },
};
const DB = process.env.E2E_DATABASE_URL ?? 'postgres://errand:errand@localhost:5432/errand_dev';

/**
 * A test number nobody has signed up with yet. The VC range has only 10,000 numbers, and a repeat
 * signs in to an existing account (no name step), which stalls signIn.
 */
function unused(make: () => string, e164: (p: string) => string): string {
  for (let i = 0; i < 50; i++) {
    const p = make();
    const n = execFileSync('psql', [DB, '-Atc', `select count(*) from users where phone_e164 = '${e164(p).replace(/[^+\d]/g, '')}'`]).toString().trim();
    if (n === '0') return p;
  }
  throw new Error('no unused test phone number found');
}

export async function signIn(page: Page, market: 'ng' | 'vc', phone: string, name?: string, opts: { skipGoto?: boolean } = {}) {
  clearRateLimits(); // every e2e sign-in comes from one IP; the suite needs more than the 20/hour limit
  // skipGoto: already on the sign-in page (e.g. with a ?next= to come back to).
  if (!opts.skipGoto) await page.goto(`/en/${market}/sign-in`);
  await page.getByLabel('Mobile number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page).toHaveURL(new RegExp(`/en/${market}/sign-in/verify`));
  const code = (await page.getByTestId('sandbox-code').innerText()).match(/\d{6}/)![0];
  await page.getByLabel('6-digit code').fill(code);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
  if (name) {
    await page.getByLabel('Your name').fill(name);
    await page.getByRole('button', { name: 'Continue' }).click();
    // Wait for the save to finish before navigating away (otherwise the action can be cancelled).
    await expect(page).not.toHaveURL(/onboarding/);
  }
}

/** Test shortcut: reset OTP rate-limit counters in the LOCAL db (same as global-setup, per sign-in). */
export function clearRateLimits() {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  execFileSync('psql', [DB, '-qc', 'delete from rate_limits']);
}

export function grantAdmin(e164: string, market: string, perms = 'ops') {
  execFileSync('pnpm', ['-s', 'admin:grant', '--phone', e164, '--market', market, '--perms', perms], { stdio: 'pipe' });
}

/** Test shortcut (the full KYC journey is covered in auth-kyc.spec.ts): mark a Runner approved in the LOCAL db. */
export function approveRunnerInDb(e164: string) {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  execFileSync('psql', [DB, '-qc', `update runner_profiles set kyc_status='approved', kyc_approved_at=now() where user_id=(select id from users where phone_e164='${e164.replace(/[^+\d]/g, '')}')`]);
}

/** Test shortcut (the timing is covered in safety.test.ts): make the "Are you OK?" check-in show now, in the LOCAL db. */
export function promptCheckInInDb(errandId: string) {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  if (!/^[0-9a-f-]{36}$/.test(errandId)) throw new Error('not an errand id');
  execFileSync('psql', [DB, '-qc', `update errands set check_in_prompted_at=now() where id='${errandId}' and status='in_progress'`]);
}

export async function newPage(browser: Browser) {
  return (await browser.newContext()).newPage();
}

/** Test shortcut (the timing is covered in price-guide.test.ts): the sweep's "raise the price" nudge, now, in the LOCAL db. */
export function nudgeInDb(errandId: string, amountMinor: bigint) {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  if (!/^[0-9a-f-]{36}$/.test(errandId)) throw new Error('not an errand id');
  execFileSync('psql', [DB, '-qc', `update errands set price_nudged_at=now(), price_nudge_minor=${amountMinor.toString()} where id='${errandId}' and status='open'`]);
}

/** Test shortcut (the monthly timing is covered in invoicing.test.ts): issue a business's invoice now, in the LOCAL db. Returns the invoice ids. */
export function issueInvoicesInDb(businessId: string): string[] {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) throw new Error('only on a local database');
  if (!/^[0-9a-f-]{36}$/.test(businessId)) throw new Error('not a business id');
  const out = execFileSync('pnpm', ['-s', 'tsx', '--conditions=react-server', '--env-file-if-exists=.env.local', 'tests/e2e/issue-invoices.ts', businessId], { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
  return JSON.parse(out.trim().split('\n').at(-1) ?? '[]') as string[];
}
