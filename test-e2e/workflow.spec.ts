// Flow (0.9.0): WIP limits on the board and in project setup, readiness on cards and the issue page, and the review
// stage (request review as one person, approve as another). Uses its own project, FLOW, so the YT fixtures stay as
// ui.spec.ts expects them; the file name sorts after ui.spec.ts so it runs last.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function signedInPage(browser: Browser, token = TOKEN, viewport = DESKTOP) {
  const ctx = await browser.newContext({ viewport, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), token);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return { ctx, page, problems };
}

async function api(page: Page, method: string, path: string, body?: unknown, token = TOKEN) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

/** Project FLOW with sam (a person) and claude-code (an agent) as developers; made once per run. */
async function flowProject(page: Page) {
  const p = await api(page, 'GET', '/projects/FLOW');
  if (p.key) return;
  await api(page, 'POST', '/projects', { key: 'FLOW', name: 'Flow checks', description: 'WIP limits, readiness and review.' });
  await api(page, 'PUT', '/projects/FLOW/members', { username: 'sam', role: 'developer' });
  await api(page, 'PUT', '/projects/FLOW/members', { username: 'claude-code', role: 'developer' });
}

test('board: WIP limits per column, over-limit highlight, and limits set in project setup', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await flowProject(page);
  for (const s of ['WIP: first', 'WIP: second', 'WIP: third']) await api(page, 'POST', '/issues', { project: 'FLOW', summary: s });
  await api(page, 'PATCH', '/projects/FLOW', { wip_limits: { new: 2, confirmed: 1 } });

  await page.goto('/board?project=FLOW');
  const col = (name: string) => page.getByRole('region', { name: `${name} column` });
  await expect(col('Review')).toBeVisible();
  const newWip = col('New').locator('[data-wip]');
  await expect(newWip).toHaveText(/^3 \/ 2/);
  await expect(newWip).toHaveAttribute('data-wip', 'over');
  await expect(col('Confirmed').locator('[data-wip]')).toHaveText(/^0 \/ 1/);
  await expect(col('Confirmed').locator('[data-wip]')).toHaveAttribute('data-wip', 'ok');
  await expect(col('Assigned').locator('[data-wip]')).toHaveCount(0); // no limit: a plain count
  await page.screenshot({ path: `${SHOTS}/board-wip-1440-light.png`, animations: 'disabled' });

  // Two cards into Confirmed (limit 1): the second move goes through with a warning, and the header turns red.
  await col('New').locator('article').filter({ hasText: 'WIP: first' }).dragTo(col('Confirmed'));
  await expect(col('Confirmed').locator('[data-wip]')).toHaveText(/^1 \/ 1/);
  await col('New').locator('article').filter({ hasText: 'WIP: second' }).dragTo(col('Confirmed'));
  await expect(page.getByText(/FLOW confirmed column is now over its WIP limit \(2 of 1\)/)).toBeVisible();
  await expect(col('Confirmed').locator('[data-wip]')).toHaveAttribute('data-wip', 'over');
  await expect(newWip).toHaveAttribute('data-wip', 'ok');

  // Setup: a manager raises the Confirmed limit and switches to enforce.
  await page.goto('/projects/FLOW?tab=team');
  const flow = page.getByRole('form', { name: 'WIP limits' });
  await expect(flow.getByText('2 of 1')).toBeVisible();
  await flow.getByLabel('Confirmed', { exact: true }).fill('3');
  await flow.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('WIP limits saved')).toBeVisible();
  await expect(flow.getByText('2 of 3')).toBeVisible();
  await page.getByRole('radio', { name: 'Refuse agents' }).click();
  await expect(page.getByText('Agents are now refused moves into a full column')).toBeVisible();
  const p = await api(page, 'GET', '/projects/FLOW');
  expect(p.flow).toMatchObject({ wip_limits: { new: 2, confirmed: 3 }, wip_mode: 'enforce' });
  await page.screenshot({ path: `${SHOTS}/project-flow-1440-light.png`, animations: 'disabled', fullPage: true });

  // Phone: the column tabs show count / limit.
  const phone = await signedInPage(browser, TOKEN, PHONE);
  await phone.page.goto('/board?project=FLOW');
  await expect(phone.page.getByRole('tab', { name: /Confirmed/ }).locator('[data-wip]')).toHaveText(/^2 \/ 3/);
  await api(page, 'PATCH', '/projects/FLOW', { wip_limits: { new: null, confirmed: null }, wip_mode: 'warn' });
  expect([...problems, ...phone.problems]).toEqual([]);
  await phone.ctx.close();
  await ctx.close();
});

