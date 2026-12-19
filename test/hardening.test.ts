// 0.10.1 hardening: permissions, cycles, leaks, saved queries, chat mentions and read markers, indexes, search cost,
// acceptance criteria in search, live events after commit, next_issue and archived projects.
import { describe, expect, it } from 'vitest';
import { UNDO_0101, setup } from './helpers.js';
import { migrate, openDb } from '../src/db.js';
import type { ChatEvent } from '../src/chathub.js';
import { ReportIssue, Transition } from '../src/schemas.js';

/** YT plus a second project BB with one issue each; u is updater on YT and only a viewer on BB. */
async function twoProjects() {
  const t = await setup();
  await t.asAdmin('POST', '/projects', { key: 'BB', name: 'Bravo' });
  const u = await t.member('u1', 'updater', 'human');
  await t.asAdmin('PUT', '/projects/BB/members', { username: 'u1', role: 'viewer' });
  await t.asAdmin('POST', '/issues', { project: 'YT', summary: 'Yankee one' });
  await t.asAdmin('POST', '/issues', { project: 'BB', summary: 'Bravo one' });
  return { ...t, u };
}

describe('links', () => {
  it('need the updater role on both issues’ projects', async () => {
    const { u, asAdmin } = await twoProjects();
    const r = await u('POST', '/issues/YT-1/links', { type: 'blocks', target: 'BB-1' });
    expect(r.status).toBe(403);
    expect(r.body.error.message).toMatch(/updater role/);
    // From the other side too: BB-1 blocked_by YT-1 is the same link.
    expect((await u('POST', '/issues/BB-1/links', { type: 'blocked_by', target: 'YT-1' })).status).toBe(403);
    expect((await asAdmin('GET', '/issues/BB-1')).body.links).toEqual([]);
    await asAdmin('PUT', '/projects/BB/members', { username: 'u1', role: 'updater' });
    expect((await u('POST', '/issues/YT-1/links', { type: 'blocks', target: 'BB-1' })).status).toBe(201);
  });

  it('refuse a blocking cycle of any length, with a hint', async () => {
    const { asAdmin } = await setup();
    for (let i = 1; i <= 4; i++) await asAdmin('POST', '/issues', { project: 'YT', summary: `Issue ${i}` });
    expect((await asAdmin('POST', '/issues/YT-1/links', { type: 'blocks', target: 'YT-2' })).status).toBe(201);
    // Two issues blocking each other, either spelling.
    let r = await asAdmin('POST', '/issues/YT-2/links', { type: 'blocks', target: 'YT-1' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('LINK_CYCLE');
    expect(r.body.error.hint).toBeTruthy();
    expect((await asAdmin('POST', '/issues/YT-1/links', { type: 'blocked_by', target: 'YT-2' })).status).toBe(409);
    // A longer loop: 1 → 2 → 3 → 4 → 1.
    expect((await asAdmin('POST', '/issues/YT-2/links', { type: 'blocks', target: 'YT-3' })).status).toBe(201);
    expect((await asAdmin('POST', '/issues/YT-4/links', { type: 'blocked_by', target: 'YT-3' })).status).toBe(201);
    r = await asAdmin('POST', '/issues/YT-4/links', { type: 'blocks', target: 'YT-1' });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain('YT-1 → YT-2 → YT-3 → YT-4');
    expect((await asAdmin('POST', '/issues/YT-1/links', { type: 'blocked_by', target: 'YT-4' })).status).toBe(409);
    // Other link types never make a blocking cycle; a repeated link is still fine.
    expect((await asAdmin('POST', '/issues/YT-4/links', { type: 'related_to', target: 'YT-1' })).status).toBe(201);
    expect((await asAdmin('POST', '/issues/YT-1/links', { type: 'blocks', target: 'YT-2' })).status).toBe(201);
    // Nothing was stored by the refused calls, so next_issue still has work.
    const next = await asAdmin('POST', '/issues/next', { project: 'YT' });
    expect(next.body.issue.key).toBe('YT-1');
  });
});

describe('events feed', () => {
  it('names a linked issue in another project only to readers who can see it', async () => {
    const { asAdmin, member, db } = await twoProjects();
    const dev = await member('dev1', 'developer');
    await asAdmin('POST', '/issues/YT-1/links', { type: 'related_to', target: 'BB-1' });
    // A link event from before 0.10.1, which stored only the text.
    const yt = (db.prepare("SELECT id FROM projects WHERE key = 'YT'").get() as any).id;
    db.prepare("INSERT INTO events (issue_id, project_id, actor_id, type, field, new_value, created_at) VALUES (1, ?, 1, 'linked', 'links', 'blocks BB-1', '2026-12-15T00:00:00Z')").run(yt);

    const feed = await dev('GET', '/events?project=YT');
    const linked = feed.body.events.filter((e: any) => e.type === 'linked');
    expect(linked).toHaveLength(2);
    expect(JSON.stringify(feed.body)).not.toContain('BB-1');
    expect(linked.map((e: any) => e.new)).toEqual(["related_to a ticket you can't see", "blocks a ticket you can't see"]);
    expect(JSON.stringify((await dev('GET', '/events?order=desc')).body)).not.toContain('BB-1');
    const issue = await dev('GET', '/issues/YT-1');
    expect(JSON.stringify(issue.body.history)).not.toContain('BB-1');
    expect(JSON.stringify((await dev('GET', '/issues/YT-1/timeline')).body)).not.toContain('BB-1');

    // Someone who can see both projects gets the key.
    const all = await asAdmin('GET', '/events?project=YT');
    expect(all.body.events.filter((e: any) => e.type === 'linked').map((e: any) => e.new)).toEqual(['related_to BB-1', 'blocks BB-1']);
    expect((await asAdmin('GET', '/issues/YT-1')).body.history.find((e: any) => e.type === 'linked').new).toBe('related_to BB-1');
  });
});

describe('saved queries', () => {
  it('are validated when saved', async () => {
    const { asAdmin } = await setup();
    expect((await asAdmin('PUT', '/queries/bad', { query: { limit: 'lots' } })).status).toBe(400);
    expect((await asAdmin('PUT', '/queries/bad', { query: { status: ['nonsense'] } })).status).toBe(400);
    expect((await asAdmin('PUT', '/queries/bad', { query: { colour: 'red' } })).status).toBe(400);
    expect((await asAdmin('PUT', '/queries/bad', { query: { saved: 'other' } })).status).toBe(400);
    expect((await asAdmin('GET', '/queries')).body.queries).toEqual([]);
    expect((await asAdmin('PUT', '/queries/good', { query: { open: true, sort: 'number' } })).status).toBe(200);
  });

  it('keep their sort, order and limit unless the request gives its own', async () => {
    const { asAdmin } = await setup();
    for (let i = 1; i <= 3; i++) await asAdmin('POST', '/issues', { project: 'YT', summary: `Issue ${i}`, tags: ['x'] });
    await asAdmin('PUT', '/queries/oldest', { query: { tag: 'x', sort: 'number', order: 'asc', limit: 2 } });
    const keys = (r: any) => r.body.issues.map((i: any) => i.key);
    expect(keys(await asAdmin('GET', '/issues?saved=oldest'))).toEqual(['YT-1', 'YT-2']);
    expect(keys(await asAdmin('GET', '/issues?saved=oldest&limit=3'))).toEqual(['YT-1', 'YT-2', 'YT-3']);
    expect(keys(await asAdmin('GET', '/issues?saved=oldest&order=desc'))).toEqual(['YT-3', 'YT-2']);
    expect(keys(await asAdmin('GET', '/issues?saved=oldest&offset=1'))).toEqual(['YT-2', 'YT-3']);
  });

  it('a malformed saved query in the database is a 400, not a 500', async () => {
    const { asAdmin, db } = await setup();
    db.prepare("INSERT INTO saved_queries (user_id, name, query, updated_at) VALUES (1, 'broken', '{\"limit\":\"x\"}', '2026-12-15T00:00:00Z')").run();
    db.prepare("INSERT INTO saved_queries (user_id, name, query, updated_at) VALUES (1, 'garbled', 'not json', '2026-12-15T00:00:00Z')").run();
    for (const name of ['broken', 'garbled']) {
      const r = await asAdmin('GET', `/issues?saved=${name}`);
      expect(r.status).toBe(400);
      expect(r.body.error.hint).toMatch(/queries/);
    }
    expect((await asAdmin('GET', '/queries')).status).toBe(200);
  });
});

/** Admin, a reporter and a viewer on YT (neither has opened #yt). */
async function chatCast() {
  const t = await setup();
  const rep = await t.member('rep', 'reporter');
  const viewer = await t.member('viewer1', 'viewer', 'human');
  return { ...t, rep, viewer };
}
const chan = async (c: any, slug: string) => (await c('GET', '/chat/channels')).body.channels.find((x: any) => x.slug === slug);

describe('chat mentions on edit', () => {
  it('are rebuilt: removed ones go, new ones are added and unread', async () => {
    const { asAdmin, rep, viewer } = await chatCast();
    await asAdmin('POST', '/chat/channels/yt/messages', { body: 'before' });
    const m = await asAdmin('POST', '/chat/channels/yt/messages', { body: 'please look @viewer1' });
    expect(await chan(viewer, 'yt')).toMatchObject({ member: true, mentions: 1 });

    const e = await asAdmin('PATCH', `/chat/messages/${m.body.id}`, { body: 'please look @rep' });
    expect(e.status).toBe(200);
    expect(e.body.mentions).toEqual(['rep']);
    // The viewer is no longer mentioned (still a member: they were added); rep, who never joined, now is, unread.
    expect(await chan(viewer, 'yt')).toMatchObject({ member: true, mentions: 0 });
    expect((await viewer('GET', '/chat/inbox')).body.mentions).toEqual([]);
    expect(await chan(rep, 'yt')).toMatchObject({ member: true, mentions: 1, unread: 1, last_read_id: m.body.id - 1 });
    expect((await rep('GET', '/chat/inbox')).body.mentions.map((x: any) => [x.id, x.unread])).toEqual([[m.body.id, true]]);
  });

  it('a member who already read past the message is not wound back; someone who left stays out', async () => {
    const { asAdmin, rep, viewer } = await chatCast();
    await rep('POST', '/chat/channels/yt/join');
    const m = await asAdmin('POST', '/chat/channels/yt/messages', { body: 'hello' });
    await rep('POST', '/chat/channels/yt/read', { last_read_id: m.body.id });
    await viewer('POST', '/chat/channels/yt/join');
    await viewer('POST', '/chat/channels/yt/leave');
    await asAdmin('PATCH', `/chat/messages/${m.body.id}`, { body: 'hello @rep and @viewer1' });
    expect(await chan(rep, 'yt')).toMatchObject({ unread: 0, last_read_id: m.body.id });
    expect((await rep('GET', '/chat/inbox')).body.mentions.map((x: any) => [x.id, x.unread])).toEqual([[m.body.id, false]]);
    expect(await chan(viewer, 'yt')).toBeUndefined();
    expect((await viewer('GET', '/chat/inbox')).body.mentions.map((x: any) => x.id)).toEqual([m.body.id]);
  });
});

describe('chat read marker on a channel never joined', () => {
  it('does not stop a later @mention from adding the reader', async () => {
    const { asAdmin, viewer, db } = await chatCast();
    const first = await asAdmin('POST', '/chat/channels/yt/messages', { body: 'just looking' });
    const r = await viewer('POST', '/chat/channels/yt/read', { last_read_id: first.body.id });
    expect(r.status).toBe(200);
    expect(r.body.unread).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM chat_members m JOIN users u ON u.id = m.user_id WHERE u.username = 'viewer1' AND m.left_at IS NOT NULL").get()).toEqual({ n: 0 });
    await asAdmin('POST', '/chat/channels/yt/messages', { body: 'now @viewer1' });
    expect(await chan(viewer, 'yt')).toMatchObject({ member: true, mentions: 1, unread: 1 });
  });
});

describe('relationships index', () => {
  it('links and blocked filters look links up by target through relationships_target', async () => {
    const { db } = await setup();
    const plan = (sql: string, ...args: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as any[])) as any[]).map((r) => r.detail).join('\n');
    // An issue's links (both directions).
    expect(
      plan(
        `SELECT r.id FROM relationships r JOIN issues i ON i.id = CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END WHERE r.source_id = ? OR r.target_id = ?`,
        1, 1, 1,
      ),
    ).toMatch(/relationships_target/);
    // Blocked by an open issue.
    expect(
      plan(
        `SELECT i.id FROM issues i WHERE EXISTS (SELECT 1 FROM relationships rl JOIN issues bi ON bi.id = rl.source_id WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN ('resolved','closed'))`,
      ),
    ).toMatch(/relationships_target/);
  });
});

