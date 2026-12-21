// Asks (0.17.0): questions agents ask a person on a ticket, answered from Waiting on you or the ticket page, and
// @mentions in ticket notes. Uses its own project, AK, so the seeded counts other specs check are untouched.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

async function signedIn(browser: Browser, opts: { viewport?: { width: number; height: number }; touch?: boolean } = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? DESKTOP, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU', hasTouch: opts.touch, isMobile: opts.touch,
  });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`console: ${m.text()}`);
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
  const json = await res.json();
  if (res.status() >= 400) throw new Error(`${method} ${path}: ${res.status()} ${JSON.stringify(json)}`);
  return json;
}

const agent = () => process.env.E2E_AGENT_TOKEN!;
const sam = () => process.env.E2E_SAM_TOKEN!;

async function project(page: Page) {
  const list = await api(page, 'GET', '/projects');
  if (list.projects.some((p: { key: string }) => p.key === 'AK')) return;
  await api(page, 'POST', '/projects', { key: 'AK', name: 'Asks', description: 'Questions to people.' });
  await api(page, 'PUT', '/projects/AK/members', { username: 'claude-code', role: 'developer' });
  await api(page, 'PUT', '/projects/AK/members', { username: 'sam', role: 'developer' });
}

/** A ticket the agent files and asks the tester about. */
async function asked(page: Page, summary: string, ask: Record<string, unknown>, tags: string[] = []) {
  const key = (await api(page, 'POST', '/issues', { project: 'AK', summary, tags }, agent())).issue.key as string;
  const r = await api(page, 'POST', `/issues/${key}/asks`, { to: 'tester', ...ask }, agent());
  return { key, id: r.ask.id as number };
}

const count = (page: Page) => page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByTestId('waiting-count');

test('Waiting on you: asks by kind, answered with an option (the count drops) and put off with Not now', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const ship = await asked(page, 'Ship the offline queue in 0.4.0?', {
    kind: 'decision',
    question: 'The offline queue passes every test on Android and iOS. **Ship it in 0.4.0**, or hold it for 0.5.0 to soak longer?',
    options: ['Ship it', 'Hold for 0.5.0'],
    recommended: 'Ship it',
  });
  // It blocks two other tickets: "Unblocks 2 tickets".
  for (const s of ['Retry queued messages on reconnect', 'Show queued messages in the chat list']) {
    const k = (await api(page, 'POST', '/issues', { project: 'AK', summary: s }, agent())).issue.key as string;
    await api(page, 'POST', `/issues/${ship.key}/links`, { type: 'blocks', target: k }, agent());
  }
  await asked(page, 'Sign up for the push notification service', { kind: 'account', question: 'Push needs an APNs key and an FCM project. Can you create both and add the keys to Bitwarden?' }, ['business']);
  const info = await asked(page, 'Which Android versions do we support?', { kind: 'info', question: 'What is the oldest Android version we still promise to support?' });
  const lanes = [['lane-ios'], ['lane-ios'], ['lane-android'], ['lane-android'], ['lane-android', 'lane-ios'], ['lane-ios'], []];
  let n = 0;
  for (const t of lanes)
    await asked(page, `Hands-on: check call audio ${++n}`, { kind: 'hands', question: `Make a call on a real ${t.join(' and ') || 'phone'} and listen for echo (check ${n}).` }, t);

  await page.goto('/waiting');
  const decisions = page.locator('[data-group="asks-decision"]');
  await expect(decisions).toContainText('Decisions');
  const row = decisions.locator(`[data-ask="${ship.id}"]`);
  await expect(row).toContainText('claude-code asked');
  await expect(row).toContainText('Unblocks 2 tickets');
  // Most important (DF-47): the ask that unblocks two tickets is at the top of the page, with why.
  const top = page.locator('[data-group="top"]');
  await expect(top).toContainText('Most important');
  const topRow = top.locator(`[data-top-ask="${ship.id}"]`);
  await expect(topRow.locator('[data-reasons]')).toHaveText('Unblocks 2 tickets');
  await expect(topRow.getByRole('button', { name: /Ship it.*recommended/ })).toBeVisible();
  await expect(row.getByRole('button', { name: /Ship it.*recommended/ })).toBeVisible();
  await expect(page.locator('[data-group="asks-account"]')).toContainText('Accounts and purchases');
  await expect(page.locator('[data-group="asks-info"]')).toContainText('Information');
  // More than a handful of hands-on tests: sets by lane tags.
  const hands = page.locator('[data-group="asks-hands"]');
  await expect(hands.locator('[data-group="asks-hands-lane-ios"]')).toContainText('Hands-on tests: ios');
  await expect(hands.locator('[data-group="asks-hands-lane-android"]')).toContainText('· 2');
  await expect(hands.locator('[data-group="asks-hands-lane-android + lane-ios"]')).toContainText('android + ios');
  await expect(hands.locator('[data-group="asks-hands-none"]')).toContainText('no device lane');
  await page.screenshot({ path: `${SHOTS}/asks-waiting-desktop.png`, fullPage: true });

  // Answer with an option: the row goes and the sidebar count drops, with no reload.
  const before = Number(await count(page).textContent());
  await row.getByRole('button', { name: /Ship it/ }).click();
  await expect(row).toHaveCount(0);
  await expect(topRow).toHaveCount(0);
  // The count drops at once and matches the server (each ask's thread message is also a chat mention until read).
  await expect.poll(async () => Number(await count(page).textContent())).toBeLessThan(before);
  const after = (await api(page, 'GET', '/waiting')).total as number;
  await expect(count(page)).toHaveText(String(after));
  const answered = (await api(page, 'GET', `/issues/${ship.key}`)).asks.at(-1);
  expect(answered).toMatchObject({ state: 'answered', choice: 'Ship it', answered_by: 'tester' });
  expect((await api(page, 'GET', `/issues/${ship.key}`)).status).toBe('new');

  // Not now: hidden until tomorrow, still open.
  const infoRow = page.locator(`[data-ask="${info.id}"]`);
  await infoRow.getByRole('button', { name: 'Not now' }).click();
  await infoRow.getByRole('button', { name: 'Tomorrow' }).click();
  await expect(infoRow).toHaveCount(0);
  await expect(count(page)).toHaveText(String(after - 1));
  const open = (await api(page, 'GET', `/issues/${info.key}`)).ask;
  expect(open.state).toBe('open');
  expect(Date.parse(open.snoozed_until)).toBeGreaterThan(Date.now());
  expect(problems).toEqual([]);
  await ctx.close();

  // A phone: groups with counts, nothing wider than the screen.
  const phone = await signedIn(browser, { viewport: PHONE, touch: true });
  await phone.page.goto('/waiting');
  await expect(phone.page.locator('[data-group="asks-hands"]')).toBeVisible();
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await phone.page.screenshot({ path: `${SHOTS}/asks-waiting-phone.png`, fullPage: true });
  await phone.page.screenshot({ path: `${SHOTS}/asks-waiting-phone-top.png` });
  expect(phone.problems).toEqual([]);
  await phone.ctx.close();
});

