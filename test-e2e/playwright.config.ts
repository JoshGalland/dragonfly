import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: './results',
  globalSetup: './seed.ts',
  use: {
    baseURL: process.env.E2E_URL ?? 'http://127.0.0.1:18095',
    browserName: 'chromium',
    trace: 'retain-on-failure',
    actionTimeout: 15_000,
  },
});
