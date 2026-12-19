// Editing an issue in place (0.11.0): Markdown fields, choices in the details panel, tags, keyboard, revision
// conflicts resolved both ways, read-only users, and the phone layout. Uses its own project, EDIT, and the file name
// sorts after ui.spec.ts, which counts the seeded YT issues.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function signedIn(browser: Browser, opts: { token?: string; viewport?: { width: number; height: number }; touch?: boolean } = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? DESKTOP, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU',
    hasTouch: opts.touch, isMobile: opts.touch,
  });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), opts.token ?? TOKEN);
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

/** Project EDIT (made once per run) with Vera as a viewer, and a fresh issue in it. */
async function newIssue(page: Page, fields: Record<string, unknown> = {}) {
  const p = await api(page, 'GET', '/projects/EDIT');
  if (!p.key) {
    await api(page, 'POST', '/projects', { key: 'EDIT', name: 'Edit in place', description: 'Inline editing checks.' });
    for (const c of ['UI', 'API']) await api(page, 'POST', '/projects/EDIT/categories', { name: c });
    await api(page, 'POST', '/projects/EDIT/versions', { name: '1.0' });
    await api(page, 'PUT', '/projects/EDIT/members', { username: 'vera', role: 'viewer' });
  }
  const made = await api(page, 'POST', '/issues', { project: 'EDIT', summary: 'Inline: settings screen flickers', ...fields });
  return made.issue.key as string;
}

