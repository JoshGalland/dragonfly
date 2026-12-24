// How agents communicate (DF-41): check_in, the inbox notice on every call (API header, MCP block, dfly field), the
// unread list and dfly inbox exit codes, the release warning, the Factory's Communication numbers, and the rules every
// agent is told.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { COMMS_RULES } from '../src/comms.js';
import { agentsBlock } from '../src/agentinit.js';
import { workPack } from '../src/runs/context.js';
import { httpCaller } from '../src/mcp.js';
import { UNREAD_EXIT, inboxCommand } from '../src/agenthooks.js';
import { setup } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function world() {
  const s = await setup();
  const bot = await s.member('bot', 'developer');
  const lane = await s.member('lane', 'developer');
  const sam = await s.member('sam', 'manager', 'human');
  await s.asAdmin('PUT', '/projects/YT/members', { username: 'bot', role: 'developer', functions: ['web'] });
  const report = async (summary: string, as = s.asAdmin) => (await as('POST', '/issues', { project: 'YT', summary })).body.issue.key as string;
  const tokenOf = async (username: string) => (await s.asAdmin('POST', '/tokens', { username, name: 'x', scopes: ['read', 'write'] })).body.token as string;
  const raw = (token: string) => async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    s.app.inject({ method: method as any, url: '/api/v1' + url, payload: body as any, headers: { authorization: `Bearer ${token}`, ...headers } });
  return { ...s, bot, lane, sam, report, tokenOf, raw };
}

