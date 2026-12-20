// Quality gates (0.12.0): the Definition of Done checklist on the issue page with a manager's override, approving a
// sign-off an agent asked for, and the Waiting on you page (desktop sidebar and the phone's Account link). Uses its own
// project, QG, and sorts last so the seeded counts other specs check are untouched.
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
  return { status: res.status(), body: await res.json() };
}

/** Project QG (made once per run): the agent and Sam are developers; release issues need sign-off. */
async function project(page: Page) {
  const p = await api(page, 'GET', '/projects/QG');
  if (p.status === 200) return;
  await api(page, 'POST', '/projects', { key: 'QG', name: 'Quality gates', description: 'Definition of Done and sign-off checks.' });
  await api(page, 'POST', '/projects/QG/categories', { name: 'Migration' });
  await api(page, 'PUT', '/projects/QG/members', { username: 'claude-code', role: 'developer' });
  await api(page, 'PUT', '/projects/QG/members', { username: 'sam', role: 'developer' });
  await api(page, 'PATCH', '/projects/QG', { signoff: { tags: ['release'], categories: ['Migration'] } });
}

test('Definition of Done: checklist on the issue page, refusal, and a manager override with a reason', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  await api(page, 'PATCH', '/projects/QG', { done: { mode: 'enforce', rules: { tests_verified: true, docs_linked: true } } });
  const key = (await api(page, 'POST', '/issues', { project: 'QG', summary: 'Export drops the last row' })).body.issue.key as string;

  await page.goto(`/issues/${key}`);
  const dod = page.getByRole('region', { name: 'Definition of Done' });
  await expect(dod).toBeVisible();
  await expect(dod).toContainText('Enforced');
  await expect(dod.locator('[data-rule="tests_verified"]')).toHaveAttribute('data-ok', 'no');
  await expect(dod.locator('[data-rule="docs_linked"]')).toHaveAttribute('data-ok', 'no');
  await expect(dod).toContainText('No test runs recorded');

  // A passing test turns its line green; the docs rule still fails.
  await api(page, 'POST', `/issues/${key}/tests`, { name: 'export keeps every row', result: 'pass' });
  await page.reload();
  await expect(dod.locator('[data-rule="tests_verified"]')).toHaveAttribute('data-ok', 'yes');
  await expect(dod).toHaveAttribute('data-done', 'failing');
  await page.screenshot({ path: `${SHOTS}/quality-dod-checklist.png` });

  // Resolving is refused; as a manager (admin) the sheet offers an override with a reason.
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('radio', { name: 'Resolved' }).click();
  await page.getByRole('button', { name: 'Move to Resolved' }).click();
  await expect(page.getByRole('alert')).toContainText("can't be resolved as fixed");
  const reason = page.getByRole('textbox', { name: 'Override reason' });
  await expect(reason).toBeVisible();
  await reason.fill('Docs ship with the next release note');
  await page.getByRole('button', { name: 'Move to Resolved' }).click();
  await expect(page.getByText(`${key} is now resolved`)).toBeVisible();
  await expect(page.locator('[data-timeline="signoff"]').filter({ hasText: 'Definition of Done rules failed' })).toBeVisible();
  const issue = (await api(page, 'GET', `/issues/${key}`)).body;
  expect(issue.status).toBe('resolved');
  expect(issue.history.some((e: any) => e.type === 'done_overridden' && e.data.reason === 'Docs ship with the next release note')).toBe(true);
  await api(page, 'PATCH', '/projects/QG', { done: { mode: 'warn', rules: { docs_linked: false } } });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Sign-off: an agent asks, the person approves on the issue page, then the agent can resolve', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const agent = process.env.E2E_AGENT_TOKEN!;
  const key = (await api(page, 'POST', '/issues', { project: 'QG', summary: 'Publish 1.0 to the store', tags: ['release'] }, agent)).body.issue.key as string;
  expect((await api(page, 'POST', `/issues/${key}/transition`, { status: 'resolved' }, agent)).body.error.code).toBe('SIGNOFF_REQUIRED');
  expect((await api(page, 'POST', `/issues/${key}/signoff`, { note: 'Store listing and notes are ready' }, agent)).status).toBe(200);

  await page.goto(`/issues/${key}`);
  const banner = page.getByRole('region', { name: 'Sign-off' });
  await expect(banner).toHaveAttribute('data-signoff', 'pending');
  await expect(banner).toContainText('claude-code asked');
  await expect(banner).toContainText('Store listing and notes are ready');
  await page.screenshot({ path: `${SHOTS}/quality-signoff-pending.png` });
  await banner.getByRole('button', { name: 'Approve' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('textbox', { name: 'Note' }).fill('Checked the listing');
  await sheet.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(`Signed off ${key}`)).toBeVisible();
  await expect(banner).toHaveAttribute('data-signoff', 'approved');
  await expect(banner).toContainText('Signed off by tester');
  await expect(page.locator('[data-timeline="signoff"]').filter({ hasText: 'signed off' })).toBeVisible();

  const done = await api(page, 'POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed' }, agent);
  expect(done.status).toBe(200);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Waiting on you: sign-offs, questions and mentions, from the sidebar and from Account on a phone', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const agent = process.env.E2E_AGENT_TOKEN!;
  const sam = process.env.E2E_SAM_TOKEN!;
  const so = (await api(page, 'POST', '/issues', { project: 'QG', summary: 'Drop the legacy table', category: 'Migration' }, agent)).body.issue.key as string;
  await api(page, 'POST', `/issues/${so}/signoff`, { note: 'Backup verified first' }, agent);
  const fb = (await api(page, 'POST', '/issues', { project: 'QG', summary: 'Which export format do you want?' })).body.issue.key as string;
  await api(page, 'POST', `/issues/${fb}/transition`, { status: 'feedback' }, agent);
  await api(page, 'POST', '/chat/channels/general/messages', { body: '@tester the QG migration needs your eyes' }, sam);

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true });
  const link = nav.getByRole('link', { name: /^Waiting on you/ });
  await expect(link.getByTestId('waiting-count')).toHaveText(/^\d+$/);
  await link.click();
  await expect(page).toHaveURL(/\/waiting$/);
  await expect(page.getByRole('heading', { name: 'Waiting on you' })).toBeVisible();
  const signoffs = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Sign-offs' }) });
  await expect(signoffs.getByRole('link', { name: new RegExp(`${so} Drop the legacy table`) })).toBeVisible();
  await expect(signoffs).toContainText('claude-code asks to resolve it');
  const questions = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Questions' }) });
  await expect(questions.getByRole('link', { name: new RegExp(fb) })).toContainText('You reported it');
  const mentions = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Mentions' }) });
  await expect(mentions).toContainText('the QG migration needs your eyes');
  await page.screenshot({ path: `${SHOTS}/quality-waiting.png`, fullPage: true });

  // Each row goes to its item.
  await signoffs.getByRole('link', { name: new RegExp(so) }).click();
  await expect(page).toHaveURL(new RegExp(`/issues/${so}$`));
  await expect(page.getByRole('region', { name: 'Sign-off' })).toHaveAttribute('data-signoff', 'pending');
  expect(problems).toEqual([]);
  await ctx.close();

  // Phone: no sidebar; Account links to it.
  const phone = await signedIn(browser, { viewport: PHONE, touch: true });
  await phone.page.goto('/account');
  await phone.page.getByRole('link', { name: /Waiting on you/ }).click();
  await expect(phone.page).toHaveURL(/\/waiting$/);
  await expect(phone.page.getByRole('heading', { name: 'Sign-offs' })).toBeVisible();
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await phone.page.screenshot({ path: `${SHOTS}/quality-waiting-phone.png` });
  expect(phone.problems).toEqual([]);
  await phone.ctx.close();
});

