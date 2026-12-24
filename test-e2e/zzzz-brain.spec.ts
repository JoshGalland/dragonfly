// The Brain tab (DF-55): a manager (a person) finds the Brain in the sidebar, picks a project's space, sees the page
// tree, writes a decision with Write and Preview, approves a lesson an agent saved, approves an agent's proposed edit,
// reads the history, archives and restores; one search finds an entry and a ticket, each with its kind and trust; the
// phone tab bar has Brain, and the Factory tile links into it. Uses its own project, BRN, and runs last so the entries
// it adds don't change other specs' counts.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function api(page: Page, method: string, path: string, body?: unknown, token = TOKEN) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status(), body: await res.json() };
}

/** Project BRN with a manager (a person) and an agent developer; returns their tokens. */
async function world(browser: Browser) {
  const setup = await browser.newContext();
  const admin = await setup.newPage();
  await admin.goto('/healthz');
  if ((await api(admin, 'GET', '/projects/BRN')).status !== 200) {
    expect((await api(admin, 'POST', '/projects', { key: 'BRN', name: 'Brain test', description: 'The Brain.' })).status).toBe(201);
    await api(admin, 'POST', '/users', { username: 'brn-boss', kind: 'human' });
    await api(admin, 'PUT', '/projects/BRN/members', { username: 'brn-boss', role: 'manager' });
    await api(admin, 'POST', '/users', { username: 'brn-bot', kind: 'agent' });
    await api(admin, 'PUT', '/projects/BRN/members', { username: 'brn-bot', role: 'developer' });
  }
  const boss = (await api(admin, 'POST', '/tokens', { username: 'brn-boss', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  const bot = (await api(admin, 'POST', '/tokens', { username: 'brn-bot', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  return { admin, setup, boss, bot };
}

async function asPerson(browser: Browser, token: string, viewport = DESKTOP, colorScheme: 'light' | 'dark' = 'light') {
  const ctx = await browser.newContext({ viewport, colorScheme, timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), token);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 40[39]/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return { ctx, page, problems };
}

test('Brain: page tree, Write and Preview, approving an agent lesson and an agent edit, history, archive', async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const run = Date.now().toString(36);
  // What an agent saved: a page in a folder, and a lesson (unreviewed).
  const page1 = (await api(admin, 'POST', '/brain/entries', { space: 'BRN', type: 'page', title: `Release steps ${run}`, folder: 'Operations/Releases', body: '1. Tag\n2. Ship', read_when: 'before a release' }, bot)).body;
  expect(page1.reviewed, JSON.stringify(page1)).toBe(false);
  const lesson = (await api(admin, 'POST', '/brain/entries', { space: 'BRN', type: 'lesson', title: `Pin the toolchain ${run}`, body: 'Builds broke when the toolchain moved.', read_when: 'before changing the build' }, bot)).body;

  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Brain' }).click();
  await expect(page).toHaveURL(/\/brain$/);
  await expect(page.getByRole('heading', { name: 'Brain', level: 1 })).toBeVisible();
  // Space picker: BRN; the URL keeps it.
  await page.getByLabel('Space').selectOption('BRN');
  await expect(page).toHaveURL(/space=BRN/);
  await expect(page.locator('[data-folder="Operations"]')).toBeVisible();
  await expect(page.locator('[data-folder="Operations/Releases"]')).toContainText(`Release steps ${run}`);
  await page.screenshot({ path: `${SHOTS}/brain-pages-1440.png`, animations: 'disabled' });

  // A new decision: Write, then Preview shows it rendered.
  await page.getByRole('navigation', { name: 'Brain sections' }).getByRole('button', { name: /^Decisions/ }).click();
  await expect(page).toHaveURL(/section=decisions/);
  await page.getByRole('link', { name: 'New entry' }).click();
  await expect(page.getByRole('heading', { name: 'New entry' })).toBeVisible();
  await expect(page.getByLabel('Space')).toHaveValue('BRN');
  await expect(page.getByRole('radio', { name: 'Decision' })).toHaveAttribute('aria-checked', 'true');
  await page.getByLabel('Title').fill(`We keep SQLite ${run}`);
  await page.getByLabel('Read when', { exact: true }).fill('before proposing a new database');
  await page.getByLabel('Text', { exact: true }).fill('## Decision\n\nKeep **SQLite** with FTS5.');
  await page.getByRole('radio', { name: 'Preview' }).click();
  await expect(page.getByRole('region', { name: 'Text preview' }).locator('strong', { hasText: 'SQLite' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/brain-new-1440.png`, animations: 'disabled' });
  await page.getByRole('button', { name: 'Save entry' }).click();
  await expect(page).toHaveURL(/\/brain\/entries\/\d+$/);
  await expect(page.getByRole('heading', { name: `We keep SQLite ${run}`, level: 1 })).toBeVisible();
  await expect(page.getByTestId('entry-status')).toContainText('Reviewed');
  await expect(page.locator('.md strong', { hasText: 'SQLite' })).toBeVisible();

  // The agent's lesson waits for review; the manager approves it.
  await page.goto('/brain?space=BRN&section=review');
  await expect(page.locator(`[data-entry="${lesson.id}"]`)).toContainText('Unreviewed');
  await page.locator(`[data-entry="${lesson.id}"]`).click();
  await expect(page.getByTestId('entry-status')).toContainText('Unreviewed');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('entry-status')).toContainText('Approved by brn-boss');

  // The agent edits the now-reviewed lesson: it waits as a proposal, and the entry keeps its text.
  const prop = (await api(admin, 'PATCH', `/brain/entries/${lesson.id}`, { body: 'Builds broke when the toolchain moved. Pin it in the lockfile.', reason: 'say how', expected_revision: 1 }, bot)).body;
  expect(prop.applied).toBe(false);
  await page.reload();
  const card = page.locator(`[data-proposal="${prop.proposal.id}"]`);
  await expect(card).toContainText('Proposed edit by brn-bot');
  await expect(card).toContainText('say how');
  await expect(page.locator('.md')).not.toContainText('lockfile');
  await page.screenshot({ path: `${SHOTS}/brain-proposal-1440.png`, animations: 'disabled', fullPage: true });
  await card.getByRole('button', { name: 'Approve edit' }).click();
  await expect(page.locator('.md')).toContainText('Pin it in the lockfile');
  await expect(card).toHaveCount(0);
  // History: two revisions (approving the entry as it was adds none), the newest from the agent's proposal.
  await page.getByRole('button', { name: /Show 2 revisions/ }).click();
  await expect(page.locator('[data-revision="2"]')).toContainText("from brn-bot's proposal");
  // Archive and restore: nothing is deleted.
  await page.getByRole('button', { name: 'Archive' }).click();
  await expect(page.getByText('Archived: it no longer shows in lists or search')).toBeVisible();
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Archived: it no longer shows in lists or search')).toHaveCount(0);

  // Lessons: the entry, and lesson notes from tickets beside it.
  const key = (await api(admin, 'POST', '/issues', { project: 'BRN', summary: `Toolchain drift ${run}` }, bot)).body.issue.key as string;
  await api(admin, 'POST', `/issues/${key}/notes`, { kind: 'lesson', body: `Pin versions (${run}).` }, bot);
  await page.goto('/brain?space=BRN&section=lessons');
  await expect(page.locator(`[data-entry="${lesson.id}"]`)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Lessons on tickets' })).toBeVisible();
  await expect(page.locator('[data-ticket-lesson]').filter({ hasText: key })).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('Brain search names each hit\'s kind, source and trust, and links to it', async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const word = `quokka${Date.now().toString(36)}`;
  await api(admin, 'POST', '/brain/entries', { space: 'BRN', type: 'finding', title: `The ${word} store rule`, body: `Store review rejects ${word} builds.`, source: 'https://example.com/rule' }, bot);
  const key = (await api(admin, 'POST', '/issues', { project: 'BRN', summary: `Rejected ${word} build` }, bot)).body.issue.key as string;
  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto('/brain?space=BRN');
  await page.getByRole('searchbox', { name: 'Search the Brain' }).fill(word);
  await expect(page).toHaveURL(new RegExp(`q=${word}`));
  const entry = page.locator('[data-hit-kind="entry"]');
  await expect(entry).toContainText(`The ${word} store rule`);
  await expect(entry).toContainText('Brain · Finding');
  await expect(entry).toContainText('Unreviewed');
  const ticket = page.locator('[data-hit-kind="ticket"]');
  await expect(ticket).toContainText(key);
  await expect(ticket).toContainText('Record');
  await expect(entry.locator('mark').first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/brain-search-1440.png`, animations: 'disabled' });
  await ticket.click();
  await expect(page).toHaveURL(new RegExp(`/issues/${key}$`));
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('phone and dark: Brain is in the tab bar, sections scroll, nothing overflows; the Factory tile links into the Brain', async ({ browser }) => {
  const { setup, boss } = await world(browser);
  for (const scheme of ['light', 'dark'] as const) {
    const { ctx, page, problems } = await asPerson(browser, boss, PHONE, scheme);
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true });
    await nav.getByRole('link', { name: 'Brain' }).click();
    await expect(page).toHaveURL(/\/brain$/);
    await page.getByLabel('Space').selectOption('BRN');
    await expect(page.locator('[data-folder="Operations"]').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SHOTS}/brain-pages-390-${scheme}.png`, animations: 'disabled' });
    await page.locator('[data-entry]').first().click();
    await expect(page.getByTestId('entry-status')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/brain-entry-390-${scheme}.png`, animations: 'disabled', fullPage: true });
    expect(problems).toEqual([]);
    await ctx.close();
  }
  const { ctx, page, problems } = await asPerson(browser, boss, DESKTOP, 'dark');
  await page.goto('/factory?project=BRN');
  const tile = page.getByTestId('company-brain');
  await expect(tile.locator('[data-part="lessons"]')).toContainText(/lessons?/);
  await page.screenshot({ path: `${SHOTS}/brain-factory-1440-dark.png`, animations: 'disabled' });
  await tile.getByRole('link', { name: /decisions?/ }).click();
  await expect(page).toHaveURL(/\/brain\?space=BRN&section=decisions/);
  await expect(page.getByRole('heading', { name: 'Brain', level: 1 })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/brain-decisions-1440-dark.png`, animations: 'disabled' });
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});