const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('Markdown field: edit, preview, Ctrl+Enter saves, Escape cancels, empty fields are added in place', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const key = await newIssue(page, { description: 'First draft' });
  await page.goto(`/issues/${key}`);
  const desc = page.locator('section[data-field="description"]');
  await expect(desc).toContainText('First draft');
  const editDesc = page.getByRole('button', { name: 'Edit description' });
  await editDesc.click();
  const box = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(box).toBeFocused();
  await box.fill('Second **draft**');
  await desc.getByRole('radio', { name: 'Preview' }).click();
  await expect(page.getByRole('region', { name: 'Description preview' }).locator('strong')).toHaveText('draft');
  await desc.getByRole('radio', { name: 'Write' }).click();
  await expect(box).toHaveValue('Second **draft**');
  await page.screenshot({ path: `${SHOTS}/inline-edit-1440-light.png`, animations: 'disabled' });
  await box.press('Control+Enter');
  await expect(desc.locator('strong')).toHaveText('draft');
  await expect(box).toBeHidden();
  await expect(editDesc).toBeFocused();
  expect((await api(page, 'GET', `/issues/${key}`)).description).toBe('Second **draft**');

  // Keyboard only: Enter on the focused pencil opens it again; Escape throws the draft away.
  await page.keyboard.press('Enter');
  await expect(box).toBeFocused();
  await box.fill('Throw this away');
  await box.press('Escape');
  await expect(box).toBeHidden();
  await expect(desc).toContainText('Second draft');
  await expect(editDesc).toBeFocused();
  expect((await api(page, 'GET', `/issues/${key}`)).description).toBe('Second **draft**');

  // An empty field is offered as "Add …"; cancelling leaves it empty and its button focused.
  await page.getByRole('button', { name: 'Add steps to reproduce' }).click();
  const steps = page.getByRole('textbox', { name: 'Steps to reproduce', exact: true });
  await steps.press('Escape');
  await expect(steps).toBeHidden();
  await expect(page.getByRole('button', { name: 'Add steps to reproduce' })).toBeFocused();
  await page.getByRole('button', { name: 'Add steps to reproduce' }).click();
  await steps.fill('1. Open settings\n2. Scroll');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('section[data-field="steps"] ol li')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Add steps to reproduce' })).toHaveCount(0);
  expect((await api(page, 'GET', `/issues/${key}`)).steps).toBe('1. Open settings\n2. Scroll');

  // The summary: Enter saves, Escape cancels.
  await page.getByRole('button', { name: 'Edit summary' }).click();
  const summary = page.getByRole('textbox', { name: 'Summary', exact: true });
  await summary.fill('Inline: settings screen flickers on scroll');
  await summary.press('Enter');
  await expect(page.getByRole('heading', { name: 'Inline: settings screen flickers on scroll' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit summary' }).click();
  await summary.fill('Not this');
  await summary.press('Escape');
  await expect(page.getByRole('heading', { name: 'Inline: settings screen flickers on scroll' })).toBeVisible();
  expect((await api(page, 'GET', `/issues/${key}`)).summary).toBe('Inline: settings screen flickers on scroll');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('details: choices save on their own, commit and branch, tags add and remove (merging with someone else’s)', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const key = await newIssue(page, { severity: 'minor', tags: ['start'] });
  await page.goto(`/issues/${key}`);
  const aside = page.getByRole('complementary', { name: 'Details' });

  await aside.getByLabel('Severity', { exact: true }).selectOption('block');
  await expect(page.locator('header').getByTitle('Severity: Block')).toBeVisible();
  await aside.getByLabel('Category', { exact: true }).selectOption('UI');
  await aside.getByLabel('Target version', { exact: true }).selectOption('1.0');
  await aside.getByLabel('Handler', { exact: true }).selectOption('tester');
  await expect(aside.getByLabel('Handler', { exact: true })).toHaveValue('tester');
  await expect.poll(() => api(page, 'GET', `/issues/${key}`)).toMatchObject({ severity: 'block', category: 'UI', target_version: '1.0', handler: 'tester' });
  await aside.getByLabel('Category', { exact: true }).selectOption('');
  await expect.poll(async () => (await api(page, 'GET', `/issues/${key}`)).category).toBeNull();
  // Two quick choices: the second waits for the first, and the select keeps keyboard focus throughout.
  const reproducible = aside.getByLabel('Reproducible', { exact: true });
  await reproducible.focus();
  await reproducible.selectOption('always');
  await reproducible.selectOption('sometimes');
  await expect(reproducible).toBeFocused();
  await expect.poll(async () => (await api(page, 'GET', `/issues/${key}`)).reproducibility).toBe('sometimes');
  await expect(reproducible).toHaveValue('sometimes');

  await aside.getByRole('button', { name: 'Edit commit' }).click();
  await aside.getByRole('textbox', { name: 'Commit', exact: true }).fill('abc1234');
  await aside.getByRole('textbox', { name: 'Commit', exact: true }).press('Enter');
  await expect(aside.getByText('abc1234', { exact: true })).toBeVisible();
  expect((await api(page, 'GET', `/issues/${key}`)).commit_sha).toBe('abc1234');

  // Tags: add, then add again after someone else changed the set (theirs stays), then remove one.
  await aside.getByPlaceholder('Add a tag').fill('#Mine');
  await aside.getByPlaceholder('Add a tag').press('Enter');
  await expect(aside.getByRole('link', { name: '#mine' })).toBeVisible();
  await api(page, 'PATCH', `/issues/${key}`, { tags: ['start', 'mine', 'theirs'] });
  await aside.getByPlaceholder('Add a tag').fill('second');
  await aside.getByPlaceholder('Add a tag').press('Enter');
  await expect(aside.getByRole('link', { name: '#second' })).toBeVisible();
  await expect(aside.getByRole('link', { name: '#theirs' })).toBeVisible();
  expect((await api(page, 'GET', `/issues/${key}`)).tags.sort()).toEqual(['mine', 'second', 'start', 'theirs']);
  await aside.getByRole('button', { name: 'Remove tag mine' }).click();
  await expect(aside.getByRole('link', { name: '#mine' })).toHaveCount(0);
  await expect(aside.getByPlaceholder('Add a tag')).toBeFocused();
  expect((await api(page, 'GET', `/issues/${key}`)).tags.sort()).toEqual(['second', 'start', 'theirs']);

  // The status row opens the status change.
  await aside.getByRole('button', { name: 'Edit status (New)' }).click();
  await expect(page.locator('dialog[open]').getByRole('heading', { name: `Change status of ${key}` })).toBeVisible();
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await aside.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/inline-details-1440-light.png`, animations: 'disabled' });
  // The one conflict (the tag added under someone else's change) shows up as one failed request.
  expect(problems.filter((p) => !p.includes('status of 409'))).toEqual([]);
  await ctx.close();
});

test('revision conflict on one field: theirs is shown next to the draft, resolved either way', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const key = await newIssue(page, { description: 'Base text', priority: 'normal' });
  await page.goto(`/issues/${key}`);
  const desc = page.locator('section[data-field="description"]');
  const panel = page.locator('[data-conflict]');
  const box = page.getByRole('textbox', { name: 'Description', exact: true });

  // Use theirs.
  await page.getByRole('button', { name: 'Edit description' }).click();
  await box.fill('Mine text');
  await api(page, 'PATCH', `/issues/${key}`, { description: 'Theirs text' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveText(/Someone else changed the description/);
  await expect(panel.getByRole('group', { name: 'Their description' })).toContainText('Theirs text');
  await expect(panel.getByRole('group', { name: 'Your description' })).toContainText('Mine text');
  await expect(box).toHaveValue('Mine text');
  await page.screenshot({ path: `${SHOTS}/inline-conflict-1440-light.png`, animations: 'disabled' });
  await panel.getByRole('button', { name: 'Use theirs' }).click();
  await expect(panel).toHaveCount(0);
  await expect(box).toBeHidden();
  await expect(desc).toContainText('Theirs text');
  expect((await api(page, 'GET', `/issues/${key}`)).description).toBe('Theirs text');

  // Keep mine.
  await page.getByRole('button', { name: 'Edit description' }).click();
  await box.fill('Mine again');
  await api(page, 'PATCH', `/issues/${key}`, { description: 'Theirs again' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.getByRole('group', { name: 'Their description' })).toContainText('Theirs again');
  await panel.getByRole('button', { name: 'Keep mine (save again)' }).click();
  await expect(panel).toHaveCount(0);
  await expect(desc).toContainText('Mine again');
  expect((await api(page, 'GET', `/issues/${key}`)).description).toBe('Mine again');

  // A choice in the details panel: someone set the priority first. Keep mine, then use theirs.
  const aside = page.getByRole('complementary', { name: 'Details' });
  const priority = aside.getByLabel('Priority', { exact: true });
  await api(page, 'PATCH', `/issues/${key}`, { priority: 'high' });
  await priority.selectOption('low');
  await expect(panel.getByRole('group', { name: 'Their priority' })).toContainText('High');
  await expect(panel.getByRole('group', { name: 'Your priority' })).toContainText('Low');
  await expect(priority).toHaveValue('low');
  // Other fields are unaffected while it is open: the description still edits.
  await page.getByRole('button', { name: 'Edit description' }).click();
  await box.fill('Third version');
  await box.press('Control+Enter');
  await expect(desc).toContainText('Third version');
  await panel.getByRole('button', { name: 'Keep mine (save again)' }).click();
  await expect(panel).toHaveCount(0);
  await expect(priority).toHaveValue('low');
  expect(await api(page, 'GET', `/issues/${key}`)).toMatchObject({ priority: 'low', description: 'Third version' });

  await api(page, 'PATCH', `/issues/${key}`, { priority: 'urgent' });
  await priority.selectOption('immediate');
  await expect(panel.getByRole('group', { name: 'Their priority' })).toContainText('Urgent');
  await panel.getByRole('button', { name: 'Use theirs' }).click();
  await expect(panel).toHaveCount(0);
  await expect(priority).toHaveValue('urgent');
  expect((await api(page, 'GET', `/issues/${key}`)).priority).toBe('urgent');
  expect(problems.filter((p) => !p.includes('status of 409'))).toEqual([]);
  await ctx.close();
});

test('viewers and read-only tokens see plain fields with no way to edit', async ({ browser }) => {
  const admin = await signedIn(browser);
  const key = await newIssue(admin.page, { description: 'Readable', tags: ['ro'], category: 'UI' });
  const readOnly = await api(admin.page, 'POST', '/tokens', { username: 'tester', name: `e2e-read-${Date.now()}`, scopes: ['read'] });
  await admin.ctx.close();
  for (const token of [process.env.E2E_VIEWER_TOKEN!, readOnly.token as string]) {
    const { ctx, page, problems } = await signedIn(browser, { token });
    await page.goto(`/issues/${key}`);
    await expect(page.getByRole('heading', { name: 'Inline: settings screen flickers' })).toBeVisible();
    await expect(page.locator('section[data-field="description"]')).toContainText('Readable');
    const aside = page.getByRole('complementary', { name: 'Details' });
    await expect(aside.getByText('UI', { exact: true })).toBeVisible();
    await expect(aside.getByRole('link', { name: '#ro' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Edit / })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Add / })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Remove tag/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Change status' })).toHaveCount(0);
    await expect(aside.locator('select, input, textarea')).toHaveCount(0);
    await expect(page.getByPlaceholder('Add a tag')).toHaveCount(0);
    expect(problems).toEqual([]);
    await ctx.close();
  }
});

test('phone: tap to edit, no sideways scroll, saving does not move the layout', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser, { viewport: PHONE, touch: true });
  const key = await newIssue(page, { description: 'Phone text', acceptance_criteria: '- [ ] Works on a phone' });
  await page.goto(`/issues/${key}`);
  await expect(page.getByRole('button', { name: 'Edit description' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/inline-390-light.png`, animations: 'disabled' });

  await page.getByRole('button', { name: 'Edit description' }).tap();
  const box = page.getByRole('textbox', { name: 'Description', exact: true });
  await expect(box).toBeVisible();
  await box.fill('Phone text, edited on a phone');
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/inline-edit-390-light.png`, animations: 'disabled' });
  await page.getByRole('button', { name: 'Save', exact: true }).tap();
  await expect(page.locator('section[data-field="description"]')).toContainText('edited on a phone');

  // Choosing a value shows "Saved" in the row without changing the row's size or moving what follows.
  const aside = page.getByRole('complementary', { name: 'Details' });
  const row = aside.locator('[data-field="severity"]');
  await row.scrollIntoViewIfNeeded();
  const before = await row.boundingBox();
  const nextBefore = await aside.locator('[data-field="priority"]').boundingBox();
  await row.getByLabel('Severity', { exact: true }).selectOption('crash');
  await expect(row.getByRole('status')).toContainText('severity saved');
  const after = await row.boundingBox();
  const nextAfter = await aside.locator('[data-field="priority"]').boundingBox();
  expect(after!.height).toBe(before!.height);
  expect(nextAfter!.y).toBe(nextBefore!.y);
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/inline-details-390-light.png`, animations: 'disabled' });
  expect((await api(page, 'GET', `/issues/${key}`)).severity).toBe('crash');
  expect(problems).toEqual([]);
  await ctx.close();
});

