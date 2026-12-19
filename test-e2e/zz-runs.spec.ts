// Agent runs (0.15.0), against a real `dfly runner` (run.sh starts one with the fake agent, local executor):
// Start run from the issue page and the run handed back, Stop, a never-touch refusal in Waiting on you, an assigner
// starting a run with a reason, pause and resume, and a live run in the Factory. Uses its own project, RUN.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function signedIn(browser: Browser, opts: { viewport?: { width: number; height: number }; touch?: boolean } = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? DESKTOP, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU', hasTouch: opts.touch, isMobile: opts.touch,
  });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 40[39]/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => void d.accept());
  return { ctx, page, problems };
}

async function api(page: Page, method: string, path: string, body?: unknown, token = TOKEN) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status(), body: await res.json() };
}

const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}`, fullPage: true, animations: 'disabled' });

/** Project RUN (made once): two pool agents, an assigner, runs on with the fake agent. */
async function project(page: Page) {
  if ((await api(page, 'GET', '/projects/RUN')).status === 200) return;
  await api(page, 'POST', '/projects', { key: 'RUN', name: 'Agent runs', description: 'Runs worked by the e2e runner.' });
  for (const u of ['run-a', 'run-b', 'run-assigner']) await api(page, 'POST', '/users', { username: u, kind: 'agent' });
  await api(page, 'PUT', '/projects/RUN/members', { username: 'run-a', role: 'developer' });
  await api(page, 'PUT', '/projects/RUN/members', { username: 'run-b', role: 'developer' });
  await api(page, 'PUT', '/projects/RUN/members', { username: 'run-assigner', role: 'updater' });
  const s = await api(page, 'PATCH', '/projects/RUN/runner', {
    enabled: true, adapters: ['fake'], pool: ['run-a', 'run-b'], start_runs: ['run-assigner'], never_touch: ['.github/workflows/**'], max_runs_per_day: 50,
  });
  expect(s.status).toBe(200);
}

async function issue(page: Page, summary: string) {
  const r = await api(page, 'POST', '/issues', { project: 'RUN', summary, acceptance_criteria: '- [ ] it works' });
  expect(r.status).toBe(201);
  return r.body.issue.key as string;
}

async function until(page: Page, id: number, pred: (r: any) => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = (await api(page, 'GET', `/runs/${id}`)).body.run;
    if (pred(r)) return r;
    if (Date.now() > end) throw new Error(`run ${id} stuck: ${JSON.stringify(r)}`);
    await page.waitForTimeout(500);
  }
}

test('Start run on the issue page: the fake agent works it and hands it back; issue, run and Runs pages show it', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const key = await issue(page, 'Settings toggle forgets its state');
  await page.goto(`/issues/${key}`);
  await page.getByRole('button', { name: 'Start run' }).click();
  await page.locator('#run-reason').fill('Small and Ready');
  await page.getByRole('dialog').getByRole('button', { name: 'Start run' }).click();
  await expect(page.locator('#run-reason')).toHaveCount(0);
  const id = (await api(page, 'GET', `/issues/${key}/runs`)).body.runs[0].id as number;
  const run = await until(page, id, (r) => !r.live);
  expect(run).toMatchObject({ state: 'succeeded', outcome: 'released', agent: expect.stringMatching(/^run-[ab]$/), runner: 'e2e-runner', request_reason: 'Small and Ready' });
  // Handed back without a change: the issue is as it was before the run (new, no handler), not assigned to the agent.
  expect((await api(page, 'GET', `/issues/${key}`)).body).toMatchObject({ status: 'new', handler: null, claim: null });
  await page.reload();
  await expect(page.locator(`[data-run="${id}"]`)).toBeVisible();
  await expect(page.locator(`[data-run="${id}"] [data-run-state="succeeded"]`)).toBeVisible();
  await shot(page, 'runs-issue-1440-light.png');

  await page.goto(`/runs/${id}`);
  const log = page.getByTestId('run-log');
  await expect(log).toContainText('Handed back');
  await expect(page.getByText('Small and Ready').first()).toBeVisible();
  await shot(page, 'runs-run-1440-light.png');

  await page.goto('/runs?project=RUN');
  await expect(page.locator(`[data-run="${id}"]`)).toBeVisible();
  await expect(page.locator('[data-runner="e2e-runner"]')).toBeVisible();
  await shot(page, 'runs-list-1440-light.png');
  expect(problems).toEqual([]);
  await ctx.close();

  const phone = await signedIn(browser, { viewport: PHONE, touch: true });
  await phone.page.goto(`/issues/${key}`);
  await expect(phone.page.locator(`[data-run="${id}"]`)).toBeVisible();
  await shot(phone.page, 'runs-issue-390-light.png');
  await phone.page.goto('/runs?project=RUN');
  await expect(phone.page.locator(`[data-run="${id}"]`)).toBeVisible();
  await shot(phone.page, 'runs-list-390-light.png');
  expect(phone.problems).toEqual([]);
  await phone.ctx.close();
});

test('A live run shows in the Factory as a loop with its badge; Stop on the run page ends it cancelled', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const key = await issue(page, 'Long-running investigation');
  const run = (await api(page, 'POST', `/issues/${key}/runs`, { model: 'sleep', reason: 'Watch it in the Factory' })).body;
  await until(page, run.id, (r) => r.state === 'running');
  await page.goto('/factory?project=RUN');
  await expect(page.locator(`[data-loop-run="${run.id}"]`)).toBeVisible();
  await expect(page.locator(`[data-loop-run="${run.id}"]`)).toContainText('Watch it in the Factory');
  await shot(page, 'runs-factory-1440-light.png');
  const phone = await signedIn(browser, { viewport: PHONE, touch: true });
  await phone.page.goto('/factory?project=RUN');
  await expect(phone.page.locator(`[data-loop-run="${run.id}"]`)).toBeVisible();
  await shot(phone.page, 'runs-factory-390-light.png');
  await phone.ctx.close();

  await page.goto(`/runs/${run.id}`);
  await page.getByRole('button', { name: 'Stop' }).first().click();
  const ended = await until(page, run.id, (r) => !r.live);
  expect(ended).toMatchObject({ state: 'cancelled', cancel_requested_by: 'tester' });
  expect((await api(page, 'GET', `/issues/${key}`)).body).toMatchObject({ status: 'new', handler: null, claim: null });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('A run that changes a never-touch path fails, is handed back and waits on a person', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const key = await issue(page, 'Speed up the CI workflow');
  const run = (await api(page, 'POST', `/issues/${key}/runs`, { model: 'never-touch' })).body;
  const ended = await until(page, run.id, (r) => !r.live);
  expect(ended).toMatchObject({ state: 'failed', reason: 'no_go_path', change: null });
  expect(ended.reason_detail).toContain('.github/workflows/x');
  const i = (await api(page, 'GET', `/issues/${key}`)).body;
  expect(i.tags).toContain('runner-failed');
  expect(i).toMatchObject({ status: 'new', handler: null });
  await page.goto('/waiting');
  await expect(page.getByText('Runs that need you', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(key) }).first()).toBeVisible();
  await shot(page, 'runs-waiting-1440-light.png');
  // runner-failed keeps runs off the issue until a person removes the tag.
  await page.goto(`/issues/${key}`);
  await expect(page.getByTestId('run-refusals').locator('[data-code="EXCLUDED_TAG"]')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('The assigner starts a run with a reason; agents without start_runs are refused', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const key = await issue(page, 'Typo on the about screen');
  const tok = (await api(page, 'POST', '/tokens', { username: 'run-assigner', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  expect((await api(page, 'POST', `/issues/${key}/runs`, {}, tok)).body.error.field).toBe('reason');
  const other = (await api(page, 'POST', '/tokens', { username: 'run-a', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  expect((await api(page, 'POST', `/issues/${key}/runs`, { reason: 'me too' }, other)).status).toBe(403);
  const started = await api(page, 'POST', `/issues/${key}/runs`, { reason: 'Smallest Ready issue, nothing else running' }, tok);
  expect(started.status).toBe(201);
  const ended = await until(page, started.body.id, (r) => !r.live);
  expect(ended).toMatchObject({ trigger: 'assigner', started_by: 'run-assigner', request_reason: 'Smallest Ready issue, nothing else running', state: 'succeeded' });
  await page.goto(`/runs/${started.body.id}`);
  await expect(page.getByText('Smallest Ready issue, nothing else running').first()).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Pause on the Runs page holds new runs in the queue; Resume lets them run', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  await page.goto('/runs');
  await page.getByRole('button', { name: 'Pause runs' }).click();
  await expect(page.getByTestId('runner-state')).toContainText('Paused');
  const key = await issue(page, 'Queued while paused');
  const run = (await api(page, 'POST', `/issues/${key}/runs`, {})).body;
  await page.waitForTimeout(4000);
  expect((await api(page, 'GET', `/runs/${run.id}`)).body.run.state).toBe('queued');
  await page.getByRole('button', { name: 'Resume runs' }).click();
  await expect(page.getByTestId('runner-state')).toContainText('Running');
  const ended = await until(page, run.id, (r) => !r.live);
  expect(ended.state).toBe('succeeded');
  expect(problems).toEqual([]);
  await ctx.close();
});