test('readiness: indicator on cards and the issue page, acceptance criteria edited in the app', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await flowProject(page);
  const ready = (await api(page, 'POST', '/issues', { project: 'FLOW', summary: 'Ready: has criteria', acceptance_criteria: '- [ ] Calls survive 30 s idle\n- [x] Logged' })).issue.key;
  const vague = (await api(page, 'POST', '/issues', { project: 'FLOW', summary: 'Ready: no criteria yet' })).issue.key;

  await page.goto('/board?project=FLOW');
  const card = (text: string) => page.locator('section[aria-label$=" column"] article').filter({ hasText: text });
  await expect(card('Ready: has criteria').locator('[data-ready]')).toHaveAttribute('data-ready', 'yes');
  await expect(card('Ready: has criteria').locator('[data-ready]')).toHaveText('Ready');
  // Without the Ready gate, cards that aren't ready stay quiet; with it, they say so.
  await expect(card('Ready: no criteria yet').locator('[data-ready]')).toHaveCount(0);
  await api(page, 'PATCH', '/projects/FLOW', { require_ready: true });
  await page.reload();
  const notReady = card('Ready: no criteria yet').locator('[data-ready]');
  await expect(notReady).toHaveAttribute('data-ready', 'no');
  await expect(notReady).toHaveAttribute('title', /no acceptance criteria yet/);

  // Issue page: the reasons, then acceptance criteria added in place make it Ready.
  await page.goto(`/issues/${vague}`);
  const section = page.getByRole('region', { name: 'Readiness' });
  await expect(section).toHaveAttribute('data-ready', 'no');
  await expect(section).toContainText('Not ready');
  await expect(section).toContainText('No acceptance criteria yet');
  await expect(section).toContainText('FLOW hands agents only Ready tickets');
  await page.getByRole('button', { name: 'Add acceptance criteria' }).click();
  await page.getByRole('textbox', { name: 'Acceptance criteria', exact: true }).fill('- [ ] The banner explains why');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'acceptance criteria saved' })).toBeAttached();
  await expect(section).toHaveAttribute('data-ready', 'yes');
  await expect(page.getByRole('heading', { name: 'Acceptance criteria' })).toBeVisible();
  await expect(page.getByText('☐ The banner explains why')).toBeVisible();
  await page.goto(`/issues/${ready}`);
  await expect(page.getByRole('region', { name: 'Readiness' })).toContainText('Ready');
  await page.screenshot({ path: `${SHOTS}/issue-ready-1440-light.png`, animations: 'disabled' });
  await api(page, 'PATCH', '/projects/FLOW', { require_ready: false });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('review: request review in the app, the author cannot approve, another developer approves', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await flowProject(page);
  const key = (await api(page, 'POST', '/issues', { project: 'FLOW', summary: 'Review: reconnect after BLE drop' })).issue.key;
  await api(page, 'POST', `/issues/${key}/claim`, {});

  await page.goto(`/issues/${key}`);
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Request review' }).click();
  await page.getByLabel('What to look at').fill('Reconnect now retries **three** times; see `ble/reconnect.test.ts`.');
  await page.getByRole('dialog').getByRole('button', { name: 'Request review' }).click();
  await expect(page.getByText(`${key} is waiting for review`)).toBeVisible();
  const banner = page.getByRole('region', { name: 'Review' });
  await expect(banner).toContainText('Waiting for review');
  await expect(banner).toContainText('Someone else has to review it');
  await expect(banner.locator('strong')).toHaveText('three');
  // The author gets no Review button, and the server refuses a self-approval through the board too.
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(0);
  const self = await api(page, 'POST', `/issues/${key}/transition`, { status: 'resolved' });
  expect(self.error.code).toBe('OWN_WORK');
  await page.screenshot({ path: `${SHOTS}/issue-in-review-1440-light.png`, animations: 'disabled' });

  // Sam reviews it in the app and approves.
  const sam = await signedInPage(browser, process.env.E2E_SAM_TOKEN!);
  await sam.page.goto('/board?project=FLOW');
  const reviewCol = sam.page.getByRole('region', { name: 'Review column' });
  await expect(reviewCol.locator('article').filter({ hasText: 'reconnect after BLE drop' })).toBeVisible();
  await sam.page.goto(`/issues/${key}`);
  await sam.page.getByRole('button', { name: 'Review', exact: true }).click();
  const dialog = sam.page.getByRole('dialog');
  await expect(dialog).toContainText('tester asked for review');
  await expect(dialog.getByRole('radio', { name: 'Approve' })).toHaveAttribute('aria-checked', 'true');
  // Requesting changes needs a note.
  await dialog.getByRole('radio', { name: 'Request changes' }).click();
  await expect(dialog.getByRole('button', { name: 'Request changes' })).toBeDisabled();
  await dialog.getByRole('radio', { name: 'Approve' }).click();
  await dialog.getByLabel('Note').fill('Ran the reconnect test on two phones; good.');
  await dialog.getByRole('button', { name: 'Approve and resolve' }).click();
  await expect(sam.page.getByText(`Approved: ${key} is resolved`)).toBeVisible();
  await expect(sam.page.getByRole('region', { name: 'Review' })).toHaveCount(0);
  const tl = sam.page.getByRole('list', { name: 'Timeline' });
  await expect(tl.locator('[data-timeline="review"]').filter({ hasText: 'sam approved the work' })).toContainText('Ran the reconnect test on two phones');
  await expect(tl.locator('[data-timeline="review"]').filter({ hasText: 'tester asked for a review' })).toContainText('three');
  const issue = await api(sam.page, 'GET', `/issues/${key}`);
  expect(issue).toMatchObject({ status: 'resolved', resolution: 'fixed', handler: 'tester' });
  expect(issue.reviews[0]).toMatchObject({ requested_by: 'tester', outcome: 'approved', reviewer: 'sam' });
  await sam.page.screenshot({ path: `${SHOTS}/issue-reviewed-1440-light.png`, animations: 'disabled', fullPage: true });
  expect([...problems, ...sam.problems]).toEqual([]);
  await sam.ctx.close();
  await ctx.close();
});
