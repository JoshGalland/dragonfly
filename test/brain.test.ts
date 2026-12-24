import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { workPack } from '../src/runs/context.js';
import { migrate } from '../src/db.js';
import { UNDO_BRAIN, setup } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** YT with an agent developer, an agent manager, a human manager and a reporter; OTHER with only an outsider. */
async function brain() {
  const ctx = await setup();
  const agent = await ctx.member('bot', 'developer');
  const lead = await ctx.member('lead-bot', 'manager'); // an agent with the manager role: still never a reviewer
  const sam = await ctx.member('sam', 'manager', 'human');
  const rita = await ctx.member('rita', 'reporter', 'human');
  await ctx.asAdmin('POST', '/projects', { key: 'OTHER', name: 'Other' });
  const outsider = await ctx.member('olly', 'developer', 'human', 'OTHER');
  const nobody = await ctx.member('nora', '', 'human');
  return { ...ctx, agent, lead, sam, rita, outsider, nobody };
}

const lesson = (extra: Record<string, unknown> = {}) => ({
  space: 'YT',
  type: 'lesson',
  title: 'Message alerts must use the ambient audio session',
  read_when: 'before touching alert sounds',
  body: 'The playback session cuts call audio. Use ambient.',
  tags: ['audio', 'Alerts'],
  ...extra,
});

describe('brain entries', () => {
  it('saves entries with space, type, owner, read_when, tags and ticket links; agents start unreviewed, a manager is reviewed', async () => {
    const { agent, sam, asAdmin } = await brain();
    const t = await agent('POST', '/issues', { project: 'YT', summary: 'Alert tone cuts the call' });
    const made = await agent('POST', '/brain/entries', lesson({ issues: [t.body.issue.key], owner_function: 'ios' }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      space: 'YT', type: 'lesson', reviewed: false, revision: 1, tags: ['alerts', 'audio'], owner: { user: null, function: 'ios' }, can_edit: true, can_review: false,
      issues: [{ key: 'YT-1', summary: 'Alert tone cuts the call' }], created_by: 'bot', checked_by: 'bot',
    });
    expect(made.body.checked_at).toBeTruthy();
    const page = await sam('POST', '/brain/entries', { space: 'YT', type: 'page', title: 'How a release works', folder: ' Operations / Releases ', body: '# Steps', owner_user: 'sam' });
    expect(page.body).toMatchObject({ reviewed: true, reviewed_by: 'sam', folder: 'Operations/Releases', owner: { user: 'sam', function: null } });
    // Only pages sit in folders; one owner; a title is unique per type in a space.
    expect((await agent('POST', '/brain/entries', lesson({ title: 'x', folder: 'A' }))).body.error.field).toBe('folder');
    expect((await agent('POST', '/brain/entries', lesson({ title: 'y', owner_user: 'sam', owner_function: 'ios' }))).status).toBe(400);
    const dup = await agent('POST', '/brain/entries', lesson({ title: 'message ALERTS must use the ambient audio session' }));
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'ENTRY_EXISTS', details: { id: made.body.id } });
    // The same title as another type is fine.
    expect((await agent('POST', '/brain/entries', lesson({ type: 'finding' }))).status).toBe(201);
    // Listing: no bodies unless asked, filters by type, tag and folder.
    const list = await asAdmin('GET', '/brain/entries?space=YT&type=lesson');
    expect(list.body.entries).toHaveLength(1);
    expect(list.body.entries[0].body).toBeUndefined();
    expect((await asAdmin('GET', '/brain/entries?space=YT&tag=audio')).body.total).toBe(2);
    expect((await asAdmin('GET', '/brain/entries?space=YT&folder=Operations')).body.entries.map((e: any) => e.title)).toEqual(['How a release works']);
    expect((await asAdmin('GET', '/brain/entries?space=YT&reviewed=false')).body.total).toBe(2);
    expect((await asAdmin('GET', `/brain/entries?issue=YT-1`)).body.entries.map((e: any) => e.id)).toEqual([made.body.id]);
  });

  it('honours an idempotency key on save', async () => {
    const { agent } = await brain();
    const a = await agent('POST', '/brain/entries', lesson(), { 'idempotency-key': 'k1' });
    const b = await agent('POST', '/brain/entries', lesson(), { 'idempotency-key': 'k1' });
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
  });

  it('follows project roles for reading; the Company space is readable by every signed-in user', async () => {
    const { agent, outsider, nobody, asAdmin, rita } = await brain();
    const yt = await agent('POST', '/brain/entries', lesson());
    const co = await asAdmin('POST', '/brain/entries', { space: 'company', type: 'page', title: 'How we write', body: 'Plain words.' });
    expect(co.body).toMatchObject({ space: 'company', reviewed: true });
    expect((await outsider('GET', `/brain/entries/${yt.body.id}`)).status).toBe(404);
    expect((await nobody('GET', `/brain/entries/${co.body.id}`)).status).toBe(200);
    expect((await nobody('GET', '/brain/entries')).body.entries.map((e: any) => e.title)).toEqual(['How we write']);
    expect((await outsider('GET', '/brain/entries?space=YT')).status).toBe(404);
    // Writing: developers in their project; the Company space takes a developer on any project; reporters and
    // people without a project can't write.
    expect((await rita('POST', '/brain/entries', lesson({ title: 'r' }))).status).toBe(403);
    expect((await nobody('POST', '/brain/entries', { space: 'company', type: 'finding', title: 'n' })).status).toBe(403);
    expect((await outsider('POST', '/brain/entries', lesson({ title: 'o' }))).status).toBe(404);
    const coAgent = await agent('POST', '/brain/entries', { space: 'company', type: 'finding', title: 'Store review takes two days', source: 'https://example.com' });
    expect(coAgent.body).toMatchObject({ space: 'company', reviewed: false });
    // The overview lists every readable space with counts.
    const ov = await nobody('GET', '/brain');
    expect(ov.body.spaces.map((s: any) => s.space)).toEqual(['company']);
    expect(ov.body.spaces[0]).toMatchObject({ counts: { page: 1, finding: 1 }, unreviewed: 1, can_write: false, can_review: false });
    const ovAdmin = await asAdmin('GET', '/brain');
    expect(ovAdmin.body.spaces.map((s: any) => s.space)).toEqual(['company', 'OTHER', 'YT']);
    expect(ovAdmin.body.spaces[0].can_review).toBe(true);
  });
});

