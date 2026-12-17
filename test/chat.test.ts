import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UNDO_080, setup } from './helpers.js';
import { migrate, openDb } from '../src/db.js';
import { ROUTES } from '../src/http.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** Setup with the usual cast: reporter (agent), viewer and an outsider with no role on YT. */
async function cast() {
  const t = await setup();
  const rep = await t.member('rep', 'reporter');
  const viewer = await t.member('viewer1', 'viewer', 'human');
  const outsider = await t.member('outsider', '');
  return { ...t, rep, viewer, outsider };
}

const slugs = (r: any) => r.body.channels.map((c: any) => c.slug);

describe('chat: migration and project channels', () => {
  it('migration 6 creates #general and one channel per existing project', () => {
    const db = openDb(':memory:');
    // Roll back to version 5 with a project in place, then migrate again.
    db.exec(UNDO_080 + `DROP TABLE attachments; DROP TABLE settings; ALTER TABLE idempotency DROP COLUMN method; ALTER TABLE idempotency DROP COLUMN route; ALTER TABLE idempotency DROP COLUMN request_hash; DROP TABLE chat_issue_refs; DROP TABLE chat_mentions; DROP TABLE chat_reactions; DROP TABLE chat_message_edits; DROP TABLE chat_messages;
             DROP TABLE chat_members; DROP TABLE chat_channels; PRAGMA user_version = 5;`);
    db.prepare("INSERT INTO projects (key, name, created_at) VALUES ('AB', 'Alpha Beta', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO projects (key, name, created_at) VALUES ('GENERAL', 'General project', '2026-01-01T00:00:00Z')").run();
    migrate(db);
    const rows = db.prepare('SELECT c.slug, c.name, c.kind, p.key FROM chat_channels c LEFT JOIN projects p ON p.id = c.project_id ORDER BY c.id').all();
    expect(rows).toEqual([
      { slug: 'general', name: 'general', kind: 'channel', key: null },
      { slug: 'ab', name: 'Alpha Beta', kind: 'channel', key: 'AB' },
      { slug: 'general-project', name: 'General project', kind: 'channel', key: 'GENERAL' },
    ]);
    expect((db.prepare('SELECT topic FROM chat_channels WHERE slug = ?').get('general') as any).topic).toBe('Everyone, every project');
  });

  it('a new project gets a channel named after its key', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/projects', { key: 'WEB', name: 'Website' });
    const ch = await asAdmin('GET', '/chat/channels/web');
    expect(ch.status).toBe(200);
    expect(ch.body).toMatchObject({ slug: 'web', name: 'Website', project: 'WEB', kind: 'channel', archived: false });
    expect((await asAdmin('GET', '/chat/channels/yt')).body.project).toBe('YT');
  });

  it('chat routes are in the OpenAPI document and none deletes', async () => {
    const { asAdmin } = await setup();
    const doc = await asAdmin('GET', '/openapi.json');
    expect(Object.keys(doc.body.paths)).toEqual(expect.arrayContaining(['/api/v1/chat/channels', '/api/v1/chat/inbox', '/api/v1/chat/messages/{id}/reactions']));
    expect(ROUTES.filter((r) => r.url.startsWith('/chat')).every((r) => (r.method as string) !== 'DELETE')).toBe(true);
  });
});

