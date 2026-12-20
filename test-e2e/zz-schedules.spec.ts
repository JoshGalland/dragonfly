// Scheduled runs (DF-44): a project manager adds a schedule on the project's Agents tab and sees when it is next due;
// the Factory's runner part shows the next scheduled run. Uses its own project, SCH, and a manager who isn't an admin.
import { test, expect, type Page } from '@playwright/test';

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

test('A manager adds a schedule on the Agents tab and sees its next due time; the Factory shows it', async ({ browser }) => {
  // Set up as the admin: project SCH, a pool agent, and a manager (a person) with a token.
  const setup = await browser.newContext();
  const admin = await setup.newPage();
  await admin.goto('/healthz');
  if ((await api(admin, 'GET', '/projects/SCH')).status !== 200) {
    expect((await api(admin, 'POST', '/projects', { key: 'SCH', name: 'Schedules', description: 'Scheduled runs.' })).status).toBe(201);
    await api(admin, 'POST', '/users', { username: 'sch-agent', kind: 'agent' });
    await api(admin, 'PUT', '/projects/SCH/members', { username: 'sch-agent', role: 'developer' });
    await api(admin, 'POST', '/users', { username: 'sch-boss', kind: 'human' });
    await api(admin, 'PUT', '/projects/SCH/members', { username: 'sch-boss', role: 'manager' });
    expect((await api(admin, 'PATCH', '/projects/SCH/runner', { adapters: ['fake'], pool: ['sch-agent'] })).status).toBe(200);
  }
  const boss = (await api(admin, 'POST', '/tokens', { username: 'sch-boss', name: 'e2e', scopes: ['read', 'write'] })).body.token as string;
  await setup.close();

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), boss);
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 40[39]/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

  await page.goto('/projects/SCH?tab=agents');
  await expect(page.getByRole('heading', { name: 'Scheduled runs' })).toBeVisible();
  await page.getByRole('button', { name: 'Add schedule' }).click();
  const form = page.getByRole('form', { name: 'New schedule' });
  await form.getByLabel('Name').fill('Nightly digest');
  await form.getByLabel('Instructions').fill('Read the tickets changed today and post a short digest in #sch.');
  await form.getByLabel('Time of day').fill('03:00');
  await expect(form.getByLabel('Time zone')).toHaveValue(/.+/);
  await form.getByLabel('Time zone').fill('Australia/Sydney');
  await form.getByText('Sat', { exact: true }).click(); // weekends off
  await form.getByText('Sun', { exact: true }).click();
  await form.getByRole('button', { name: 'Add schedule' }).click();
  await expect(form).toHaveCount(0);

  const row = page.getByTestId('schedule-row').filter({ hasText: 'Nightly digest' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Weekdays at 03:00');
  await expect(row).toContainText('(Australia/Sydney)');
  const s = (await api(page, 'GET', '/projects/SCH/schedules', undefined, boss)).body.schedules.find((x: any) => x.name === 'Nightly digest');
  expect(s).toMatchObject({ time: '03:00', time_zone: 'Australia/Sydney', days: ['mon', 'tue', 'wed', 'thu', 'fri'], enabled: true, created_by: 'sch-boss' });
  expect(s.next_due_local).toMatch(/ 03:00$/);
  // The next due time, shown in the browser's zone (Sydney here), with the schedule's own local time on hover.
  const next = row.getByTestId('schedule-next');
  await expect(next).toContainText('Next');
  await expect(next).toContainText('3:00');
  await expect(next).toHaveAttribute('title', `${s.next_due_local} Australia/Sydney`);
  await page.screenshot({ path: `${SHOTS}/schedules-agents-1440-light.png`, fullPage: true, animations: 'disabled' });

  // Off and on again from the row.
  await row.getByRole('checkbox', { name: 'Nightly digest on' }).uncheck();
  await expect(row).toContainText('Not scheduled while it is off');
  await row.getByRole('checkbox', { name: 'Nightly digest on' }).check();
  await expect(row.getByTestId('schedule-next')).toBeVisible();

  await page.goto('/factory?project=SCH');
  await expect(page.getByTestId('next-schedule')).toContainText('Nightly digest');
  expect(problems).toEqual([]);
  await ctx.close();
});
