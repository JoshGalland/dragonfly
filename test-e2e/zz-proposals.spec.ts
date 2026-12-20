// Skill change proposals (DF-45): an agent proposes an edit to a project skill; a manager (a person) sees it under
// Skill changes in Waiting on you, reads the diff, approves it, and the skill shows the new revision from the proposal.
// A second proposal is rejected with a reason. Uses its own project, SKP, so the lists hold only these proposals.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';

async function api(page: Page, method: string, path: string, body?: unknown, token = TOKEN) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status(), body: await res.json() };
}

/** Project SKP with a manager (a person) and an agent developer; returns their tokens. */
async function world(browser: Browser) {
  const setup = await browser.newContext();
  const admin = await setup.newPage();
  await admin.goto('/healthz');
  if ((await api(admin, 'GET', '/projects/SKP')).status !== 200) {
    expect((await api(admin, 'POST', '/projects', { key: 'SKP', name: 'Skill proposals', description: 'Proposals.' })).status).toBe(201);
    await api(admin, 'POST', '/users', { username: 'skp-boss', kind: 'human' });
    await api(admin, 'PUT', '/projects/SKP/members', { username: 'skp-boss', role: 'manager' });
    await api(admin, 'POST', '/users', { username: 'skp-bot', kind: 'agent' });
    await api(admin, 'PUT', '/projects/SKP/members', { username: 'skp-bot', role: 'developer' });
  }
  const boss = (await api(admin, 'POST', '/tokens', { username: 'skp-boss', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  const bot = (await api(admin, 'POST', '/tokens', { username: 'skp-bot', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  const keys: string[] = [];
  for (const summary of ['Release tagged without notes', 'Release notes missing again']) {
    const k = (await api(admin, 'POST', '/issues', { project: 'SKP', summary })).body.issue.key as string;
    await api(admin, 'POST', `/issues/${k}/transition`, { status: 'resolved', resolution: 'fixed' });
    keys.push(k);
  }
  const name = `release-${Date.now().toString(36)}`;
  const skill = (
    await api(admin, 'POST', '/skills', {
      name, project: 'SKP', description: 'Use when cutting a release', body: '# Release\n\n1. Bump the version\n2. Tag the commit\n3. Announce it\n',
    }, boss)
  ).body;
  expect(skill.id, JSON.stringify(skill)).toBeTruthy();
  return { admin, setup, boss, bot, keys, skill };
}

async function asPerson(browser: Browser, token: string, viewport = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ viewport, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), token);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 40[39]/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return { ctx, page, problems };
}

test('A person approves a proposed skill edit from Waiting on you; the skill shows the new revision', async ({ browser }) => {
  const w = await world(browser);
  const made = await api(w.admin, 'POST', '/skills/proposals', {
    kind: 'edit', skill: w.skill.id, base_revision: 1, body: '# Release\n\n1. Bump the version\n2. Write the release notes\n3. Tag the commit\n4. Announce it\n',
    audience: ['lead'], reason: 'Two releases went out **without notes** ([evidence](#)): the checklist never mentions them.', evidence: w.keys,
  }, w.bot);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await w.setup.close();

  const { ctx, page, problems } = await asPerson(browser, w.boss);
  await page.goto('/waiting');
  const group = page.locator('section', { has: page.getByRole('heading', { name: 'Skill changes' }) });
  await expect(group).toBeVisible();
  const row = group.locator(`[data-proposal="${made.body.id}"]`);
  await expect(row).toContainText(w.skill.name);
  await expect(row).toContainText('Edit');
  await expect(row).toContainText('SKP');
  await expect(row).toContainText('skp-bot');
  await expect(row).toContainText('Two releases went out without notes');
  await expect(row.getByRole('link', { name: w.keys[0] })).toHaveAttribute('href', `/issues/${w.keys[0]}`);
  await page.screenshot({ path: `${SHOTS}/proposals-waiting-1280.png`, animations: 'disabled' });

  await row.getByRole('link', { name: new RegExp(w.skill.name) }).click();
  await expect(page).toHaveURL(new RegExp(`/skills/proposals/${made.body.id}$`));
  await expect(page.getByRole('heading', { name: w.skill.name, level: 1 })).toBeVisible();
  const body = page.getByRole('region', { name: 'Instructions (SKILL.md)' });
  await expect(body.getByRole('table')).toContainText('Write the release notes');
  await expect(body.locator('tr', { hasText: 'Write the release notes' })).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/proposal-diff-1280.png`, fullPage: true, animations: 'disabled' });
  // The same page on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(body).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${SHOTS}/proposal-diff-390.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText(`Approved: ${w.skill.name} revision 2`)).toBeVisible();
  await expect(page.getByText('Approved by skp-boss')).toBeVisible();
  await page.getByRole('link', { name: w.skill.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/skills/${w.skill.id}$`));
  await expect(page.getByText(/SKP skill · revision 2 · updated by skp-boss/)).toBeVisible();
  await expect(page.locator('.md li', { hasText: 'Write the release notes' })).toBeVisible();
  await page.getByRole('button', { name: /Show 2 revisions/ }).click();
  await expect(page.getByRole('link', { name: `from proposal #${made.body.id} by skp-bot` })).toBeVisible();
  await page.goto('/waiting');
  await expect(page.getByRole('heading', { name: 'Skill changes' })).toHaveCount(0);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('A person rejects a proposal with a reason; Edit then approve is offered; the skill is unchanged', async ({ browser }) => {
  const w = await world(browser);
  const made = await api(w.admin, 'POST', '/skills/proposals', {
    kind: 'edit', skill: w.skill.id, description: 'Use when cutting a release or a hotfix', reason: 'Hotfixes follow the same steps.', evidence: w.keys,
  }, w.bot);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await w.setup.close();
  const { ctx, page, problems } = await asPerson(browser, w.boss, { width: 390, height: 844 });
  await page.goto(`/skills/${w.skill.id}`);
  const proposed = page.locator('section', { has: page.getByRole('heading', { name: 'Proposed changes' }) });
  await expect(proposed.locator(`[data-proposal="${made.body.id}"]`)).toBeVisible();
  await proposed.locator(`[data-proposal="${made.body.id}"]`).getByRole('link', { name: new RegExp(w.skill.name) }).click();
  await expect(page.getByRole('region', { name: 'Description' })).toContainText('or a hotfix');
  await page.getByRole('button', { name: 'Edit then approve' }).click();
  await expect(page.getByRole('textbox', { name: 'Description' })).toHaveValue('Use when cutting a release or a hotfix');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Reject' }).click();
  const reject = page.getByRole('form', { name: 'Reject the proposal' });
  await expect(reject.getByRole('button', { name: 'Reject' })).toBeDisabled();
  await reject.getByLabel('Reason').fill('Hotfixes have their own skill.');
  await reject.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Rejected by skp-boss')).toBeVisible();
  await expect(page.getByText('Hotfixes have their own skill.')).toBeVisible();
  const after = await api(page, 'GET', `/skills/${w.skill.id}?track=false`, undefined, w.boss);
  expect(after.body).toMatchObject({ revision: 1, description: 'Use when cutting a release' });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('A manager schedules the nightly skills curator: no instructions box, a window option', async ({ browser }) => {
  const w = await world(browser);
  await w.setup.close();
  const { ctx, page, problems } = await asPerson(browser, w.boss);
  await page.goto('/projects/SKP?tab=agents');
  await expect(page.getByRole('heading', { name: 'Scheduled runs' })).toBeVisible();
  await page.getByRole('button', { name: 'Add schedule' }).click();
  const form = page.getByRole('form', { name: 'New schedule' });
  await expect(form.getByLabel('Instructions')).toBeVisible();
  await form.getByLabel('Job').selectOption({ label: 'Curate skills' });
  await expect(form.getByLabel('Instructions')).toHaveCount(0);
  await expect(form.getByText("Reviews the project's recent work and proposes skill changes")).toBeVisible();
  const name = `Skills curator ${Date.now().toString(36)}`;
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Window (hours)').fill('48');
  await form.getByLabel('Time of day').fill('02:30');
  await form.getByLabel('Time zone').fill('Australia/Sydney');
  await page.screenshot({ path: `${SHOTS}/curator-schedule-1280.png`, fullPage: true, animations: 'disabled' });
  await form.getByRole('button', { name: 'Add schedule' }).click();
  await expect(form).toHaveCount(0);
  const s = (await api(page, 'GET', '/projects/SKP/schedules', undefined, w.boss)).body.schedules.find((x: any) => x.name === name);
  expect(s).toMatchObject({ kind: 'curate_skills', prompt: '', time: '02:30', options: { window_hours: 48 }, abilities: ['chat', 'propose_skill_change'] });
  expect(problems).toEqual([]);
  await ctx.close();
});
