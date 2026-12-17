import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setup } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function cast() {
  const t = await setup();
  const dev = await t.member('dev1', 'developer');
  const rep = await t.member('rep1', 'reporter', 'human');
  const viewer = await t.member('view1', 'viewer', 'human');
  const outsider = await t.member('outsider', '', 'human');
  const issue = (await t.asAdmin('POST', '/issues', { project: 'YT', summary: 'Call drops after 30 seconds @channel' })).body.issue.key as string;
  return { ...t, dev, rep, viewer, outsider, issue };
}

describe('one chat thread per issue', () => {
  it('starts once in the project channel, linked to the issue, and later calls return the same thread', async () => {
    const { asAdmin, dev, issue, db } = await cast();
    expect((await asAdmin('GET', `/issues/${issue}/thread`)).body).toEqual({ issue, thread: null });
    const first = await dev('POST', `/issues/${issue}/thread`);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ issue, created: true, thread: { channel: { slug: 'yt', project: 'YT' }, reply_count: 0, replies: [] } });
    const root = first.body.thread.root;
    expect(root).toMatchObject({ channel: 'yt', parent_id: null, kind: 'message', author: { username: 'dev1' }, issue_refs: [issue] });
    expect(root.body).toContain(issue);
    // The summary's "@channel" notifies nobody.
    expect(root.mentions).toEqual([]);
    expect((db.prepare('SELECT count(*) AS n FROM chat_mentions').get() as any).n).toBe(0);
    const again = await asAdmin('POST', `/issues/${issue}/thread`);
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.thread.root.id).toBe(root.id);
    expect((await asAdmin('GET', `/issues/${issue}/thread`)).body.thread.root.id).toBe(root.id);
    // Linked like any mention of the issue.
    expect((await asAdmin('GET', `/issues/${issue}/chat`)).body.messages.map((m: any) => m.id)).toContain(root.id);
    // The database allows one thread per issue and one issue per root message.
    expect(() => db.prepare("INSERT INTO issue_threads (issue_id, message_id, created_by, created_at) VALUES (1, 999, 1, 'x')").run()).toThrow(/UNIQUE|PRIMARY/);
    expect(() => db.prepare("INSERT INTO issue_threads (issue_id, message_id, created_by, created_at) VALUES (2, ?, 1, 'x')").run(root.id)).toThrow();
    expect((db.prepare('SELECT count(*) AS n FROM issue_threads').get() as any).n).toBe(1);
  });

  it('replies go through chat_post with parent_id; the thread returns recent replies', async () => {
    const { asAdmin, rep, issue } = await cast();
    const root = (await asAdmin('POST', `/issues/${issue}/thread`)).body.thread.root;
    for (let i = 1; i <= 5; i++) await rep('POST', '/chat/channels/yt/messages', { body: `reply ${i}`, parent_id: root.id });
    const t = await rep('GET', `/issues/${issue}/thread?limit=3`);
    expect(t.body.thread.replies.map((m: any) => m.body)).toEqual(['reply 3', 'reply 4', 'reply 5']);
    expect(t.body.thread).toMatchObject({ reply_count: 5, has_more_replies: true });
  });

  it('follows permissions: viewers read but cannot start one; outsiders get 404', async () => {
    const { viewer, outsider, asAdmin, issue } = await cast();
    const denied = await viewer('POST', `/issues/${issue}/thread`);
    expect(denied.status).toBe(403);
    await asAdmin('POST', `/issues/${issue}/thread`);
    expect((await viewer('GET', `/issues/${issue}/thread`)).body.thread.root.body).toContain(issue);
    expect((await outsider('GET', `/issues/${issue}/thread`)).status).toBe(404);
    expect((await outsider('POST', `/issues/${issue}/thread`)).status).toBe(404);
  });

  it('refuses to start a thread in an archived project channel', async () => {
    const { asAdmin, issue } = await cast();
    await asAdmin('PATCH', '/chat/channels/yt', { archived: true });
    const r = await asAdmin('POST', `/issues/${issue}/thread`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CHANNEL_ARCHIVED');
  });
});

