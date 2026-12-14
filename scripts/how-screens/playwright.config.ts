import { defineConfig, devices } from '@playwright/test';

/**
 * Captures the real-app screenshots shown in the home page "How it works" section (public/how/*.webp, light and -dark).
 * Needs the app running in sandbox mode against a LOCAL database, like the e2e suite:
 *   pnpm exec playwright test --config scripts/how-screens/playwright.config.ts --trace off
 */
export default defineConfig({
  testDir: '.',
  testMatch: 'capture.ts',
  globalSetup: '../../tests/e2e/global-setup.ts',
  workers: 1,
  timeout: 300_000,
  reporter: [['list']],
  use: { baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100', trace: 'off' },
  projects: [{ name: 'phone', use: { ...devices['Pixel 7'], colorScheme: 'light' } }],
});
