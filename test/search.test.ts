import { describe, expect, it } from 'vitest';
import { UNDO_080, setup } from './helpers.js';
import { migrate, openDb } from '../src/db.js';
import { Service } from '../src/service.js';
import { MARK_CLOSE, MARK_OPEN, ftsQuery, parseSnippet } from '../src/search.js';

const keys = (r: any) => r.body.issues.map((i: any) => i.key);
const msgBodies = (r: any) => r.body.messages.map((m: any) => m.body);

describe('ftsQuery: user input never becomes FTS syntax', () => {
  it('quotes every term and makes the last bare word a prefix', () => {
    expect(ftsQuery('crash bluetooth')).toBe('"crash" "bluetooth"*');
    expect(ftsQuery('"call drops" after')).toBe('"call drops" "after"*');
    expect(ftsQuery('after "call drops"')).toBe('"after" "call drops"');
    expect(ftsQuery('gatt* session')).toBe('"gatt"* "session"*');
    expect(ftsQuery('"call dr"*')).toBe('"call dr"*');
  });

  it('turns operators, column filters and stray quotes into plain text', () => {
    expect(ftsQuery('a OR b')).toBe('"a" "OR" "b"*');
    expect(ftsQuery('summary:crash')).toBe('"summary:crash"*');
    expect(ftsQuery('NEAR(a b)')).toBe('"NEAR(a" "b)"*');
    expect(ftsQuery('say "hello')).toBe('"say" "hello"');
    expect(ftsQuery('it\'s a "quote"" mid')).toBe('"it\'s" "a" "quote" "mid"');
    expect(ftsQuery('x"y')).toBe('"x""y"*');
  });

  it('returns null when nothing is searchable', () => {
    for (const q of ['', '   ', '***', '- + ( )', '""', '"  "*', '^']) expect(ftsQuery(q)).toBeNull();
  });

  it('parses snippets into text and highlight ranges', () => {
    expect(parseSnippet(`…the ${MARK_OPEN}crash${MARK_CLOSE} on ${MARK_OPEN}send${MARK_CLOSE}`)).toEqual({ snippet: '…the crash on send', highlights: [[5, 10], [14, 18]] });
    expect(parseSnippet('no match')).toEqual({ snippet: 'no match', highlights: [] });
  });
});

