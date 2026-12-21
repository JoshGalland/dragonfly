// Failure intake and lessons (DF-15, DF-13): crash reports with an app version show on the ticket and on the Factory,
// a crash from a version older than the fix leaves the ticket fixed, and a lesson note comes back through recall on a
// related ticket. Uses its own project, INT.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';

async function api(page: Page, method: string, path: string, body?: unknown) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status(), body: await res.json() };
}

async function open(browser: Browser, path: string, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport, timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(path);
  return { ctx, page, problems };
}

const crash = (over: Record<string, unknown>) => ({
  project: 'INT', summary: 'Crash in the audio thread', severity: 'crash', fingerprint: 'crash:android:sigsegv:audio',
  error: { type: 'SIGSEGV', stack: 'App+0x1a2b3\nApp+0x99f0\nlibc.so+0x4410' }, ...over,
});

test('crash reports, the older-version rule, lessons and recall', async ({ browser }) => {
  const { ctx, page, problems } = await open(browser, '/healthz');
  if ((await api(page, 'GET', '/projects/INT')).status !== 200) {
    expect((await api(page, 'POST', '/projects', { key: 'INT', name: 'Intake', description: 'Failure intake.' })).status).toBe(201);
    await api(page, 'POST', '/projects/INT/versions', { name: '0.2.0' });
  }
  const run = Date.now().toString(36);
  const fp = `crash:android:sigsegv:audio:${run}`;
  const first = await api(page, 'POST', '/issues', crash({ fingerprint: fp, app_version: '0.1.0 (12)', occurrence_key: `line-1-${run}` }));
  expect(first.status).toBe(201);
  const key = first.body.issue.key as string;
  // The same report imported again is not counted.
  expect((await api(page, 'POST', '/issues', crash({ fingerprint: fp, app_version: '0.1.0 (12)', occurrence_key: `line-1-${run}` }))).body.already_counted).toBe(true);
  await api(page, 'POST', `/issues/${key}/notes`, { kind: 'fix', body: 'The audio thread read the buffer after it was freed; it now holds a reference.' });
  await api(page, 'POST', `/issues/${key}/notes`, { kind: 'lesson', body: `Audio buffers must be reference-counted across threads (${run}).` });
  expect((await api(page, 'POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed', fixed_version: '0.2.0' })).status).toBe(200);
  // A crash from a build older than the fix: counted, not reopened.
  const late = await api(page, 'POST', '/issues', crash({ fingerprint: fp, app_version: '0.1.0 (12)', occurrence_key: `line-2-${run}` }));
  expect(late.body).toMatchObject({ deduplicated: true, older_version: true, regression: false });
  expect(late.body.issue.status).toBe('resolved');

  // The ticket page: failure reports with their version, and the lesson note.
  await page.goto(`/issues/${key}`);
  await expect(page.getByRole('heading', { name: /Crash in the audio thread/ })).toBeVisible();
  await expect(page.getByText('Failure reports')).toBeVisible();
  await expect(page.getByText('0.1.0 (12) ×2')).toBeVisible();
  await expect(page.getByText(`Audio buffers must be reference-counted across threads (${run}).`)).toBeVisible();
  await expect(page.getByText('older than the fix in 0.2.0: not reopened')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/intake-ticket-1440.png`, fullPage: true });

  // Recall: a new ticket about the same thing gets the fixed one back, with its fix note and lesson, on claim.
  const sibling = (await api(page, 'POST', '/issues', { project: 'INT', summary: 'Crash in the audio thread on iOS' })).body.issue.key as string;
  const claim = await api(page, 'POST', `/issues/${sibling}/claim`, {});
  expect(claim.status).toBe(200);
  expect(claim.body.recall.tickets.map((t: any) => t.key)).toContain(key);
  expect(JSON.stringify(claim.body.recall)).toContain(`reference-counted across threads (${run})`);

  // The Factory: intake and lessons are live for this project.
  await page.goto('/factory?project=INT');
  const intake = page.locator('[data-part="intake"]');
  await expect(intake).toContainText(/failure reports? in 30 days/);
  await expect(intake).toContainText('from versions older than the fix');
  await expect(page.locator('[data-part="lessons"]')).toContainText(/lessons?/);
  await expect(page.locator('[data-part-status="not_built"]')).toHaveCount(1); // deploy records
  await page.screenshot({ path: `${SHOTS}/intake-factory-1440.png`, fullPage: true });

  // A phone: nothing scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/factory?project=INT');
  await expect(page.locator('[data-part="intake"]')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  await page.screenshot({ path: `${SHOTS}/intake-factory-390.png`, fullPage: true });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('the note form offers Lesson', async ({ browser }) => {
  const { ctx, page } = await open(browser, '/healthz');
  const key = (await api(page, 'POST', '/issues', { project: 'INT', summary: 'A ticket to note on' })).body.issue.key as string;
  await page.goto(`/issues/${key}`);
  await expect(page.locator('select').filter({ has: page.locator('option[value="lesson"]') })).toHaveCount(1);
  await ctx.close();
});
