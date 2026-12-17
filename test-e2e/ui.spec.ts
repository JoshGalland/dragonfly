// End-to-end checks of the Dragonfly web UI against a seeded throwaway server. Run with ./test-e2e/run.sh.
import { test, expect, type Browser, type Page } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN!;
const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

/** Collect console errors, page errors and CSP violations; every test asserts there are none. */
function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return problems;
}

async function signedInPage(browser: Browser, opts: { viewport?: { width: number; height: number }; colorScheme?: 'light' | 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport ?? DESKTOP, colorScheme: opts.colorScheme ?? 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  const problems = watchConsole(page);
  return { ctx, page, problems };
}

async function api(page: Page, method: string, path: string, body?: unknown) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

test('sign-in screen: Keycloak PKCE redirect and API token sign-in', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: PHONE });
  const page = await ctx.newPage();
  const problems = watchConsole(page);
  const res = await page.goto('/');
  const csp = res!.headers()['content-security-policy'];
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  await expect(page.getByRole('button', { name: 'Sign in with Keycloak' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/signin-390-light.png`, animations: 'disabled' });

  // Keycloak: check the authorize request (PKCE S256, public client), then stop it before it leaves the machine.
  let authorizeUrl = '';
  await page.route('https://auth.example.com/**', (route) => {
    authorizeUrl = route.request().url();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>keycloak stub</p>' });
  });
  await page.getByRole('button', { name: 'Sign in with Keycloak' }).click();
  await expect.poll(() => authorizeUrl).toContain('/realms/myrealm/protocol/openid-connect/auth');
  const u = new URL(authorizeUrl);
  expect(u.searchParams.get('client_id')).toBe('dragonfly');
  expect(u.searchParams.get('response_type')).toBe('code');
  expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  expect(u.searchParams.get('code_challenge')).toBeTruthy();
  expect(u.searchParams.get('scope')).toBe('openid profile email');
  expect(u.searchParams.get('redirect_uri')).toMatch(/\/auth\/callback$/);
  // PKCE state lives in sessionStorage, never localStorage.
  await page.goto('/');
  expect(await page.evaluate(() => localStorage.length)).toBe(0);

  // API token sign-in
  await page.getByRole('button', { name: 'Use an API token' }).click();
  await page.getByLabel('API token').fill('dfly_wrong');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert')).toContainText(/invalid|expired|revoked/i);
  await page.getByLabel('API token').fill(TOKEN);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Issues', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => localStorage.length)).toBe(0);

  // Sign out clears the token
  await page.getByRole('link', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Use an API token' })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('dfly.token'))).toBeNull();
  expect(problems.filter((p) => !p.includes('401'))).toEqual([]);
  await ctx.close();
});

test('issues list: search, filters, sort and tags', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await page.goto('/');
  const rows = page.locator('main a[href^="/issues/"]');
  await expect(rows.first()).toBeVisible();
  await expect(page.getByText('YT-1', { exact: true })).toBeVisible();
  // Agent claim badge and occurrence count
  await expect(page.getByTitle('Claimed by claude-code')).toBeVisible();
  await expect(page.getByTitle('Seen 2 times')).toBeVisible();

  await page.getByLabel('Search issues').fill('airplane');
  await expect(page).toHaveURL(/q=airplane/);
  await expect(rows).toHaveCount(1);
  // Full-text search: the matched words are marked in the summary and in a snippet of the field that matched.
  await expect(rows.first().locator('mark')).toHaveText(/airplane/i);
  const snippet = page.locator('main [data-snippet]');
  await expect(snippet).toHaveCount(1);
  await expect(snippet).toContainText('Description');
  await expect(snippet.locator('mark')).toHaveText(/airplane/i);
  // Words in any order and a prefix of the last one; search syntax in the box is just text.
  await page.getByLabel('Search issues').fill('mode airpl');
  await expect(rows).toHaveCount(1);
  await page.getByLabel('Search issues').fill('"airplane OR');
  await expect(page.getByText('No issues match these filters')).toBeVisible();
  await page.getByLabel('Search issues').fill('');
  await expect(rows).toHaveCount(6);

  await page.getByRole('radio', { name: 'Resolved' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Group call echo');
  await page.getByRole('radio', { name: 'All' }).click();
  await expect(rows).toHaveCount(8);
  await page.getByRole('radio', { name: 'Open' }).click();

  await page.getByLabel('Severity').selectOption('major');
  await expect(rows).toHaveCount(3);
  await page.getByLabel('Handler').selectOption('none');
  await expect(rows).toHaveCount(2);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(rows).toHaveCount(6);

  await page.getByRole('button', { name: '#ble' }).first().click();
  await expect(page).toHaveURL(/tag=ble/);
  await expect(rows).toHaveCount(2);
  await page.getByRole('button', { name: 'Remove tag filter ble' }).click();
  await page.getByLabel('Project').selectOption('WEB');
  await expect(page.getByText('No open bugs in WEB')).toBeVisible();
  await page.getByLabel('Project').selectOption('');
  await page.getByLabel('Sort').selectOption('updated');
  await expect(page).toHaveURL(/sort=updated/);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('issue detail: note, transition, edit with revision, conflict, tag, link, watch, release claim', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await page.goto('/issues/YT-1');
  await expect(page.getByRole('heading', { name: /crash when a BLE peer disconnects/ })).toBeVisible();
  await expect(page.getByText('Pixel 8')).toBeVisible();
  await expect(page.getByText('Private', { exact: true }).first()).toBeVisible();
  await expect(page.locator('li').filter({ hasText: 'occurrence' }).first()).toBeVisible();

  // Add a note
  await page.getByLabel('Add a note').fill('Reproduced on a Pixel 8 with two peers.');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByText('Reproduced on a Pixel 8 with two peers.')).toBeVisible();

  // Transition new → confirmed
  await page.getByRole('button', { name: 'Change status' }).click();
  const sheet = page.locator('dialog[open]');
  await sheet.getByRole('radio', { name: 'Confirmed' }).click();
  await sheet.getByLabel('Note').fill('Confirmed from two field reports.');
  await sheet.getByRole('button', { name: 'Move to Confirmed' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('header').getByText('Confirmed', { exact: true })).toBeVisible();

  // Edit with expected_revision
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.locator('dialog[open]').getByLabel('Priority').selectOption('immediate');
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('dialog[open]')).toBeHidden();
  await expect(page.getByTitle('Priority: Immediate').first()).toBeVisible();

  // Conflict: someone else edits while the sheet is open
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.locator('dialog[open]').getByLabel('Summary').fill('Android: crash when a BLE peer disconnects while sending');
  await api(page, 'PATCH', '/issues/YT-1', { branch: 'fix/gatt-null' });
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('dialog[open]').getByText('This issue changed while you were editing')).toBeVisible();
  await page.locator('dialog[open]').getByRole('button', { name: 'Reload issue' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('fix/gatt-null').filter({ visible: true }).first()).toBeVisible();

  // Tag, link, watch
  await page.getByPlaceholder('Add a tag').fill('regression-risk');
  await page.getByPlaceholder('Add a tag').press('Enter');
  await expect(page.getByRole('link', { name: '#regression-risk' })).toBeVisible();
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await page.locator('dialog[open]').getByLabel('Other issue').fill('YT-3');
  await page.locator('dialog[open]').getByRole('button', { name: 'Link', exact: true }).click();
  await expect(page.getByRole('link', { name: /YT-3 Android: BLE scan stalls/ })).toBeVisible();
  const watchBtn = page.getByRole('button', { name: /^(Watch|Unwatch)$/ });
  const before = await watchBtn.textContent();
  await watchBtn.click();
  await expect(watchBtn).not.toHaveText(before!);

  // The timeline has the status change inline.
  await expect(page.locator('#timeline-h + ol, section[aria-labelledby="timeline-h"] ol').first().getByText(/changed status from New to Confirmed/)).toBeVisible();

  // Release the agent's claim on YT-2 (admin counts as manager)
  await page.goto('/issues/YT-2');
  await expect(page.getByText('is working on this')).toBeVisible();
  await page.getByRole('button', { name: 'Release' }).click();
  await expect(page.getByText('is working on this')).toBeHidden();
  // The deliberate revision conflict shows up as one failed (409) request; nothing else may.
  expect(problems.filter((p) => !p.includes('status of 409'))).toEqual([]);
  await ctx.close();
});

test('notes: Markdown renders, preview works, hostile HTML is inert, long code scrolls inside its block on phones', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await page.goto('/issues/YT-4');
  await expect(page.getByRole('heading', { name: /delivery receipts/ })).toBeVisible();
  await expect(page.getByText('Markdown supported')).toBeVisible();

  // Compose with Write / Preview
  const run = Date.now().toString(36);
  const md = `Root cause ${run}` + ' in **Receipts.swift**, see `merge()`:\n\n```\nlet sorted = receipts.sorted { $0.seq < $1.seq }\n```\n\n- one\n- two\n\nDocs: [ordering](https://example.com/ordering)';
  await page.getByLabel('Add a note').fill(md);
  await page.getByRole('radio', { name: 'Preview' }).click();
  const preview = page.getByRole('region', { name: 'Note preview' });
  await expect(preview.locator('pre code')).toContainText('receipts.sorted { $0.seq < $1.seq }');
  await expect(preview.locator('strong')).toHaveText('Receipts.swift');
  await page.getByRole('radio', { name: 'Write' }).click();
  await expect(page.getByLabel('Add a note')).toHaveValue(md);
  await page.getByRole('button', { name: 'Add note' }).click();
  const notes = page.locator('ol li');
  const note = notes.filter({ hasText: `Root cause ${run}` });
  await expect(note.locator('pre code')).toContainText('receipts.sorted { $0.seq < $1.seq }');
  await expect(note.locator('ul li')).toHaveCount(2);
  const link = note.getByRole('link', { name: 'ordering' });
  await expect(link).toHaveAttribute('href', 'https://example.com/ordering');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  await expect(page.getByLabel('Add a note')).toHaveValue('');

  // Hostile note from the API: shows as text, runs nothing, loads nothing.
  await api(page, 'POST', '/issues/YT-4/notes', {
    body: `XSS probe ${run} <script>window.__xss = 1</script>\n\n<img src=x onerror="window.__xss = 2">\n\n[click me](javascript:window.__xss=3) ![pic](https://example.com/p.png)`,
  });
  await page.reload();
  const bad = notes.filter({ hasText: `XSS probe ${run}` });
  await expect(bad).toContainText('<script>window.__xss = 1</script>');
  await expect(bad).toContainText('<img src=x onerror=');
  await expect(bad.locator('script, img, [onerror]')).toHaveCount(0);
  await expect(bad.locator('a', { hasText: 'click me' })).not.toHaveAttribute('href');
  await expect(bad.getByRole('link', { name: 'pic' })).toHaveAttribute('href', 'https://example.com/p.png');
  await bad.getByText('click me').click();
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  await expect(page).toHaveURL(/\/issues\/YT-4$/);

  // A long unbroken code line and URL must not make a phone scroll sideways.
  const long = run + 'x'.repeat(400);
  await api(page, 'POST', '/issues/YT-4/notes', { body: `Long line:\n\n\`\`\`\n${long}\n\`\`\`\n\nhttps://example.com/${long}` });
  expect(problems).toEqual([]);
  await ctx.close();

  for (const scheme of ['light', 'dark'] as const) {
    for (const [name, vp] of [['390', PHONE], ['1440', DESKTOP]] as const) {
      const v = await signedInPage(browser, { viewport: vp, colorScheme: scheme });
      await v.page.goto('/issues/YT-4');
      const pre = v.page.locator('ol li pre').filter({ hasText: long });
      await expect(pre).toBeVisible();
      // The page never scrolls sideways; the code block scrolls inside itself instead.
      await expect.poll(() => v.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      await expect.poll(() => pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await v.page.locator('#timeline-h').scrollIntoViewIfNeeded();
      await v.page.screenshot({ path: `${SHOTS}/notes-md-${name}-${scheme}-full.png`, fullPage: true, animations: 'disabled' });
      expect(v.problems).toEqual([]);
      await v.ctx.close();
    }
  }
});

test('board: drag on desktop, column picker and move menu on phone', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await page.goto('/board?project=YT');
  const col = (name: string) => page.getByRole('region', { name: `${name} column` });
  await expect(col('New')).toBeVisible();
  const card = col('New').locator('article').filter({ hasText: 'Recieve' });
  await expect(card).toBeVisible();
  await card.dragTo(col('Acknowledged'));
  await expect(col('Acknowledged').locator('article').filter({ hasText: 'Recieve' })).toBeVisible();
  const issue = await api(page, 'GET', '/issues/YT-5');
  expect(issue.status).toBe('acknowledged');
  await ctx.close();

  const phone = await signedInPage(browser, { viewport: PHONE });
  await phone.page.goto('/board?project=YT');
  await phone.page.getByRole('tab', { name: /Acknowledged/ }).click();
  const pcard = phone.page.locator('article').filter({ hasText: 'Recieve', visible: true });
  await expect(pcard).toBeVisible();
  await pcard.getByLabel('Move YT-5 to').selectOption('confirmed');
  await expect(phone.page.getByText('YT-5 moved to Confirmed')).toBeVisible();
  expect((await api(phone.page, 'GET', '/issues/YT-5')).status).toBe('confirmed');
  expect([...problems, ...phone.problems]).toEqual([]);
  await phone.ctx.close();
});

test('report issue, then a deduplicated repeat', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser, { viewport: PHONE });
  await page.goto('/');
  await page.getByRole('link', { name: 'Report' }).click();
  await page.getByLabel('Project').selectOption('YT');
  await expect(page.getByLabel('Priority')).toHaveValue('normal');
  await expect(page.getByLabel('Reproducible')).toHaveValue('have_not_tried');
  await page.getByLabel('Summary').fill('iOS: keyboard covers the message box on iPhone SE');
  await page.getByLabel('Description').fill('On small screens the composer stays under the keyboard.');
  await page.getByLabel('Severity').selectOption('minor');
  await page.getByLabel('Category').selectOption('Messaging');
  await page.getByLabel('Tags').fill('ios, ui');
  await page.getByLabel('Platform').selectOption('ios');
  await page.getByLabel('OS version').fill('19.1');
  await page.getByLabel('Device').fill('iPhone SE');
  await page.getByLabel('Fingerprint').fill('ios-keyboard-overlap');
  await page.screenshot({ path: `${SHOTS}/report-390-light.png`, fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: 'Report issue' }).click();
  await expect(page).toHaveURL(/\/issues\/YT-9$/);
  await expect(page.getByRole('heading', { name: /keyboard covers the message box/ })).toBeVisible();
  await expect(page.getByText('iPhone SE', { exact: true }).filter({ visible: true }).first()).toBeVisible();

  await page.goto('/report?project=YT');
  await page.getByLabel('Summary').fill('Composer hidden by keyboard (again)');
  await page.getByLabel('Fingerprint').fill('ios-keyboard-overlap');
  await page.getByRole('button', { name: 'Report issue' }).click();
  await expect(page).toHaveURL(/\/issues\/YT-9$/);
  await expect(page.getByText('This matched an existing issue')).toBeVisible();
  await expect(page.getByTitle('Seen 2 times')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('projects: roadmap, changelog, setup actions', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: /Yall Talk/ })).toBeVisible();
  await page.getByRole('link', { name: /Yall Talk/ }).click();
  await expect(page.getByText('Unclaimed open')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/project-1440-light.png`, fullPage: true, animations: 'disabled' });
  await page.getByRole('radio', { name: 'Roadmap' }).click();
  await expect(page.getByRole('progressbar', { name: '0.4.0 progress' })).toBeVisible();
  await page.getByRole('radio', { name: 'Changelog' }).click();
  await expect(page.getByText('Group call echo on speakerphone')).toBeVisible();
  await page.getByRole('radio', { name: 'Setup' }).click();
  await page.getByPlaceholder('New category, e.g. Bluetooth').fill('Onboarding');
  await page.getByPlaceholder('New category, e.g. Bluetooth').press('Enter');
  await expect(page.getByText('Onboarding', { exact: true })).toBeVisible();
  await page.getByPlaceholder('New version, e.g. 0.4.0').fill('0.6.0');
  await page.getByPlaceholder('New version, e.g. 0.4.0').press('Enter');
  await expect(page.getByText('0.6.0', { exact: true })).toBeVisible();
  await page.getByLabel('User').selectOption('sam');
  await page.getByLabel('Role').selectOption('manager');
  await page.getByRole('button', { name: 'Set role' }).click();
  await expect(page.getByText('sam is now manager')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/project-setup-1440-light.png`, fullPage: true, animations: 'disabled' });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('activity feed and account tokens', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser, { viewport: PHONE, colorScheme: 'dark' });
  await page.goto('/activity');
  await expect(page.getByText('Today')).toBeVisible();
  await expect(page.getByText(/released the claim/).first()).toBeVisible();
  await expect(page.getByText(/recorded a passing run of “no echo on speakerphone in a 3-way call”/)).toBeVisible();
  await expect(page.getByText(/linked documentation “Changelog 0.4.0”/)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/activity-390-dark.png`, animations: 'disabled' });

  await page.goto('/account');
  await expect(page.getByText('tester').filter({ visible: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'New token' }).click();
  await page.locator('dialog[open]').getByLabel('Name').fill('e2e-throwaway');
  await page.locator('dialog[open]').getByRole('button', { name: 'Create token' }).click();
  await expect(page.getByTestId('new-token')).toHaveText(/^dfly_/);
  await page.screenshot({ path: `${SHOTS}/account-token-390-dark.png`, animations: 'disabled' });
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  const row = page.locator('div').filter({ has: page.getByText('e2e-throwaway', { exact: true }) }).filter({ has: page.getByRole('button', { name: 'Revoke' }) }).last();
  await row.getByRole('button', { name: 'Revoke' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('Token “e2e-throwaway” revoked')).toBeVisible();
  await expect(page.locator('p').filter({ hasText: 'e2e-throwaway' }).getByText('Revoked')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('issue tests and documentation at phone and desktop, no sideways scroll', async ({ browser }) => {
  const all: string[] = [];
  for (const [name, vp, scheme] of [['390', PHONE, 'light'], ['1440', DESKTOP, 'light'], ['390', PHONE, 'dark']] as const) {
    const { ctx, page, problems } = await signedInPage(browser, { viewport: vp, colorScheme: scheme });
    // The list shows the verification state of issues with tests.
    await page.goto('/');
    const row = (key: string) => page.locator('main div.group').filter({ has: page.getByText(key, { exact: true }) });
    await expect(row('YT-2').locator('[data-verification="verified"]')).toBeVisible();
    await expect(row('YT-3').locator('[data-verification="failing"]')).toBeVisible();
    await expect(row('YT-4').locator('[data-verification]')).toHaveCount(0);

    await page.goto('/issues/YT-2');
    const tests = page.getByRole('region', { name: /^Tests/ });
    await expect(tests.getByRole('heading', { name: /Tests\s*2/ })).toBeVisible();
    await expect(tests.locator('[data-verification="verified"]')).toHaveText('Verified');
    const e2e = tests.locator('li').filter({ hasText: 'call survives 60 s with the phone locked' }).first();
    await expect(e2e).toContainText('e2e');
    await expect(e2e).toContainText('2 runs');
    await e2e.locator('summary').click();
    await expect(e2e.getByText('ios/YallTalkUITests/CallBackgroundTests.swift:testCallSurvivesLock')).toBeVisible();
    await expect(e2e.getByText(/xcodebuild test -scheme YallTalk/)).toBeVisible();
    const runs = e2e.getByRole('list', { name: /Runs of/ });
    await expect(runs.locator('li')).toHaveCount(2);
    await expect(runs.locator('li').first()).toContainText('Passed');
    await expect(runs.locator('li').nth(1)).toContainText('Failed');
    await expect(runs.locator('li').nth(1).locator('pre')).toContainText('TEST FAILED');

    const docs = page.getByRole('region', { name: /^Documentation/ });
    const link = docs.getByRole('link', { name: /Calls in the background/ });
    await expect(link).toHaveAttribute('href', 'https://example.com/yalltalk/docs/calls#background');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(docs.locator('code')).toHaveText('ios/YallTalk/Resources/CHANGELOG.md#0.4.0-calls-keep-running-in-the-background');

    // Long test output scrolls inside its box; the page never scrolls sideways.
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways).toBeLessThanOrEqual(0);
    await tests.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/tests-${name}-${scheme}.png`, animations: 'disabled' });
    await page.screenshot({ path: `${SHOTS}/tests-${name}-${scheme}-full.png`, fullPage: true, animations: 'disabled' });

    // An issue with nothing recorded says so.
    await page.goto('/issues/YT-4');
    await expect(page.getByText(/No tests recorded/)).toBeVisible();
    await expect(page.getByText(/No documentation linked/)).toBeVisible();
    all.push(...problems);
    await ctx.close();
  }
  expect(all).toEqual([]);
});