test('Waiting on you keeps a half-typed answer through a refresh of the list, another row changing, and a reload (DF-48)', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const mine = await asked(page, 'Which regions launch first?', { kind: 'info', question: 'Which regions should the first release go to?' });
  const other = await asked(page, 'Name of the beta channel', { kind: 'info', question: 'What should the beta channel be called?' });
  await page.goto('/waiting');
  const row = page.locator(`[data-ask="${mine.id}"]`);
  const box = row.getByLabel('Your answer');
  await box.fill('Australia first, then');
  await row.getByRole('button', { name: 'Not mine' }).click();
  await row.getByLabel("Why it isn't yours").fill('Ask the');
  await box.focus();
  const mark = await box.evaluateHandle((el) => el);

  // The list is fetched again (as it is every minute, and when the tab comes back): nothing in the row moves.
  const refresh = async () => {
    const got = page.waitForResponse((r) => r.url().endsWith('/api/v1/waiting') && r.status() === 200);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await got;
    await page.waitForTimeout(300);
  };
  await refresh();
  await expect(box).toHaveValue('Australia first, then');
  await expect(box).toBeFocused();
  expect(await box.evaluate((el, m) => el === m, mark)).toBe(true); // the same element: the row was not rebuilt
  await expect(row.getByLabel("Why it isn't yours")).toHaveValue('Ask the');

  // Another ask is answered elsewhere, so the list changes: this row and its text stay.
  await api(page, 'POST', `/asks/${other.id}/answer`, { answer: 'Preview' });
  await refresh();
  await expect(page.locator(`[data-ask="${other.id}"]`)).toHaveCount(0);
  await expect(box).toHaveValue('Australia first, then');
  expect(await box.evaluate((el, m) => el === m, mark)).toBe(true);

  // Leaving the page, and reloading the tab, keep the draft until it is sent.
  await page.goto('/factory');
  await page.goto('/waiting');
  await expect(row.getByLabel('Your answer')).toHaveValue('Australia first, then');
  await page.reload();
  await expect(row.getByLabel('Your answer')).toHaveValue('Australia first, then');
  // The ticket page shows the same draft.
  await page.goto(`/issues/${mine.key}`);
  await expect(page.getByLabel('Your answer')).toHaveValue('Australia first, then');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(async () => (await api(page, 'GET', `/issues/${mine.key}`)).asks.at(-1)?.answer).toBe('Australia first, then');
  // The draft goes once the page has the server's answer (a moment after the server has it).
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('dfly.draft.')))).toEqual([]);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Waiting on you filtered by project: only that project, in the address, and the sidebar count stays the total (DF-49)', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  if (!(await api(page, 'GET', '/projects')).projects.some((p: { key: string }) => p.key === 'AB')) {
    await api(page, 'POST', '/projects', { key: 'AB', name: 'Asks two' });
    await api(page, 'PUT', '/projects/AB/members', { username: 'claude-code', role: 'developer' });
  }
  const here = await asked(page, 'Pick the launch date', { kind: 'decision', question: 'Launch on the 1st or the 15th?', options: ['1st', '15th'] });
  const abKey = (await api(page, 'POST', '/issues', { project: 'AB', summary: 'Choose the icon colour' }, agent())).issue.key as string;
  const there = (await api(page, 'POST', `/issues/${abKey}/asks`, { to: 'tester', kind: 'decision', question: 'Blue or green?' }, agent())).ask.id as number;

  await page.goto('/waiting');
  await expect(page.locator(`[data-ask="${here.id}"]`)).toBeVisible();
  await expect(page.locator(`[data-ask="${there}"]`)).toBeVisible();
  const total = Number(await count(page).textContent());
  const picker = page.getByTestId('waiting-filters').getByRole('combobox');
  await expect(picker.locator('option', { hasText: 'AB · Asks two (1)' })).toHaveCount(1);
  await picker.selectOption('AB');
  await expect(page).toHaveURL(/\/waiting\?project=AB$/);
  await expect(page.locator(`[data-ask="${there}"]`)).toBeVisible();
  await expect(page.locator('[data-ask]')).toHaveCount(1);
  await expect(page.getByText('1 item', { exact: true })).toBeVisible();
  await expect(count(page)).toHaveText(String(total)); // the sidebar counts every project

  // A reload keeps the filter; answering removes the row at once and the project is then empty.
  await page.reload();
  await expect(page.locator('[data-ask]')).toHaveCount(1);
  await page.locator(`[data-ask="${there}"]`).getByLabel('Your answer').fill('Green');
  await page.locator(`[data-ask="${there}"]`).getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Nothing in Asks two is waiting on you')).toBeVisible();
  // From a project with nothing waiting to one with items (DF-50: this showed "Something went wrong"), and back.
  await picker.selectOption('AK');
  await expect(page.locator(`[data-ask="${here.id}"]`)).toBeVisible();
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
  await picker.selectOption('AB');
  await expect(page.getByText('Nothing in Asks two is waiting on you')).toBeVisible();
  await picker.selectOption('');
  await expect(page).toHaveURL(/\/waiting$/);
  await expect(page.locator(`[data-ask="${here.id}"]`)).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('The ask on the ticket page: answered there, then shown with its answer', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const { key, id } = await asked(page, 'Pick the default theme', { kind: 'decision', question: 'Light or dark by default for new installs?', options: ['Light', 'Dark'] });
  await page.goto(`/issues/${key}`);
  const banner = page.getByRole('region', { name: 'Question', exact: true });
  await expect(banner).toHaveAttribute('data-ask', String(id));
  await expect(banner).toContainText('Waiting on you');
  await expect(banner).toContainText('Light or dark by default');
  await page.screenshot({ path: `${SHOTS}/asks-ticket.png` });
  await banner.getByLabel('Your answer').fill('Follow the system setting; dark when there is none.');
  await banner.getByRole('button', { name: 'Send' }).click();
  await expect(banner).toHaveCount(0);
  const past = page.getByRole('region', { name: /^Questions/ });
  await expect(page.locator(`[data-past-ask="${id}"]`)).toContainText('Answered by tester');
  await expect(page.locator(`[data-past-ask="${id}"]`)).toContainText('Follow the system setting');
  await expect(past).toBeVisible();
  // The answer is a note on the ticket too.
  await expect(page.getByRole('list', { name: 'Timeline' })).toContainText("Answer to claude-code's question");
  expect(problems).toEqual([]);
  await ctx.close();
});

