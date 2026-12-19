// Creating a project from the Projects page, and one place for its repository (0.15.1). Run with ./test-e2e/run.sh.
// Runs last: it adds a project, which other specs' project lists don't expect.
import { test, expect } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const DESKTOP = { width: 1440, height: 900 };

test('an admin creates a project with New project; its Setup tab has Repos and no second GitHub box', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: DESKTOP, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

  await page.goto('/projects');
  await page.getByRole('button', { name: 'New project' }).click();
  const sheet = page.getByRole('dialog', { name: 'New project' });
  await sheet.getByLabel('Name').fill('Garden Tools');
  // The key is suggested from the name, and can be typed over.
  await expect(sheet.getByLabel('Key')).toHaveValue('GT');
  await sheet.getByLabel('Key').fill('gt2');
  await expect(sheet.getByLabel('Key')).toHaveValue('GT2');
  await sheet.getByLabel('Description (optional)').fill('Tools for the garden');
  await sheet.getByRole('button', { name: 'Create' }).click();

  await expect(page).toHaveURL(/\/projects\/GT2$/);
  await expect(page.getByRole('heading', { name: 'Garden Tools' })).toBeVisible();

  await page.goto('/projects/GT2?tab=team');
  await expect(page.getByText('Repos', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('GitHub (Factory only)')).toHaveCount(0);
  await expect(page.getByLabel('Repository (owner/name)')).toHaveCount(0);

  // The same key again is refused with the server's reason.
  await page.goto('/projects');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByRole('dialog', { name: 'New project' }).getByLabel('Name').fill('Garden Tools again');
  await page.getByRole('dialog', { name: 'New project' }).getByLabel('Key').fill('GT2');
  await page.getByRole('dialog', { name: 'New project' }).getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText(/already exists/)).toBeVisible();

  expect(problems).toEqual([]);
  await ctx.close();
});
