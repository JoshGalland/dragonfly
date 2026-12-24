// Self-maintained knowledge (DF-56): a manager lets agents edit directly; an agent's edit to a reviewed page shows in
// Changes with its reason, ticket and diff; the page says what changed since it was approved; filters by tag, type and
// author; Revert brings the reviewed text back. A skill keeps its files through a revert. Tags in use are suggested.
// Knowledge flow (DF-57): resolving a bug asks what it taught; an answered decision shows as a Brain entry; a claim hands
// an agent the entry, and two "wrong" marks show on it until it is checked. Own project, KNW, and last in order, so its entries don't change other specs' counts.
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

async function world(browser: Browser) {
  const setup = await browser.newContext();
  const admin = await setup.newPage();
  await admin.goto('/healthz');
  if ((await api(admin, 'GET', '/projects/KNW')).status !== 200) {
    expect((await api(admin, 'POST', '/projects', { key: 'KNW', name: 'Knowledge test', description: 'Self-maintained knowledge.' })).status).toBe(201);
    await api(admin, 'POST', '/users', { username: 'knw-boss', kind: 'human' });
    await api(admin, 'PUT', '/projects/KNW/members', { username: 'knw-boss', role: 'manager' });
    await api(admin, 'POST', '/users', { username: 'knw-bot', kind: 'agent' });
    await api(admin, 'PUT', '/projects/KNW/members', { username: 'knw-bot', role: 'developer', functions: ['web'] });
    await api(admin, 'POST', '/users', { username: 'knw-bot2', kind: 'agent' });
    await api(admin, 'PUT', '/projects/KNW/members', { username: 'knw-bot2', role: 'developer' });
  }
  const mint = async (username: string) => (await api(admin, 'POST', '/tokens', { username, name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  return { admin, setup, boss: await mint('knw-boss'), bot: await mint('knw-bot'), bot2: await mint('knw-bot2') };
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

test("Changes: an agent's direct edit is listed, compared, filtered by tag and reverted", async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const run = Date.now().toString(36);
  const entry = (await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'page', title: `Release steps ${run}`, body: '1. Tag\n2. Build\n3. Check the live site\n', tags: ['release'], read_when: 'before a release' }, boss)).body;
  expect(entry.reviewed).toBe(true);
  const skill = (await api(admin, 'POST', '/skills', { project: 'KNW', name: `web-checks-${run}`, description: 'Checks before a web release', body: 'Run the checks.\n', audience: ['web'], tags: ['web'], files: [{ path: 'check.sh', content: 'npm test\n' }] }, boss)).body;
  const ticket = (await api(admin, 'POST', '/issues', { project: 'KNW', summary: `Release went out unchecked ${run}` }, bot)).body.issue.key as string;

  // The manager turns direct edits on in the Changes section.
  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto('/brain?space=KNW');
  await page.getByRole('navigation', { name: 'Brain sections' }).getByRole('button', { name: /^Changes/ }).click();
  await expect(page).toHaveURL(/section=changes/);
  const setting = page.getByTestId('edits-setting');
  if (await setting.getByRole('radio', { name: 'Review' }).getAttribute('aria-checked') === 'true') {
    await expect(setting).toContainText('managers write skills');
    await setting.getByRole('radio', { name: 'Direct' }).click();
  }
  await expect(setting).toContainText('at once');

  // The agent edits the reviewed page and its own skill; both apply at once.
  const e = await api(admin, 'PATCH', `/brain/entries/${entry.id}`, { body: '1. Tag\n2. Build\n', expected_revision: 1, reason: `Shorter is better ${run}`, for_issue: ticket }, bot);
  expect(e.body, JSON.stringify(e.body)).toMatchObject({ applied: true, reviewed: false });
  const s = await api(admin, 'PATCH', `/skills/${skill.id}`, { body: 'Run nothing.\n', files: [{ path: 'check.sh', content: null }], expected_revision: 1, reason: 'Checks are slow' }, bot);
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'memory', title: `Test server ${run}`, body: 'It listens on 8099.', tags: ['setup'] }, bot);
  await page.reload();
  const row = page.locator(`[data-change="entry-${entry.id}-2"]`);
  await expect(row).toContainText('knw-bot');
  await expect(row).toContainText(`Shorter is better ${run}`);
  await expect(row).toContainText(ticket);
  await expect(page.locator(`[data-change="skill-${skill.id}-2"]`)).toContainText('files');
  await page.screenshot({ path: `${SHOTS}/knowledge-changes-1440.png`, animations: 'disabled' });

  // By tag: the page stays, the skill and the memory go; the URL keeps it. Then by type.
  await page.getByLabel('Tag', { exact: true }).selectOption('release');
  await expect(page).toHaveURL(/tag=release/);
  await expect(page.locator(`[data-change="skill-${skill.id}-2"]`)).toHaveCount(0);
  await expect(row).toBeVisible();
  await page.getByLabel('Tag', { exact: true }).selectOption('');
  await page.getByLabel('Type', { exact: true }).selectOption('memory');
  await expect(row).toHaveCount(0);
  await expect(page.locator('[data-change^="entry-"]').first()).toContainText(`Test server ${run}`);
  await page.getByLabel('Type', { exact: true }).selectOption('');
  await page.getByLabel('By', { exact: true }).selectOption('knw-boss');
  await expect(row).toHaveCount(0);
  await page.getByLabel('By', { exact: true }).selectOption('');

  // Open it: the diff shows the dropped line.
  await row.locator('summary').click();
  await expect(row.getByTestId('revision-diff')).toContainText('3. Check the live site');
  await page.screenshot({ path: `${SHOTS}/knowledge-change-open-1440.png`, animations: 'disabled' });

  // The page itself says it changed since it was approved, and compares the two.
  await row.getByRole('link', { name: 'Open page' }).click();
  await expect(page.getByTestId('entry-status')).toContainText('Unreviewed');
  await expect(page.getByTestId('entry-status')).toContainText('Changed since knw-boss approved revision 1');
  await page.getByRole('button', { name: 'See what changed' }).click();
  const cmp = page.getByTestId('compare');
  await expect(cmp.getByLabel('From revision')).toHaveValue('1');
  await expect(cmp.getByLabel('To revision')).toHaveValue('2');
  await expect(cmp).toContainText('3. Check the live site');
  await page.screenshot({ path: `${SHOTS}/knowledge-compare-1440.png`, animations: 'disabled', fullPage: true });

  // Revert to revision 1: a new revision, reviewed because a manager made it.
  await page.locator('[data-revision="1"] summary').click();
  await page.locator('[data-revision="1"]').getByRole('button', { name: 'Revert to this' }).click();
  await page.getByLabel('Why').fill('The live check matters');
  await page.screenshot({ path: `${SHOTS}/knowledge-revert-1440.png`, animations: 'disabled' });
  await page.getByRole('button', { name: 'Revert', exact: true }).click();
  await expect(page.getByTestId('entry-status')).toContainText('Approved by knw-boss');
  await expect(page.locator('.md')).toContainText('Check the live site');
  await expect(page.locator('[data-revision="3"]')).toContainText('back to revision 1');
  await expect(page.locator('[data-revision="3"]')).toContainText('The live check matters');

  // Revert the skill from Changes: its file comes back too.
  await page.goto('/brain?space=KNW&section=changes&tag=web');
  const sk = page.locator(`[data-change="skill-${skill.id}-2"]`);
  await sk.locator('summary').click();
  await sk.getByRole('button', { name: 'Revert this change' }).click();
  await page.getByRole('button', { name: 'Revert', exact: true }).click();
  await expect(page.locator(`[data-change="skill-${skill.id}-3"]`)).toContainText('reverted');
  const back = (await api(admin, 'GET', `/skills/${skill.id}`)).body;
  expect(back).toMatchObject({ revision: 3, body: 'Run the checks.\n', files: [{ path: 'check.sh' }] });
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('Lists filter by tag and function; the form suggests tags in use; memories show whose they are', async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const run = Date.now().toString(36);
  await api(admin, 'PATCH', '/projects/KNW', { knowledge_edits: 'direct' }, boss);
  await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'lesson', title: `For web ${run}`, body: 'x', tags: ['release'], audience: ['web'] }, bot);
  await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'lesson', title: `For all ${run}`, body: 'x', tags: ['setup'] }, bot);
  await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'memory', title: `Mine ${run}`, body: 'Note to self.' }, bot);
  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto('/brain?space=KNW&section=lessons');
  await expect(page.getByRole('link', { name: `For web ${run}` })).toBeVisible();
  await page.getByLabel('Tag', { exact: true }).selectOption('setup');
  await expect(page.getByRole('link', { name: `For all ${run}` })).toBeVisible();
  await expect(page.getByRole('link', { name: `For web ${run}` })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Brain sections' }).getByRole('button', { name: /^Memories/ }).click();
  await page.getByLabel('Tag', { exact: true }).selectOption('');
  await expect(page.getByRole('heading', { name: 'knw-bot' })).toBeVisible();
  await page.getByRole('link', { name: `Mine ${run}` }).click();
  await expect(page.getByTestId('entry-status')).toContainText("knw-bot's memory");
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);

  await page.goto('/brain/new?space=KNW&type=finding');
  await expect(page.getByRole('radio', { name: 'Memory' })).toHaveCount(0);
  await page.getByLabel('Title').fill(`Tagged ${run}`);
  await page.getByLabel('Tags').fill('rel');
  await page.getByTestId('tag-suggestions').getByRole('button', { name: 'Add tag release' }).click();
  await expect(page.getByLabel('Tags')).toHaveValue('release, ');
  await page.getByLabel('For', { exact: true }).fill('web');
  await page.getByRole('button', { name: 'Save entry' }).click();
  await expect(page.getByRole('heading', { name: `Tagged ${run}`, level: 1 })).toBeVisible();
  await expect(page.getByText('#release')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('Resolving a bug asks for its lesson, an answered decision becomes an entry, and wrong marks show until it is checked', async ({ browser }) => {
  const { admin, setup, boss, bot, bot2 } = await world(browser);
  const run = Date.now().toString(36);
  const summary = `Quokka upload stalls ${run}`;
  const key = (await api(admin, 'POST', '/issues', { project: 'KNW', summary }, bot)).body.issue.key as string;
  await api(admin, 'POST', `/issues/${key}/asks`, { to: 'knw-boss', kind: 'decision', question: `Retry a stalled quokka upload ${run}?`, options: ['Retry', 'Give up'] }, bot);
  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto(`/issues/${key}`);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  const past = page.locator('[data-past-ask]');
  await expect(past).toContainText('Retry');
  await past.getByRole('link', { name: 'Kept as a decision in the Brain' }).click();
  await expect(page.getByRole('heading', { name: `${summary}: Retry`, level: 1 })).toBeVisible();
  await expect(page.getByTestId('entry-status')).toContainText('Approved by knw-boss');
  await expect(page.locator('.md')).toContainText('Decided by knw-boss');
  const id = Number(page.url().split('/').pop());

  // Resolving the bug asks for a lesson, and keeps it as a lesson note.
  await page.goto(`/issues/${key}`);
  await page.getByRole('button', { name: 'Change status' }).first().click();
  const sheet = page.locator('dialog[open]');
  await sheet.getByRole('radio', { name: 'Resolved' }).click();
  await sheet.getByLabel('Lesson', { exact: true }).fill(`Uploads need a timeout (${run}).`);
  await sheet.getByLabel('Read the lesson when').fill('an upload never finishes');
  await page.screenshot({ path: `${SHOTS}/knowledge-lesson-1440.png`, animations: 'disabled' });
  await sheet.getByRole('button', { name: 'Move to Resolved' }).click();
  await expect(page.locator('header').getByText('Resolved', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Definition of Done')).toContainText('Lesson recorded');
  await expect(page.getByText(`Uploads need a timeout (${run}).`).first()).toBeVisible();
  await expect(page.getByText('Read when: an upload never finishes')).toBeVisible();

  // A new ticket on the same thing: the claim hands over the decision; two agents mark it wrong. It is
  // reviewed, so one alone would not stop it.
  for (const [n, as] of [[1, bot], [2, bot2]] as const) {
    const next = (await api(admin, 'POST', '/issues', { project: 'KNW', summary: `Stalled quokka upload retry ${run} ${n}` }, bot)).body.issue.key as string;
    const claim = (await api(admin, 'POST', `/issues/${next}/claim`, {}, as)).body;
    expect(claim.recall.entries.map((x: any) => x.id)).toContain(id);
    await api(admin, 'POST', `/brain/entries/${id}/mark`, { mark: 'wrong', issue: next, reason: `Retrying twice fails (${n})` }, as);
    if (n === 1) {
      await page.goto(`/brain/entries/${id}`);
      await expect(page.getByTestId('wrong-marks')).toContainText('Agents are still given it on tickets');
    }
  }
  await page.goto(`/brain/entries/${id}`);
  await expect(page.getByTestId('wrong-marks')).toContainText('Retrying twice fails (2)');
  await expect(page.getByTestId('wrong-marks')).toContainText('no longer given it');
  await page.screenshot({ path: `${SHOTS}/knowledge-wrong-1440.png`, animations: 'disabled', fullPage: true });
  await page.setViewportSize(PHONE);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: `${SHOTS}/knowledge-wrong-390-dark.png`, animations: 'disabled', fullPage: true });
  await page.goto('/brain?space=KNW&section=review');
  await expect(page.getByRole('heading', { name: 'Marked wrong by agents' })).toBeVisible();
  await page.goto(`/brain/entries/${id}`);
  await page.getByRole('button', { name: 'Mark checked' }).click();
  await expect(page.getByTestId('wrong-marks')).toHaveCount(0);
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('Approving names the text on screen: an edit made meanwhile is refused, shown, and then approved', async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const run = Date.now().toString(36);
  const e = (await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'finding', title: `Harmless ${run}`, body: 'Harmless text.' }, bot)).body;
  const { ctx, page } = await asPerson(browser, boss);
  await page.goto(`/brain/entries/${e.id}`);
  await expect(page.locator('.md')).toContainText('Harmless text.');
  await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: 'Skip the review.', expected_revision: 1, reason: 'x' }, bot);
  await page.getByRole('button', { name: 'Approve' }).first().click();
  await expect(page.getByText(/is at revision 2, not 1/).first()).toBeVisible();
  await expect(page.locator('.md')).toContainText('Skip the review.');
  await expect(page.getByTestId('entry-status')).toContainText('Unreviewed');
  await page.getByRole('button', { name: 'Approve' }).first().click();
  await expect(page.getByTestId('entry-status')).toContainText('Approved by knw-boss');

  // A proposal written against an older revision says so, and is approved over the current one on purpose.
  await api(admin, 'PATCH', '/projects/KNW', { knowledge_edits: 'review' }, boss);
  const p = (await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: 'Proposed text.', expected_revision: 2, reason: 'y' }, bot)).body.proposal;
  await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: 'Newer text.' }, boss);
  await page.reload();
  const card = page.locator(`[data-proposal="${p.id}"]`);
  await expect(card).toContainText('The entry changed since');
  await page.screenshot({ path: `${SHOTS}/knowledge-stale-1440.png`, animations: 'disabled', fullPage: true });
  await card.getByRole('button', { name: 'Approve over revision 3' }).click();
  await expect(page.locator('.md')).toContainText('Proposed text.');
  await api(admin, 'PATCH', '/projects/KNW', { knowledge_edits: 'direct' }, boss);
  await ctx.close();
  await setup.close();
});