describe('issue status changes in the thread', () => {
  it('resolve, close and reopen post system messages; other changes and issues without a thread post nothing', async () => {
    const { asAdmin, dev, issue } = await cast();
    const other = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'No thread here' })).body.issue.key;
    await asAdmin('POST', `/issues/${other}/transition`, { status: 'resolved' });
    const root = (await dev('POST', `/issues/${issue}/thread`)).body.thread.root;
    await asAdmin('POST', `/issues/${issue}/transition`, { status: 'confirmed' });
    await asAdmin('POST', `/issues/${issue}/transition`, { status: 'resolved', resolution: 'fixed', commit_sha: 'abc1234def' });
    await asAdmin('POST', `/issues/${issue}/transition`, { status: 'confirmed' });
    await asAdmin('POST', `/issues/${issue}/transition`, { status: 'closed', resolution: 'wont_fix' });
    const replies = (await asAdmin('GET', `/chat/messages/${root.id}/thread`)).body.replies;
    expect(replies.map((m: any) => [m.kind, m.author.username, m.body])).toEqual([
      ['system', 'josh', `${issue} resolved as fixed (commit abc1234def).`],
      ['system', 'josh', `${issue} reopened (now confirmed).`],
      ['system', 'josh', `${issue} closed as wont fix.`],
    ]);
    // Only the thread's root is in the channel's top level.
    const top = (await asAdmin('GET', '/chat/channels/yt/messages')).body.messages;
    expect(top.map((m: any) => m.id)).toEqual([root.id]);
    expect(top[0].reply_count).toBe(3);
  });

  it('a regression reopen is posted too', async () => {
    const { asAdmin } = await cast();
    const key = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash in sync', fingerprint: 'sync-crash' })).body.issue.key;
    const root = (await asAdmin('POST', `/issues/${key}/thread`)).body.thread.root;
    await asAdmin('POST', `/issues/${key}/transition`, { status: 'resolved' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash in sync', fingerprint: 'sync-crash', commit_sha: 'feedbeef' });
    const replies = (await asAdmin('GET', `/chat/messages/${root.id}/thread`)).body.replies;
    expect(replies.at(-1)).toMatchObject({ kind: 'system', body: `${key} reopened as a regression: seen again after being resolved as fixed (commit feedbeef).` });
  });

  it('system messages are not unread, mention nobody and cannot be edited', async () => {
    const { asAdmin, dev, rep, issue } = await cast();
    const root = (await dev('POST', `/issues/${issue}/thread`)).body.thread.root;
    await rep('POST', '/chat/channels/yt/messages', { body: 'Following this', parent_id: root.id });
    const before = (await rep('GET', '/chat/channels/yt')).body;
    await asAdmin('POST', `/issues/${issue}/transition`, { status: 'resolved' });
    const after = (await rep('GET', '/chat/channels/yt')).body;
    expect(after.unread).toBe(before.unread);
    expect(after.mentions).toBe(0);
    expect((await rep('GET', '/chat/inbox')).body.mentions).toEqual([]);
    const sys = (await asAdmin('GET', `/chat/messages/${root.id}/thread`)).body.replies.at(-1);
    expect(sys.kind).toBe('system');
    const edit = await asAdmin('PATCH', `/chat/messages/${sys.id}`, { body: 'changed' });
    expect(edit.status).toBe(403);
    // An ordinary reply still counts.
    await dev('POST', '/chat/channels/yt/messages', { body: 'Thanks', parent_id: root.id });
    expect((await rep('GET', '/chat/channels/yt')).body.unread).toBe(after.unread + 1);
  });
});