test('screenshots: issues, detail, board at phone and desktop, light and dark', async ({ browser }) => {
  const all: string[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    for (const [name, vp] of [['390', PHONE], ['1440', DESKTOP]] as const) {
      const { ctx, page, problems } = await signedInPage(browser, { viewport: vp, colorScheme: scheme });
      await page.goto('/');
      await expect(page.locator('main a[href^="/issues/"]').first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/issues-${name}-${scheme}.png`, animations: 'disabled' });
      await page.goto('/issues/YT-2');
      await expect(page.getByRole('heading', { name: /call drops/ })).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/detail-${name}-${scheme}.png`, animations: 'disabled' });
      await page.screenshot({ path: `${SHOTS}/detail-${name}-${scheme}-full.png`, fullPage: true, animations: 'disabled' });
      await page.goto('/board?project=YT');
      await expect(page.locator('article').filter({ visible: true }).first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/board-${name}-${scheme}.png`, animations: 'disabled' });
      await page.goto('/issues/YT-1');
      await page.getByRole('button', { name: 'Change status' }).click();
      await page.locator('dialog[open]').getByRole('radio', { name: 'Resolved' }).click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${SHOTS}/sheet-${name}-${scheme}.png`, animations: 'disabled' });
      all.push(...problems);
      await ctx.close();
    }
  }
  expect(all).toEqual([]);
});