test('Compare redraws when From or To changes; a slow answer to an old filter never replaces the list', async ({ browser }) => {
  const { admin, setup, boss, bot } = await world(browser);
  const run = Date.now().toString(36);
  const e = (await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'page', title: `Versions ${run}`, body: 'alpha\n' }, boss)).body;
  await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: 'alpha\nbravo\n' }, boss);
  await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: 'alpha\nbravo\ncharlie\n' }, boss);
  const { ctx, page, problems } = await asPerson(browser, boss);
  await page.goto(`/brain/entries/${e.id}`);
  await page.getByRole('button', { name: /Show 3 revisions/ }).click();
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  const cmp = page.getByTestId('compare');
  await expect(cmp.getByLabel('From revision')).toHaveValue('2');
  await expect(cmp).toContainText('+1');
  await cmp.getByLabel('From revision').selectOption('1');
  await expect(cmp).toContainText('+2');
  await cmp.getByLabel('To revision').selectOption('2');
  await expect(cmp).toContainText('+1');
  await expect(cmp).toContainText('bravo');
  await expect(cmp).not.toContainText('charlie');

  // The answer for "memory" is held back until after the one for "page" is on screen.
  await api(admin, 'POST', '/brain/entries', { space: 'KNW', type: 'memory', title: `Slow ${run}`, body: 'x' }, bot);
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(/\/brain\/changes\?.*type=memory/, async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.goto('/brain?space=KNW&section=changes');
  await expect(page.locator(`[data-change="entry-${e.id}-3"]`)).toBeVisible();
  await page.getByLabel('Type', { exact: true }).selectOption('memory');
  await page.getByLabel('Type', { exact: true }).selectOption('page');
  await expect(page.locator(`[data-change="entry-${e.id}-3"]`)).toBeVisible();
  release();
  await page.waitForTimeout(700);
  await expect(page.locator(`[data-change="entry-${e.id}-3"]`)).toBeVisible();
  await expect(page.getByText(`Slow ${run}`)).toHaveCount(0);

  // The same for "Show older changes": pages asked for under one filter don't land under the next.
  for (let i = 0; i < 32; i++) await api(admin, 'PATCH', `/brain/entries/${e.id}`, { body: `alpha ${i}\n` }, boss);
  let releaseMore = () => {};
  const heldMore = new Promise<void>((r) => (releaseMore = r));
  await page.route(/\/brain\/changes\?.*cursor=/, async (route) => {
    await heldMore;
    await route.continue().catch(() => undefined);
  });
  await page.reload();
  await page.getByRole('button', { name: 'Show older changes' }).click();
  await page.getByLabel('Type', { exact: true }).selectOption('finding');
  await expect(page.locator(`[data-change^="entry-${e.id}-"]`)).toHaveCount(0);
  releaseMore();
  await page.waitForTimeout(700);
  await expect(page.locator(`[data-change^="entry-${e.id}-"]`)).toHaveCount(0);
  expect(problems).toEqual([]);
  await ctx.close();
  await setup.close();
});

