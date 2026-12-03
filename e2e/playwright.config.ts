import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? 18181);

/**
 * Browser tests against a real server (built beforehand: frontend, then `cargo build`).
 * One worker: the tests share accounts, and the server allows one compile per user at a time.
 */
export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: './start-server.sh',
    url: `http://127.0.0.1:${port}/api/config`,
    env: { E2E_PORT: String(port) },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