test('resolving as fixed without a passing test warns in the app but still resolves', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  const made = await api(page, 'POST', '/issues', { project: 'YT', summary: 'Untested fix for the resolve warning' });
  const key = made.issue.key as string;
  await api(page, 'POST', `/issues/${key}/transition`, { status: 'confirmed' });
  await page.goto(`/issues/${key}`);
  await page.getByRole('button', { name: 'Change status' }).click();
  const sheet = page.locator('dialog[open]');
  await sheet.getByRole('radio', { name: 'Resolved' }).click();
  await sheet.getByRole('button', { name: 'Move to Resolved' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('header').getByText('Resolved', { exact: true })).toBeVisible();
  await expect(page.getByText('Resolved as fixed with no test run recorded. Record the test that proves the fix.')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Docs links load the docs site on the first click (no refresh)', async ({ browser }) => {
  for (const viewport of [DESKTOP, PHONE]) {
    const { page } = await signedInPage(browser, { viewport });
    // Desktop: the sidebar. Phone: Docs left the tab bar for Chat (CHAT.md) and lives on the Account page.
    await page.goto(viewport === PHONE ? '/account' : '/');
    await page.getByRole('link', { name: /^docs/i }).filter({ visible: true }).first().click();
    await expect(page).toHaveURL(/\/docs\/$/);
    await expect(page).toHaveTitle(/Dragonfly Docs/);
    await expect(page.locator('#root')).toHaveCount(0);
    await page.context().close();
  }
  const ctx = await browser.newContext({ viewport: PHONE });
  const page = await ctx.newPage();
  await page.goto('/');
  await page.getByRole('link', { name: /read the documentation/i }).click();
  await expect(page).toHaveTitle(/Dragonfly Docs/);
  await ctx.close();
});

test('docs logo goes back to the app', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: DESKTOP });
  const page = await ctx.newPage();
  await page.goto('/docs/agents/mcp/');
  await page.locator('a.md-logo').filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page).toHaveTitle(/^Dragonfly$/);
  await expect(page.locator('#root')).toHaveCount(1);
  await ctx.close();
});