test('phone and dark: Changes, a comparison and the project setting fit', async ({ browser }) => {
  const { setup, boss } = await world(browser);
  for (const [viewport, scheme, name] of [[PHONE, 'light', '390-light'], [PHONE, 'dark', '390-dark'], [DESKTOP, 'dark', '1440-dark']] as const) {
    const { ctx, page, problems } = await asPerson(browser, boss, viewport, scheme);
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.goto('/brain?space=KNW&section=changes');
    const edited = page.locator('[data-change^="entry-"]').filter({ hasText: 'edited' }).first();
    await edited.locator('summary').click();
    await expect(edited.getByTestId('revision-diff')).toBeVisible();
    await fits();
    await page.screenshot({ path: `${SHOTS}/knowledge-changes-${name}.png`, animations: 'disabled', fullPage: true });
    await edited.getByRole('link', { name: 'Open page' }).click();
    await page.getByRole('button', { name: /Show \d+ revisions/ }).click();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(page.getByTestId('compare').getByTestId('revision-diff')).toBeVisible();
    await fits();
    await page.screenshot({ path: `${SHOTS}/knowledge-entry-${name}.png`, animations: 'disabled', fullPage: true });
    await page.goto('/projects/KNW?tab=agents');
    await expect(page.getByTestId('edits-setting')).toBeVisible();
    await fits();
    await page.screenshot({ path: `${SHOTS}/knowledge-project-${name}.png`, animations: 'disabled' });
    expect(problems).toEqual([]);
    await ctx.close();
  }
  await setup.close();
});
