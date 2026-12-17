// Factory view (0.13.0): the live diagram with an agent loop in every phase, the review gate, fixes at every GitHub
// stage (from github-fixture.ts, never the real GitHub), offline and not-built parts, the table version, pause,
// live updates, dark mode and phones. Uses its own projects, FAC and FOFF; the file sorts after the specs that count
// the seeded YT data.
import { test, expect, type Browser, type Page } from '@playwright/test';
import type { Server } from 'node:http';
import { startGitHubFixture } from './github-fixture.ts';
import { caller, seedFactory } from './factory-seed.ts';

const TOKEN = process.env.E2E_TOKEN!;
const BASE = process.env.E2E_URL ?? 'http://127.0.0.1:18095';
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

let fixture: Server;
test.beforeAll(async () => {
  fixture = await startGitHubFixture(Number(process.env.E2E_GH_PORT ?? 18097));
  await seedFactory(BASE, TOKEN);
});
test.afterAll(async () => {
  await new Promise((r) => fixture?.close(r));
});

async function open(browser: Browser, path: string, opts: { viewport?: { width: number; height: number }; dark?: boolean; touch?: boolean; reduced?: boolean } = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? DESKTOP, colorScheme: opts.dark ? 'dark' : 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU',
    hasTouch: opts.touch, isMobile: opts.touch, reducedMotion: opts.reduced ? 'reduce' : 'no-preference',
  });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(path);
  return { ctx, page, problems };
}
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** Screenshots with motion stopped (the page's own pause), so they are stable. */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.querySelector('.factory')?.setAttribute('data-paused', ''));
  await page.screenshot({ path: `${SHOTS}/${name}`, fullPage: true, animations: 'disabled' });
}

