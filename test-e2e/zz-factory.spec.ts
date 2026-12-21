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

  // Sign-off (0.12.0) is live: waiting requests with who asked and why, recent decisions, each linking to its issue.
  const so = page.getByTestId('factory-signoff');
  await expect(so).toHaveAttribute('data-part-status', 'live');
  await expect(so).toContainText('2 waiting');
  await expect(so).toContainText('A person approves #release, Migration');
  const waiting = so.getByRole('list', { name: 'Waiting for sign-off' }).getByRole('listitem');
  await expect(waiting).toHaveCount(2);
  await expect(waiting.first()).toContainText('Badge count stays after reading');
  await expect(waiting.first()).toContainText(/codex asked .* · tag release/);
  await expect(waiting.nth(1)).toContainText(/gemini asked .* · category Migration/);
  const decided = so.getByRole('list', { name: 'Recent sign-off decisions' }).getByRole('listitem');
  await expect(decided).toHaveCount(2);
  await expect(decided.filter({ hasText: 'approved by sam' })).toHaveCount(1);
  await expect(decided.filter({ hasText: 'declined by sam' })).toHaveCount(1);
  await expect(so.getByRole('link', { name: 'Decide in Waiting on you' })).toHaveAttribute('href', '/waiting');
  // The Definition of Done on review and ready-to-push items: met, or how many rules fail.
  const badge = review.locator('a[title*="Badge count"]');
  await expect(badge.locator('[data-done]')).toHaveAttribute('data-done', 'failing');
  await expect(badge.getByLabel('sign-off pending')).toBeVisible();
  await expect(lane('ready_to_push').locator('[data-done]')).toHaveCount(2);

  // Parts with no data source say so; none hides.
  await expect(page.locator('[data-part-status="not_built"]')).toHaveCount(1); // deploys (the runner is live: the e2e runner is up)
  // Failure intake is offline until a failure report arrives: this project's repeat reports carry only a fingerprint.
  await expect(page.locator('[data-part-status="offline"]')).toHaveCount(1);
  await expect(page.locator('[data-part-status="offline"]')).toContainText('No failure reports yet');
  await expect(page.locator('[data-part="lessons"]')).toContainText('0 lessons');
  expect(await noSideways(page)).toBe(0);
  await shot(page, 'factory-1440-light.png');
  // The review gate on its own (clipped from the full page, so the sticky header doesn't cover it).
  await page.evaluate(() => window.scrollTo(0, 0));
  const box = (await page.locator('section[aria-labelledby="f-review"]').boundingBox())!;
  await page.screenshot({ path: `${SHOTS}/factory-review-gate-1440-light.png`, fullPage: true, animations: 'disabled', clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 } });

  // Everything is a link to its issue.
  await loops.filter({ hasText: 'Timezone shifts' }).getByRole('link').first().click();
  await expect(page).toHaveURL(/\/issues\/FAC-\d+$/);
  await expect(page.getByRole('heading', { name: /Timezone shifts due dates/ })).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('communication: messages per day, asks, releases without a handoff, who is not reading', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FAC');
  const c = page.getByTestId('factory-communication');
  await expect(c).toHaveAttribute('data-part-status', 'live');
  await expect(page.getByRole('heading', { name: 'Communication', exact: true })).toBeVisible();
  // Ticket threads also carry the sign-off and ask notices, so take that count from the API; the seed posts one channel
  // message and one direct message.
  const api = (await caller(BASE, TOKEN)('GET', '/factory?project=FAC')).communication;
  expect(api.messages.threads).toBeGreaterThanOrEqual(6);
  await expect(c).toContainText(`${api.messages.threads}in ticket threads`);
  await expect(c).toContainText('1in channels');
  await expect(c).toContainText('1direct');
  await expect(c.getByRole('img', { name: /messages per day/i })).toBeVisible();
  await expect(c).toContainText('2asks opened1answered1open');
  await expect(c.getByRole('link', { name: /Pick an analytics provider/ })).toBeVisible(); // the oldest open ask
  const released = c.getByRole('list', { name: 'Released without a handoff note' }).getByRole('listitem');
  await expect(released).toHaveCount(1);
  await expect(released.first()).toContainText('Tooltip flickers on hover');
  await expect(released.first()).toContainText('gemini');
  await expect(c).toContainText('No unread mentions older than a day');
  await page.evaluate(() => window.scrollTo(0, 0));
  const box = (await c.boundingBox())!;
  await page.evaluate(() => document.querySelector('.factory')?.setAttribute('data-paused', ''));
  await page.screenshot({ path: `${SHOTS}/factory-communication-1440-light.png`, fullPage: true, animations: 'disabled', clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 } });
  // The table version has the same numbers.
  await page.getByRole('radio', { name: 'Table' }).click();
  const t = page.getByTestId('factory-table');
  await expect(t.getByRole('heading', { name: 'Communication', exact: true })).toBeVisible();
  await expect(t.getByRole('table', { name: 'Releases without a handoff note' }).getByRole('row', { name: /Tooltip flickers on hover.*gemini/ })).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('pause animation, keyboard, and reduced motion'
, async ({ browser }) => {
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
  await expect(t).toContainText('Sign-off: Live');
  const so = t.getByRole('table', { name: 'Sign-off: waiting and recently decided' });
  await expect(so.getByRole('row', { name: /Badge count stays after reading.*Waiting.*codex.*tag release/ })).toBeVisible();
  await expect(so.getByRole('row', { name: /Declined by sam: Show the size limit in the UI first/ })).toBeVisible();
  await expect(t.getByRole('table', { name: 'Waiting for review' }).getByRole('row', { name: /Badge count.*No commit recorded.*sign-off pending/ })).toBeVisible();
  await expect(t).not.toContainText('Not built yet: Not built yet');
  await shot(page, 'factory-table-1440-light.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('offline and not-built parts: a project without GitHub', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FOFF');
  await expect(page.getByRole('heading', { name: 'Stage 1: Context' })).toBeVisible();
  const offline = page.locator('[data-part-status="offline"]');
  // The GitHub notice, the three lanes only GitHub can fill, sign-off (this project asks for none) and failure intake.
  await expect(offline).toHaveCount(6);
  await expect(offline.filter({ hasText: 'GitHub not connected' })).toHaveCount(1);
  for (const s of ['ready_to_push', 'in_pr', 'merged']) await expect(page.locator(`[data-lane="${s}"]`)).toContainText('Offline: needs GitHub');
  await expect(page.locator('[data-lane="ready_to_push"]')).not.toContainText('None');
  await expect(page.getByText('Not tracked (1)')).toBeVisible();
  await expect(page.locator('[data-part-status="not_built"]')).toHaveCount(1); // deploys (the e2e runner is up)
  await expect(offline.filter({ hasText: 'Sign-off' })).toContainText('no tags or categories need sign-off');
  await expect(page.getByText('No working agreement yet')).toBeVisible();
  await shot(page, 'factory-offline-1440-light.png');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('choosing another project shows that project, and back again', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/factory?project=FAC');
  await expect(page.getByText('Live data from FAC')).toBeVisible();
  await page.getByLabel('Project').selectOption('FOFF');
  await expect(page).toHaveURL(/project=FOFF/);
  await expect(page.getByText('Live data from FOFF')).toBeVisible();
  await expect(page.locator('[data-part-status="offline"]').filter({ hasText: 'GitHub not connected' })).toHaveCount(1);
  await page.getByLabel('Project').selectOption('FAC');
  await expect(page.getByText('Live data from FAC')).toBeVisible();
  await expect(page.locator('[data-part-status="offline"]').filter({ hasText: 'GitHub not connected' })).toHaveCount(0);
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