describe('issue search (FTS5)', () => {
  async function seeded() {
    const t = await setup();
    const dev = await t.member('dev1', 'developer');
    const rep = await t.member('rep1', 'reporter', 'human');
    const viewer = await t.member('view1', 'viewer', 'human');
    const report = async (b: Record<string, unknown>) => (await t.asAdmin('POST', '/issues', { project: 'YT', severity: 'minor', ...b })).body.issue.key as string;
    const a = await report({ summary: 'Bluetooth crash when a peer disconnects', description: 'The GATT session is null.' });
    const b = await report({ summary: 'Settings screen typo', description: 'Unrelated, but mentions bluetooth once in passing.' });
    const c = await report({ summary: 'Call drops', steps: 'Lock the phone during a call', expected: 'Keeps going', actual: 'Ends after thirty seconds' });
    const d = await report({ summary: 'Delivery receipts out of order' });
    return { ...t, dev, rep, viewer, a, b, c, d };
  }

  it('searches every field, ranks the best match first and returns snippets with highlights', async () => {
    const { asAdmin, a, b, c } = await seeded();
    const r = await asAdmin('GET', '/issues?text=bluetooth');
    expect(keys(r)).toEqual([a, b]);
    expect(r.body.issues[0].match.field).toBe('summary');
    expect(r.body.issues[0].match.summary).toEqual([[0, 9]]);
    const desc = r.body.issues[1].match;
    expect(desc.field).toBe('description');
    expect(desc.snippet).toContain('bluetooth');
    const [s, e] = desc.highlights[0];
    expect(desc.snippet.slice(s, e).toLowerCase()).toBe('bluetooth');
    expect(desc.snippet).not.toMatch(/[]/);
    for (const [q, field] of [['lock phone', 'steps'], ['keeps', 'expected'], ['thirty', 'actual']] as const) {
      const hit = await asAdmin('GET', `/issues?text=${encodeURIComponent(q)}`);
      expect(keys(hit)).toEqual([c]);
      expect(hit.body.issues[0].match.field).toBe(field);
    }
  });

  it('matches phrases and prefixes, and is case and accent insensitive', async () => {
    const { asAdmin, a, c } = await seeded();
    expect(keys(await asAdmin('GET', `/issues?text=${encodeURIComponent('"peer disconnects"')}`))).toEqual([a]);
    expect(keys(await asAdmin('GET', `/issues?text=${encodeURIComponent('"disconnects peer"')}`))).toEqual([]);
    expect(keys(await asAdmin('GET', '/issues?text=disconn'))).toEqual([a]);
    expect(keys(await asAdmin('GET', `/issues?text=${encodeURIComponent('BLUETOOTH Crash')}`))).toEqual([a]);
    await asAdmin('PATCH', `/issues/${c}`, { description: 'Café mode breaks it' });
    expect(keys(await asAdmin('GET', '/issues?text=cafe'))).toEqual([c]);
  });

  it('hostile or syntax-like input never errors', async () => {
    const { asAdmin } = await seeded();
    for (const q of ['"', 'a OR', 'NOT', '(((', 'summary:x', 'NEAR(a b, 2)', '*', '"unterminated', "'; DROP TABLE issues; --", 'a AND (b OR', '^start', '\\']) {
      const r = await asAdmin('GET', `/issues?text=${encodeURIComponent(q)}`);
      expect(r.status, q).toBe(200);
    }
    expect((await asAdmin('GET', '/issues?text=***')).body).toEqual({ issues: [], total: 0, next_offset: null });
  });

  it('keeps the index in step with creates, edits and notes', async () => {
    const { asAdmin, d } = await seeded();
    expect(keys(await asAdmin('GET', '/issues?text=sequence'))).toEqual([]);
    await asAdmin('PATCH', `/issues/${d}`, { description: 'Messages sort by sequence number' });
    expect(keys(await asAdmin('GET', '/issues?text=sequence'))).toEqual([d]);
    await asAdmin('PATCH', `/issues/${d}`, { description: 'Sorted by timestamp now' });
    expect(keys(await asAdmin('GET', '/issues?text=sequence'))).toEqual([]);
    expect(keys(await asAdmin('GET', '/issues?text=timestamp'))).toEqual([d]);
    await asAdmin('PATCH', `/issues/${d}`, { summary: 'Receipts arrive shuffled' });
    expect(keys(await asAdmin('GET', '/issues?text=shuffled'))).toEqual([d]);
    expect(keys(await asAdmin('GET', '/issues?text=delivery'))).toEqual([]);
    await asAdmin('POST', `/issues/${d}/notes`, { body: 'Root cause is the lamport clock' });
    const hit = await asAdmin('GET', '/issues?text=lamport');
    expect(keys(hit)).toEqual([d]);
    expect(hit.body.issues[0].match).toMatchObject({ field: 'note', note_id: expect.any(Number) });
    // A transition's note and a deduplicated report's occurrence note are indexed too.
    await asAdmin('POST', `/issues/${d}/transition`, { status: 'confirmed', note: 'Confirmed with a zeppelin test' });
    expect(keys(await asAdmin('GET', '/issues?text=zeppelin'))).toEqual([d]);
  });

  it('private notes are searchable only by people who can read them', async () => {
    const { asAdmin, dev, rep, viewer, a, b } = await seeded();
    await dev('POST', `/issues/${a}/notes`, { body: 'Secret token rotation plan', visibility: 'private' });
    await asAdmin('POST', `/issues/${b}/notes`, { body: 'Public rotation remark' });
    expect(keys(await asAdmin('GET', '/issues?text=secret'))).toEqual([a]);
    expect(keys(await dev('GET', '/issues?text=secret'))).toEqual([a]);
    expect(keys(await rep('GET', '/issues?text=secret'))).toEqual([]);
    expect(keys(await viewer('GET', '/issues?text=secret'))).toEqual([]);
    // Shared word: the reporter finds only the issue with the public note, and its snippet is the public one.
    const r = await rep('GET', '/issues?text=rotation');
    expect(keys(r)).toEqual([b]);
    expect(r.body.issues[0].match.snippet).toContain('Public');
    expect(JSON.stringify(r.body)).not.toContain('Secret');
    const d = await dev('GET', '/issues?text=rotation');
    expect(keys(d).sort()).toEqual([a, b].sort());
    // The author of a private note can find it even below the developer role.
    await rep('POST', `/issues/${b}/notes`, { body: 'xylophone' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'rep1', role: 'developer' });
    await rep('POST', `/issues/${b}/notes`, { body: 'quokka sighting', visibility: 'private' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'rep1', role: 'reporter' });
    expect(keys(await rep('GET', '/issues?text=quokka'))).toEqual([b]);
    expect(keys(await viewer('GET', '/issues?text=quokka'))).toEqual([]);
  });

  it('respects project visibility and combines with other filters and sorts', async () => {
    const { asAdmin, member, a } = await seeded();
    await asAdmin('POST', '/projects', { key: 'OTH', name: 'Other' });
    await asAdmin('POST', '/issues', { project: 'OTH', summary: 'Bluetooth in another project' });
    const outsider = await member('out1', 'reporter', 'human', 'OTH');
    expect(keys(await outsider('GET', '/issues?text=bluetooth'))).toEqual(['OTH-1']);
    expect(keys(await asAdmin('GET', '/issues?text=bluetooth&project=YT&min_severity=minor'))).toHaveLength(2);
    const byNumber = await asAdmin('GET', '/issues?text=bluetooth&sort=number&order=asc');
    expect(keys(byNumber)).toEqual([a, 'YT-2', 'OTH-1']);
    expect(byNumber.body.total).toBe(3);
    const page = await asAdmin('GET', '/issues?text=bluetooth&limit=1&offset=1');
    expect(page.body).toMatchObject({ total: 3, next_offset: 2 });
  });

  it('the migration indexes rows that existed before it', () => {
    const db = openDb(':memory:');
    db.exec(UNDO_080 + 'PRAGMA user_version = 10;');
    const now = '2026-12-01T00:00:00.000Z';
    db.prepare("INSERT INTO users (username, display_name, kind, is_admin, created_at) VALUES ('old', 'old', 'human', 1, ?)").run(now);
    db.prepare("INSERT INTO projects (key, name, created_at) VALUES ('YT', 'Yall', ?)").run(now);
    db.prepare(
      `INSERT INTO issues (project_id, number, summary, description, status, severity, priority, reproducibility, resolution, reporter_id, last_seen_at, created_at, updated_at)
       VALUES (1, 1, 'Ancient walrus bug', 'Predates search', 'assigned', 'minor', 'normal', 'always', 'open', 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare("INSERT INTO notes (issue_id, author_id, kind, visibility, body, created_at) VALUES (1, 1, 'comment', 'public', 'narwhal note', ?)").run(now);
    db.prepare("INSERT INTO events (issue_id, project_id, actor_id, type, field, old_value, new_value, created_at) VALUES (1, 1, 1, 'status_changed', 'status', 'new', 'assigned', '2026-12-05T00:00:00.000Z')").run();
    db.prepare("INSERT INTO chat_messages (channel_id, author_id, body, created_at) VALUES (1, 1, 'pelican chatter', ?)").run(now);
    migrate(db);
    expect((db.prepare('SELECT status_changed_at FROM issues WHERE id = 1').get() as any).status_changed_at).toBe('2026-12-05T00:00:00.000Z');
    const svc = new Service(db);
    const actor = { id: 1, username: 'old', kind: 'human' as const, isAdmin: true, scopes: ['read', 'write', 'admin'] as any, via: 'token' as const };
    expect(svc.searchIssues(actor, { text: 'walrus', include_subprojects: true, order: 'desc', limit: 50, offset: 0 } as any).total).toBe(1);
    expect(svc.searchIssues(actor, { text: 'narwhal', include_subprojects: true, order: 'desc', limit: 50, offset: 0 } as any).total).toBe(1);
    expect(svc.chat.search(actor, { q: 'pelican', limit: 20, sort: 'relevance' }).messages).toHaveLength(1);
  });
});

describe('chat search (FTS5)', () => {
  async function seeded() {
    const t = await setup();
    const sam = await t.member('sam', 'developer', 'human');
    const vera = await t.member('vera', 'viewer', 'human');
    const outsider = await t.member('outsider', '', 'human');
    await t.asAdmin('POST', '/chat/channels/general/messages', { body: 'Kangaroo spotted in general' });
    await t.asAdmin('POST', '/chat/channels/yt/messages', { body: 'Kangaroo talk inside the project channel' });
    const dm = (await t.asAdmin('POST', '/chat/dms', { usernames: ['sam'] })).body.slug;
    await t.asAdmin('POST', `/chat/channels/${dm}/messages`, { body: 'Private kangaroo whisper for sam' });
    return { ...t, sam, vera, outsider, dm };
  }

  it('finds only what each reader can see: DMs for participants, project channels for project members', async () => {
    const { asAdmin, sam, vera, outsider } = await seeded();
    expect(msgBodies(await asAdmin('GET', '/chat/search?q=kangaroo')).sort()).toHaveLength(3);
    expect(msgBodies(await sam('GET', '/chat/search?q=kangaroo'))).toHaveLength(3);
    expect(msgBodies(await vera('GET', '/chat/search?q=kangaroo')).sort()).toEqual(['Kangaroo spotted in general', 'Kangaroo talk inside the project channel']);
    expect(msgBodies(await outsider('GET', '/chat/search?q=kangaroo'))).toEqual(['Kangaroo spotted in general']);
    expect((await outsider('GET', '/chat/search?q=kangaroo&channel=yt')).status).toBe(404);
  });

  it('returns a snippet with highlights, ranks by relevance or date, and handles hostile input', async () => {
    const { asAdmin } = await seeded();
    await asAdmin('POST', '/chat/channels/general/messages', { body: 'kangaroo kangaroo kangaroo, very relevant' });
    const r = await asAdmin('GET', '/chat/search?q=kangaroo');
    expect(r.body.messages[0].body).toBe('kangaroo kangaroo kangaroo, very relevant');
    const m = r.body.messages[0].match;
    expect(m.highlights).toHaveLength(3);
    expect(m.snippet.slice(m.highlights[0][0], m.highlights[0][1])).toBe('kangaroo');
    const newest = await asAdmin('GET', '/chat/search?q=kangaroo&sort=newest');
    const ids = newest.body.messages.map((x: any) => x.id);
    expect(ids).toEqual([...ids].sort((a: number, b: number) => b - a));
    expect(msgBodies(await asAdmin('GET', `/chat/search?q=${encodeURIComponent('"in general"')}`))).toEqual(['Kangaroo spotted in general']);
    expect(msgBodies(await asAdmin('GET', '/chat/search?q=kanga'))).toHaveLength(4);
    for (const q of ['"', 'OR', 'NEAR(', 'body:x', '***', '(']) expect((await asAdmin('GET', `/chat/search?q=${encodeURIComponent(q)}`)).status, q).toBe(200);
  });

  it('follows edits', async () => {
    const { asAdmin } = await seeded();
    const msg = (await asAdmin('POST', '/chat/channels/general/messages', { body: 'Wombat burrow' })).body;
    await asAdmin('PATCH', `/chat/messages/${msg.id}`, { body: 'Echidna burrow' });
    expect(msgBodies(await asAdmin('GET', '/chat/search?q=wombat'))).toEqual([]);
    expect(msgBodies(await asAdmin('GET', '/chat/search?q=echidna'))).toEqual(['Echidna burrow']);
  });
});