describe('chat: visibility and permissions', () => {
  it('project channels follow project roles; viewers read but cannot post; reporters post', async () => {
    const { rep, viewer, outsider } = await cast();
    const out = await outsider('GET', '/chat/channels?all=true');
    expect(slugs(out)).toEqual(['general']);
    expect((await outsider('GET', '/chat/channels/yt')).status).toBe(404);
    expect((await outsider('GET', '/chat/channels/yt/messages')).status).toBe(404);
    expect((await outsider('POST', '/chat/channels/yt/messages', { body: 'hi' })).status).toBe(404);

    const posted = await rep('POST', '/chat/channels/yt/messages', { body: 'Build is green' });
    expect(posted.status).toBe(201);
    expect(posted.body).toMatchObject({ channel: 'yt', body: 'Build is green', author: { username: 'rep', kind: 'agent' }, parent_id: null });

    const vch = await viewer('GET', '/chat/channels/yt');
    expect(vch.body).toMatchObject({ can_post: false, member: false });
    const read = await viewer('GET', '/chat/channels/yt/messages');
    expect(read.status).toBe(200);
    expect(read.body.messages.map((m: any) => m.body)).toEqual(['Build is green']);
    const denied = await viewer('POST', '/chat/channels/yt/messages', { body: 'me too' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.hint).toMatch(/viewer/);
    // Everyone can post in a workspace channel.
    expect((await viewer('POST', '/chat/channels/general/messages', { body: 'hello' })).status).toBe(201);
  });

  it('parent project roles carry down to subproject channels', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'YTA', name: 'Android', parent: 'YT' });
    const dev = await member('dev', 'developer');
    const ch = await dev('GET', '/chat/channels/yta');
    expect(ch.status).toBe(200);
    expect(ch.body.can_post).toBe(true);
  });

  it('DMs are visible to participants only, admins included', async () => {
    const { rep, viewer, outsider, asAdmin } = await cast();
    const dm = await rep('POST', '/chat/dms', { usernames: ['viewer1'] });
    expect(dm.status).toBe(201);
    expect(dm.body).toMatchObject({ kind: 'dm', member: true, can_post: true, can_manage: false });
    expect(dm.body.dm_users.map((u: any) => u.username)).toEqual(['viewer1']);
    await rep('POST', `/chat/channels/${dm.body.slug}/messages`, { body: 'psst' });
    expect((await viewer('GET', `/chat/channels/${dm.body.slug}/messages`)).body.messages).toHaveLength(1);
    for (const who of [outsider, asAdmin]) {
      expect((await who('GET', `/chat/channels/${dm.body.slug}`)).status).toBe(404);
      expect((await who('GET', `/chat/channels/${dm.body.slug}/messages`)).status).toBe(404);
      expect((await who('POST', `/chat/channels/${dm.body.slug}/messages`, { body: 'x' })).status).toBe(404);
      expect(slugs(await who('GET', '/chat/channels?all=true'))).not.toContain(dm.body.slug);
      const s = await who('GET', '/chat/search?q=psst');
      expect(s.body.messages).toEqual([]);
    }
    // Participants can't leave a DM.
    expect((await viewer('POST', `/chat/channels/${dm.body.slug}/leave`)).status).toBe(409);
  });

  it('DMs are get-or-create: the same people always get the same DM', async () => {
    const { rep, viewer } = await cast();
    const a = await rep('POST', '/chat/dms', { usernames: ['viewer1', 'josh'] });
    expect(a.status).toBe(201);
    const b = await viewer('POST', '/chat/dms', { usernames: ['JOSH', 'rep', 'viewer1'] });
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body.slug).toMatch(/^dm-\d+-\d+-\d+$/);
    expect((await rep('POST', '/chat/dms', { usernames: ['rep'] })).status).toBe(400);
    expect((await rep('POST', '/chat/dms', { usernames: ['nobody'] })).status).toBe(404);
  });

  it('writes need the write scope; reads need read', async () => {
    const { asAdmin, client } = await setup();
    await asAdmin('POST', '/users', { username: 'reader', kind: 'agent' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'reader', role: 'developer' });
    const tok = await asAdmin('POST', '/tokens', { username: 'reader', name: 'ro', scopes: ['read'] });
    const ro = client(tok.body.token);
    expect((await ro('GET', '/chat/channels')).status).toBe(200);
    const r = await ro('POST', '/chat/channels/yt/messages', { body: 'hi' });
    expect(r.status).toBe(403);
    expect(r.body.error.message).toMatch(/write/);
    expect((await ro('GET', '/chat/channels/yt')).body.can_post).toBe(false);
    expect((await client()('GET', '/chat/channels')).status).toBe(401);
  });

  it('creating channels: workspace by anyone with write, project channels by developer+', async () => {
    const { rep, asAdmin, member, outsider } = await cast();
    const ws = await outsider('POST', '/chat/channels', { slug: 'Random', topic: 'Anything' });
    expect(ws.status).toBe(201);
    expect(ws.body).toMatchObject({ slug: 'random', name: 'random', member: true, can_manage: true, project: null });
    expect((await rep('POST', '/chat/channels', { slug: 'random' })).status).toBe(409);
    expect((await rep('POST', '/chat/channels', { slug: 'dm-1-2' })).status).toBe(400);
    expect((await rep('POST', '/chat/channels', { slug: 'x' })).status).toBe(400);
    expect((await rep('POST', '/chat/channels', { slug: 'yt-release', project: 'YT' })).status).toBe(403);
    expect((await outsider('POST', '/chat/channels', { slug: 'yt-release', project: 'YT' })).status).toBe(404);
    const dev = await member('dev', 'developer');
    const pc = await dev('POST', '/chat/channels', { slug: 'yt-release', project: 'YT', name: 'YT release' });
    expect(pc.status).toBe(201);
    expect(pc.body.project).toBe('YT');
    // Only creator, project manager or admin manage it.
    expect((await rep('PATCH', '/chat/channels/yt-release', { topic: 'nope' })).status).toBe(403);
    expect((await asAdmin('PATCH', '/chat/channels/yt-release', { topic: 'Release train' })).body.topic).toBe('Release train');
    const mgr = await member('mgr', 'manager');
    expect((await mgr('PATCH', '/chat/channels/yt-release', { name: 'Releases' })).body.name).toBe('Releases');
  });

  it('a project key is kept for its project channel: refused as a workspace slug, and a squatter moves aside', async () => {
    const { asAdmin, member } = await cast();
    const rep = await member('rep2', 'reporter');
    // An existing key is refused for a workspace channel.
    const refused = await rep('POST', '/chat/channels', { slug: 'yt' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.field).toBe('slug');
    // A workspace channel made before the project exists moves aside when the project arrives.
    expect((await rep('POST', '/chat/channels', { slug: 'web', topic: 'early' })).status).toBe(201);
    await asAdmin('POST', '/projects', { key: 'WEB', name: 'Website' });
    expect((await asAdmin('GET', '/chat/channels/web')).body).toMatchObject({ slug: 'web', project: 'WEB' });
    expect((await asAdmin('GET', '/chat/channels/web-channel')).body).toMatchObject({ slug: 'web-channel', project: null, topic: 'early' });
  });

  it('a demoted creator can no longer manage their project channel or edit messages there', async () => {
    const { asAdmin, member } = await cast();
    const dev = await member('dev1', 'developer');
    expect((await dev('POST', '/chat/channels', { slug: 'yt-ios', project: 'YT' })).status).toBe(201);
    const m = await dev('POST', '/chat/channels/yt-ios/messages', { body: 'first' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev1', role: 'viewer' });
    expect((await dev('GET', '/chat/channels/yt-ios')).body).toMatchObject({ can_manage: false, can_post: false });
    expect((await dev('PATCH', '/chat/channels/yt-ios', { topic: 'x' })).status).toBe(403);
    expect((await dev('PATCH', `/chat/messages/${m.body.id}`, { body: 'changed' })).status).toBe(403);
  });

  it('archived channels refuse posts; #general cannot be archived', async () => {
    const { asAdmin, rep } = await cast();
    const g = await asAdmin('PATCH', '/chat/channels/general', { archived: true });
    expect(g.status).toBe(409);
    expect(g.body.error.code).toBe('CHANNEL_PROTECTED');
    const a = await asAdmin('PATCH', '/chat/channels/yt', { archived: true });
    expect(a.body).toMatchObject({ archived: true, can_post: false });
    const r = await rep('POST', '/chat/channels/yt/messages', { body: 'still there?' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CHANNEL_ARCHIVED');
    expect(slugs(await rep('GET', '/chat/channels?all=true'))).not.toContain('yt');
    expect(slugs(await rep('GET', '/chat/channels?all=true&archived=true'))).toContain('yt');
    await asAdmin('PATCH', '/chat/channels/yt', { archived: false });
    expect((await rep('POST', '/chat/channels/yt/messages', { body: 'back' })).status).toBe(201);
  });
});

describe('chat: membership, unread, mentions and inbox', () => {
  it('auto-joins #general on first list, joins on post, and leave keeps the row', async () => {
    const { rep } = await cast();
    const first = await rep('GET', '/chat/channels');
    expect(slugs(first)).toEqual(['general']);
    await rep('POST', '/chat/channels/yt/messages', { body: 'hello' });
    expect(slugs(await rep('GET', '/chat/channels'))).toEqual(['general', 'yt']);
    const left = await rep('POST', '/chat/channels/general/leave');
    expect(left.body.member).toBe(false);
    expect(slugs(await rep('GET', '/chat/channels'))).toEqual(['yt']); // not re-joined
    expect((await rep('POST', '/chat/channels/general/join')).body.member).toBe(true);
  });

  it('counts unread and mentions, lists them in the inbox and links visible issue keys only', async () => {
    const { rep, viewer, outsider, asAdmin } = await cast();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Call drops after 30s' });
    await viewer('POST', '/chat/channels/yt/join');
    for (const who of [viewer, outsider]) await who('GET', '/chat/channels'); // joins #general, so @channel reaches them
    const m1 = await rep('POST', '/chat/channels/yt/messages', { body: '@viewer1 can you check YT-1 and YT-99? @outsider too.' });
    expect(m1.body.mentions).toEqual(['viewer1']); // outsider can't see #yt
    expect(m1.body.issue_refs).toEqual(['YT-1']); // YT-99 doesn't exist
    await rep('POST', '/chat/channels/yt/messages', { body: 'second message' });
    await rep('POST', '/chat/channels/general/messages', { body: 'Heads up @channel: YT-1 is fixed' });

    const vchs = (await viewer('GET', '/chat/channels')).body.channels;
    expect(vchs.find((c: any) => c.slug === 'yt')).toMatchObject({ unread: 2, mentions: 1, member: true });
    expect(vchs.find((c: any) => c.slug === 'general')).toMatchObject({ unread: 1, mentions: 1 });
    // The author has no unread from their own posts.
    expect((await rep('GET', '/chat/channels')).body.channels.every((c: any) => c.unread === 0)).toBe(true);

    const inbox = await viewer('GET', '/chat/inbox');
    expect(inbox.body.mentions.map((m: any) => m.body)).toEqual(['Heads up @channel: YT-1 is fixed', m1.body.body]);
    expect(inbox.body.mentions.every((m: any) => m.unread)).toBe(true);
    expect(inbox.body.total_unread).toBe(3);
    expect(inbox.body.unread_dms).toEqual([]);

    // The outsider got the @channel mention in #general, but can't see the YT issue it names.
    const oin = await outsider('GET', '/chat/inbox');
    expect(oin.body.mentions).toHaveLength(1);
    expect(oin.body.mentions[0].issue_refs).toEqual([]);

    // Mark read: unread and mentions clear, and read mentions sink below unread ones.
    const read = await viewer('POST', '/chat/channels/yt/read', { last_read_id: m1.body.id + 1 });
    expect(read.body).toEqual({ channel: 'yt', last_read_id: m1.body.id + 1, unread: 0 });
    const after = await viewer('GET', '/chat/inbox');
    expect(after.body.mentions.map((m: any) => m.unread)).toEqual([true, false]);
    expect(after.body.total_unread).toBe(1);

    // DMs with unread messages show up in the inbox.
    const dm = await rep('POST', '/chat/dms', { usernames: ['viewer1'] });
    await rep('POST', `/chat/channels/${dm.body.slug}/messages`, { body: 'got a minute?' });
    const withDm = await viewer('GET', '/chat/inbox');
    expect(withDm.body.unread_dms.map((c: any) => c.slug)).toEqual([dm.body.slug]);
    expect(withDm.body.total_unread).toBe(2);
  });

  it('the read marker never moves backwards and is clamped to the latest message', async () => {
    const { rep, viewer } = await cast();
    await viewer('POST', '/chat/channels/yt/join');
    const ids: number[] = [];
    for (const body of ['one', 'two', 'three']) ids.push((await rep('POST', '/chat/channels/yt/messages', { body })).body.id);
    expect((await viewer('POST', '/chat/channels/yt/read', { last_read_id: ids[1] })).body).toMatchObject({ last_read_id: ids[1], unread: 1 });
    expect((await viewer('POST', '/chat/channels/yt/read', { last_read_id: ids[0] })).body).toMatchObject({ last_read_id: ids[1], unread: 1 });
    expect((await viewer('POST', '/chat/channels/yt/read', { last_read_id: 999999 })).body).toMatchObject({ last_read_id: ids[2], unread: 0 });
    expect((await viewer('GET', '/chat/channels/yt/messages')).body.last_read_id).toBe(ids[2]);
  });
});

describe('chat: messages', () => {
  it('pages messages with before/after and has_more_before', async () => {
    const { rep } = await cast();
    const ids: number[] = [];
    for (let i = 1; i <= 5; i++) ids.push((await rep('POST', '/chat/channels/yt/messages', { body: `m${i}` })).body.id);
    const last2 = await rep('GET', '/chat/channels/yt/messages?limit=2');
    expect(last2.body.messages.map((m: any) => m.body)).toEqual(['m4', 'm5']);
    expect(last2.body.has_more_before).toBe(true);
    const older = await rep('GET', `/chat/channels/yt/messages?limit=10&before=${ids[3]}`);
    expect(older.body.messages.map((m: any) => m.body)).toEqual(['m1', 'm2', 'm3']);
    expect(older.body.has_more_before).toBe(false);
    const newer = await rep('GET', `/chat/channels/yt/messages?after=${ids[2]}`);
    expect(newer.body.messages.map((m: any) => m.body)).toEqual(['m4', 'm5']);
    expect(newer.body.has_more_before).toBe(true);
    expect((await rep('GET', '/chat/channels/yt/messages?limit=101')).status).toBe(400);
  });

  it('threads: replies count on the root and a reply to a reply attaches to the root', async () => {
    const { rep, asAdmin, viewer } = await cast();
    const root = (await rep('POST', '/chat/channels/yt/messages', { body: 'Root question' })).body;
    const r1 = await asAdmin('POST', '/chat/channels/yt/messages', { body: 'First reply', parent_id: root.id });
    expect(r1.body.parent_id).toBe(root.id);
    const r2 = await rep('POST', '/chat/channels/yt/messages', { body: 'Reply to the reply', parent_id: r1.body.id });
    expect(r2.body.parent_id).toBe(root.id);
    const list = await viewer('GET', '/chat/channels/yt/messages');
    expect(list.body.messages).toHaveLength(1); // top-level only
    expect(list.body.messages[0]).toMatchObject({ reply_count: 2, last_reply_at: r2.body.created_at });
    expect(list.body.messages[0].reply_users.map((u: any) => u.username)).toEqual(['rep', 'josh']);
    const thread = await viewer('GET', `/chat/messages/${r1.body.id}/thread`);
    expect(thread.body.root.id).toBe(root.id);
    expect(thread.body.replies.map((m: any) => m.body)).toEqual(['First reply', 'Reply to the reply']);
    // A parent in another channel is refused.
    const other = await rep('POST', '/chat/channels/general/messages', { body: 'x', parent_id: root.id });
    expect(other.status).toBe(400);
    expect(other.body.error.field).toBe('parent_id');
  });

  it('only the author edits, and earlier bodies are kept', async () => {
    const { rep, asAdmin, viewer } = await cast();
    const m = (await rep('POST', '/chat/channels/yt/messages', { body: 'Frist' })).body;
    const nope = await asAdmin('PATCH', `/chat/messages/${m.id}`, { body: 'hijacked' });
    expect(nope.status).toBe(403);
    const ed = await rep('PATCH', `/chat/messages/${m.id}`, { body: 'First @viewer1' });
    expect(ed.status).toBe(200);
    expect(ed.body).toMatchObject({ body: 'First @viewer1', edited_at: expect.any(String), mentions: ['viewer1'] });
    await rep('PATCH', `/chat/messages/${m.id}`, { body: 'First!' });
    const edits = await viewer('GET', `/chat/messages/${m.id}/edits`);
    expect(edits.body.edits.map((e: any) => [e.body, e.edited_by])).toEqual([
      ['Frist', 'rep'],
      ['First @viewer1', 'rep'],
    ]);
    expect((await rep('PATCH', `/chat/messages/${m.id}`, { body: '   ' })).status).toBe(400);
  });

  it('reactions toggle per user from the fixed set', async () => {
    const { rep, asAdmin, viewer } = await cast();
    const m = (await rep('POST', '/chat/channels/yt/messages', { body: 'Shipped' })).body;
    await asAdmin('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '🚀', on: true });
    await asAdmin('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '🚀', on: true }); // idempotent
    const both = await rep('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '🚀', on: true });
    expect(both.body.reactions).toEqual([{ emoji: '🚀', count: 2, users: ['josh', 'rep'], mine: true }]);
    const off = await rep('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '🚀', on: false });
    expect(off.body.reactions).toEqual([{ emoji: '🚀', count: 1, users: ['josh'], mine: false }]);
    const bad = await rep('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '💩', on: true });
    expect(bad.status).toBe(400);
    expect(bad.body.error.field).toBe('emoji');
    // Viewers can't post in a project channel, so they can't react there either.
    expect((await viewer('PUT', `/chat/messages/${m.id}/reactions`, { emoji: '👍', on: true })).status).toBe(403);
  });

  it('a retried post with the same Idempotency-Key is not posted twice', async () => {
    const { rep } = await cast();
    const a = await rep('POST', '/chat/channels/yt/messages', { body: 'Once only' }, { 'idempotency-key': 'k-1' });
    const b = await rep('POST', '/chat/channels/yt/messages', { body: 'Once only' }, { 'idempotency-key': 'k-1' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(b.body.idempotent_replay).toBe(true);
    expect((await rep('GET', '/chat/channels/yt/messages')).body.messages).toHaveLength(1);
  });

  it('searches only channels you can see', async () => {
    const { rep, outsider } = await cast();
    await rep('POST', '/chat/channels/yt/messages', { body: 'Keepalive is 30s' });
    await rep('POST', '/chat/channels/general/messages', { body: 'keepalive talk tomorrow' });
    expect((await rep('GET', '/chat/search?q=KEEPALIVE')).body.messages).toHaveLength(2);
    expect((await rep('GET', '/chat/search?q=keepalive&channel=yt')).body.messages).toHaveLength(1);
    expect((await outsider('GET', '/chat/search?q=keepalive')).body.messages.map((m: any) => m.channel)).toEqual(['general']);
    expect((await rep('GET', '/chat/search?q=100%25')).body.messages).toEqual([]);
  });
});

/** Read SSE events from a fetch response until `pred` matches one, or time out. */
async function nextEvent(res: Response, pred: (e: { event: string; data: any }) => boolean, ms = 3000) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + ms;
  const seen: { event: string; data: any }[] = [];
  try {
    while (Date.now() < deadline) {
      const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), deadline - Date.now()))]);
      if (!chunk || chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (!event) continue;
        const e = { event, data: data ? JSON.parse(data) : null };
        seen.push(e);
        if (pred(e)) return { found: e, seen };
      }
    }
    return { found: null, seen };
  } finally {
    reader.releaseLock();
  }
}

describe('chat: mentions reach people outside the channel', () => {
  it('mentioning someone who can see a channel but never joined adds them, with only the mention unread', async () => {
    const { asAdmin, rep, viewer, outsider } = await cast();
    await rep('POST', '/chat/channels/yt/messages', { body: 'older history' });
    const m = await rep('POST', '/chat/channels/yt/messages', { body: 'can you look, @viewer1 and @outsider?' });
    const list = await viewer('GET', '/chat/channels');
    expect(list.body.channels.find((c: any) => c.slug === 'yt')).toMatchObject({ member: true, unread: 1, mentions: 1, last_read_id: m.body.id - 1 });
    // The outsider can't see #yt: not mentioned, not added.
    expect(m.body.mentions).toEqual(['viewer1']);
    expect(slugs(await outsider('GET', '/chat/channels'))).not.toContain('yt');
    // Someone who left stays out, but the mention still reaches their inbox.
    await asAdmin('POST', '/chat/channels/yt/join');
    await asAdmin('POST', '/chat/channels/yt/leave');
    await rep('POST', '/chat/channels/yt/messages', { body: 'and @josh' });
    expect(slugs(await asAdmin('GET', '/chat/channels'))).not.toContain('yt');
    expect((await asAdmin('GET', '/chat/inbox')).body.mentions.map((x: any) => x.body)).toContain('and @josh');
  });
});

describe('chat: linking issues', () => {
  it('messages carry the referenced issues with status; the issue lists where it was discussed', async () => {
    const { asAdmin, rep, outsider } = await cast();
    const a = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash on send', severity: 'crash' });
    const b = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Typo' });
    const ka = a.body.issue?.key ?? a.body.key;
    const kb = b.body.issue?.key ?? b.body.key;
    const m1 = await rep('POST', '/chat/channels/yt/messages', { body: `Looking at ${ka}, see https://dragonfly.example.com/issues/${kb} too. ${ka} again` });
    expect(m1.body.issue_refs).toEqual([ka, kb]);
    expect(m1.body.issues[0]).toMatchObject({ key: ka, summary: 'Crash on send', status: 'new', severity: 'crash' });
    expect(m1.body.issues).toHaveLength(2);
    // Workspace channel mention: an outsider (no YT role) sees the message but not the issue.
    const m2 = await asAdmin('POST', '/chat/channels/general/messages', { body: `FYI ${ka}` });
    const seen = await outsider('GET', '/chat/channels/general/messages');
    expect(seen.body.messages.find((m: any) => m.id === m2.body.id)).toMatchObject({ issue_refs: [], issues: [] });

    const chat = await asAdmin('GET', `/issues/${ka}/chat`);
    expect(chat.status).toBe(200);
    expect(chat.body.messages.map((m: any) => m.id)).toEqual([m2.body.id, m1.body.id]);
    expect((await asAdmin('GET', `/issues/${kb}/chat`)).body.messages.map((m: any) => m.id)).toEqual([m1.body.id]);
    expect((await outsider('GET', `/issues/${ka}/chat`)).status).toBe(404);

    // Editing rebuilds the index; a DM the reader isn't in never shows.
    await rep('PATCH', `/chat/messages/${m1.body.id}`, { body: `Only ${ka} now` });
    expect((await asAdmin('GET', `/issues/${kb}/chat`)).body.messages).toEqual([]);
    const dm = await rep('POST', '/chat/dms', { usernames: ['viewer1'] });
    await rep('POST', `/chat/channels/${dm.body.slug}/messages`, { body: `private ${kb}` });
    expect((await asAdmin('GET', `/issues/${kb}/chat`)).body.messages).toEqual([]);
    expect((await rep('GET', `/issues/${kb}/chat`)).body.messages).toHaveLength(1);
  });
});

describe('chat: live stream', () => {
  it('delivers message events to permitted listeners only', async () => {
    const t = await setup({ limits: { perMinute: 3, authFailures: 0, lockoutMinutes: 5 } });
    // Setup calls each come from their own address, so only the streams count against 198.51.100.20.
    let n = 1;
    const adm = (method: string, url: string, body?: unknown) => t.asAdmin(method, url, body, { 'cf-connecting-ip': `203.0.113.${n++}` });
    await adm('POST', '/users', { username: 'rep', kind: 'agent' });
    await adm('PUT', '/projects/YT/members', { username: 'rep', role: 'reporter' });
    const repTok = (await adm('POST', '/tokens', { username: 'rep', name: 't', scopes: ['read', 'write'] })).body.token;
    await adm('POST', '/users', { username: 'outsider', kind: 'agent' });
    const outTok = (await adm('POST', '/tokens', { username: 'outsider', name: 't', scopes: ['read', 'write'] })).body.token;
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (t.app.server.address() as any).port;
    const ctl = new AbortController();
    close = async () => {
      ctl.abort();
      await t.app.close();
    };
    const open = (tok: string) =>
      fetch(`http://127.0.0.1:${port}/api/v1/chat/stream`, { headers: { authorization: `Bearer ${tok}`, 'cf-connecting-ip': '198.51.100.20' }, signal: ctl.signal });
    const repStream = await open(repTok);
    const outStream = await open(outTok);
    expect(repStream.status).toBe(200);
    expect(repStream.headers.get('content-type')).toBe('text/event-stream');
    expect(repStream.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(repStream.headers.get('x-accel-buffering')).toBe('no');
    expect((await nextEvent(repStream, (e) => e.event === 'ready')).found?.data.user.username).toBe('rep');
    expect((await nextEvent(outStream, (e) => e.event === 'ready')).found?.data.user.username).toBe('outsider');
    expect(t.svc.chat.hub.listenerCount()).toBe(0); // the test's own Service has its own hub

    const secret = await adm('POST', '/chat/channels/yt/messages', { body: 'project only @rep' });
    await adm('POST', '/chat/channels/general/messages', { body: 'for everyone' });

    const got = await nextEvent(repStream, (e) => e.event === 'message');
    expect(got.found?.data.message).toMatchObject({ id: secret.body.id, channel: 'yt', mentions: ['rep'] });
    // The outsider's first message event is the #general one: the #yt message never reached them.
    const outGot = await nextEvent(outStream, (e) => e.event === 'message');
    expect(outGot.found?.data.message.channel).toBe('general');
    expect(outGot.seen.some((e) => e.data?.message?.channel === 'yt')).toBe(false);

    // Own read markers reach your own streams only.
    await t.client(repTok)('POST', '/chat/channels/yt/read', { last_read_id: secret.body.id }, { 'cf-connecting-ip': '203.0.113.200' });
    expect((await nextEvent(repStream, (e) => e.event === 'read')).found?.data).toEqual({ channel: 'yt', last_read_id: secret.body.id });

    // Two streams from one IP used 2 of its 3 requests a minute; held open, they are not cut or counted again.
    await new Promise((r) => setTimeout(r, 50));
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/me`, { headers: { authorization: `Bearer ${repTok}`, 'cf-connecting-ip': '198.51.100.20' } })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/me`, { headers: { authorization: `Bearer ${repTok}`, 'cf-connecting-ip': '198.51.100.20' } })).status).toBe(429);
  });

  it('re-checks the caller on every event: a removed role stops project messages at once, a revoked token ends the stream', async () => {
    const t = await setup();
    await t.asAdmin('POST', '/users', { username: 'rep', kind: 'agent' });
    await t.asAdmin('PUT', '/projects/YT/members', { username: 'rep', role: 'reporter' });
    const repTok = (await t.asAdmin('POST', '/tokens', { username: 'rep', name: 't', scopes: ['read', 'write'] })).body.token;
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (t.app.server.address() as any).port;
    const ctl = new AbortController();
    close = async () => {
      ctl.abort();
      await t.app.close();
    };
    const s = await fetch(`http://127.0.0.1:${port}/api/v1/chat/stream`, { headers: { authorization: `Bearer ${repTok}` }, signal: ctl.signal });
    await nextEvent(s, (e) => e.event === 'ready');
    await t.asAdmin('POST', '/chat/channels/yt/messages', { body: 'seen while a member' });
    expect((await nextEvent(s, (e) => e.event === 'message')).found?.data.message.channel).toBe('yt');

    // Removed from the project: the very next #yt message is not delivered (no visibility cache).
    t.db.prepare("DELETE FROM memberships WHERE user_id = (SELECT id FROM users WHERE username = 'rep')").run();
    await t.asAdmin('POST', '/chat/channels/yt/messages', { body: 'after removal' });
    await t.asAdmin('POST', '/chat/channels/general/messages', { body: 'public' });
    const next = await nextEvent(s, (e) => e.event === 'message');
    expect(next.found?.data.message.channel).toBe('general');
    expect(next.seen.some((e) => e.data?.message?.body === 'after removal')).toBe(false);

    // Token revoked: the next event closes the stream instead of delivering it.
    t.db.prepare("UPDATE api_tokens SET revoked_at = '2026-12-15T00:00:00Z' WHERE user_id = (SELECT id FROM users WHERE username = 'rep')").run();
    await t.asAdmin('POST', '/chat/channels/general/messages', { body: 'after revoke' });
    const last = await nextEvent(s, () => false, 1500);
    expect(last.seen.some((e) => e.event === 'message')).toBe(false);
    const reader = s.body!.getReader();
    expect((await reader.read()).done).toBe(true);
  });

  it('refuses the stream without a token, and caps streams per user', async () => {
    const t = await setup();
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (t.app.server.address() as any).port;
    const ctl = new AbortController();
    close = async () => {
      ctl.abort();
      await t.app.close();
    };
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/chat/stream`)).status).toBe(401);
    const streams: Response[] = [];
    for (let i = 0; i < 11; i++) {
      const s = await fetch(`http://127.0.0.1:${port}/api/v1/chat/stream`, { headers: { authorization: `Bearer ${t.admin}` }, signal: ctl.signal });
      await nextEvent(s, (e) => e.event === 'ready');
      streams.push(s);
    }
    // The oldest was closed when the 11th opened.
    const first = await streams[0]!.body!.getReader().read();
    expect(first.done).toBe(true);
  });
});

describe('chat: MCP tools', () => {
  it('chat_post and chat_inbox work through MCP', async () => {
    const { app, admin, member } = await setup();
    const rep = await member('rep', 'reporter');
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${admin}` } } }),
    );
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['chat_channels', 'chat_read', 'chat_post', 'chat_dm', 'chat_inbox', 'chat_mark_read', 'chat_react', 'chat_search']),
    );
    expect(tools.find((t) => t.name === 'chat_inbox')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'chat_post')!.description).toMatch(/joins/);
    const parse = (r: any) => JSON.parse(r.content[0].text);

    const posted = parse(await client.callTool({ name: 'chat_post', arguments: { channel: 'yt', body: 'Agents: @rep please look', idempotency_key: 'p1' } }));
    expect(posted).toMatchObject({ channel: 'yt', mentions: ['rep'] });
    const again = parse(await client.callTool({ name: 'chat_post', arguments: { channel: 'yt', body: 'Agents: @rep please look', idempotency_key: 'p1' } }));
    expect(again.id).toBe(posted.id);
    await rep('POST', '/chat/dms', { usernames: ['josh'] }).then((dm) => rep('POST', `/chat/channels/${dm.body.slug}/messages`, { body: '@josh done' }));

    const inbox = parse(await client.callTool({ name: 'chat_inbox', arguments: {} }));
    expect(inbox.mentions.map((m: any) => m.body)).toEqual(['@josh done']);
    expect(inbox.unread_dms).toHaveLength(1);
    const dmSlug = inbox.unread_dms[0].slug;
    const marked = parse(await client.callTool({ name: 'chat_mark_read', arguments: { channel: dmSlug } }));
    expect(marked.unread).toBe(0);
    expect(parse(await client.callTool({ name: 'chat_inbox', arguments: {} })).unread_dms).toEqual([]);

    const dm = parse(await client.callTool({ name: 'chat_dm', arguments: { usernames: ['rep'], body: 'thanks' } }));
    expect(dm.channel.slug).toBe(dmSlug);
    expect(dm.message.body).toBe('thanks');
    const read = parse(await client.callTool({ name: 'chat_read', arguments: { channel: 'yt' } }));
    expect(read.messages).toHaveLength(1);
    const thread = parse(await client.callTool({ name: 'chat_read', arguments: { thread: posted.id } }));
    expect(thread.root.id).toBe(posted.id);
    const missing = await client.callTool({ name: 'chat_read', arguments: { channel: 'nope' } });
    expect(missing.isError).toBe(true);
    expect(parse(missing).error.hint).toBe('List channels with the chat_channels tool (all: true).');
    const reacted = parse(await client.callTool({ name: 'chat_react', arguments: { message_id: posted.id, emoji: '👀', on: true } }));
    expect(reacted.reactions[0]).toMatchObject({ emoji: '👀', mine: true });
    expect(parse(await client.callTool({ name: 'chat_search', arguments: { q: 'please' } })).messages).toHaveLength(1);
    await client.close();
  });
});