describe('brain review', () => {
  it('an agent edits an unreviewed entry directly; once a manager approves it, agent edits wait as proposals', async () => {
    const { agent, lead, sam } = await brain();
    const e = (await agent('POST', '/brain/entries', lesson())).body;
    const edit = await agent('PATCH', `/brain/entries/${e.id}`, { body: 'Use the ambient session.', expected_revision: 1, note: 'shorter' });
    expect(edit.body).toMatchObject({ applied: true, revision: 2, reviewed: false });
    // Agents never approve, even with the manager role.
    const no = await lead('POST', `/brain/entries/${e.id}/approve`, { revision: 2 });
    expect(no.status).toBe(403);
    expect(no.body.error.message).toMatch(/agents never/);
    const ok = await sam('POST', `/brain/entries/${e.id}/approve`, { revision: 2 });
    expect(ok.body).toMatchObject({ approved: true, reviewed: true, reviewed_by: 'sam' });

    const p = await agent('PATCH', `/brain/entries/${e.id}`, { body: 'Wrong text from an agent', tags: ['audio'], reason: 'retagged', expected_revision: 2 });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ applied: false, reviewed: true, revision: 2, open_proposals: 1 });
    expect(p.body.proposal).toMatchObject({ proposed_by: 'bot', changes: { tags: ['audio'] }, stale: false });
    expect(p.body.proposal.body.diff.patch).toContain('+Wrong text from an agent');
    // The reviewed text is still what readers get.
    const now = await agent('GET', `/brain/entries/${e.id}`);
    expect(now.body.body).toBe('Use the ambient session.');
    expect(now.body.proposals).toHaveLength(1);
    // A second proposal by the same agent supersedes the first.
    const p2 = await agent('PATCH', `/brain/entries/${e.id}`, { body: 'Better text from the agent', reason: 'clearer', expected_revision: 2 });
    expect((await sam('GET', '/brain/proposals?space=YT')).body.proposals.map((x: any) => x.id)).toEqual([p2.body.proposal.id]);
    expect((await sam('GET', '/brain/proposals?state=superseded')).body.proposals.map((x: any) => x.id)).toEqual([p.body.proposal.id]);
    // Agents can't decide proposals; the manager approves it as a new reviewed revision.
    expect((await lead('POST', `/brain/entries/${e.id}/approve`, { revision: 2, proposal: p2.body.proposal.id })).status).toBe(403);
    const ap = await sam('POST', `/brain/entries/${e.id}/approve`, { revision: 2, proposal: p2.body.proposal.id });
    expect(ap.body).toMatchObject({ approved: true, revision: 3, reviewed: true, body: 'Better text from the agent' });
    const revs = (await agent('GET', `/brain/entries/${e.id}/revisions`)).body.revisions;
    expect(revs.map((r: any) => [r.revision, r.edited_by, r.reviewed])).toEqual([[3, 'sam', true], [2, 'bot', true], [1, 'bot', false]]);
    expect(revs[0].proposal).toEqual({ id: p2.body.proposal.id, proposed_by: 'bot' });
    expect(revs[1].note).toBe('shorter');
  });

  it('rejects and withdraws proposals; archiving a reviewed entry is a proposal too, and nothing is deleted', async () => {
    const { agent, sam } = await brain();
    const e = (await sam('POST', '/brain/entries', { space: 'YT', type: 'decision', title: 'We use SQLite', body: 'One file, one backup.' })).body;
    const p = (await agent('PATCH', `/brain/entries/${e.id}`, { archived: true, reason: 'outdated', expected_revision: 1 })).body.proposal;
    expect(p.changes).toEqual({ archived: true });
    expect((await agent('POST', `/brain/proposals/${p.id}/reject`, { reason: 'no' })).status).toBe(403);
    const rej = await sam('POST', `/brain/proposals/${p.id}/reject`, { reason: 'Still true' });
    expect(rej.body).toMatchObject({ archived: false, proposals: [] });
    expect((await sam('POST', `/brain/proposals/${p.id}/reject`, { reason: 'again' })).body.error.code).toBe('PROPOSAL_DECIDED');
    const p2 = (await agent('PATCH', `/brain/entries/${e.id}`, { title: 'We use SQLite (FTS5)', reason: 'say which', expected_revision: 1 })).body.proposal;
    expect((await sam('POST', `/brain/proposals/${p2.id}/withdraw`, {})).status).toBe(403);
    expect((await agent('POST', `/brain/proposals/${p2.id}/withdraw`, {})).body.proposals).toEqual([]);
    // A reviewer archives directly; archived entries leave lists but stay readable and restorable.
    const arch = await sam('PATCH', `/brain/entries/${e.id}`, { archived: true });
    expect(arch.body).toMatchObject({ applied: true, archived: true, reviewed: true });
    expect((await agent('GET', '/brain/entries?space=YT')).body.total).toBe(0);
    expect((await agent('GET', '/brain/entries?space=YT&archived=true')).body.total).toBe(1);
    expect((await agent('GET', `/brain/entries/${e.id}`)).status).toBe(200);
    expect((await sam('PATCH', `/brain/entries/${e.id}`, { archived: false })).body.archived).toBe(false);
  });

  it('checks: a reviewer or the owner marks a reviewed entry checked; revision conflicts are refused', async () => {
    const { agent, sam, clock } = await brain();
    const e = (await sam('POST', '/brain/entries', { space: 'YT', type: 'page', title: 'Runbook', body: 'x', owner_user: 'bot' })).body;
    clock.t += 86400_000;
    const c = await agent('PATCH', `/brain/entries/${e.id}`, { checked: true });
    expect(c.body).toMatchObject({ applied: true, checked_by: 'bot', revision: 1, reviewed: true });
    expect(c.body.checked_at > e.checked_at).toBe(true);
    const stale = await sam('PATCH', `/brain/entries/${e.id}`, { body: 'y', expected_revision: 5 });
    expect(stale.body.error.code).toBe('REVISION_CONFLICT');
  });

  it('a Company entry is approved only by an administrator', async () => {
    const { agent, sam, asAdmin } = await brain();
    const e = (await agent('POST', '/brain/entries', { space: 'company', type: 'lesson', title: 'Times are local', body: 'Use the company time zone.' })).body;
    expect((await sam('POST', `/brain/entries/${e.id}/approve`, { revision: 1 })).status).toBe(403);
    expect((await asAdmin('POST', `/brain/entries/${e.id}/approve`, { revision: 1 })).body.reviewed).toBe(true);
  });
});