test('diagram: every stage from live data, loops in each phase, review gate, GitHub lanes, links', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FAC');
  await expect(page.getByRole('heading', { name: 'Stage 1: Context' })).toBeVisible();
  for (const h of ['People in charge', 'Stage 2: Act', 'review gate', 'Stage 3: Verify', 'Self-healing', 'Stage 4: Learn'])
    await expect(page.getByRole('heading', { name: h })).toBeVisible();

  const queue = page.getByRole('list', { name: 'Queue, most urgent first' });
  await expect(queue.getByRole('link').first()).toContainText('Login loop after token expiry');
  await expect(queue.getByRole('link', { name: /more in the queue/ })).toBeVisible();

  const loops = page.getByRole('list', { name: 'Active claims' }).getByRole('listitem');
  await expect(loops).toHaveCount(4);
  for (const [summary, phase] of [['Pull to refresh', 'context'], ['Timezone shifts', 'act'], ['Retry failed uploads', 'verify'], ['Keyboard covers', 'review']])
    await expect(loops.filter({ hasText: summary })).toContainText(`Phase: ${phase}`);
  await expect(loops.filter({ hasText: 'Keyboard covers' })).toContainText('sam · reviewing');

  const review = page.getByRole('list', { name: 'Waiting for review' });
  await expect(review.getByRole('link')).toHaveCount(2);
  await expect(page.getByText('2 fixes ready to push wait on a person')).toBeVisible();

  const lane = (s: string) => page.locator(`[data-lane="${s}"]`);
  await expect(lane('ready_to_push')).toContainText('Draft lost when switching tabs');
  await expect(lane('ready_to_push')).toContainText('not on GitHub yet');
  await expect(lane('in_pr')).toContainText('checks pass');
  await expect(lane('in_pr').getByRole('link', { name: /#42/ })).toHaveAttribute('href', 'https://github.com/acme/app/pull/42');
  await expect(lane('merged')).toContainText('Empty state shows a spinner forever');
  await expect(lane('shipped')).toContainText('in v2.4.0');
  await expect(lane('shipped')).toContainText('version 2.4.0 released');
  await expect(page.getByText('acme/app', { exact: true })).toBeVisible();

  // Parts with no data source say so; none hides.
  await expect(page.locator('[data-part-status="not_built"]')).toHaveCount(5); // runner, sign-off, deploys, lessons, intake
  await expect(page.locator('[data-part-status="offline"]')).toHaveCount(0);
  expect(await noSideways(page)).toBe(0);
  await shot(page, 'factory-1440-light.png');

  // Everything is a link to its issue.
  await loops.filter({ hasText: 'Timezone shifts' }).getByRole('link').first().click();
  await expect(page).toHaveURL(/\/issues\/FAC-\d+$/);
  await expect(page.getByRole('heading', { name: /Timezone shifts due dates/ })).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('pause animation, keyboard, and reduced motion', async ({ browser }) => {
  const { ctx, page } = await open(browser, '/factory?project=FAC');
  const pause = page.getByRole('button', { name: 'Pause animation' });
  await expect(pause).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.factory')).not.toHaveAttribute('data-paused', '');
  const playing = await page.locator('.factory-orbit').first().evaluate((el) => getComputedStyle(el).animationPlayState);
  expect(playing).toBe('running');
  await pause.click();
  await expect(page.getByRole('button', { name: 'Play animation' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.factory')).toHaveAttribute('data-paused', '');
  expect(await page.locator('.factory-orbit').first().evaluate((el) => getComputedStyle(el).animationPlayState)).toBe('paused');
  // Remembered across visits.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Play animation' })).toBeVisible();
  await page.getByRole('button', { name: 'Play animation' }).click();

  // Issue chips are reachable from the keyboard.
  const first = page.getByRole('list', { name: 'Queue, most urgent first' }).getByRole('link').first();
  await first.focus();
  await expect(first).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('list', { name: 'Queue, most urgent first' }).getByRole('link').nth(1)).toBeFocused();
  await ctx.close();

  const r = await open(browser, '/factory?project=FAC', { reduced: true });
  await expect(r.page.getByRole('button', { name: /Motion off/ })).toBeDisabled();
  expect(await r.page.locator('.factory-orbit').first().evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await r.ctx.close();
});

test('table version: the same data as text, for screen readers and keyboards', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FAC');
  await page.getByRole('radio', { name: 'Table' }).click();
  await expect(page).toHaveURL(/view=table/);
  const t = page.getByTestId('factory-table');
  await expect(t.getByRole('table', { name: 'Queue, most urgent first' }).getByRole('row')).toHaveCount(13); // header + 12
  const claims = t.getByRole('table', { name: 'Active claims' });
  await expect(claims.getByRole('row', { name: /Retry failed uploads.*gemini \(agent\).*verify/ })).toBeVisible();
  await expect(t.getByRole('table', { name: 'Resolved fixes by where they are' }).getByRole('row', { name: /Calls drop.*In a pull request.*PR #42, checks pass, approved/ })).toBeVisible();
  await expect(t).toContainText('Sign-off: Not built yet: sign-off by a person');
  await expect(t).not.toContainText('Not built yet: Not built yet');
  await shot(page, 'factory-table-1440-light.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('offline and not-built parts: a project without GitHub', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FOFF');
  await expect(page.getByRole('heading', { name: 'Stage 1: Context' })).toBeVisible();
  const offline = page.locator('[data-part-status="offline"]');
  // The GitHub notice and the three lanes only GitHub can fill.
  await expect(offline).toHaveCount(4);
  await expect(offline.first()).toContainText('GitHub not connected');
  for (const s of ['ready_to_push', 'in_pr', 'merged']) await expect(page.locator(`[data-lane="${s}"]`)).toContainText('Offline: needs GitHub');
  await expect(page.locator('[data-lane="ready_to_push"]')).not.toContainText('None');
  await expect(page.getByText('Not tracked (1)')).toBeVisible();
  await expect(page.locator('[data-part-status="not_built"]')).toHaveCount(5);
  await expect(page.getByText('No working agreement yet')).toBeVisible();
  await shot(page, 'factory-offline-1440-light.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('live: a new claim appears without a reload', async ({ browser }) => {
  const { ctx, page } = await open(browser, '/factory?project=FOFF');
  const loops = page.getByRole('list', { name: 'Active claims' }).getByRole('listitem');
  await expect(loops).toHaveCount(1);
  const a = caller(BASE, TOKEN);
  const made = await a('POST', '/issues', { project: 'FOFF', summary: 'Picked up while watching' });
  await a('POST', `/issues/${made.issue.key}/claim`, {});
  // The page polls every 15 s.
  await expect(loops).toHaveCount(2, { timeout: 25_000 });
  await expect(loops.filter({ hasText: 'Picked up while watching' })).toContainText('Phase: context');
  await ctx.close();
});

test('dark mode', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FAC', { dark: true });
  await expect(page.getByRole('list', { name: 'Active claims' }).getByRole('listitem')).toHaveCount(4);
  await shot(page, 'factory-1440-dark.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('phone: a stacked flow that reads top to bottom, reached from the Board', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/board?project=FAC', { viewport: PHONE, touch: true });
  await page.getByRole('link', { name: 'Factory', exact: true }).click();
  await expect(page).toHaveURL(/\/factory\?project=FAC/);
  await expect(page.getByRole('list', { name: 'Active claims' }).getByRole('listitem')).toHaveCount(4);
  expect(await noSideways(page)).toBe(0);
  // Stages are stacked in order.
  const tops = await Promise.all(['Stage 1: Context', 'Stage 2: Act', 'review gate', 'Stage 3: Verify', 'Self-healing', 'Stage 4: Learn'].map((n) =>
    page.getByRole('heading', { name: n }).evaluate((el) => el.getBoundingClientRect().top + window.scrollY),
  ));
  expect([...tops].sort((x, y) => x - y)).toEqual(tops);
  await expect(page.getByText('↺ back into 1 Context')).toBeVisible();
  await shot(page, 'factory-390-light.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('project page: managers set the GitHub repository', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/projects/FOFF?tab=team');
  const form = page.getByRole('form', { name: 'GitHub repository' });
  await form.getByLabel('Repository (owner/name)').fill('not a repo');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/GitHub repository as "owner\/name"/)).toBeVisible();
  await form.getByLabel('Repository (owner/name)').fill('acme/app');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('GitHub repository set to acme/app')).toBeVisible();
  expect((await caller(BASE, TOKEN)('GET', '/projects/FOFF')).github).toEqual({ repo: 'acme/app', default_branch: null });
  // Put it back so the offline test stays offline on reruns.
  await caller(BASE, TOKEN)('PATCH', '/projects/FOFF', { github_repo: null });
  expect(problems.filter((p) => !p.includes('400'))).toEqual([]);
  await ctx.close();
});