describe('issue timeline', () => {
  it('merges notes, events, test runs, docs and thread messages in time order', async () => {
    const { asAdmin, dev, clock, issue } = await cast();
    const tick = () => (clock.t += 1000);
    tick();
    await dev('POST', `/issues/${issue}/notes`, { body: 'Analysis here', kind: 'analysis' });
    tick();
    const root = (await asAdmin('POST', `/issues/${issue}/thread`)).body.thread.root;
    tick();
    await dev('POST', '/chat/channels/yt/messages', { body: 'In the thread', parent_id: root.id });
    tick();
    await dev('POST', `/issues/${issue}/tests`, { name: 'keepalive', result: 'pass', commit_sha: 'abcdef1' });
    tick();
    await dev('POST', `/issues/${issue}/docs`, { title: 'Calls doc', url: 'https://example.com/calls' });
    tick();
    await dev('POST', `/issues/${issue}/transition`, { status: 'resolved', note: 'Fixed it' });
    const t = await dev('GET', `/issues/${issue}/timeline`);
    expect(t.status).toBe(200);
    const flat = t.body.items.map((x: any) =>
      x.type === 'event' ? `event:${x.event.type}${x.event.field ? ':' + x.event.field : ''}` : x.type === 'note' ? `note:${x.note.body}` : x.type === 'message' ? `message:${x.message.kind}` : x.type,
    );
    expect(flat).toEqual([
      'event:created',
      'note:Analysis here',
      'message:message',
      'message:message',
      'event:verification_changed:verification',
      'test_run',
      'doc',
      'event:status_changed:status',
      'event:updated:resolution',
      'note:Fixed it',
      'message:system',
    ]);
    const at = t.body.items.map((x: any) => x.at);
    expect(at).toEqual([...at].sort());
    expect(t.body.items.find((x: any) => x.type === 'test_run').test_run).toMatchObject({ test: 'keepalive', result: 'pass', run_by: 'dev1', commit_sha: 'abcdef1' });
    expect(t.body.items.find((x: any) => x.type === 'doc').doc).toMatchObject({ title: 'Calls doc', added_by: 'dev1' });
    expect(t.body.next_cursor).toBeNull();
    expect(t.body.total).toBe(11);
  });

  it('pages with a cursor in either order and rejects a bad cursor', async () => {
    const { asAdmin, issue, clock } = await cast();
    for (let i = 1; i <= 7; i++) {
      clock.t += 1000;
      await asAdmin('POST', `/issues/${issue}/notes`, { body: `note ${i}` });
    }
    const p1 = await asAdmin('GET', `/issues/${issue}/timeline?limit=3`);
    expect(p1.body.items.map((x: any) => x.note?.body ?? x.event.type)).toEqual(['created', 'note 1', 'note 2']);
    const p2 = await asAdmin('GET', `/issues/${issue}/timeline?limit=3&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((x: any) => x.note.body)).toEqual(['note 3', 'note 4', 'note 5']);
    const p3 = await asAdmin('GET', `/issues/${issue}/timeline?limit=3&cursor=${p2.body.next_cursor}`);
    expect(p3.body.items.map((x: any) => x.note.body)).toEqual(['note 6', 'note 7']);
    expect(p3.body.next_cursor).toBeNull();
    const d1 = await asAdmin('GET', `/issues/${issue}/timeline?limit=2&order=desc`);
    expect(d1.body.items.map((x: any) => x.note.body)).toEqual(['note 7', 'note 6']);
    const d2 = await asAdmin('GET', `/issues/${issue}/timeline?limit=2&order=desc&cursor=${d1.body.next_cursor}`);
    expect(d2.body.items.map((x: any) => x.note.body)).toEqual(['note 5', 'note 4']);
    const bad = await asAdmin('GET', `/issues/${issue}/timeline?cursor=nonsense`);
    expect(bad.status).toBe(400);
    expect(bad.body.error.field).toBe('cursor');
  });

  it('applies note visibility, including attachment events on private notes, and issue visibility', async () => {
    const { asAdmin, dev, rep, viewer, outsider, issue, db } = await cast();
    await dev('POST', `/issues/${issue}/notes`, { body: 'Private finding', visibility: 'private' });
    await asAdmin('POST', `/issues/${issue}/notes`, { body: 'Public remark' });
    // A private note's attachment event names the file: fake one (uploads need the file store) the way attachmentsAdded records it.
    const noteId = (db.prepare("SELECT id FROM notes WHERE body = 'Private finding'").get() as any).id;
    db.prepare(
      "INSERT INTO events (issue_id, project_id, actor_id, type, field, new_value, data, created_at) VALUES (1, 1, 1, 'attachment_added', 'attachments', 'secret.log', ?, '2026-12-15T00:00:00.000Z')",
    ).run(JSON.stringify({ attachments: [{ id: 'att_x', filename: 'secret.log' }], note_id: noteId }));
    for (const [who, sees] of [[dev, true], [asAdmin, true], [rep, false], [viewer, false]] as const) {
      const body = JSON.stringify((await who('GET', `/issues/${issue}/timeline`)).body);
      expect(body.includes('Private finding'), String(sees)).toBe(sees);
      expect(body.includes('secret.log'), String(sees)).toBe(sees);
      expect(body).toContain('Public remark');
    }
    expect((await outsider('GET', `/issues/${issue}/timeline`)).status).toBe(404);
  });

  it('leaves out thread messages when the reader cannot see the thread channel', async () => {
    const { asAdmin, rep, issue, db } = await cast();
    const root = (await asAdmin('POST', `/issues/${issue}/thread`)).body.thread.root;
    expect(JSON.stringify((await rep('GET', `/issues/${issue}/timeline`)).body)).toContain(`"id":${root.id}`);
    // Move the thread into a DM the reporter isn't part of (not possible through the API, but the rule must hold).
    const dm = (await asAdmin('POST', '/chat/dms', { usernames: ['dev1'] })).body;
    db.prepare('UPDATE chat_messages SET channel_id = ? WHERE id = ?').run(dm.id, root.id);
    const t = (await rep('GET', `/issues/${issue}/timeline`)).body;
    expect(t.items.some((x: any) => x.type === 'message')).toBe(false);
    expect((await rep('GET', `/issues/${issue}/thread`)).body.thread).toBeNull();
  });
});

describe('MCP: issue_thread, issue_timeline and full-text search', () => {
  it('gets or starts the thread, posts into it with chat_post, and reads the timeline', async () => {
    const { app, admin } = await setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${admin}` } } }));
    const parse = (r: any) => JSON.parse(r.content[0].text);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'issue_thread')?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((t) => t.name === 'issue_timeline')?.annotations?.readOnlyHint).toBe(true);
    await client.callTool({ name: 'report_issue', arguments: { project: 'YT', summary: 'Pairing fails on Android 16', description: 'BLE bonding loops' } });
    expect(parse(await client.callTool({ name: 'issue_thread', arguments: { issue: 'YT-1', create: false } })).thread).toBeNull();
    const t = parse(await client.callTool({ name: 'issue_thread', arguments: { issue: 'YT-1' } }));
    expect(t.created).toBe(true);
    await client.callTool({ name: 'chat_post', arguments: { channel: t.thread.channel.slug, body: 'Looking into it', parent_id: t.thread.root.id } });
    const again = parse(await client.callTool({ name: 'issue_thread', arguments: { issue: 'YT-1' } }));
    expect(again).toMatchObject({ created: false, thread: { reply_count: 1, replies: [{ body: 'Looking into it' }] } });
    const tl = parse(await client.callTool({ name: 'issue_timeline', arguments: { issue: 'YT-1' } }));
    expect(tl.items.filter((x: any) => x.type === 'message')).toHaveLength(2);
    const found = parse(await client.callTool({ name: 'search_issues', arguments: { text: 'bonding' } }));
    expect(found.issues[0]).toMatchObject({ key: 'YT-1', match: { field: 'description' } });
    const msgs = parse(await client.callTool({ name: 'chat_search', arguments: { q: 'looking' } }));
    expect(msgs.messages[0].match.snippet).toBe('Looking into it');
    await client.close();
  });
});
