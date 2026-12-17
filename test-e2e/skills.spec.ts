// Skills page and the project working agreement (0.10.0). Run with ./test-e2e/run.sh.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

async function signedIn(browser: Browser, token = TOKEN, viewport = DESKTOP) {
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

test('skills page: create a global skill, see it rendered, edit it, read its history, archive and restore it', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const name = `release-${Date.now().toString(36)}`;
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Skills' }).click();
  await expect(page).toHaveURL(/\/skills$/);
  await expect(page.getByRole('heading', { name: 'Skills', level: 1 })).toBeVisible();

  await page.getByRole('link', { name: 'New skill' }).click();
  await expect(page.getByRole('heading', { name: 'New skill' })).toBeVisible();
  // A bad name is caught before it is sent.
  await page.getByLabel('Name').fill('Bad Name!');
  await expect(page.getByText('Lowercase letters, digits and single hyphens')).toBeVisible();
  await page.getByLabel('Name').fill(name);
  await expect(page.getByLabel('Applies to')).toHaveValue('');
  await page.getByLabel('Description').fill('Use when cutting a release: version bump, changelog, tag');
  await page.getByLabel('Instructions (Markdown)').fill('## Release checklist\n\n1. Bump the version\n2. Write the **changelog**\n3. Tag it');
  await page.getByRole('button', { name: 'Create skill' }).click();

  await expect(page).toHaveURL(/\/skills\/\d+$/);
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  await expect(page.getByText('Global skill · revision 1')).toBeVisible();
  await expect(page.locator('.md strong', { hasText: 'changelog' })).toBeVisible(); // Markdown rendered
  await expect(page.locator('.md li')).toHaveCount(3);
  await page.screenshot({ path: `${SHOTS}/skill-view-1440.png`, animations: 'disabled' });

  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Instructions (Markdown)').fill('## Release checklist\n\n1. Bump the version\n2. Run the e2e tests');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Global skill · revision 2')).toBeVisible();
  await expect(page.locator('.md li', { hasText: 'Run the e2e tests' })).toBeVisible();

  await page.getByRole('button', { name: 'Show 2 revisions' }).click();
  await expect(page.getByText(/^Revision 2 · tester/)).toBeVisible();
  await page.getByText(/^Revision 1 · tester/).click();
  await expect(page.getByText('3. Tag it')).toBeVisible(); // the earlier body is kept

  await page.getByRole('button', { name: 'Archive' }).click();
  await expect(page.getByText('Archived: agents no longer get this skill.')).toBeVisible();
  await page.goto('/skills');
  await expect(page.getByRole('link', { name: new RegExp(name) })).toHaveCount(0);
  await page.getByRole('radio', { name: 'Archived' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Archived: agents no longer get this skill.')).toHaveCount(0);
  await page.goto('/skills');
  await expect(page.getByRole('link', { name: new RegExp(name) })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/skills-1440.png`, animations: 'disabled' });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('project Agents tab: a manager edits the working agreement and adds a project skill; get_project returns it', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const stamp = Date.now().toString(36);
  await page.goto('/projects/YT');
  await page.getByRole('radio', { name: 'Agents' }).click();
  await expect(page).toHaveURL(/tab=agents/);
  await page.getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('form', { name: 'Working agreement' });
  await form.getByLabel('Instructions').fill(`Run \`npm test\` before every commit. (${stamp})`);
  await form.getByLabel('Definition of done').fill('- A test proves the fix\n- Docs updated');
  await form.getByLabel('No-go areas').fill('Never touch **deploy/**.');
  await page.getByRole('button', { name: 'Save agreement' }).click();
  await expect(page.getByRole('region', { name: 'Definition of done' }).locator('li')).toHaveCount(2);
  await expect(page.getByRole('region', { name: 'No-go areas' }).locator('strong', { hasText: 'deploy/' })).toBeVisible();
  await expect(page.getByText(/Updated by tester on/)).toBeVisible();

  await page.reload();
  await expect(page.getByRole('region', { name: 'Instructions' })).toContainText(stamp);
  const proj = await api(page, 'GET', '/projects/YT');
  expect(proj.working_agreement).toMatchObject({ instructions: `Run \`npm test\` before every commit. (${stamp})`, definition_of_done: '- A test proves the fix\n- Docs updated', updated_by: 'tester' });

  // A project skill, created from the tab: the scope is preselected.
  await page.getByRole('link', { name: 'New skill' }).click();
  await expect(page.getByLabel('Applies to')).toHaveValue('YT');
  await page.getByLabel('Name').fill(`triage-${stamp}`);
  await page.getByLabel('Description').fill('Use when triaging a new Yall Talk crash report');
  await page.getByLabel('Instructions (Markdown)').fill('Check the fingerprint, then the device list.');
  await page.getByRole('button', { name: 'Create skill' }).click();
  await expect(page.getByText('YT skill · revision 1')).toBeVisible();
  await page.getByRole('link', { name: 'YT' }).first().click();
  await expect(page).toHaveURL(/\/projects\/YT\?tab=agents/);
  await expect(page.getByRole('link', { name: new RegExp(`triage-${stamp}`) })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/project-agents-1440.png`, animations: 'disabled', fullPage: true });
  const skills = await api(page, 'GET', '/skills?project=YT');
  expect(skills.skills.map((s: any) => s.name)).toContain(`triage-${stamp}`);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('a viewer reads the agreement and skills but gets no editing controls; phones reach Skills from Projects', async ({ browser }) => {
  const vera = process.env.E2E_VIEWER_TOKEN!;
  const { ctx, page, problems } = await signedIn(browser, vera, PHONE);
  const admin = await signedIn(browser);
  const stamp = Date.now().toString(36);
  await api(admin.page, 'PATCH', '/projects/YT', { working_agreement: { no_go_areas: `Viewers can read this (${stamp}).` } });
  const s = await api(admin.page, 'POST', '/skills', { name: `viewer-${stamp}`, description: 'Readable by viewers', body: 'Body for viewers', project: 'YT' });
  await admin.ctx.close();

  await page.goto('/projects');
  await page.getByRole('link', { name: 'Skills' }).click();
  await expect(page).toHaveURL(/\/skills$/);
  await expect(page.getByRole('link', { name: 'New skill' })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/skills-390.png`, animations: 'disabled' });
  await page.goto(`/skills/${s.id}`);
  await expect(page.getByText('Body for viewers')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Archive' })).toHaveCount(0);

  await page.goto('/projects/YT?tab=agents');
  await expect(page.getByRole('region', { name: 'No-go areas' })).toContainText(stamp);
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'New skill' })).toHaveCount(0);
  // The five section tabs fit a phone screen.
  const tabs = page.getByRole('radiogroup', { name: 'Section' });
  const box = await tabs.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(PHONE.width);
  await page.screenshot({ path: `${SHOTS}/project-agents-390.png`, animations: 'disabled' });
  // The API refuses a viewer's write too.
  const refused = await api(page, 'PATCH', '/projects/YT', { working_agreement: { no_go_areas: 'x' } }, vera);
  expect(refused.error.code).toBe('FORBIDDEN');
  expect(problems).toEqual([]);
  await ctx.close();
});