test('a page that fails to load shows the error instead of hanging on the skeleton', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  const skeleton = page.locator('[aria-busy="true"]');

  // A bad link: the issue doesn't exist.
  await page.goto('/issues/YT-9999');
  await expect(page.getByRole('alert').filter({ hasText: "Issue 'YT-9999' not found" })).toBeVisible();
  await expect(skeleton).toHaveCount(0);

  // Network drops on the issue, issues list, board and project pages.
  await page.route(/\/api\/v1\/(issues|projects\/YT)(\/YT-1)?(\?.*)?$/, (route) => route.abort('failed'));
  for (const [path, heading] of [['/issues/YT-1', 'Issue'], ['/', 'Issues'], ['/board', 'Board'], ['/projects/YT', 'YT']] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(skeleton).toHaveCount(0);
  }
  await page.unroute(/\/api\/v1\/(issues|projects\/YT)(\/YT-1)?(\?.*)?$/);

  // Nothing threw: only the expected failed requests were logged.
  expect(problems.filter((p) => !/status of 404|net::ERR_FAILED/.test(p))).toEqual([]);
  await ctx.close();
});

test('reloading after an edit conflict shows the other change and drops the stale edits', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  const made = await api(page, 'POST', '/issues', { project: 'YT', summary: 'Conflict reload: original summary', priority: 'normal' });
  const key = made.issue.key as string;
  await page.goto(`/issues/${key}`);
  await page.getByRole('button', { name: 'Edit' }).click();
  const sheet = page.locator('dialog[open]');
  await sheet.getByLabel('Summary').fill('Conflict reload: my local summary');
  await sheet.getByLabel('Description').fill('My local description');
  await api(page, 'PATCH', `/issues/${key}`, { summary: 'Conflict reload: their summary', description: 'Their description' });
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet.getByText('This issue changed while you were editing')).toBeVisible();

  await sheet.getByRole('button', { name: 'Reload issue' }).click();
  await expect(sheet.getByLabel('Summary')).toHaveValue('Conflict reload: their summary');
  await expect(sheet.getByLabel('Description')).toHaveValue('Their description');
  await expect(sheet.getByText('This issue changed while you were editing')).toBeHidden();
  await expect(sheet.getByRole('button', { name: 'Save' })).toBeDisabled();

  // A new change now saves on top of theirs without overwriting it.
  await sheet.getByLabel('Priority').selectOption('high');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Conflict reload: their summary' })).toBeVisible();
  const after = await api(page, 'GET', `/issues/${key}`);
  expect(after).toMatchObject({ summary: 'Conflict reload: their summary', description: 'Their description', priority: 'high' });
  expect(problems.filter((p) => !p.includes('status of 409'))).toEqual([]);
  await ctx.close();
});