describe('brain search', () => {
  async function seeded() {
    const ctx = await brain();
    const { agent, sam, asAdmin, rita } = ctx;
    await agent('POST', '/brain/entries', lesson({ body: 'Zebrafish alarms cut the call audio.' }));
    await asAdmin('POST', '/skills', { name: 'zebrafish-release', description: 'How to release zebrafish builds', body: 'Steps for zebrafish.' });
    await asAdmin('PATCH', '/projects/YT', { working_agreement: { instructions: 'Never ship zebrafish on Fridays.' } });
    const t = (await agent('POST', '/issues', { project: 'YT', summary: 'Zebrafish crash on start' })).body.issue.key;
    await agent('POST', `/issues/${t}/notes`, { kind: 'analysis', body: 'Public zebrafish analysis' });
    await agent('POST', `/issues/${t}/notes`, { kind: 'analysis', body: 'Private zebrafish secret', visibility: 'private' });
    await rita('POST', `/issues/${t}/notes`, { body: 'Rita private zebrafish aside', visibility: 'private' }).catch(() => undefined);
    await agent('POST', `/issues/${t}/asks`, { to: 'sam', question: 'Ship the zebrafish fix today?', kind: 'decision' });
    const ask = (await sam('GET', '/asks')).body.asks[0];
    await sam('POST', `/asks/${ask.id}/answer`, { answer: 'Yes, zebrafish ships today.' });
    await agent('POST', '/chat/channels/yt/messages', { body: 'zebrafish build is green' });
    return { ...ctx, t };
  }

  it('one search covers entries, skills, agreements, asks, tickets, notes and chat, naming kind, source and trust', async () => {
    const { agent, t } = await seeded();
    const r = await agent('GET', '/brain/search?q=zebrafish');
    expect(r.status).toBe(200);
    const kinds = new Set(r.body.results.map((h: any) => h.kind));
    for (const k of ['entry', 'skill', 'agreement', 'ask', 'ticket', 'note', 'chat']) expect(kinds).toContain(k);
    const by = (k: string) => r.body.results.find((h: any) => h.kind === k);
    // The answered decision ask is an entry too (DF-57), reviewed since a manager answered.
    expect(r.body.results.find((h: any) => h.subtype === 'decision')).toMatchObject({ trust: 'reviewed', title: 'Zebrafish crash on start: Yes, zebrafish ships today.' });
    expect(r.body.results.find((h: any) => h.kind === 'entry' && h.subtype === 'lesson')).toMatchObject({ trust: 'unreviewed', subtype: 'lesson', space: 'YT', source: { url: expect.stringMatching(/^\/brain\/entries\/\d+$/) } });
    expect(by('skill')).toMatchObject({ trust: 'curated', title: 'zebrafish-release', space: 'company', source: { label: 'Global skill' } });
    expect(by('agreement')).toMatchObject({ trust: 'curated', source: { url: '/projects/YT?tab=agents' }, subtype: 'instructions' });
    expect(by('ask')).toMatchObject({ trust: 'record', source: { url: `/issues/${t}` } });
    expect(by('ticket')).toMatchObject({ trust: 'record', source: { url: `/issues/${t}` } });
    expect(by('note').source.url).toMatch(new RegExp(`^/issues/${t}#note-\\d+$`));
    expect(by('chat').source.url).toMatch(/^\/chat\/yt\?msg=\d+$/);
    expect(by('entry').match.highlights.length).toBeGreaterThan(0);
    // The developer sees the private note.
    expect(r.body.results.filter((h: any) => h.kind === 'note').map((h: any) => h.ref.private)).toContain(true);
    // kinds and space narrow it; the Company space holds global skills and Company entries only.
    const only = await agent('GET', '/brain/search?q=zebrafish&kinds=entry,skill');
    expect([...new Set(only.body.results.map((h: any) => h.kind))].sort()).toEqual(['entry', 'skill']);
    const co = await agent('GET', '/brain/search?q=zebrafish&space=company');
    expect(co.body.results.map((h: any) => h.kind)).toEqual(['skill']);
  });

  it('keeps private ticket notes to developers and their author, and projects to their members', async () => {
    const { rita, outsider, asAdmin } = await seeded();
    const notes = (await rita('GET', '/brain/search?q=zebrafish&kinds=note')).body.results;
    expect(notes.map((h: any) => h.match.snippet).join(' ')).not.toMatch(/secret/);
    expect(notes.every((h: any) => !h.ref.private || h.source.label.includes('rita'))).toBe(true);
    expect((await outsider('GET', '/brain/search?q=zebrafish')).body.results).toEqual([
      expect.objectContaining({ kind: 'skill' }), // global skills are readable by everyone
    ]);
    const admin = (await asAdmin('GET', '/brain/search?q=secret&kinds=note')).body.results;
    expect(admin).toHaveLength(1);
  });

  it('treats search syntax as plain text and ignores archived entries', async () => {
    const { agent, sam } = await brain();
    const e = await sam('POST', '/brain/entries', { space: 'YT', type: 'page', title: 'Quokka handbook', body: 'NEAR( AND "x' });
    expect((await agent('GET', '/brain/search?q=' + encodeURIComponent('NEAR( AND "'))).status).toBe(200);
    expect((await agent('GET', '/brain/search?q=quokka')).body.results).toHaveLength(1);
    await sam('PATCH', `/brain/entries/${e.body.id}`, { archived: true });
    expect((await agent('GET', '/brain/search?q=quokka')).body.results).toHaveLength(0);
  });
});