test('ticket type: picked on New ticket, shown as a badge, edited in place, filters the list and the board', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  const bug = await newIssue(page, { summary: 'Type: an ordinary bug' }); // makes EDIT on a first run
  await page.goto('/report?project=EDIT');
  await page.getByLabel('Summary').fill('Type: write the upgrade guide');
  // Severity "feature" makes it a feature until a type is picked; then the pick stands.
  await page.getByLabel('Severity').selectOption('feature');
  await expect(page.getByLabel('Type', { exact: true })).toHaveValue('feature');
  await page.getByLabel('Type', { exact: true }).selectOption('documentation');
  await page.getByLabel('Severity').selectOption('minor');
  await expect(page.getByLabel('Type', { exact: true })).toHaveValue('documentation');
  await page.getByRole('button', { name: 'Create ticket' }).click();
  await expect(page).toHaveURL(/\/issues\/EDIT-\d+$/);
  const key = page.url().split('/').pop()!;
  await expect(page.locator('header').getByTitle('Type: Documentation')).toBeVisible();
  expect((await api(page, 'GET', `/issues/${key}`)).type).toBe('documentation');

  const aside = page.getByRole('complementary', { name: 'Details' });
  await aside.getByLabel('Type', { exact: true }).selectOption('release');
  await expect(page.locator('header').getByTitle('Type: Release')).toBeVisible();
  await expect.poll(async () => (await api(page, 'GET', `/issues/${key}`)).type).toBe('release');
  await page.screenshot({ path: `${SHOTS}/ticket-type-1440-light.png`, animations: 'disabled' });

  await page.goto('/?project=EDIT');
  await expect(page.getByRole('link', { name: 'Type: an ordinary bug' }).first()).toBeVisible();
  await page.getByLabel('Type', { exact: true }).selectOption('release');
  await expect(page).toHaveURL(/type=release/);
  await expect(page.getByRole('link', { name: 'Type: write the upgrade guide' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Type: an ordinary bug' })).toHaveCount(0);
  await expect(page.locator('[data-type="release"]').first()).toBeVisible();

  // /tickets addresses go to the /issues ones.
  await page.goto(`/tickets/${key}`);
  await expect(page).toHaveURL(new RegExp(`/issues/${key}$`));
  await page.goto('/tickets?project=EDIT&type=release');
  await expect(page).toHaveURL(/\/\?project=EDIT&type=release$/);
  await expect(page.getByRole('link', { name: 'Type: write the upgrade guide' })).toBeVisible();

  await page.goto('/board?project=EDIT&type=bug');
  await expect(page.getByRole('link', { name: 'Type: an ordinary bug' }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Type: write the upgrade guide' })).toHaveCount(0);
  expect(bug).toMatch(/^EDIT-/);
  expect(problems).toEqual([]);
  await ctx.close();
});