test('An @mention in a ticket note shows in Waiting on you and clears when the ticket is opened', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const key = (await api(page, 'POST', '/issues', { project: 'AK', summary: 'Battery drain on the iPad overnight' }, sam())).issue.key as string;
  await api(page, 'POST', `/issues/${key}/notes`, { body: '@tester could you leave your iPad on overnight and check the battery graph?' }, sam());

  await page.goto('/waiting');
  const mentions = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Mentions' }) });
  const link = mentions.getByRole('link', { name: new RegExp(key) });
  await expect(link).toContainText('sam mentioned you in a note');
  await expect(link).toContainText('leave your iPad on overnight');
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/issues/${key}#note-\\d+$`));
  // The mention is a chip in the note.
  await expect(page.locator('li[id^="note-"] .mention-me')).toHaveText('@tester');
  await expect.poll(async () => (await api(page, 'GET', '/waiting')).mentions.filter((m: { issue?: string }) => m.issue === key).length).toBe(0);

  // The note box completes @names.
  const box = page.locator('#note-body');
  await box.fill('');
  await box.pressSequentially('Thanks @sa');
  await expect(page.getByRole('listbox', { name: 'People to mention' })).toBeVisible();
  await box.press('Enter');
  await expect(box).toHaveValue('Thanks @sam ');
  expect(problems).toEqual([]);
  await ctx.close();
});