describe('brain lessons with 0.21.0 lessons and recall', () => {
  it('lists lesson notes beside lesson entries, and recall returns matching lesson entries from the project and Company spaces', async () => {
    const { agent, asAdmin, svc, rita } = await brain();
    const key = (await agent('POST', '/issues', { project: 'YT', summary: 'Bluetooth headset drops audio' })).body.issue.key;
    await agent('POST', `/issues/${key}/notes`, { kind: 'lesson', body: 'Reconnect the headset profile after a route change.' });
    await agent('POST', `/issues/${key}/notes`, { kind: 'lesson', body: 'Private lesson about the headset', visibility: 'private' });
    await agent('POST', '/brain/entries', lesson({ title: 'Bluetooth headset routing', body: 'After a route change the headset profile must reconnect, or audio drops.' }));
    await asAdmin('POST', '/brain/entries', { space: 'company', type: 'lesson', title: 'Headset audio on every app', body: 'Bluetooth headset audio drops when the route changes; reconnect.' });
    const list = await agent('GET', '/brain/entries?space=YT&type=lesson');
    expect(list.body.entries.map((e: any) => e.title)).toEqual(['Bluetooth headset routing']);
    expect(list.body.ticket_lessons.map((l: any) => l.issue)).toEqual([key, key]);
    // A reporter doesn't see the private lesson note.
    expect((await rita('GET', '/brain/entries?space=YT&type=lesson')).body.ticket_lessons).toHaveLength(1);
    // The overview counts ticket lessons per project.
    expect((await agent('GET', '/brain?space=YT')).body.spaces[0]).toMatchObject({ counts: { lesson: 1 }, ticket_lessons: 2 });

    const other = (await agent('POST', '/issues', { project: 'YT', summary: 'Bluetooth headset audio drops on route change' })).body.issue.key;
    const r = await agent('GET', `/issues/${other}/recall`);
    expect(r.body.entries.map((l: any) => [l.title, l.space, l.trust === 'reviewed'])).toEqual(
      expect.arrayContaining([['Bluetooth headset routing', 'YT', false], ['Headset audio on every app', 'company', true]]),
    );
    // A fresh claim and a run brief carry them too.
    const claim = await agent('POST', `/issues/${other}/claim`, {});
    expect(claim.body.recall.entries.length).toBe(2);
    const pack = workPack({
      run: { id: 1, attempt: 1, minutes: 30, adapter: 'fake', agent: 'bot' },
      issue: { key: other, summary: 's', severity: 'minor', priority: 'normal', status: 'assigned', notes: [] },
      project: {}, neverTouch: [], earlierRuns: [], repo: null,
      recall: svc.recall.forIssue(svc.actorForUser(svc.userByName('bot')), other),
    });
    expect(typeof pack === 'string' ? pack : JSON.stringify(pack)).toMatch(/From the Brain/);
  });

  it('counts Brain entries and lessons on the Factory tile', async () => {
    const { agent, asAdmin } = await brain();
    const key = (await agent('POST', '/issues', { project: 'YT', summary: 'Something to learn from' })).body.issue.key;
    await agent('POST', `/issues/${key}/notes`, { kind: 'lesson', body: 'A note lesson' });
    await agent('POST', '/brain/entries', lesson());
    await agent('POST', '/brain/entries', { space: 'YT', type: 'page', title: 'P', body: '' });
    await asAdmin('POST', '/brain/entries', { space: 'company', type: 'decision', title: 'D', body: '' });
    const f = await agent('GET', '/factory?project=YT');
    expect(f.body.learn.lessons).toMatchObject({ status: 'live', count: 2, notes: 1, entries: 1 });
    expect(f.body.learn.brain).toMatchObject({ page: 1, lesson: 1, decision: 0, unreviewed: 2, company: { decision: 1 } });
  });
});