describe('check_in', () => {
  it('says who you are, what is unread, what came back from your asks, what you hold, reviews, skills and next steps', async () => {
    const w = await world();
    const { bot, lane, sam, report, asAdmin } = w;
    await report('Toggle forgets its state'); // YT-1: bot claims it
    await report('Login button misaligned'); // YT-2: lane's work, in review
    await report('Pick a payment provider'); // YT-3: bot asks sam
    await bot('POST', '/issues/YT-1/claim', {});
    await lane('POST', '/issues/YT-2/claim', {});
    await lane('POST', '/issues/YT-2/review', { note: 'done' });
    await bot('POST', '/issues/YT-3/asks', { to: 'sam', question: 'Stripe or Paddle?', options: ['Stripe', 'Paddle'] });
    const ask = (await bot('GET', '/asks?asked_by=me')).body.asks[0];
    await sam('POST', `/asks/${ask.id}/answer`, { choice: 'Stripe', answer: 'Cheaper here.' });
    // A mention in a ticket thread, a DM, a note mention, a mention in #general.
    const t = (await lane('POST', '/issues/YT-1/thread')).body.thread;
    await lane('POST', `/chat/channels/${t.channel.slug}/messages`, { body: '@bot the toggle state lives in localStorage', parent_id: t.root.id });
    await lane('POST', '/chat/dms', { usernames: ['bot'] }).then((d) => lane('POST', `/chat/channels/${d.body.slug}/messages`, { body: 'can you look at my PR?' }));
    await lane('POST', '/issues/YT-1/notes', { body: 'See this @bot', kind: 'comment' });
    await sam('POST', '/chat/channels/general/messages', { body: 'Morning @bot' });
    // Skills: a brief for web, one bot loaded at revision 1 (now 2), one never loaded.
    const brief = await asAdmin('POST', '/skills', { name: 'web-style', project: 'YT', description: 'Use for web work', body: 'Tailwind only.', audience: ['web'], always_load: true });
    const deploy = await asAdmin('POST', '/skills', { name: 'deploy', project: 'YT', description: 'Use when deploying', body: 'v1' });
    await asAdmin('POST', '/skills', { name: 'ios-only', project: 'YT', description: 'iOS', body: 'x', audience: ['ios'] });
    await bot('GET', `/skills/${deploy.body.id}?project=YT`);
    await bot('GET', `/skills/${brief.body.id}?project=YT`);
    await asAdmin('PATCH', `/skills/${deploy.body.id}`, { body: 'v2' });

    const c = (await bot('GET', '/check-in?project=YT')).body;
    expect(c.you).toMatchObject({ username: 'bot', kind: 'agent' });
    expect(c.project).toEqual({ key: 'YT', role: 'developer', knowledge_edits: 'review', functions: ['web'] });
    expect(c.inbox.mentions.count).toBe(2);
    expect(c.inbox.mentions.items.map((m: any) => [m.author, m.ticket])).toEqual([['sam', null], ['lane', 'YT-1']]);
    expect(c.inbox.mentions.items[1].text).toContain('localStorage');
    expect(c.inbox.dms).toMatchObject({ count: 1, items: [{ with: ['lane'], unread: 1, last: { author: 'lane', text: 'can you look at my PR?' } }] });
    expect(c.inbox.note_mentions).toMatchObject({ count: 1, items: [{ ticket: 'YT-1', author: 'lane' }] });
    expect(c.inbox.total).toBe(5); // 2 mentions, 1 DM, 1 note mention, and the answer to the ask
    expect(c.asks_you_made.answered).toMatchObject({ count: 1, items: [{ ticket: 'YT-3', to: 'sam', state: 'answered', answer: 'Stripe: Cheaper here.' }] });
    expect(c.asks_you_made.open.count).toBe(0);
    expect(c.tickets.claimed.items).toEqual([expect.objectContaining({ key: 'YT-1', claim_expires_at: expect.any(String) })]);
    expect(c.reviews).toMatchObject({ count: 1, items: [{ key: 'YT-2', requested_by: 'lane' }] });
    expect(c.waiting).toBeNull(); // agents
    expect(c.skills.briefs).toEqual(['web-style']);
    expect(c.skills.changed.items).toEqual([{ name: 'deploy', revision: 2, your_revision: 1 }]);
    expect(c.next.join('\n')).toMatch(/unread message/);
    expect(c.next.join('\n')).toMatch(/YT-3/);
    expect(c.next.join('\n')).toMatch(/You hold YT-1/);

    // Lists are capped, counts are not.
    const small = (await bot('GET', '/check-in?project=YT&limit=1')).body;
    expect(small.inbox.mentions).toMatchObject({ count: 2, more: true });
    expect(small.inbox.mentions.items).toHaveLength(1);

    // Reading the answer's notice (the thread's channel) marks the answered ask seen; reading the rest clears the inbox.
    await bot('POST', `/chat/channels/${t.channel.slug}/read`, { last_read_id: 1e9 });
    const after = (await bot('GET', '/check-in?project=YT')).body;
    expect(after.asks_you_made.answered.count).toBe(0);
    expect(after.inbox.mentions.count).toBe(1);

    // People get their Waiting on you total; without a project, every project with role and functions.
    const sc = (await sam('GET', '/check-in')).body;
    expect(sc.waiting.total).toBeGreaterThanOrEqual(1);
    expect(sc.project).toBeNull();
    expect(sc.projects).toEqual([{ key: 'YT', role: 'manager', functions: [] }]);
    expect(sc.skills).toBeNull();
  });

  it('a run token sees only its own ticket: no DMs, no other tickets, no reviews', async () => {
    const w = await world();
    const logs = mkdtempSync(join(tmpdir(), 'dfly-runlogs-'));
    w.svc.runs.configure({ logsDir: logs });
    await w.member('run-1', 'developer');
    const dev = await w.member('dev', 'developer', 'human');
    const runner = w.client(w.svc.runs.createRunner('runner-1').token.token);
    await runner('POST', '/runner/register', { adapters: ['fake'], max_concurrency: 1, executor: 'local', version: 'test' });
    await w.sam('PATCH', '/projects/YT/runner', { enabled: true, adapters: ['fake'], pool: ['run-1'] });
    const key = (await w.asAdmin('POST', '/issues', { project: 'YT', summary: 'Run me', acceptance_criteria: '- [ ] works' })).body.issue.key;
    await w.report('Other ticket');
    expect((await dev('POST', `/issues/${key}/runs`, { reason: 'try' })).status).toBe(201);
    const job = (await runner('POST', '/runner/lease', {})).body;
    const asRun = w.client(job.token);
    // Something for run-1 on its ticket, on another ticket, and in a DM.
    const t = (await w.lane('POST', `/issues/${key}/thread`)).body.thread;
    await w.lane('POST', `/chat/channels/${t.channel.slug}/messages`, { body: '@run-1 mind the cache', parent_id: t.root.id });
    await w.lane('POST', '/issues/YT-2/notes', { body: '@run-1 also here', kind: 'comment' });
    await w.lane('POST', '/chat/dms', { usernames: ['run-1'] }).then((d) => w.lane('POST', `/chat/channels/${d.body.slug}/messages`, { body: 'hi' }));
    const c = (await asRun('GET', '/check-in')).body;
    expect(c.you.run).toMatchObject({ job: 'work' });
    expect(c.project.key).toBe('YT');
    expect(c.inbox.mentions.items.map((m: any) => m.ticket)).toEqual([key]);
    expect(c.inbox.note_mentions.count).toBe(0);
    expect(c.inbox.dms.count).toBe(0);
    expect(c.reviews.count).toBe(0);
    expect(c.tickets.claimed.items.map((x: any) => x.key)).toEqual([key]);
    // The same user with a normal token sees all three.
    const normal = w.client(await w.tokenOf('run-1'));
    const all = (await normal('GET', '/check-in')).body;
    expect([all.inbox.mentions.count, all.inbox.note_mentions.count, all.inbox.dms.count]).toEqual([1, 1, 1]);
    // And the run's notice counts only what it can act on.
    const r = await w.raw(job.token)('GET', '/me');
    expect(JSON.parse(String(r.headers['x-dragonfly-inbox']))).toMatchObject({ mentions: 1 });
    expect(JSON.parse(String(r.headers['x-dragonfly-inbox'])).dms).toBeUndefined();
  });
});