describe('search cost', () => {
  it('a 200-row page runs a bounded number of queries, with the same results as one issue at a time', async () => {
    const { asAdmin, db } = await setup();
    for (let i = 1; i <= 40; i++) {
      await asAdmin('POST', '/issues', { project: 'YT', summary: `Crash number ${i}`, acceptance_criteria: i % 2 ? '- [ ] works' : '' });
      if (i % 3 === 0) await asAdmin('POST', `/issues/YT-${i}/tests`, { name: `t${i}`, result: i % 6 ? 'pass' : 'fail' });
      if (i % 4 === 0) {
        await asAdmin('POST', `/issues/YT-${i}/transition`, { status: 'resolved' });
        await asAdmin('POST', `/issues/YT-${i}/transition`, { status: 'feedback' });
      }
      if (i % 5 === 0) await asAdmin('POST', `/issues/YT-${i}/links`, { type: 'blocked_by', target: `YT-${i - 1}` });
    }
    const prepare = db.prepare.bind(db);
    let n = 0;
    (db as any).prepare = (sql: string) => (n++, prepare(sql));
    try {
      const page = await asAdmin('GET', '/issues?limit=200&text=crash');
      expect(page.body.total).toBe(40);
      expect(n).toBeLessThan(15);
      n = 0;
      const plain = await asAdmin('GET', '/issues?limit=200');
      expect(n).toBeLessThan(12);
      (db as any).prepare = prepare;
      for (const issue of plain.body.issues) {
        const one = (await asAdmin('GET', `/issues/${issue.key}`)).body;
        for (const k of Object.keys(issue)) expect([issue.key, k, issue[k]]).toEqual([issue.key, k, one[k]]);
      }
    } finally {
      (db as any).prepare = prepare;
    }
  });
});

