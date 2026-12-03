import { defineConfig, devices } from '@playwright/test';
import { config } from 'dotenv';
import { assertLocalOrAllowed } from './scripts/local-guard.mjs';

// ENV_FILE picks the settings file: .env.local by default, .env.rehearsal for the local stack (pnpm test:local).
config({ path: process.env.ENV_FILE || '.env.local', quiet: true });
// The browser tests create accounts, bookings and files: only against a local stack unless ALLOW_REMOTE_TESTS=1.
assertLocalOrAllowed(process.env.SUPABASE_URL, 'playwright.config.ts');

const baseURL = process.env.E2E_BASE_URL || 'http://localhost:3000';

/**
 * Browser tests at phone and desktop widths. They need a running app that is
 * connected to a test Supabase project: `pnpm test:e2e` starts `pnpm dev`
 * unless E2E_BASE_URL points at an already running site. `pnpm test:local` runs
 * them against the local Supabase stack with its own dev server on port 3100.
 */
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: 'pnpm dev', url: `${baseURL}/api/health`, reuseExistingServer: true, timeout: 120_000 },
});