// These two add issues, so they run last (the issue list test counts the seeded ones).
test('board: filters, the resolved and closed toggle and card age live in the URL, on desktop and phone', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  // Fixtures: one issue waiting on a person, one blocked by another.
  const waiting = (await api(page, 'POST', '/issues', { project: 'YT', summary: 'Board: waiting for a log from the reporter' })).issue.key;
  await api(page, 'POST', `/issues/${waiting}/transition`, { status: 'feedback' });
  const blocked = (await api(page, 'POST', '/issues', { project: 'YT', summary: 'Board: blocked on the BLE rewrite' })).issue.key;
  await api(page, 'POST', `/issues/${blocked}/links`, { type: 'blocked_by', target: 'YT-3' });

  const col = (name: string) => page.getByRole('region', { name: `${name} column` });
  const cards = page.locator('section[aria-label$=" column"] article');
  const count = async (q: string) => (await api(page, 'GET', `/issues?project=YT&limit=200&${q}`)).total as number;
  await page.goto('/board?project=YT');
  await expect(col('New')).toBeVisible();
  // Resolved and closed are hidden by default.
  await expect(col('Resolved')).toHaveCount(0);
  await expect(col('Closed')).toHaveCount(0);
  await expect(cards).toHaveCount(await count('open=true'));
  // Each card shows how long it has been in its column.
  await expect(cards.first().locator('[data-age]')).toHaveText(/\d+[mhdw]$/);
  await expect(cards.first().locator('[data-age]')).toHaveAttribute('title', / since /);

  const done = page.getByRole('button', { name: 'Show resolved and closed' });
  await expect(done).toHaveAttribute('aria-pressed', 'false');
  await done.click();
  await expect(page).toHaveURL(/done=1/);
  await expect(col('Resolved').locator('article').filter({ hasText: 'Group call echo' })).toBeVisible();
  await expect(col('Closed').locator('article').filter({ hasText: 'notification sound plays twice' })).toBeVisible();

  await page.getByRole('button', { name: 'Waiting on a person' }).click();
  await expect(page).toHaveURL(/waiting=1/);
  await expect(cards).toHaveCount(await count('status=feedback'));
  await expect(col('Feedback').locator('article').filter({ hasText: 'waiting for a log' })).toBeVisible();
  await page.getByRole('button', { name: 'Waiting on a person' }).click();

  await page.getByRole('button', { name: 'Blocked', exact: true }).click();
  await expect(page).toHaveURL(/blocked=1/);
  await expect(cards).toHaveCount(await count('blocked=true'));
  await expect(cards.filter({ hasText: 'blocked on the BLE rewrite' })).toBeVisible();
  await page.getByRole('button', { name: 'Blocked', exact: true }).click();

  await page.getByLabel('People or agents').selectOption('agent');
  await expect(page).toHaveURL(/kind=agent/);
  await expect(cards).toHaveCount(await count('handler_kind=agent'));
  await expect(cards.filter({ hasText: 'call drops after 30 seconds' })).toBeVisible();
  await page.getByLabel('Handler').selectOption('sam');
  await expect(cards).toHaveCount(0);
  await page.getByLabel('Handler').selectOption('');
  await page.getByLabel('People or agents').selectOption('human');
  await expect(cards).toHaveCount(await count('handler_kind=human'));
  await page.getByPlaceholder('#tag').fill('ios');
  await page.getByPlaceholder('#tag').press('Enter');
  await expect(page).toHaveURL(/tag=ios/);
  await expect(cards).toHaveCount(await count('handler_kind=human&tag=ios'));

  // The filters survive a reload and can be shared.
  const shared = page.url();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Show resolved and closed' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('People or agents')).toHaveValue('human');
  await expect(page.getByRole('button', { name: 'Remove tag filter ios' })).toBeVisible();
  await expect(cards).toHaveCount(await count('handler_kind=human&tag=ios'));
  await page.screenshot({ path: `${SHOTS}/board-filters-1440-light.png`, animations: 'disabled' });
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page).toHaveURL(/\/board\?done=1$/);
  await ctx.close();

  // Phone: the same URL works, the column tabs include Resolved and Closed, and the move menu still works.
  const phone = await signedInPage(browser, { viewport: PHONE });
  expect(new URL(shared).searchParams.get('done')).toBe('1');
  await phone.page.goto('/board?project=YT&done=1');
  await expect(phone.page.getByRole('tab', { name: /Closed/ })).toBeVisible();
  await phone.page.getByRole('tab', { name: /Resolved/ }).click();
  await expect(phone.page.locator('article').filter({ hasText: 'Group call echo', visible: true })).toBeVisible();
  await phone.page.getByRole('button', { name: 'Show resolved and closed' }).click();
  await expect(phone.page.getByRole('tab', { name: /Closed/ })).toHaveCount(0);
  await phone.page.getByRole('tab', { name: /Feedback/ }).click();
  const card = phone.page.locator('article').filter({ hasText: 'waiting for a log', visible: true });
  await card.getByLabel(`Move ${waiting} to`).selectOption('confirmed');
  await expect(phone.page.getByText(`${waiting} moved to Confirmed`)).toBeVisible();
  await phone.page.screenshot({ path: `${SHOTS}/board-filters-390-light.png`, animations: 'disabled' });
  expect([...problems, ...phone.problems]).toEqual([]);
  await phone.ctx.close();
});