describe('acceptance criteria in full-text search', () => {
  it('finds an issue by its acceptance criteria, with the match field', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Login button', acceptance_criteria: '- [ ] the frobnicator spins' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Other' });
    const r = await asAdmin('GET', '/issues?text=frobnicator');
    expect(r.body.issues.map((i: any) => i.key)).toEqual(['YT-1']);
    expect(r.body.issues[0].match.field).toBe('acceptance_criteria');
    await asAdmin('PATCH', '/issues/YT-2', { acceptance_criteria: 'frobnicator too' });
    expect((await asAdmin('GET', '/issues?text=frobnicator')).body.total).toBe(2);
  });

  it('the migration indexes acceptance criteria already in the database', async () => {
    const { asAdmin, db } = await setup();
    expect((await asAdmin('POST', '/issues', { project: 'YT', summary: 'Sloth', acceptance_criteria: 'quokka checklist' })).status).toBe(201);
    // Back to before 0.10.1 (the 0.8.0 index, without acceptance criteria), then migrate again.
    db.exec(UNDO_0101 + 'PRAGMA user_version = 16;');
    // (Checked in SQL: the API of this release needs the later migrations' columns.)
    expect(db.prepare("SELECT rowid FROM issue_fts WHERE issue_fts MATCH 'quokka'").all()).toEqual([]);
    migrate(db);
    expect(db.prepare("SELECT rowid FROM issue_fts WHERE issue_fts MATCH 'quokka'").all()).toEqual([{ rowid: 1 }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'relationships_target'").all()).toHaveLength(1);
    expect((await asAdmin('GET', '/issues?text=quokka')).body.total).toBe(1);
  });
});