describe('the inbox notice', () => {
  it('is on API calls by token only when something is unread, never on calls that read the inbox, nor for the web app', async () => {
    const w = await world();
    const botTok = await w.tokenOf('bot');
    const bot = w.raw(botTok);
    expect((await bot('GET', '/me')).headers['x-dragonfly-inbox']).toBeUndefined();
    await w.lane('POST', '/chat/channels/general/messages', { body: 'hello @bot' });
    await w.lane('POST', '/chat/dms', { usernames: ['bot'] }).then((d) => w.lane('POST', `/chat/channels/${d.body.slug}/messages`, { body: 'psst' }));
    const me = await bot('GET', '/me');
    expect(JSON.parse(String(me.headers['x-dragonfly-inbox']))).toEqual({ mentions: 1, dms: 1, hint: expect.stringContaining('check_in') });
    expect(me.json().username).toBe('bot'); // the body is unchanged
    // Errors don't carry it; the web app doesn't pay for it.
    expect((await bot('GET', '/issues/YT-99')).headers['x-dragonfly-inbox']).toBeUndefined();
    expect((await bot('GET', '/me', undefined, { 'x-dragonfly-client': 'web' })).headers['x-dragonfly-inbox']).toBeUndefined();
    // Calls that read or clear the inbox never carry it.
    for (const url of ['/check-in', '/inbox', '/chat/inbox', '/chat/channels/general/messages'])
      expect((await bot('GET', url)).headers['x-dragonfly-inbox'], url).toBeUndefined();
    expect((await bot('POST', '/chat/channels/general/read', { last_read_id: 1e9 })).headers['x-dragonfly-inbox']).toBeUndefined();
    expect((await bot('POST', '/mentions/read', { note_ids: [1] })).headers['x-dragonfly-inbox']).toBeUndefined();
    // After reading #general only the DM is left.
    expect(JSON.parse(String((await bot('GET', '/me')).headers['x-dragonfly-inbox']))).toEqual({ dms: 1, hint: expect.any(String) });
  });

  it('counts an ask to a person as an ask (not a mention), and the answer as an answered ask for the asker', async () => {
    const w = await world();
    await w.report('Decide');
    await w.bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'Ship it?' });
    const samRaw = w.raw(await w.tokenOf('sam'));
    expect(JSON.parse(String((await samRaw('GET', '/me')).headers['x-dragonfly-inbox']))).toEqual({ asks: 1, hint: expect.any(String) });
    const ask = (await w.bot('GET', '/asks?asked_by=me')).body.asks[0];
    await w.sam('POST', `/asks/${ask.id}/answer`, { answer: 'Yes' });
    const botRaw = w.raw(await w.tokenOf('bot'));
    expect(JSON.parse(String((await botRaw('GET', '/me')).headers['x-dragonfly-inbox']))).toEqual({ answered_asks: 1, hint: expect.any(String) });
    const u = (await w.bot('GET', '/inbox')).body;
    expect(u.counts).toEqual({ mentions: 0, dms: 0, note_mentions: 0, asks: 0, answered_asks: 1 });
    expect(u.answered_asks[0]).toMatchObject({ ticket: 'YT-1', to: 'sam', state: 'answered', answer: 'Yes', notice: { channel: 'yt' } });
    expect(u.summary).toMatch(/^Unread in Dragonfly: 1 ask you made was answered \(YT-1 by sam\)/);
  });

  it('is cheap: one statement after the roles, a few milliseconds with thousands of rows', async () => {
    const w = await world();
    const { db, svc } = w;
    // Bulk data: 3000 messages in #general, a third mentioning bot; 300 notes mentioning bot.
    await w.report('Busy');
    const gen = (db.prepare("SELECT id FROM chat_channels WHERE slug = 'general'").get() as any).id;
    const laneId = (db.prepare("SELECT id FROM users WHERE username = 'lane'").get() as any).id;
    const botId = (db.prepare("SELECT id FROM users WHERE username = 'bot'").get() as any).id;
    db.exec('BEGIN');
    for (let i = 0; i < 3000; i++) {
      const id = Number(db.prepare("INSERT INTO chat_messages (channel_id, author_id, body, created_at) VALUES (?, ?, 'x', '2026-12-14T00:00:00Z')").run(gen, laneId).lastInsertRowid);
      if (i % 3 === 0) db.prepare('INSERT INTO chat_mentions (message_id, user_id) VALUES (?, ?)').run(id, botId);
    }
    for (let i = 0; i < 300; i++) {
      const n = Number(db.prepare("INSERT INTO notes (issue_id, author_id, kind, visibility, body, created_at) VALUES (1, ?, 'comment', 'public', '@bot', '2026-12-14T00:00:00Z')").run(laneId).lastInsertRowid);
      db.prepare("INSERT INTO note_mentions (note_id, user_id, created_at) VALUES (?, ?, '2026-12-14T00:00:00Z')").run(n, botId);
    }
    db.exec('COMMIT');
    const actor = svc.authenticate(await w.tokenOf('bot'));
    const prepare = db.prepare.bind(db);
    let n = 0;
    (db as any).prepare = (sql: string) => (n++, prepare(sql));
    try {
      expect(svc.comms.counts(actor)).toEqual({ mentions: 1000, dms: 0, note_mentions: 300, asks: 0, answered_asks: 0 });
      expect(n).toBeLessThanOrEqual(3); // roles (projects, memberships) + the counts
    } finally {
      (db as any).prepare = prepare;
    }
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) svc.comms.notice(actor);
    const per = (performance.now() - t0) / 50;
    console.log(`inbox notice: ${per.toFixed(2)} ms per call (1000 unread mentions, 300 note mentions)`);
    expect(per).toBeLessThan(25);
  });

  it('comes with MCP tool results as a second content block, the result itself unchanged, and not on check_in', async () => {
    const w = await world();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    close = () => w.app.close();
    const port = (w.app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${await w.tokenOf('bot')}` } } }));
    expect(client.getInstructions()).toContain('at the start of a session and between tickets');
    const quiet: any = await client.callTool({ name: 'whoami', arguments: {} });
    expect(quiet.content).toHaveLength(1);
    await w.lane('POST', '/chat/channels/general/messages', { body: 'ping @bot' });
    const res: any = await client.callTool({ name: 'whoami', arguments: {} });
    expect(res.content).toHaveLength(2);
    expect(JSON.parse(res.content[0].text).username).toBe('bot');
    expect(JSON.parse(res.content[1].text)).toEqual({ inbox: { mentions: 1, hint: expect.stringContaining('check_in') } });
    for (const name of ['check_in', 'chat_inbox']) expect(((await client.callTool({ name, arguments: {} })) as any).content, name).toHaveLength(1);
    expect(((await client.callTool({ name: 'chat_read', arguments: { channel: 'general' } })) as any).content).toHaveLength(1);
    // chat_mark_read reads the channel, then clears it: the last call decides, so no notice.
    expect(((await client.callTool({ name: 'chat_mark_read', arguments: { channel: 'general' } })) as any).content).toHaveLength(1);
    expect(((await client.callTool({ name: 'whoami', arguments: {} })) as any).content).toHaveLength(1);
    await client.close();
  });
});

describe('dfly inbox', () => {
  it('--unread exits 0 with nothing printed when nothing is unread, 3 with a paragraph when something is; --mark-read clears what it showed', async () => {
    const w = await world();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    close = () => w.app.close();
    const call = httpCaller(`http://127.0.0.1:${(w.app.server.address() as any).port}`, await w.tokenOf('bot'));
    expect(await inboxCommand(call, { unread: true })).toEqual({ code: 0, stdout: '' });
    await w.report('Note me');
    await w.lane('POST', '/chat/channels/general/messages', { body: 'hello @bot' });
    await w.lane('POST', '/issues/YT-1/notes', { body: '@bot look', kind: 'comment' });
    await w.lane('POST', '/chat/dms', { usernames: ['bot'] }).then((d) => w.lane('POST', `/chat/channels/${d.body.slug}/messages`, { body: 'psst' }));
    const r = await inboxCommand(call, { unread: true });
    expect(r.code).toBe(UNREAD_EXIT);
    expect(UNREAD_EXIT).toBe(3);
    expect(r.stdout).toMatch(/^Unread in Dragonfly: 1 chat mention \(lane in #general\); 1 direct message \(from lane\); 1 mention in ticket notes \(lane on YT-1\)\. /);
    expect(r.stdout.split('\n')).toHaveLength(1);
    const listed = JSON.parse((await inboxCommand(call, {})).stdout);
    expect(listed.counts).toMatchObject({ mentions: 1, dms: 1, note_mentions: 1 });
    const marked = JSON.parse((await inboxCommand(call, { markRead: true })).stdout);
    expect(marked.marked.note_mentions).toBe(1);
    expect(marked.marked.channels.map((c: any) => c.ok)).toEqual([true, true]);
    expect(await inboxCommand(call, { unread: true })).toEqual({ code: 0, stdout: '' });
    // A server error is exit 1.
    const bad = httpCaller(`http://127.0.0.1:${(w.app.server.address() as any).port}`, 'dfly_nope');
    expect((await inboxCommand(bad, { unread: true })).code).toBe(1);
  });
});

describe('releasing without a handoff note', () => {
  it('warns (NO_HANDOFF) and records it, but not when a note is given or was written since the claim', async () => {
    const w = await world();
    await w.report('Toggle forgets state');
    await w.bot('POST', '/issues/YT-1/claim', {});
    const r = await w.bot('POST', '/issues/YT-1/release', {});
    expect(r.status).toBe(200);
    expect(r.body.claim).toBeNull();
    expect(r.body.warnings).toEqual([expect.objectContaining({ code: 'NO_HANDOFF', hint: expect.stringContaining('handoff') })]);
    await w.bot('POST', '/issues/YT-1/claim', {});
    expect((await w.bot('POST', '/issues/YT-1/release', { note: 'Stopped: needs a design.' })).body.warnings).toBeUndefined();
    await w.bot('POST', '/issues/YT-1/claim', {});
    await w.bot('POST', '/issues/YT-1/notes', { kind: 'handoff', body: 'Left it half done: see branch.' });
    expect((await w.bot('POST', '/issues/YT-1/release', {})).body.warnings).toBeUndefined();
    const rows = w.db.prepare("SELECT json_extract(data, '$.handoff') AS h FROM events WHERE type = 'claim_released' ORDER BY id").all() as any[];
    expect(rows.map((x) => x.h)).toEqual([0, 1, 1]);
  });
});

describe('the Factory: Communication', () => {
  it('counts messages per day by place, asks and answer times, handoffs and who is not reading', async () => {
    const w = await world();
    const { clock, asAdmin, bot, lane, sam, report } = w;
    const empty = (await asAdmin('GET', '/factory?project=YT&days=7')).body.communication;
    expect(empty.status).toBe('live'); // the project has a channel; zeros are real
    expect(empty.messages.total).toBe(0);
    await report('Toggle forgets state');
    await report('Login is slow on 3G');
    const t = (await lane('POST', '/issues/YT-1/thread')).body.thread; // the root message counts as a thread message
    await lane('POST', `/chat/channels/${t.channel.slug}/messages`, { body: 'in the thread @bot', parent_id: t.root.id });
    await lane('POST', `/chat/channels/${t.channel.slug}/messages`, { body: 'in the channel' });
    await lane('POST', '/chat/dms', { usernames: ['bot'] }).then((d) => lane('POST', `/chat/channels/${d.body.slug}/messages`, { body: 'direct' }));
    await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'One?' });
    await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'Two?' });
    clock.t += 2 * 3600_000;
    const a1 = (await bot('GET', '/asks?asked_by=me&state=open')).body.asks.find((a: any) => a.issue === 'YT-1');
    await sam('POST', `/asks/${a1.id}/answer`, { answer: 'Yes' }); // answered after 2 hours
    await bot('POST', '/issues/YT-1/claim', {});
    await bot('POST', '/issues/YT-1/release', {}); // no handoff
    clock.t += 2 * 86400_000; // two days later: bot hasn't read the thread mention; YT-2's ask is 2 days old
    const c = (await asAdmin('GET', '/factory?project=YT&days=7&tz=UTC')).body.communication;
    expect(c.status).toBe('live');
    // Threads: root, lane's reply, the two ask notices and the answer notice. Channel: one. DM: one.
    expect(c.messages).toMatchObject({ threads: 6, channels: 1, dms: 1, total: 8 });
    expect(c.messages.per_day).toHaveLength(7);
    expect(c.messages.per_day.find((d: any) => d.date === '2026-12-15')).toEqual({ date: '2026-12-15', threads: 6, channels: 1, dms: 1 });
    expect(c.asks).toMatchObject({ opened: 2, answered: 1, open: 1, median_answer_ms: 2 * 3600_000, oldest: { key: 'YT-2', to: 'sam' } });
    expect(c.asks.open_by_age.find((b: any) => b.label === '1 to 3 days').count).toBe(1);
    expect(c.no_handoff).toMatchObject({ count: 1, items: [{ key: 'YT-1', by: 'bot' }] });
    expect(c.unread_over_a_day.find((m: any) => m.username === 'bot')).toMatchObject({ chat: 1, total: 1 }); // sam's answer (posting its asks joined bot to #yt past lane's mention)
    expect(c.unread_over_a_day.find((m: any) => m.username === 'sam')).toMatchObject({ chat: 2 }); // both asks' notices: answering doesn't move sam's read marker
    // factory_state over MCP carries the same section (it calls the same route).
  });
});

describe('the rules every agent is told', () => {
  it('are the same in the MCP instructions, the AGENTS.md block and a run brief', async () => {
    const block = agentsBlock('YT');
    const pack = workPack({
      run: { id: 1, attempt: 1, minutes: 30, adapter: 'fake', agent: 'run-1' },
      issue: { key: 'YT-1', summary: 's', description: '', acceptance_criteria: '', notes: [], reviews: [] },
      project: { key: 'YT', working_agreement: {}, skills: [] },
      neverTouch: [], earlierRuns: [], repo: null,
    });
    for (const rule of COMMS_RULES) {
      expect(block).toContain(rule);
      expect(pack).toContain(rule);
    }
    expect(block).toContain('### How to communicate');
    expect(pack).toContain('## How to communicate');
    const all = COMMS_RULES.join(' ');
    expect(all).toMatch(/check_in/);
    expect(all).toMatch(/ask_person/);
    expect(all).toMatch(/handoff/);
    expect(all).toMatch(/@username/);
    expect(all).toMatch(/mark it read/);
    expect(all).toMatch(/working agreement/);
  });
});