test('issue timeline: notes, changes, test runs, docs and the thread in order; status changes post into the thread', async ({ browser }) => {
  const { ctx, page, problems } = await signedInPage(browser);
  const key = (await api(page, 'POST', '/issues', { project: 'YT', summary: 'Timeline: pairing loops on Android 16' })).issue.key as string;
  await api(page, 'POST', `/issues/${key}/notes`, { body: 'Timeline analysis note', kind: 'analysis' });
  const thread = (await api(page, 'POST', `/issues/${key}/thread`, {})).thread;
  const sam = await page.request.fetch(`/api/v1/chat/channels/yt/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.E2E_SAM_TOKEN}`, 'content-type': 'application/json' },
    data: JSON.stringify({ body: 'Timeline thread reply from sam', parent_id: thread.root.id }),
  });
  expect(sam.ok()).toBe(true);
  await api(page, 'POST', `/issues/${key}/tests`, { name: 'bonding survives restart', result: 'pass', commit_sha: 'c0ffee12' });
  await api(page, 'POST', `/issues/${key}/docs`, { title: 'Pairing guide', url: 'https://example.com/pairing' });
  await api(page, 'POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed' });

  await page.goto(`/issues/${key}`);
  const tl = page.locator('section[aria-labelledby="timeline-h"] ol[aria-label="Timeline"] > li');
  const order = [
    /reported this issue/,
    /Timeline analysis note/,
    /Discussion of/,
    /Timeline thread reply from sam/,
    /passing run of “bonding survives restart”/,
    /linked documentation\s+Pairing guide/,
    /changed status from New to Resolved/,
    /in chat: .* resolved as fixed\./,
  ];
  await expect(tl.filter({ hasText: `in chat: ${key} resolved as fixed.` })).toBeVisible();
  const texts = await tl.allInnerTexts();
  let at = -1;
  for (const re of order) {
    const i = texts.findIndex((t, n) => n > at && re.test(t.replace(/\s+/g, ' ')));
    expect(i, `timeline entry ${re}`).toBeGreaterThan(at);
    at = i;
  }
  // Notes keep their markup in the timeline; links lead to chat.
  await expect(tl.filter({ hasText: 'Timeline thread reply from sam' }).getByRole('link', { name: /Reply in #yt/ })).toHaveAttribute('href', /\/chat\/yt/);
  await page.locator('#timeline-h').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/issue-timeline-1440-light.png`, animations: 'disabled', fullPage: true });

  // The status change is a system message in the thread: labelled, and not unread for others.
  const unread = async () =>
    (await (await page.request.fetch('/api/v1/chat/channels/yt', { headers: { authorization: `Bearer ${process.env.E2E_SAM_TOKEN}` } })).json()).unread as number;
  const before = await unread();
  await api(page, 'POST', `/issues/${key}/transition`, { status: 'closed', resolution: 'fixed' });
  expect(await unread()).toBe(before);
  await page.goto(`/chat/yt?thread=${thread.root.id}`);
  const sys = page.locator('aside[aria-label="Thread"] article[data-kind="system"]');
  await expect(sys).toHaveCount(2);
  await expect(sys.last()).toContainText(`${key} closed as fixed.`);
  await expect(sys.last().getByText('Status change')).toBeVisible();
  await expect(sys.last().getByRole('button', { name: 'Edit message' })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/chat-issue-thread-1440-light.png`, animations: 'disabled' });
  expect(problems).toEqual([]);
  await ctx.close();
});