describe('live chat events', () => {
  it('are announced only after the write commits', async () => {
    const { svc, admin, db } = await chatCast();
    const actor = svc.authenticate(admin);
    const inTx: boolean[] = [];
    const off = svc.chat.hub.subscribe((e: ChatEvent) => inTx.push((db as any).isTransaction));
    const m = svc.chat.postMessage(actor, 'yt', { body: 'hello @viewer1 about YT-1', attachment_ids: [] } as any);
    svc.chat.editMessage(actor, (m as any).id, { body: 'hello @rep' } as any);
    svc.reportIssue(actor, ReportIssue.parse({ project: 'YT', summary: 'Thread me' }));
    svc.chat.issueThread(actor, 'YT-1', true);
    svc.transitionIssue(actor, 'YT-1', Transition.parse({ status: 'confirmed' }));
    off();
    expect(inTx.length).toBeGreaterThan(5);
    expect(inTx.every((x) => x === false)).toBe(true);
  });

  it('echo the poster’s Idempotency-Key to their own streams only, as client_key', async () => {
    const { svc, admin } = await chatCast();
    const josh = svc.authenticate(admin);
    const events: ChatEvent[] = [];
    const off = svc.chat.hub.subscribe((e: ChatEvent) => events.push(e));
    const { idemKey } = await import('../src/service.js');
    const body = { body: 'same words', attachment_ids: [] } as any;
    const m = svc.chat.postMessage(josh, 'general', body, idemKey('tab-1-key', 'POST', '/api/v1/chat/channels/:channel/messages', { channel: 'general' }, body));
    off();
    const e = events.find((x) => x.type === 'message')!;
    expect(e).toMatchObject({ messageId: (m as any).id, clientKey: 'tab-1-key' });
    expect((svc.chat.streamEvent(josh, e) as any).data.message.client_key).toBe('tab-1-key');
    const otherActor = { ...josh, id: 2, username: 'rep', isAdmin: false }; // rep, from chatCast
    expect((svc.chat.streamEvent(otherActor, e) as any).data.message.client_key).toBeUndefined();
  });

  it('afterCommit work is dropped when the transaction rolls back', async () => {
    const { tx, afterCommit } = await import('../src/db.js');
    const db = openDb(':memory:');
    const ran: string[] = [];
    expect(() =>
      tx(db, () => {
        afterCommit(() => ran.push('rolled back'));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    tx(db, () => tx(db, () => afterCommit(() => ran.push('committed'))));
    afterCommit(() => ran.push('no transaction'));
    expect(ran).toEqual(['committed', 'no transaction']);
  });
});

describe('next_issue and archived projects', () => {
  it('never hands out an issue in an archived project', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'BB', name: 'Bravo' });
    const agent = await member('agent1', 'developer', 'agent', 'BB');
    await asAdmin('POST', '/issues', { project: 'BB', summary: 'Old work', acceptance_criteria: 'x' });
    expect((await asAdmin('PATCH', '/projects/BB', { archived: true })).status).toBe(200);
    for (const c of [agent, asAdmin]) {
      expect((await c('POST', '/issues/next', {})).body.issue).toBeNull();
      expect((await c('POST', '/issues/next', { project: 'BB' })).body.issue ?? null).toBeNull();
      expect((await c('POST', '/issues/next', { job: 'review' })).body.issue).toBeNull();
    }
    expect((await asAdmin('GET', '/issues/BB-1')).body.claim).toBeNull();
  });
});

describe('board moves follow the project role', () => {
  it('search results (what the board shows) offer transitions only to developers and above, whatever the token scope', async () => {
    const { asAdmin, member } = await setup();
    const viewer = await member('viewer1', 'viewer', 'human');
    const updater = await member('upd1', 'updater', 'human');
    const dev = await member('dev1', 'developer', 'human');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Board card' });
    for (const c of [viewer, updater]) expect((await c('GET', '/issues')).body.issues[0].allowed_transitions).toEqual([]);
    expect((await dev('GET', '/issues')).body.issues[0].allowed_transitions.length).toBeGreaterThan(0);
    expect((await updater('POST', '/issues/YT-1/transition', { status: 'confirmed' })).status).toBe(403);
  });
});
