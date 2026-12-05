import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 45 * 60_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    channel: 'msedge', // system Edge: no browser download needed on the dev machine
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
});