describe('brain over MCP', () => {
  it('brain_save, brain_get, brain_list and brain_search', async () => {
    const { app, member, asAdmin } = await setup();
    await member('bot', 'developer');
    const tok = (await asAdmin('POST', '/tokens', { username: 'bot', name: 'm', scopes: ['read', 'write'] })).body.token;
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    const parse = (r: any) => JSON.parse(r.content[0].text);
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    for (const n of ['brain_save', 'brain_get', 'brain_list', 'brain_search']) expect(names).toContain(n);
    expect(tools.find((t) => t.name === 'brain_search')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'brain_save')!.description).toMatch(/ticket/);
    const saved = parse(await client.callTool({ name: 'brain_save', arguments: { space: 'YT', type: 'finding', title: 'Store review takes two days', body: 'Seen on three releases.', read_when: 'planning a release' } }));
    expect(saved).toMatchObject({ reviewed: false, type: 'finding' });
    const missing = await client.callTool({ name: 'brain_save', arguments: { title: 'x' } });
    expect(missing.isError).toBe(true);
    const edited = parse(await client.callTool({ name: 'brain_save', arguments: { id: saved.id, body: 'Seen on four releases.', expected_revision: 1, reason: 'one more release' } }));
    expect(edited).toMatchObject({ applied: true, revision: 2 });
    expect(parse(await client.callTool({ name: 'brain_get', arguments: { id: saved.id } })).body).toBe('Seen on four releases.');
    expect(parse(await client.callTool({ name: 'brain_get', arguments: { id: saved.id, revisions: true } })).revisions).toHaveLength(2);
    expect(parse(await client.callTool({ name: 'brain_list', arguments: { space: 'YT' } })).entries).toHaveLength(1);
    const found = parse(await client.callTool({ name: 'brain_search', arguments: { q: 'store review', kinds: ['entry'] } }));
    expect(found.results[0]).toMatchObject({ kind: 'entry', title: 'Store review takes two days' });
    await client.close();
  });
});


describe('migration 29', () => {
  it('adds the Brain tables to an existing database and indexes the skills, agreements and asks already there', async () => {
    const { db, asAdmin, member } = await setup();
    const dev = await member('dev', 'developer');
    await member('sam', 'manager', 'human');
    await asAdmin('POST', '/skills', { name: 'wombat-release', description: 'Release wombats', body: 'Steps.' });
    await asAdmin('PATCH', '/projects/YT', { working_agreement: { no_go_areas: 'Never touch the wombat billing code.' } });
    const t = (await dev('POST', '/issues', { project: 'YT', summary: 'Something about wombats' })).body.issue.key;
    await dev('POST', `/issues/${t}/asks`, { to: 'sam', question: 'Which wombat first?' });
    db.exec(UNDO_BRAIN + 'PRAGMA user_version = 28;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    const r = await dev('GET', '/brain/search?q=wombat&kinds=skill,agreement,ask');
    expect(r.body.results.map((h: any) => h.kind).sort()).toEqual(['agreement', 'ask', 'skill']);
    expect((await dev('GET', '/brain')).body.spaces[0]).toMatchObject({ space: 'company', counts: { page: 0, decision: 0, lesson: 0, finding: 0 } });
  });
});