test('Waiting on you groups feedback tickets: questions, decisions tagged owner-<you>, and hands-on tests', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await project(page);
  const agent = process.env.E2E_AGENT_TOKEN!;
  const feedback = async (summary: string, tags: string[]) => {
    const key = (await api(page, 'POST', '/issues', { project: 'QG', summary, tags }, agent)).body.issue.key as string;
    await api(page, 'POST', `/issues/${key}/transition`, { status: 'feedback' }, agent);
    return key;
  };
  const decision = await feedback('Choose a payment provider', ['owner-tester']);
  const hands = await feedback('Scan the label with a real phone', ['needs-hands']);
  const both = await feedback('Sign up for the SMS account and send a test', ['owner-tester', 'needs-human']);

  await page.goto('/waiting');
  const group = (name: string) => page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await expect(group('Tagged decisions and accounts').getByRole('link', { name: new RegExp(`${decision} `) })).toContainText('Tagged owner-tester');
  await expect(group('Tagged hands-on tests').getByRole('link', { name: new RegExp(`${hands} `) })).toContainText('Tagged needs-hands');
  // Several rules match: it shows once, under the owner tag.
  await expect(page.getByRole('link', { name: new RegExp(`${both} `) })).toHaveCount(1);
  await expect(group('Tagged decisions and accounts').getByRole('link', { name: new RegExp(`${both} `) })).toBeVisible();
  await expect(group('Questions').getByRole('link', { name: new RegExp(`${decision} `) })).toHaveCount(0);
  // The sidebar count matches the page.
  const w = (await api(page, 'GET', '/waiting')).body;
  const nav = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true });
  await expect(nav.getByTestId('waiting-count')).toHaveText(w.total > 99 ? '99+' : String(w.total));
  await page.screenshot({ path: `${SHOTS}/quality-waiting-groups.png`, fullPage: true });
  expect(problems).toEqual([]);
  await ctx.close();
});
