// End-to-end checks of Chat against a seeded throwaway server (seed.ts adds sam, claude-code and vera with tokens,
// conversations in #general and #yt, and 75 messages in #history). Run with ./test-e2e/run.sh.
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';

const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const CTL = process.env.E2E_CTL;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TOKENS = {
  tester: process.env.E2E_TOKEN!,
  sam: process.env.E2E_SAM_TOKEN!,
  agent: process.env.E2E_AGENT_TOKEN!,
  vera: process.env.E2E_VIEWER_TOKEN!,
};
type Who = keyof typeof TOKENS;
const run = Date.now().toString(36);

/** Console errors, page errors and CSP violations; each test asserts there are none. */
function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return problems;
}

async function as(browser: Browser, who: Who, opts: { viewport?: { width: number; height: number }; colorScheme?: 'light' | 'dark'; touch?: boolean } = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? DESKTOP,
    colorScheme: opts.colorScheme ?? 'light',
    timezoneId: 'Australia/Sydney',
    locale: 'en-AU',
    ...(opts.touch ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}),
  });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKENS[who]);
  const page = await ctx.newPage();
  const problems = watchConsole(page);
  return { ctx, page, problems };
}

async function api(page: Page, who: Who, method: string, path: string, body?: unknown) {
  const res = await page.request.fetch('/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${TOKENS[who]}`, 'content-type': 'application/json' },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok()) throw new Error(`${method} ${path}: ${res.status()} ${JSON.stringify(json)}`);
  return json;
}

const composer = (page: Page) => page.locator('section[aria-label="Messages"] textarea');
const messageList = (page: Page) => page.locator('section[aria-label="Messages"] [role="log"]');
const message = (page: Page, text: string | RegExp) => messageList(page).locator('article').filter({ hasText: text }).last();
const threadPane = (page: Page) => page.locator('aside[aria-label="Thread"]');
const chatNav = (page: Page) => page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByRole('link', { name: /^Chat/ });

/** The page itself never scrolls sideways (phone), and in Chat only the message list scrolls, not the page. */
async function noSidewaysScroll(page: Page) {
  const r = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(r.sw, 'horizontal overflow').toBeLessThanOrEqual(r.cw);
}
async function pageDoesNotScroll(page: Page) {
  const r = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight }));
  expect(r.sh, 'the page scrolls instead of the message list').toBeLessThanOrEqual(r.ch);
}

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press('Enter');
  await expect(message(page, text.split('\n')[0]!.replace(/[*`]/g, ''))).toBeVisible();
}

async function hoverAction(item: Locator, name: string) {
  await item.hover();
  await item.getByRole('button', { name, exact: true }).click();
}

test('channels, send with Enter, Shift+Enter, Markdown, edit, reactions', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'tester');
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/chat\/general$/);
  const list = page.locator('aside[aria-label="Chat channels"]');
  await expect(list.locator('a[href="/chat/general"]')).toBeVisible();
  await expect(list.locator('a[href="/chat/yt"]')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'general', level: 1 })).toBeVisible();
  await expect(message(page, 'release train')).toBeVisible();

  // Enter sends; Markdown renders.
  const text = `Hello **bold** and \`code\` ${run}`;
  await composer(page).fill(text);
  await composer(page).press('Enter');
  const sent = message(page, `Hello bold and code ${run}`);
  await expect(sent.locator('strong')).toHaveText('bold');
  await expect(sent.locator('code')).toHaveText('code');
  await expect(composer(page)).toHaveValue('');

  // Shift+Enter is a newline, not a send.
  await composer(page).pressSequentially('line one');
  await composer(page).press('Shift+Enter');
  await composer(page).pressSequentially(`line two ${run}`);
  await expect(composer(page)).toHaveValue(`line one\nline two ${run}`);
  await composer(page).press('Enter');
  const two = message(page, `line two ${run}`);
  await expect(two.locator('.md br')).toHaveCount(1);

  // Edit my own message: "(edited)" shows and opens the history.
  await hoverAction(sent, 'Edit message');
  const edit = messageList(page).getByRole('textbox', { name: 'Edit message' });
  await edit.fill(`Hello **bold**, edited ${run}`);
  await edit.press('Enter');
  const edited = message(page, `edited ${run}`);
  await expect(edited.getByRole('button', { name: '(edited)' })).toBeVisible();
  await edited.getByRole('button', { name: '(edited)' }).click();
  const history = page.getByRole('dialog', { name: 'Edit history' });
  await expect(history).toContainText(`Hello bold and code ${run}`);
  await history.press('Escape');

  // Reactions toggle.
  await hoverAction(edited, 'React with 👍');
  const pill = edited.getByRole('button', { name: /^👍 1/ });
  await expect(pill).toHaveAttribute('aria-pressed', 'true');
  await pill.click();
  await expect(edited.getByRole('button', { name: /^👍/ })).toHaveCount(0);
  // The picker adds any of the set.
  await hoverAction(edited, 'Add reaction');
  await page.getByRole('menuitem', { name: 'React with 🚀' }).click();
  await expect(edited.getByRole('button', { name: /^🚀 1/ })).toBeVisible();

  expect(problems).toEqual([]);
  await ctx.close();
});

test('threads: reply count, reply in thread, live root update', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'tester');
  await page.goto('/chat/yt');
  const root = message(page, 'Crash reports for YT-1');
  await expect(root.getByRole('button', { name: /2 replies/ })).toBeVisible();
  await root.getByRole('button', { name: /2 replies/ }).click();
  await expect(page).toHaveURL(/\/chat\/yt\?thread=\d+/);
  const pane = threadPane(page);
  await expect(pane.getByText('Let it run another day')).toBeVisible();
  await expect(pane.getByText('2 replies', { exact: true })).toBeVisible();
  const reply = pane.getByRole('combobox', { name: 'Reply…' });
  await expect(reply).toBeFocused();
  await reply.fill(`Thread reply ${run}`);
  await reply.press('Enter');
  await expect(pane.locator('article').filter({ hasText: `Thread reply ${run}` })).toBeVisible();
  await expect(root.getByRole('button', { name: /3 replies/ })).toBeVisible();
  await expect(pane.getByText('3 replies', { exact: true })).toBeVisible();
  // Channel list refreshes (here: the read marker after posting) keep the member count in the header.
  await page.waitForTimeout(800);
  await expect(page.getByRole('button', { name: /^Channel details, 3 members$/ })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/chat-thread-1440-light.png`, animations: 'disabled' });
  await pane.getByRole('button', { name: 'Close thread' }).click();
  await expect(pane).toHaveCount(0);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('live: a message from another user arrives without reload; @mention autocomplete, badge and Mentions', async ({ browser }) => {
  const a = await as(browser, 'tester');
  const b = await as(browser, 'sam');
  await a.page.goto('/chat/general');
  await b.page.goto('/chat/general');
  await expect(message(a.page, 'release train')).toBeVisible();

  // sam types @te and picks tester from the list.
  await composer(b.page).pressSequentially('Ping @te');
  const options = b.page.getByRole('listbox', { name: 'People to mention' });
  await expect(options.getByRole('option', { name: /@tester/ })).toBeVisible();
  await composer(b.page).press('Enter');
  await expect(composer(b.page)).toHaveValue('Ping @tester ');
  await composer(b.page).pressSequentially(`live hello ${run}`);
  await composer(b.page).press('Enter');
  await expect(message(b.page, `live hello ${run}`)).toBeVisible();

  // tester sees it within a few seconds, without a reload, with the mention tinted.
  const got = message(a.page, `live hello ${run}`);
  await expect(got).toBeVisible({ timeout: 5_000 });
  await expect(got.locator('.mention-me')).toHaveText('@tester');

  // On another page the nav badge counts the new mention, live.
  await a.page.getByRole('link', { name: /^Tickets/ }).filter({ visible: true }).first().click();
  await expect(a.page.getByRole('heading', { name: 'Tickets', level: 1 })).toBeVisible();
  const before = await chatNav(a.page).textContent();
  await api(b.page, 'sam', 'POST', '/chat/channels/general/messages', { body: `@tester second ping ${run}` });
  await expect(chatNav(a.page)).toContainText(/\d/, { timeout: 5_000 });
  await expect(chatNav(a.page)).not.toHaveText(before ?? '', { timeout: 5_000 });
  await expect(chatNav(a.page)).toHaveAccessibleName(/unread mentions/);

  // Mentions lists both; a click jumps to the message.
  await a.page.goto('/chat/yt');
  const mentions = a.page.locator('aside[aria-label="Chat channels"]').getByRole('button', { name: /^Mentions/ });
  await expect(mentions).toContainText(/\d/);
  await mentions.click();
  const hit = a.page.locator('aside[aria-label="Chat channels"]').getByRole('link', { name: new RegExp(`second ping ${run}`) });
  await expect(hit).toBeVisible();
  await expect(hit).toHaveAccessibleName(/unread/);
  await expect(a.page.locator('aside[aria-label="Chat channels"]').getByRole('link', { name: /can you review YT-1/ })).toBeVisible();
  await hit.click();
  await expect(a.page).toHaveURL(/\/chat\/general/);
  await expect(message(a.page, `second ping ${run}`)).toBeInViewport();
  await expect(a.page).not.toHaveURL(/msg=/);

  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test('search jumps to a message, and to a reply in its thread', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'tester');
  await page.goto('/chat/history');
  const side = page.locator('aside[aria-label="Chat channels"]');
  await side.getByRole('searchbox', { name: 'Search messages' }).fill('History message 3');
  // 3, 30..39: 11 hits
  await expect(side.getByRole('link', { name: /History message 3$/ })).toBeVisible();
  await expect(side.getByRole('link', { name: /History message 3\d/ })).toHaveCount(10);
  // Full-text search: each hit shows the matching text with the matched words marked.
  await expect(side.getByRole('link', { name: /History message 3$/ }).locator('mark')).toHaveText(['History', 'message', '3']);
  await side.getByRole('link', { name: /History message 3$/ }).click();
  // An old message: the channel pages back to it, scrolls it into view and highlights it.
  const target = message(page, /History message 3(?!\d)/);
  await expect(target).toBeInViewport();
  await expect(target).toHaveClass(/bg-accent-soft/);

  await side.getByRole('searchbox', { name: 'Search messages' }).fill('another day of field');
  await side.getByRole('link', { name: /another day of field/ }).click();
  await expect(page).toHaveURL(/\/chat\/yt\?thread=\d+/);
  await expect(threadPane(page).locator('article').filter({ hasText: 'another day of field' })).toBeInViewport();
  await page.screenshot({ path: `${SHOTS}/chat-search-1440-light.png`, animations: 'disabled' });
  await side.getByRole('button', { name: 'Clear search' }).click();
  await expect(side.getByRole('link', { name: /general/ })).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('issue chips: a key and a pasted issue URL show status; # and YT- pickers insert keys', async ({ browser, baseURL }) => {
  const { ctx, page, problems } = await as(browser, 'tester');
  await page.goto('/chat/yt');
  await send(page, `Please look at YT-3 ${run}`);
  const chip = message(page, `Please look at`).locator('a.issue-chip');
  await expect(chip).toHaveText('YT-3');
  await expect(chip).toHaveAttribute('title', /YT-3: Android: BLE scan stalls.*\(Confirmed\)/);
  await expect(chip).toHaveAttribute('href', '/issues/YT-3');

  await composer(page).fill(`Pasted ${baseURL}/issues/YT-6 ${run}`);
  await composer(page).press('Enter');
  const pasted = message(page, `Pasted`).locator('a.issue-chip');
  await expect(pasted).toHaveText('YT-6');
  await expect(pasted).toHaveClass(/issue-done/);
  await expect(pasted).toHaveAttribute('title', /\(Resolved\)/);

  // # then text searches issues; Enter inserts the key.
  await composer(page).fill('');
  await composer(page).pressSequentially('See #airplane');
  const picker = page.getByRole('listbox', { name: 'Tickets to reference' });
  await expect(picker.getByRole('option', { name: /YT-3/ })).toBeVisible();
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('See YT-3 ');
  // A project key and a dash lists that project's issues by number.
  await composer(page).pressSequentially('and YT-');
  await expect(picker.getByRole('option').first()).toBeVisible();
  await composer(page).pressSequentially('5');
  await expect(picker.getByRole('option', { name: /YT-5/ })).toBeVisible();
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('See YT-3 and YT-5 ');
  await composer(page).fill('');

  // Clicking a chip opens the issue.
  await chip.click();
  await expect(page).toHaveURL(/\/issues\/YT-3$/);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('Discuss in chat opens the issue\'s one thread in #yt, and replies show on the issue timeline', async ({ browser }) => {
  for (const viewport of [DESKTOP, PHONE]) {
    const { ctx, page, problems } = await as(browser, 'tester', { viewport });
    await page.goto('/issues/YT-5');
    await page.getByRole('button', { name: 'Discuss in chat' }).click();
    await expect(page).toHaveURL(/\/chat\/yt\?thread=\d+$/);
    const threadId = new URL(page.url()).searchParams.get('thread');
    const pane = threadPane(page);
    await expect(pane.locator('article').first()).toContainText('Discussion of YT-5');
    const body = `is a one-word fix (${viewport.width}) ${run}`;
    const reply = pane.getByRole('combobox', { name: 'Reply…' });
    await reply.fill(body);
    await reply.press('Enter');
    await expect(pane.locator('article').filter({ hasText: body })).toBeVisible();

    // The same issue always opens the same thread.
    await page.goto('/issues/YT-5');
    await page.getByRole('button', { name: 'Discuss in chat' }).click();
    await expect(page).toHaveURL(new RegExp(`/chat/yt\\?thread=${threadId}$`));

    // The issue page: the reply is in the timeline, and the thread root is listed under Mentioned in chat.
    await page.goto('/issues/YT-5');
    const timeline = page.locator('section[aria-labelledby="timeline-h"]');
    const entry = timeline.locator('li[data-timeline="message"]').filter({ hasText: body });
    await expect(entry).toBeVisible();
    await expect(page.locator('details').filter({ hasText: 'Mentioned in chat' }).getByRole('link', { name: /Discussion of YT-5/ })).toBeVisible();
    await entry.getByRole('link', { name: /Reply in #yt/ }).click();
    await expect(page).toHaveURL(/\/chat\/yt\?thread=\d+/);
    expect(problems).toEqual([]);
    await ctx.close();
  }
});

test('create a channel, browse and join it as someone else, leave it; start a DM', async ({ browser }) => {
  const a = await as(browser, 'tester');
  const b = await as(browser, 'sam', { viewport: PHONE });
  await a.page.goto('/chat/general');
  await a.page.getByRole('button', { name: 'New channel' }).click();
  const dialog = a.page.getByRole('dialog', { name: 'New channel' });
  await dialog.getByLabel('Slug').fill(`Room ${run}`);
  await expect(dialog.getByLabel('Slug')).toHaveValue(`room-${run}`);
  await dialog.getByLabel('Topic').fill('Where e2e tests meet');
  await dialog.getByRole('button', { name: 'Create channel' }).click();
  await expect(a.page).toHaveURL(new RegExp(`/chat/room-${run}$`));
  await expect(a.page.getByRole('heading', { name: `room-${run}`, level: 1 })).toBeVisible();
  await send(a.page, `First post in the room ${run}`);

  // sam (phone) browses and joins.
  await b.page.goto('/chat');
  await b.page.getByRole('button', { name: 'Browse channels' }).click();
  const browse = b.page.getByRole('dialog', { name: 'Browse channels' });
  await browse.getByRole('textbox', { name: 'Search channels' }).fill(run);
  const row = browse.getByRole('listitem').filter({ hasText: `room-${run}` });
  await row.getByRole('button', { name: 'Join' }).click();
  await expect(row).toContainText('Joined');
  await browse.press('Escape');
  await expect(b.page.locator(`a[href="/chat/room-${run}"]`)).toBeVisible();
  await b.page.locator(`a[href="/chat/room-${run}"]`).click();
  await expect(message(b.page, `First post in the room`)).toBeVisible();

  // ... and leaves through channel details.
  await b.page.getByRole('button', { name: /Channel details/ }).click();
  await b.page.getByRole('dialog').getByRole('button', { name: 'Leave channel' }).click();
  await expect(b.page).toHaveURL(/\/chat$/);
  await expect(b.page.locator(`a[href="/chat/room-${run}"]`)).toHaveCount(0);

  // tester starts a DM with sam; it appears in sam's list live, unread.
  await a.page.getByRole('button', { name: 'New direct message' }).click();
  const dm = a.page.getByRole('dialog', { name: 'New message' });
  await dm.getByRole('textbox', { name: 'Find people and agents' }).fill('sam');
  await dm.getByText('Sam Lee').click();
  await dm.getByRole('button', { name: 'Start message' }).click();
  await expect(a.page).toHaveURL(/\/chat\/dm-\d+-\d+$/);
  await expect(a.page.getByRole('heading', { name: 'Sam Lee', level: 1 })).toBeVisible();
  await send(a.page, `Private hello ${run}`);
  const dmLink = b.page.locator('nav[aria-label="Conversations"] a[href^="/chat/dm-"]');
  await expect(dmLink).toBeVisible({ timeout: 5_000 });
  await expect(dmLink).toContainText('tester');
  await expect(dmLink.getByLabel(/1 unread/)).toBeVisible();
  await dmLink.click();
  await expect(message(b.page, `Private hello ${run}`)).toBeVisible();
  await expect(dmLink.getByLabel(/unread/)).toHaveCount(0);

  // Leaving on desktop goes to #general, not back into the channel just left (the remembered last channel).
  await a.page.goto(`/chat/room-${run}`);
  await a.page.getByRole('button', { name: /Channel details/ }).click();
  await a.page.getByRole('dialog').getByRole('button', { name: 'Leave channel' }).click();
  await expect(a.page).toHaveURL(/\/chat\/general$/);
  await expect(a.page.locator(`a[href="/chat/room-${run}"]`)).toHaveCount(0);

  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test('older messages load on scroll up; the unread "New" divider', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'tester');
  // Read everything in #history, then sam writes two more.
  const latest = (await api(page, 'tester', 'GET', '/chat/channels/history/messages?limit=1')).messages[0].id;
  await api(page, 'tester', 'POST', '/chat/channels/history/read', { last_read_id: latest });
  await api(page, 'sam', 'POST', '/chat/channels/history/messages', { body: `Unread one ${run}` });
  await api(page, 'sam', 'POST', '/chat/channels/history/messages', { body: `Unread two ${run}` });

  await page.goto('/chat/history');
  const divider = messageList(page).getByRole('separator', { name: 'New messages' });
  await expect(divider).toBeVisible();
  // The divider sits right before the first unread message.
  const next = await divider.evaluate((d) => d.parentElement!.nextElementSibling?.textContent ?? '');
  expect(next).toContain(`Unread one ${run}`);

  await expect(messageList(page).getByText('History message 1', { exact: true })).toHaveCount(0);
  for (let i = 0; i < 10; i++) {
    if (await messageList(page).getByText('History message 1', { exact: true }).count()) break;
    await messageList(page).evaluate((el) => el.scrollTo({ top: 0 }));
    await page.waitForTimeout(400);
  }
  await expect(messageList(page).getByText('History message 1', { exact: true })).toBeVisible();
  await expect(messageList(page).getByText('This is the start of #history')).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('a viewer reads but cannot post, and is told why', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'vera', { viewport: PHONE });
  await page.goto('/chat/yt');
  await expect(message(page, 'Crash reports for YT-1')).toBeVisible();
  await expect(page.getByText('Posting here needs the reporter role or higher on YT.')).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await expect(message(page, 'Crash reports for YT-1').getByRole('button', { name: /^👍 2/ })).toBeDisabled();
  // #general is open to everyone.
  await page.goto('/chat/general');
  await expect(composer(page)).toBeVisible();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('the stream reconnects after a server restart and a dropped connection, and catches up', async ({ browser }) => {
  test.skip(!CTL, 'needs run.sh (E2E_CTL) to restart the server');
  const { ctx, page, problems } = await as(browser, 'tester');
  await page.goto('/chat/general');
  await expect(message(page, 'release train')).toBeVisible();
  const notice = page.getByText(/Reconnecting/);
  await expect(notice).toHaveCount(0);

  // Restart the server container; while the client is down or backing off, sam posts.
  rmSync(`${CTL}/restarted`, { force: true });
  writeFileSync(`${CTL}/restart`, '');
  await expect.poll(() => existsSync(`${CTL}/restarted`), { timeout: 60_000 }).toBe(true);
  await api(page, 'sam', 'POST', '/chat/channels/general/messages', { body: `Sent during the restart ${run}` });
  await expect(message(page, `Sent during the restart ${run}`)).toBeVisible({ timeout: 20_000 });
  await expect(notice).toHaveCount(0, { timeout: 20_000 });
  // Live again: the next message comes through the stream.
  await api(page, 'sam', 'POST', '/chat/channels/general/messages', { body: `Live after restart ${run}` });
  await expect(message(page, `Live after restart ${run}`)).toBeVisible({ timeout: 5_000 });

  // A dropped connection that can't come back: polling keeps the channel current, and it reconnects later.
  await page.route('**/api/v1/chat/stream', (r) => r.abort());
  rmSync(`${CTL}/restarted`, { force: true });
  writeFileSync(`${CTL}/restart`, '');
  await expect.poll(() => existsSync(`${CTL}/restarted`), { timeout: 60_000 }).toBe(true);
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await api(page, 'sam', 'POST', '/chat/channels/general/messages', { body: `Polled in ${run}` });
  await expect(message(page, `Polled in ${run}`)).toBeVisible({ timeout: 15_000 });
  await page.unroute('**/api/v1/chat/stream');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(notice).toHaveCount(0, { timeout: 35_000 });

  // Network errors while the server is down are expected; nothing else is.
  expect(problems.filter((p) => !/Failed to load resource|ERR_|net::/.test(p))).toEqual([]);
  await ctx.close();
});

test('phone: list, channel and thread are full-screen views; composer above the tab bar; no sideways scroll', async ({ browser }) => {
  const { ctx, page, problems } = await as(browser, 'tester', { viewport: PHONE, touch: true });
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.getByRole('heading', { name: 'Chat', level: 1 })).toBeVisible();
  await noSidewaysScroll(page);
  await page.locator('a[href="/chat/yt"]').click();
  await expect(message(page, 'Crash reports for YT-1')).toBeVisible();
  await noSidewaysScroll(page);
  await pageDoesNotScroll(page);
  // The composer sits above the tab bar.
  const box = await composer(page).boundingBox();
  const bar = await page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(bar!.y);
  // Open the thread: it replaces the channel view.
  await message(page, 'Crash reports for YT-1').getByRole('button', { name: /replies/ }).click();
  await expect(threadPane(page)).toBeVisible();
  await expect(page.locator('section[aria-label="Messages"]')).toBeHidden();
  await noSidewaysScroll(page);
  await threadPane(page).getByRole('button', { name: 'Back to channel' }).click();
  await expect(page.locator('section[aria-label="Messages"]')).toBeVisible();
  await page.getByRole('link', { name: 'All conversations' }).click();
  await expect(page).toHaveURL(/\/chat$/);

  // Long unbroken words, links and code wrap or scroll inside their block, never the message list sideways.
  const long = `Long ${run} https://example.com/${'path/'.repeat(30)}end ${'x'.repeat(120)}\n\n\`\`\`\n${'const reallyLongLine = 1; '.repeat(12)}\n\`\`\``;
  await api(page, 'sam', 'POST', '/chat/channels/general/messages', { body: long });
  await page.locator('a[href="/chat/general"]').click();
  await expect(message(page, `Long ${run}`)).toBeVisible();
  const list = await messageList(page).evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(list.sw, 'message list overflows sideways').toBeLessThanOrEqual(list.cw);
  await noSidewaysScroll(page);
  expect(problems).toEqual([]);
  await ctx.close();
});

test('screenshots: chat at phone and desktop, light and dark', async ({ browser }) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const [vw, viewport] of [['390', PHONE], ['1440', DESKTOP]] as const) {
      const phone = viewport === PHONE;
      const { ctx, page, problems } = await as(browser, 'tester', { viewport, colorScheme, touch: phone });
      const shot = (name: string) => page.screenshot({ path: `${SHOTS}/chat-${name}-${vw}-${colorScheme}.png`, animations: 'disabled' });
      if (phone) {
        await page.goto('/chat');
        await expect(page.locator('a[href="/chat/general"]')).toBeVisible();
        await shot('list');
      }
      await page.goto('/chat/general');
      await expect(message(page, 'release train')).toBeVisible();
      await page.waitForTimeout(300);
      await shot('channel');
      await noSidewaysScroll(page);

      await page.goto('/chat/yt');
      await message(page, 'Crash reports for YT-1').getByRole('button', { name: /replies/ }).click();
      await expect(threadPane(page).getByText('Let it run another day')).toBeVisible();
      await page.waitForTimeout(400);
      await shot('thread');
      await noSidewaysScroll(page);

      if (phone) await page.goto('/chat');
      await page.locator('aside[aria-label="Chat channels"]').getByRole('button', { name: /^Mentions/ }).click();
      await expect(page.locator('aside[aria-label="Chat channels"]').getByRole('link', { name: /can you review/ })).toBeVisible();
      await shot('mentions');

      await page.goto(phone ? '/chat' : '/chat/general');
      await page.getByRole('button', { name: phone ? 'New message' : 'New direct message' }).click();
      await expect(page.getByRole('dialog', { name: 'New message' })).toBeVisible();
      await page.waitForTimeout(400);
      await shot('dialog-dm');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Browse channels' }).click();
      await expect(page.getByRole('dialog', { name: 'Browse channels' }).getByText('#history')).toBeVisible();
      await page.waitForTimeout(400);
      await shot('dialog-browse');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'New channel' }).click();
      await page.waitForTimeout(400);
      await shot('dialog-create');
      await page.keyboard.press('Escape');

      await page.goto('/issues/YT-1');
      const section = page.locator('details').filter({ hasText: 'Mentioned in chat' });
      await expect(section.getByRole('link').first()).toBeVisible();
      await section.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot('issue-mentioned');
      await noSidewaysScroll(page);

      expect(problems).toEqual([]);
      await ctx.close();
    }
  }
});
