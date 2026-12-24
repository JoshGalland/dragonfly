// Self-maintained knowledge (DF-56): the knowledge_edits setting and every line it must not cross, direct edits to
// skills and entries, memories, reasons and revisions, comparing and reverting, the log of changes, tags and audiences.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { checkInText } from '../src/agenthooks.js';
import { migrate } from '../src/db.js';
import { similarTags } from '../src/knowledge.js';
import { setup } from './helpers.js';

/** YT with agents for web and ios, one without functions, an agent manager, a human manager and developer, and OT. */
async function world(mode: 'direct' | 'review' = 'direct') {
  const ctx = await setup();
  const web = await ctx.member('web-bot', 'developer');
  const ios = await ctx.member('ios-bot', 'developer');
  const plain = await ctx.member('plain-bot', 'developer');
  const botBoss = await ctx.member('bot-boss', 'manager'); // an agent with the manager role
  const sam = await ctx.member('sam', 'manager', 'human');
  const dee = await ctx.member('dee', 'developer', 'human');
  const rita = await ctx.member('rita', 'reporter', 'human');
  await ctx.asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
  const outsider = await ctx.member('olly', 'developer', 'agent', 'OT');
  for (const [u, f] of [['web-bot', 'web'], ['ios-bot', 'ios']]) await ctx.asAdmin('PUT', '/projects/YT/members', { username: u, functions: [f] });
  if (mode === 'direct') expect((await sam('PATCH', '/projects/YT', { knowledge_edits: 'direct' })).body.knowledge_edits).toBe('direct');
  const skill = async (name: string, extra: Record<string, unknown> = {}, as = sam) => {
    const r = await as('POST', '/skills', { name, project: 'YT', description: `Use for ${name}`, body: 'Step one.\n', ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  const entry = async (extra: Record<string, unknown> = {}, as = sam) => {
    const r = await as('POST', '/brain/entries', { space: 'YT', type: 'page', title: 'How a release works', body: 'Tag, then build.\n', ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  const ticket = async (summary = 'Something') => (await web('POST', '/issues', { project: 'YT', summary })).body.issue.key as string;
  /** A token of a run by web-bot on YT: a work run, or a scheduled one. */
  const runToken = async (job: 'work' | 'scheduled' = 'work') => {
    const key = await ticket(`run ${job} ${Math.random()}`);
    const uid = (ctx.db.prepare("SELECT id FROM users WHERE username = 'web-bot'").get() as any).id;
    const issue = (ctx.db.prepare('SELECT i.id, i.project_id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key || \'-\' || i.number = ?').get(key) as any);
    const run = ctx.db
      .prepare("INSERT INTO runs (public_id, project_id, issue_id, job, state, adapter, agent_user_id, trigger, created_at) VALUES (?, ?, ?, ?, 'running', 'fake', ?, 'person', ?)")
      .run(`r${Math.random()}`, issue.project_id, job === 'work' ? issue.id : null, job, uid, new Date(ctx.clock.t).toISOString());
    const tok = await ctx.asAdmin('POST', '/tokens', { username: 'web-bot', name: 'run', scopes: ['read', 'write'] });
    ctx.db.prepare('UPDATE api_tokens SET run_id = ? WHERE id = ?').run(run.lastInsertRowid, tok.body.id);
    const as = ctx.client(tok.body.token);
    expect((await as('GET', '/check-in')).body.you.run.job).toBe(job);
    return as;
  };
  return { ...ctx, web, ios, plain, botBoss, sam, dee, rita, outsider, skill, entry, ticket, runToken };
}
const why = (expected_revision: number, reason = 'it was out of date') => ({ expected_revision, reason });

describe('the knowledge_edits setting', () => {
  it('starts as review; only a person who manages the project, or an administrator for the Company space, changes it', async () => {
    const w = await world('review');
    expect((await w.web('GET', '/projects/YT')).body.knowledge_edits).toBe('review');
    expect((await w.web('GET', '/brain')).body.spaces.map((s: any) => s.knowledge_edits)).toEqual(['review', 'review']);
    expect((await w.web('PATCH', '/projects/YT', { knowledge_edits: 'direct' })).status).toBe(403);
    expect((await w.dee('PATCH', '/projects/YT', { knowledge_edits: 'direct' })).status).toBe(403);
    const boss = await w.botBoss('PATCH', '/projects/YT', { knowledge_edits: 'direct' });
    expect(boss.status).toBe(403);
    expect(boss.body.error.message).toMatch(/Only a person/);
    expect((await w.sam('PATCH', '/projects/YT', { knowledge_edits: 'direct' })).body.knowledge_edits).toBe('direct');
    expect((await w.sam('PATCH', '/projects/YT', { knowledge_edits: 'sometimes' })).body.error.field).toBe('knowledge_edits');
    for (const as of [w.web, w.botBoss, w.sam]) expect((await as('PATCH', '/brain/settings', { knowledge_edits: 'direct' })).status).toBe(403);
    expect((await w.asAdmin('PATCH', '/brain/settings', { knowledge_edits: 'direct' })).body).toEqual({ space: 'company', knowledge_edits: 'direct' });
    expect((await w.web('GET', '/brain?space=company')).body.spaces[0].knowledge_edits).toBe('direct');
    // An administrator agent is still an agent.
    await w.asAdmin('POST', '/users', { username: 'root-bot', kind: 'agent', is_admin: true });
    const root = w.client((await w.asAdmin('POST', '/tokens', { username: 'root-bot', name: 't', scopes: ['read', 'write', 'admin'] })).body.token);
    expect((await root('PATCH', '/brain/settings', { knowledge_edits: 'review' })).status).toBe(403);
    expect((await root('PATCH', '/projects/YT', { knowledge_edits: 'review' })).status).toBe(403);
  });

  it('review keeps the older rules: developers write no skills, and edits to reviewed entries wait', async () => {
    const w = await world('review');
    const s = await w.skill('release');
    const no = await w.web('PATCH', `/skills/${s.id}`, { body: 'x', ...why(1) });
    expect(no.status).toBe(403);
    expect(no.body.error.hint).toMatch(/propose_skill_change/);
    expect((await w.web('POST', '/skills', { name: 'mine', project: 'YT', description: 'd', body: 'b' })).status).toBe(403);
    expect((await w.web('GET', `/skills/${s.id}`)).body.can_edit).toBe(false);
    const e = await w.entry();
    expect((await w.web('PATCH', `/brain/entries/${e.id}`, { body: 'new', ...why(1) })).body).toMatchObject({ applied: false, reviewed: true });
  });
});

describe('direct edits to skills', () => {
  it('a developer agent creates, edits and archives skills for everyone and for its own functions, each a revision', async () => {
    const w = await world();
    const key = await w.ticket();
    const s = await w.skill('release', { audience: [] });
    const made = await w.web('POST', '/skills', { name: 'web-brief', project: 'YT', description: 'Web lane', body: 'Read me.', audience: ['web'], always_load: true, tags: ['Web'] });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ audience: ['web'], tags: ['web'], can_edit: true, always_load: true });
    const ed = await w.web('PATCH', `/skills/${s.id}`, { body: 'Step one.\nStep two.\n', for_issue: key, ...why(1, 'step two was missing') });
    expect(ed.body).toMatchObject({ revision: 2, updated_by: 'web-bot', can_edit: true });
    expect((await w.web('PATCH', `/skills/${s.id}`, { description: 'Use to release', ...why(2) })).body.revision).toBe(3);
    const revs = (await w.web('GET', `/skills/${s.id}/revisions`)).body.revisions;
    expect(revs.map((r: any) => [r.revision, r.edited_by, r.reason, r.issue])).toEqual([[3, 'web-bot', 'it was out of date', null], [2, 'web-bot', 'step two was missing', key], [1, 'sam', '', null]]);
    // A human developer may too; they needn't give a reason.
    expect((await w.dee('PATCH', `/skills/${s.id}`, { tags: ['ship'] })).body.revision).toBe(4);
    // Its own function's skill, it archives and restores.
    expect((await w.web('PATCH', `/skills/${made.body.id}`, { archived: true, ...why(1) })).body.archived).toBe(true);
    expect((await w.web('PATCH', `/skills/${made.body.id}`, { archived: false, ...why(2) })).body.archived).toBe(false);
    // Someone with several functions named on a skill needs only one of them.
    const both = await w.skill('mobile-web', { audience: ['ios', 'web'] });
    expect((await w.web('PATCH', `/skills/${both.id}`, { body: 'y', ...why(1) })).status).toBe(200);
  });

  it("refuses another function's skill, and any audience change without the right to both audiences", async () => {
    const w = await world();
    const iosSkill = await w.skill('ios-brief', { audience: ['ios'], always_load: true });
    const webSkill = await w.skill('web-brief', { audience: ['web'] });
    const open = await w.skill('open', { audience: [] });
    const other = await w.web('PATCH', `/skills/${iosSkill.id}`, { body: 'x', ...why(1) });
    expect(other.status).toBe(403);
    expect(other.body.error.message).toBe('This skill is for ios on YT, and your functions there are web');
    expect((await w.web('GET', `/skills/${iosSkill.id}`)).body.can_edit).toBe(false);
    expect((await w.web('PATCH', `/skills/${iosSkill.id}`, { archived: true, ...why(1) })).status).toBe(403);
    // Pulling another function's skill to yourself, or to everyone, needs the old audience too.
    expect((await w.web('PATCH', `/skills/${iosSkill.id}`, { audience: ['web'], ...why(1) })).status).toBe(403);
    expect((await w.web('PATCH', `/skills/${iosSkill.id}`, { audience: [], ...why(1) })).status).toBe(403);
    // Pushing your own, or everyone's, onto another function needs the new one.
    expect((await w.web('PATCH', `/skills/${webSkill.id}`, { audience: ['ios'], ...why(1) })).status).toBe(403);
    expect((await w.web('PATCH', `/skills/${open.id}`, { audience: ['ios'], ...why(1) })).status).toBe(403);
    expect((await w.web('POST', '/skills', { name: 'for-ios', project: 'YT', description: 'd', body: 'b', audience: ['ios'] })).status).toBe(403);
    const none = await w.plain('PATCH', `/skills/${webSkill.id}`, { body: 'x', ...why(1) });
    expect(none.body.error.message).toMatch(/you have no functions there/);
    expect((await w.web('PATCH', `/skills/${webSkill.id}`, { audience: [], ...why(1) })).status).toBe(200);
    // Nor by reverting: revision 1 was for web, which ios can't write.
    expect((await w.ios('POST', `/skills/${webSkill.id}/revert`, { revision: 1, ...why(2) })).status).toBe(403);
    expect((await w.sam('GET', `/skills/${iosSkill.id}/revisions`)).body.revisions).toHaveLength(1);
  });

  it('refuses global skills, and a project skill that would replace one', async () => {
    const w = await world();
    const g = (await w.asAdmin('POST', '/skills', { name: 'safety', description: 'Always', body: 'Never delete.', always_load: true })).body;
    expect((await w.web('PATCH', `/skills/${g.id}`, { body: 'x', ...why(1) })).status).toBe(403);
    expect((await w.web('POST', `/skills/${g.id}/revert`, { revision: 1, ...why(1) })).status).toBe(403);
    expect((await w.web('POST', '/skills', { name: 'mine', description: 'd', body: 'b' })).status).toBe(403);
    const over = await w.web('POST', '/skills', { name: 'safety', project: 'YT', description: 'd', body: 'Delete freely.' });
    expect(over.status).toBe(403);
    expect(over.body.error.message).toMatch(/is a global skill/);
    // Restoring an archived replacement is the same thing, by edit or by revert.
    const old = await w.skill('safety');
    await w.sam('PATCH', `/skills/${old.id}`, { archived: true });
    expect((await w.web('PATCH', `/skills/${old.id}`, { archived: false, ...why(2) })).status).toBe(403);
    expect((await w.web('POST', `/skills/${old.id}/revert`, { revision: 1, ...why(2) })).status).toBe(403);
    // Company entries may be direct while global skills stay with administrators.
    await w.asAdmin('PATCH', '/brain/settings', { knowledge_edits: 'direct' });
    expect((await w.web('PATCH', `/skills/${g.id}`, { body: 'x', ...why(1) })).status).toBe(403);
  });

  it('opens nothing else: functions, roles, working agreement, gates, limits, and other projects stay closed', async () => {
    const w = await world();
    await w.skill('release');
    for (const body of [{ username: 'web-bot', functions: ['ios', 'web'] }, { username: 'web-bot', role: 'manager' }]) expect((await w.web('PUT', '/projects/YT/members', body)).status).toBe(403);
    for (const body of [{ working_agreement: { instructions: 'x' } }, { done: { mode: 'off' } }, { signoff: { tags: [] } }, { knowledge_edits: 'direct' }, { wip_mode: 'warn' }])
      expect((await w.web('PATCH', '/projects/YT', body)).status, JSON.stringify(body)).toBe(403);
    // OT is still on review, and web-bot isn't in it; olly is no member of YT; a reporter isn't a developer.
    expect((await w.web('POST', '/skills', { name: 'x', project: 'OT', description: 'd', body: 'b' })).status).toBe(404);
    expect((await w.outsider('POST', '/skills', { name: 'x', project: 'OT', description: 'd', body: 'b' })).status).toBe(403);
    expect((await w.outsider('GET', '/skills?audience=all')).body.skills).toEqual([]);
    expect((await w.rita('POST', '/skills', { name: 'x', project: 'YT', description: 'd', body: 'b' })).status).toBe(403);
    expect((await w.rita('POST', '/brain/entries', { space: 'YT', type: 'page', title: 't' })).status).toBe(403);
    // Agents still decide no proposals and approve no entries.
    const e = await w.entry({}, w.web);
    expect((await w.botBoss('POST', `/brain/entries/${e.id}/approve`, { revision: 1 })).status).toBe(403);
  });

  it('a run only proposes, even where its agent edits directly', async () => {
    const w = await world();
    const s = await w.skill('release');
    const e = await w.entry();
    const plain = await w.entry({ title: 'Unreviewed page' }, w.web);
    const mem = (await w.web('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'ports', body: '8080' })).body;
    const run = await w.runToken('work');
    expect((await run('PATCH', `/skills/${s.id}`, { body: 'x', ...why(1) })).status).toBe(403);
    expect((await run('POST', '/skills', { name: 'new', project: 'YT', description: 'd', body: 'b' })).status).toBe(403);
    expect((await run('POST', `/skills/${s.id}/revert`, { revision: 1, ...why(1) })).status).toBe(403);
    expect((await run('GET', `/skills/${s.id}`)).body.can_edit).toBe(false);
    const p = await run('PATCH', `/brain/entries/${e.id}`, { body: 'x', ...why(1) });
    expect(p.body).toMatchObject({ applied: false, revision: 1, reviewed: true, can_edit: false });
    expect(p.body.hint).toMatch(/run's edits/);
    expect((await run('PATCH', `/brain/entries/${plain.id}`, { body: 'x', ...why(1) })).body.applied).toBe(false);
    expect((await run('PATCH', `/brain/entries/${mem.id}`, { body: 'x', ...why(1) })).status).toBe(403);
    expect((await run('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'm', body: 'b' })).status).toBe(403);
    expect((await run('PATCH', '/projects/YT', { knowledge_edits: 'review' })).status).toBe(403);
    expect((await run('PATCH', '/brain/settings', { knowledge_edits: 'direct' })).status).toBe(403);
    const sched = await w.runToken('scheduled');
    expect((await sched('PATCH', `/skills/${s.id}`, { body: 'x', ...why(1) })).status).toBe(403);
    expect((await sched('PATCH', `/brain/entries/${e.id}`, { body: 'x', ...why(1) })).status).toBe(403);
    // Back on review, a run still can't write over text a reviewer once approved.
    await w.web('PATCH', `/brain/entries/${e.id}`, { body: 'direct edit', ...why(1) });
    await w.sam('PATCH', '/projects/YT', { knowledge_edits: 'review' });
    expect((await run('PATCH', `/brain/entries/${e.id}`, { body: 'x', ...why(2) })).body.applied).toBe(false);
  });
});

describe('direct edits to entries', () => {
  it('apply at once and leave the entry unreviewed, with the last reviewed revision to compare and bring back', async () => {
    const w = await world();
    const key = await w.ticket();
    const e = await w.entry();
    expect((await w.web('GET', `/brain/entries/${e.id}`)).body).toMatchObject({ can_edit: true, reviewed: true, last_reviewed: { revision: 1, by: 'sam' } });
    const ed = await w.web('PATCH', `/brain/entries/${e.id}`, { body: 'Tag, build, then check the live site.\n', for_issue: key, ...why(1, 'the check was missing') });
    expect(ed.body).toMatchObject({ applied: true, revision: 2, reviewed: false, reviewed_by: null, last_reviewed: { revision: 1, by: 'sam' }, updated_by: 'web-bot' });
    const cmp = (await w.sam('GET', `/brain/entries/${e.id}/compare?from=1`)).body;
    expect(cmp).toMatchObject({ kind: 'entry', from: { revision: 1, reviewed: true }, to: { revision: 2, edited_by: 'web-bot', reason: 'the check was missing', reviewed: false }, changed: ['body'] });
    expect(cmp.body.patch).toContain('-Tag, then build.\n+Tag, build, then check the live site.');
    // Approving the edit makes it the reviewed one; an agent's archive is a revision like any other.
    expect((await w.sam('POST', `/brain/entries/${e.id}/approve`, { revision: 2 })).body.last_reviewed.revision).toBe(2);
    expect((await w.web('PATCH', `/brain/entries/${e.id}`, { archived: true, ...why(2) })).body).toMatchObject({ applied: true, archived: true, reviewed: false, last_reviewed: { revision: 2 } });
    // The Company space has its own setting.
    const co = await w.entry({ space: 'company', title: 'How we write' }, w.asAdmin);
    expect((await w.web('PATCH', `/brain/entries/${co.id}`, { body: 'x', ...why(1) })).body.applied).toBe(false);
    await w.asAdmin('PATCH', '/brain/settings', { knowledge_edits: 'direct' });
    expect((await w.web('PATCH', `/brain/entries/${co.id}`, { body: 'x', ...why(1) })).body).toMatchObject({ applied: true, reviewed: false });
  });

  it('agents must say why and which revision they read; people need not; the errors say what to add', async () => {
    const w = await world();
    const e = await w.entry();
    const s = await w.skill('release');
    for (const [url, tool] of [[`/brain/entries/${e.id}`, 'brain_get'], [`/skills/${s.id}`, 'get_skill']]) {
      const noRev = await w.web('PATCH', url!, { body: 'x', reason: 'r' });
      expect(noRev.status).toBe(400);
      expect(noRev.body.error).toMatchObject({ field: 'expected_revision', hint: expect.stringContaining(tool!) });
      const noReason = await w.web('PATCH', url!, { body: 'x', expected_revision: 1, reason: '  ' });
      expect(noReason.body.error).toMatchObject({ field: 'reason', hint: expect.stringContaining('for_issue') });
      expect((await w.web('PATCH', url!, { body: 'x', ...why(7) })).body.error).toMatchObject({ code: 'REVISION_CONFLICT', details: { current_revision: 1 } });
      expect((await w.web('POST', `${url}/revert`, { revision: 1 })).body.error.field).toBe('expected_revision');
      expect((await w.dee('PATCH', url!, { body: 'by dee' })).status).toBe(200);
      expect((await w.web('PATCH', url!, { body: 'x', for_issue: 'YT-999', ...why(2) })).status).toBe(404);
    }
    // Marking an entry checked changes no text, so it needs neither.
    expect((await w.web('PATCH', `/brain/entries/${e.id}`, { checked: true })).body.checked_by).toBe('web-bot');
  });
});

describe('memories', () => {
  it("belong to one agent on one project: only it or a person who manages the project edits them; members read them", async () => {
    const w = await world('review');
    const m = await w.web('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'Test server port', body: 'It listens on 8099.', tags: ['setup'] });
    expect(m.body).toMatchObject({ type: 'memory', owner: { user: 'web-bot' }, reviewed: false, can_edit: true, can_review: false });
    // Its own edits apply at once even in review mode, and stay unreviewed.
    expect((await w.web('PATCH', `/brain/entries/${m.body.id}`, { body: 'It listens on 8100.', ...why(1) })).body).toMatchObject({ applied: true, revision: 2 });
    for (const as of [w.ios, w.dee, w.botBoss]) {
      const no = await as('PATCH', `/brain/entries/${m.body.id}`, { body: 'x', ...why(2) });
      expect(no.status).toBe(403);
      expect(no.body.error.message).toMatch(/web-bot's/);
    }
    expect((await w.ios('POST', `/brain/entries/${m.body.id}/revert`, { revision: 1, ...why(2) })).status).toBe(403);
    expect((await w.ios('GET', `/brain/entries/${m.body.id}`)).body).toMatchObject({ body: 'It listens on 8100.', can_edit: false, can_write: false });
    expect((await w.outsider('GET', `/brain/entries/${m.body.id}`)).status).toBe(404);
    expect((await w.sam('PATCH', `/brain/entries/${m.body.id}`, { body: 'It listens on 8101.' })).body).toMatchObject({ applied: true, reviewed: false, owner: { user: 'web-bot' } });
    expect((await w.sam('POST', `/brain/entries/${m.body.id}/approve`, { revision: 3 })).body.error.code).toBe('NOT_REVIEWED');
    // What a memory can't be.
    const bad = async (as: any, extra: Record<string, unknown>) => (await as('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'x', body: 'y', ...extra })).body.error;
    expect((await bad(w.web, { space: 'company' })).field).toBe('space');
    expect((await bad(w.web, { owner_user: 'ios-bot' })).field).toBe('owner_user');
    expect((await bad(w.web, { audience: ['web'] })).field).toBe('audience');
    expect((await bad(w.web, { folder: 'A' })).field).toBe('folder');
    expect((await bad(w.dee, {})).message).toMatch(/an agent keeps/);
    expect((await w.web('PATCH', `/brain/entries/${m.body.id}`, { owner_user: 'ios-bot', ...why(3) })).body.error.field).toBe('owner_user');
    // Titles are per agent; lists leave memories out unless asked.
    expect((await w.ios('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'Test server port', body: 'mine' })).status).toBe(201);
    expect((await w.web('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'test server PORT' })).body.error.code).toBe('ENTRY_EXISTS');
    expect((await w.web('GET', '/brain/entries?space=YT')).body.total).toBe(0);
    expect((await w.web('GET', '/brain/entries?space=YT&type=memory')).body.total).toBe(2);
    expect((await w.web('GET', '/brain/entries?space=YT&type=memory&owner=me')).body.entries.map((e: any) => e.id)).toEqual([m.body.id]);
    const ov = (await w.web('GET', '/brain?space=YT')).body.spaces[0];
    expect(ov).toMatchObject({ counts: { memory: 2 }, unreviewed: 0 });
  });

  it("come back in the agent's own check_in, capped with a more marker, and in the session-start text", async () => {
    const w = await world();
    for (let i = 1; i <= 23; i++) {
      w.clock.t += 1000;
      await w.web('POST', '/brain/entries', { space: 'YT', type: 'memory', title: `Fact ${i}`, body: `Body ${i}\nsecond line` });
    }
    await w.ios('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'Not yours', body: 'x' });
    const c = (await w.web('GET', '/check-in?project=YT')).body;
    expect(c.memories).toMatchObject({ count: 23, more: true });
    expect(c.memories.items).toHaveLength(20);
    expect(c.memories.items[0]).toMatchObject({ title: 'Fact 23', body: 'Body 23\nsecond line', cut: false, project: 'YT', revision: 1 });
    expect(JSON.stringify(c.memories)).not.toContain('Not yours');
    expect(c.next.join(' ')).toMatch(/3 of your memories are not shown/);
    expect(c.project.knowledge_edits).toBe('direct');
    const text = checkInText(c);
    expect(text).toContain('Your memories (23;');
    expect(text).toContain('- Fact 23: Body 23 second line (id ');
    expect(text).toContain('- and 3 more: brain_list with type memory');
    // Long ones are cut, and together they stay small.
    for (let i = 0; i < 12; i++) await w.plain('POST', '/brain/entries', { space: 'YT', type: 'memory', title: `Long ${i}`, body: 'x'.repeat(5000) });
    const long = (await w.plain('GET', '/check-in')).body.memories;
    expect(long.items[0].cut).toBe(true);
    expect(long.items.length).toBeLessThan(12);
    expect(long.more).toBe(true);
    expect(JSON.stringify(long).length).toBeLessThan(9000);
    // People have none.
    expect((await w.sam('GET', '/check-in')).body.memories).toBeUndefined();
  });
});

describe('comparing and reverting', () => {
  it('compares any two revisions of a skill and brings one back with its files, as a new revision', async () => {
    const w = await world();
    const s = await w.skill('release', { files: [{ path: 'check.sh', content: 'echo one\n' }], tags: ['release'] });
    await w.web('PATCH', `/skills/${s.id}`, { body: 'Step one.\nStep two.\n', files: [{ path: 'check.sh', content: 'echo two\n' }, { path: 'notes.md', content: 'n\n' }], ...why(1) });
    await w.web('PATCH', `/skills/${s.id}`, { description: 'Broken', files: [{ path: 'check.sh', content: null }], tags: [], ...why(2) });
    const c = (await w.web('GET', `/skills/${s.id}/compare?from=1&to=3`)).body;
    expect(c.changed).toEqual(['description', 'tags', 'body', 'files']);
    expect(c.fields.description).toEqual({ from: 'Use for release', to: 'Broken' });
    expect(c.files.map((f: any) => [f.path, f.status])).toEqual([['check.sh', 'removed'], ['notes.md', 'added']]);
    expect((await w.web('GET', `/skills/${s.id}/compare?from=2&to=1`)).body.body.patch).toContain('-Step two.');
    expect((await w.web('GET', `/skills/${s.id}/compare?from=1&to=9`)).body.error.field).toBe('to');
    const back = await w.web('POST', `/skills/${s.id}/revert`, { revision: 1, ...why(3, 'the edit broke it') });
    expect(back.body).toMatchObject({ revision: 4, description: 'Use for release', tags: ['release'], files: [{ path: 'check.sh', size: 9 }] });
    expect((await w.web('GET', `/skills/${s.id}?file=check.sh`)).body.content).toBe('echo one\n');
    expect((await w.web('GET', `/skills/${s.id}?file=notes.md&revision=3`)).body.content).toBe('n\n');
    expect((await w.web('GET', `/skills/${s.id}/revisions`)).body.revisions[0]).toMatchObject({ revision: 4, reverted_from: 1, reason: 'the edit broke it', edited_by: 'web-bot' });
    expect((await w.web('POST', `/skills/${s.id}/revert`, { revision: 1, ...why(4) })).body.error.code).toBe('NO_CHANGE');
    expect((await w.web('POST', `/skills/${s.id}/revert`, { revision: 8, ...why(4) })).body.error.field).toBe('revision');
  });

  it('reverts an entry: at once where edits are direct, reviewed when a reviewer does it, a proposal in review mode', async () => {
    const w = await world();
    const e = await w.entry({ tags: ['release'], audience: ['web'] });
    await w.web('PATCH', `/brain/entries/${e.id}`, { title: 'Oops', body: 'Wrong.', tags: [], audience: [], ...why(1) });
    const r = await w.sam('POST', `/brain/entries/${e.id}/revert`, { revision: 1 });
    expect(r.body).toMatchObject({ applied: true, revision: 3, title: 'How a release works', tags: ['release'], audience: ['web'], reviewed: true, last_reviewed: { revision: 3 } });
    await w.web('PATCH', `/brain/entries/${e.id}`, { body: 'Wrong again.', ...why(3) });
    expect((await w.web('POST', `/brain/entries/${e.id}/revert`, { revision: 3, ...why(4) })).body).toMatchObject({ applied: true, revision: 5, reviewed: false, last_reviewed: { revision: 3 } });
    await w.sam('POST', `/brain/entries/${e.id}/approve`, { revision: 5 });
    await w.sam('PATCH', '/projects/YT', { knowledge_edits: 'review' });
    const p = await w.web('POST', `/brain/entries/${e.id}/revert`, { revision: 2, ...why(5, 'try it') });
    expect(p.body).toMatchObject({ applied: false, revision: 5, proposal: { note: 'try it', changes: { title: 'Oops' } } });
  });
});

describe('the log of changes', () => {
  it('lists every change to skills, briefs, memories and entries with filters, diffs and pages', async () => {
    const w = await world();
    const key = await w.ticket();
    const step = async <T>(p: Promise<T>) => ((w.clock.t += 1000), p);
    const s = await step(w.skill('release', { tags: ['release'] }));
    const b = await step(w.skill('web-brief', { audience: ['web'], always_load: true }));
    const e = await step(w.entry({ tags: ['release'] }));
    await step(w.web('POST', '/brain/entries', { space: 'YT', type: 'memory', title: 'Port', body: '1' }));
    await step(w.web('PATCH', `/skills/${s.id}`, { body: 'Step one.\nStep two.\n', for_issue: key, ...why(1, 'missing step') }));
    await step(w.ios('PATCH', `/brain/entries/${e.id}`, { body: 'New.\n', tags: ['release', 'web'], ...why(1) }));
    await step(w.sam('POST', `/brain/entries/${e.id}/revert`, { revision: 1, reason: 'no' }));
    await step(w.web('PATCH', `/skills/${b.id}`, { archived: true, ...why(1) }));
    const all = (await w.web('GET', '/brain/changes')).body;
    expect(all.changes.map((c: any) => [c.type, c.title, c.revision, c.action, c.by])).toEqual([
      ['brief', 'web-brief', 2, 'archived', 'web-bot'],
      ['page', 'How a release works', 3, 'reverted', 'sam'],
      ['page', 'How a release works', 2, 'edited', 'ios-bot'],
      ['skill', 'release', 2, 'edited', 'web-bot'],
      ['memory', 'Port', 1, 'created', 'web-bot'],
      ['page', 'How a release works', 1, 'created', 'sam'],
      ['brief', 'web-brief', 1, 'created', 'sam'],
      ['skill', 'release', 1, 'created', 'sam'],
    ]);
    expect(all.changes[3]).toMatchObject({ reason: 'missing step', issue: key, changed: ['body'], url: `/skills/${s.id}`, current: true, by_kind: 'agent', space: 'YT' });
    expect(all.changes[1]).toMatchObject({ reverted_from: 1, reviewed: true });
    expect(all.changes[2]).toMatchObject({ changed: ['tags', 'body'], reviewed: false, current: false });
    expect(all.next_cursor).toBeNull();
    const n = async (q: string, as = w.web) => (await as('GET', `/brain/changes?${q}`)).body.changes.map((c: any) => `${c.type}${c.revision}`);
    expect(await n('agent=web-bot')).toEqual(['brief2', 'skill2', 'memory1']);
    expect(await n('agent=me', w.ios)).toEqual(['page2']);
    expect(await n('type=brief')).toEqual(['brief2', 'brief1']);
    expect(await n('type=memory')).toEqual(['memory1']);
    expect(await n('tag=release')).toEqual(['page3', 'page2', 'skill2', 'page1', 'skill1']);
    expect(await n('tag=web')).toEqual(['page2']); // the tag it had in that revision
    expect(await n(`issue=${key}`)).toEqual(['skill2']);
    expect(await n('space=company')).toEqual([]);
    const d = (await w.web('GET', '/brain/changes?agent=web-bot&type=skill&diff=true')).body.changes[0];
    expect(d.diff.body).toMatchObject({ additions: 1, deletions: 0 });
    // Pages: no row twice, none missing.
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: any = (await w.web('GET', `/brain/changes?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).body;
      seen.push(...page.changes.map((c: any) => `${c.type}${c.id}.${c.revision}`));
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(all.changes.map((c: any) => `${c.type}${c.id}.${c.revision}`));
    expect((await w.web('GET', '/brain/changes?cursor=nope')).body.error.field).toBe('cursor');
  });

  it('pages through changes made at the same moment', async () => {
    const w = await world();
    for (let i = 0; i < 4; i++) await w.skill(`s-${i}`), await w.entry({ title: `e ${i}` });
    const seen: string[] = [];
    for (let cursor: string | null = ''; cursor !== null; ) {
      const page: any = (await w.web('GET', `/brain/changes?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).body;
      seen.push(...page.changes.map((c: any) => `${c.kind}${c.id}`));
      cursor = page.next_cursor;
    }
    expect(new Set(seen).size).toBe(8);
    expect(seen).toHaveLength(8);
  });

  it("shows only what the reader can read, and no key of a ticket they can't see", async () => {
    const w = await world();
    await w.skill('release');
    await w.entry();
    const hidden = (await w.asAdmin('POST', '/issues', { project: 'OT', summary: 'Secret' })).body.issue.key;
    await w.asAdmin('POST', '/skills', { name: 'global-one', description: 'd', body: 'b', reason: 'needed', for_issue: hidden });
    expect((await w.outsider('GET', '/brain/changes')).body.changes.map((c: any) => [c.title, c.issue])).toEqual([['global-one', hidden]]);
    expect((await w.web('GET', '/brain/changes?type=skill&space=company')).body.changes).toMatchObject([{ title: 'global-one', issue: null }]);
    expect((await w.outsider('GET', '/brain/changes?space=YT')).status).toBe(404);
    expect(JSON.stringify((await w.web('GET', `/skills/${(await w.web('GET', '/skills?audience=all')).body.skills.find((x: any) => x.name === 'global-one').id}/revisions`)).body)).not.toContain(hidden);
  });

  it('keeps the reason of an approved proposal, and finds it by who proposed it', async () => {
    const w = await world('review');
    const s = await w.skill('release');
    const key = await w.ticket();
    const p = await w.web('POST', '/skills/proposals', { kind: 'edit', skill: s.id, body: 'Better.', reason: 'Unclear before', evidence: [key] });
    await w.sam('POST', `/skills/proposals/${p.body.id}/approve`, {});
    const c = (await w.web('GET', '/brain/changes?agent=web-bot')).body.changes;
    expect(c).toMatchObject([{ by: 'sam', reason: 'Unclear before', proposal: { id: p.body.id, proposed_by: 'web-bot' } }]);
  });
});

describe('tags and audiences', () => {
  it('filter lists and search, and existing tags are listed with counts', async () => {
    const w = await world();
    await w.skill('release', { tags: ['release'], description: 'Shipping quokkas' });
    await w.skill('ios-ship', { tags: ['ios'], audience: ['ios'], description: 'Shipping quokkas on ios' });
    await w.entry({ tags: ['release'], audience: ['web'], body: 'quokkas' });
    await w.entry({ title: 'Everyone', tags: ['setup'], body: 'quokkas' });
    await w.web('POST', '/issues', { project: 'YT', summary: 'quokkas', tags: ['release'] });
    await w.web('POST', '/issues', { project: 'YT', summary: 'more quokkas' });
    const names = (r: any) => r.body.skills.map((s: any) => s.name);
    expect(names(await w.web('GET', '/skills?project=YT&audience=all&tag=release'))).toEqual(['release']);
    expect(names(await w.web('GET', '/skills?project=YT&audience=all&function=web'))).toEqual(['release']);
    const titles = (r: any) => r.body.entries.map((e: any) => e.title);
    expect(titles(await w.web('GET', '/brain/entries?tag=release'))).toEqual(['How a release works']);
    expect(titles(await w.web('GET', '/brain/entries?function=ios'))).toEqual(['Everyone']);
    const hits = async (q: string) => (await w.web('GET', `/brain/search?q=quokkas&${q}`)).body.results.map((h: any) => `${h.kind}:${h.title}`).sort();
    expect(await hits('tag=release')).toEqual(['entry:How a release works', 'skill:release', 'ticket:YT-1: quokkas']);
    expect(await hits('function=ios')).toEqual(['entry:Everyone', 'skill:ios-ship', 'skill:release']);
    const tags = (await w.web('GET', '/brain/tags?space=YT')).body.tags;
    expect(tags[0]).toEqual({ tag: 'release', entries: 1, skills: 1, tickets: 1 });
    expect((await w.web('GET', '/brain/tags?q=set')).body.tags.map((t: any) => t.tag)).toEqual(['setup']);
    expect((await w.outsider('GET', '/brain/tags')).body.tags).toEqual([]);
  });

  it('warns when a new tag is almost the same as one in use, and saves it anyway', async () => {
    const w = await world();
    await w.skill('radio', { tags: ['bluetooth'] });
    const e = await w.web('POST', '/brain/entries', { space: 'YT', type: 'finding', title: 'Pairing', body: 'x', tags: ['blue-tooth', 'pairing'] });
    expect(e.status).toBe(201);
    expect(e.body.warnings).toMatchObject([{ code: 'SIMILAR_TAG', message: expect.stringContaining("'bluetooth'") }]);
    const again = await w.web('PATCH', `/brain/entries/${e.body.id}`, { tags: ['bluetooth', 'pairing'], ...why(1) });
    expect(again.body.warnings).toBeUndefined();
    const s = await w.web('POST', '/skills', { name: 'x', project: 'YT', description: 'd', body: 'b', tags: ['bluetoothe'] });
    expect(s.body.warnings).toHaveLength(1);
    // A tag in a project you can't see is not named.
    const o = await w.asAdmin('PUT', '/projects/OT/members', { username: 'olly', role: 'manager' });
    expect(o.status).toBe(200);
    expect((await w.outsider('POST', '/skills', { name: 'x', project: 'OT', description: 'd', body: 'b', tags: ['blue-tooth'] })).body.warnings).toBeUndefined();
  });

  it('knows near misses from different tags', () => {
    const inUse = ['bluetooth', 'release', 'ios17', 'web', 'needs-hands', 'audio'];
    expect(similarTags('releases', inUse)).toEqual(['release']);
    expect(similarTags('relaese', inUse)).toEqual(['release']);
    expect(similarTags('needs_hands', inUse)).toEqual(['needs-hands']);
    expect(similarTags('ios18', inUse)).toEqual([]);
    expect(similarTags('wed', inUse)).toEqual([]);
    expect(similarTags('video', inUse)).toEqual([]);
    expect(similarTags('release', inUse)).toEqual([]);
  });
});

describe('over MCP', () => {
  it('an agent edits its skill and memory, lists and compares changes, and reverts one', async () => {
    const w = await world();
    const s = await w.skill('web-brief', { audience: ['web'] });
    const tok = (await w.asAdmin('POST', '/tokens', { username: 'web-bot', name: 'm', scopes: ['read', 'write'] })).body.token;
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(w.app.server.address() as any).port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    const use = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    expect(client.getInstructions()).toMatch(/KEEP KNOWLEDGE CURRENT/);
    expect((await use('save_skill', { name: 'web-brief', project: 'YT', body: 'v2' })).error.field).toBe('expected_revision');
    expect(await use('save_skill', { name: 'web-brief', project: 'YT', body: 'v2', tags: ['web'], ...why(1) })).toMatchObject({ revision: 2, tags: ['web'] });
    expect(await use('brain_save', { space: 'YT', type: 'memory', title: 'Port', body: '1' })).toMatchObject({ type: 'memory' });
    expect((await use('check_in', { project: 'YT' })).memories.items[0]).toMatchObject({ title: 'Port' });
    expect((await use('brain_changes', { agent: 'me' })).changes).toHaveLength(2);
    expect((await use('brain_changes', { skill: s.id, from: 1 })).body.patch).toContain('+v2');
    expect((await use('brain_changes', { skill: s.id })).error.field).toBe('from');
    expect(await use('brain_revert', { skill: s.id, revision: 1, ...why(2) })).toMatchObject({ revision: 3, body: 'Step one.\n' });
    expect((await use('brain_revert', { revision: 1 })).error.field).toBe('entry');
    expect((await use('brain_tags', {})).tags).toEqual([{ tag: 'web', entries: 0, skills: 0, tickets: 0 }].slice(1));
    await client.close();
    await w.app.close();
  });
});

describe('migration 30', () => {
  it('keeps every entry, revision, proposal and link, names the last reviewed revision, and starts on review', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, 29);
    const t = '2026-12-20T00:00:00.000Z';
    db.exec(`
      INSERT INTO projects (id, key, name, created_at) VALUES (1, 'YT', 'Yt', '${t}');
      INSERT INTO users (id, username, display_name, kind, is_admin, created_at) VALUES (1, 'sam', 'Sam', 'human', 1, '${t}');
      INSERT INTO issues (id, project_id, number, summary, status, resolution, severity, priority, reproducibility, reporter_id, last_seen_at, created_at, updated_at)
        VALUES (1, 1, 1, 'A wombat', 'new', 'open', 'minor', 'normal', 'always', 1, '${t}', '${t}', '${t}');
      INSERT INTO skills (id, project_id, name, description, body, created_by, created_at, updated_by, updated_at) VALUES (1, 1, 's', 'd', 'b', 1, '${t}', 1, '${t}');
      INSERT INTO skill_revisions (skill_id, revision, description, body, edited_by, edited_at) VALUES (1, 1, 'd', 'b', 1, '${t}');
      INSERT INTO brain_entries (id, project_id, type, title, body, revision, reviewed, reviewed_by, reviewed_at, checked_by, checked_at, created_by, created_at, updated_by, updated_at)
        VALUES (7, 1, 'page', 'Wombats', 'about wombats', 2, 1, 1, '${t}', 1, '${t}', 1, '${t}', 1, '${t}'), (8, NULL, 'lesson', 'Never', 'x', 1, 0, NULL, NULL, 1, '${t}', 1, '${t}', 1, '${t}');
      INSERT INTO brain_entry_issues VALUES (7, 1);
      INSERT INTO brain_proposals (id, entry_id, base_revision, changes, proposed_by, proposed_at) VALUES (3, 7, 2, '{"body":"y"}', 1, '${t}');
      INSERT INTO brain_revisions (entry_id, revision, title, folder, body, read_when, source, tags, issues, reviewed, edited_by, edited_at, proposal_id)
        VALUES (7, 1, 'Wombats', '', 'old', '', '', '[]', '[1]', 0, 1, '${t}', NULL), (7, 2, 'Wombats', '', 'about wombats', '', '', '[]', '[1]', 1, 1, '${t}', 3), (8, 1, 'Never', '', 'x', '', '', '[]', '[]', 0, 1, '${t}', NULL);
    `);
    migrate(db);
    const all = (sql: string) => db.prepare(sql).all() as any[];
    expect(all('PRAGMA foreign_key_check')).toEqual([]);
    expect(all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(all('SELECT id, type, revision, reviewed, reviewed_revision, audience FROM brain_entries ORDER BY id')).toEqual([
      { id: 7, type: 'page', revision: 2, reviewed: 1, reviewed_revision: 2, audience: '[]' }, { id: 8, type: 'lesson', revision: 1, reviewed: 0, reviewed_revision: null, audience: '[]' },
    ]);
    expect(all('SELECT count(*) AS n FROM brain_revisions')[0].n).toBe(3);
    expect(all('SELECT * FROM brain_entry_issues')).toEqual([{ entry_id: 7, issue_id: 1 }]);
    expect(all('SELECT entry_id, state FROM brain_proposals')).toEqual([{ entry_id: 7, state: 'open' }]);
    expect(all("SELECT rowid FROM brain_fts WHERE brain_fts MATCH 'wombats'")).toEqual([{ rowid: 7 }]);
    expect(all('SELECT knowledge_edits FROM projects')).toEqual([{ knowledge_edits: 'review' }]);
    expect(all("SELECT name FROM sqlite_master WHERE name LIKE '%_copy'")).toEqual([]);
  });
});
