// Skills by function (DF-42): member functions, skill audience, always-load briefs, skill files, usage, dfly sync's
// briefs and .gitignore, and the migration.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from '../src/db.js';
import { applyInit, planSync, type SyncSkill } from '../src/agentinit.js';
import { dispatchPack, workPack } from '../src/runs/context.js';
import { UNDO_SKILL_FUNCTIONS, setup } from './helpers.js';

const skill = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `Use when doing ${name}`, body: `# ${name}\n\nSteps for ${name}.`, ...extra });
const names = (r: { body: { skills: { name: string; project: string | null }[] } }) => r.body.skills.map((s) => (s.project ? `${s.project}:${s.name}` : s.name));

describe('member functions', () => {
  it('managers set them (separately from the role); they show in members, get_project, /me and the event log', async () => {
    const { asAdmin, member } = await setup();
    const manager = await member('mia', 'manager', 'human');
    const dev = await member('dev', 'developer');
    await asAdmin('POST', '/users', { username: 'newbie', kind: 'agent' });

    const set = await manager('PUT', '/projects/YT/members', { username: 'dev', functions: ['web', 'Lead', 'web'] });
    expect(set.status).toBe(200);
    expect(set.body.members.find((m: any) => m.username === 'dev')).toEqual({ username: 'dev', kind: 'agent', role: 'developer', functions: ['lead', 'web'] });
    // Role and functions together; the role stays when only functions change.
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', role: 'updater', functions: ['web'] })).body.members.find((m: any) => m.username === 'dev')).toMatchObject({ role: 'updater', functions: ['web'] });
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', role: 'developer' })).body.members.find((m: any) => m.username === 'dev').functions).toEqual(['web']);

    // Not a member yet: a role is needed. Bad names, too many, nothing given: refused. Developers can't set them.
    const noRole = await manager('PUT', '/projects/YT/members', { username: 'newbie', functions: ['web'] });
    expect(noRole.status).toBe(400);
    expect(noRole.body.error.hint).toContain('role');
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', functions: ['Web Dev'] })).status).toBe(400);
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', functions: ['-web'] })).status).toBe(400);
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', functions: ['x'.repeat(33)] })).status).toBe(400);
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', functions: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] })).status).toBe(400);
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev' })).status).toBe(400);
    expect((await dev('PUT', '/projects/YT/members', { username: 'dev', functions: ['lead'] })).status).toBe(403);

    const p = (await dev('GET', '/projects/YT')).body;
    expect(p.your_functions).toEqual(['web']);
    expect((await dev('GET', '/me')).body.projects).toEqual([{ key: 'YT', role: 'developer', functions: ['web'] }]);
    expect((await manager('GET', '/projects/YT')).body.your_functions).toEqual([]);
    const ev = (await asAdmin('GET', '/events?project=YT')).body.events.filter((e: any) => e.type === 'member_set' && e.field === 'functions');
    expect(ev.map((e: any) => [e.actor, e.old, e.new, e.data.username])).toEqual([
      ['mia', '', 'lead, web', 'dev'],
      ['mia', 'lead, web', 'web', 'dev'],
    ]);
    // [] clears them.
    expect((await manager('PUT', '/projects/YT/members', { username: 'dev', functions: [] })).body.members.find((m: any) => m.username === 'dev').functions).toEqual([]);
  });

  it('functions on a parent project carry down to its subprojects, together with the subproject\'s own', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'WEB', name: 'Web', parent: 'YT' });
    const dev = await member('dev', 'developer');
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev', functions: ['lead'] });
    expect((await dev('GET', '/projects/WEB')).body.your_functions).toEqual(['lead']);
    await asAdmin('PUT', '/projects/WEB/members', { username: 'dev', role: 'developer', functions: ['web'] });
    expect((await dev('GET', '/projects/WEB')).body.your_functions).toEqual(['lead', 'web']);
    expect((await dev('GET', '/projects/YT')).body.your_functions).toEqual(['lead']);
  });
});

describe('skill audience', () => {
  async function world() {
    const ctx = await setup();
    const { asAdmin, member } = ctx;
    await asAdmin('POST', '/projects', { key: 'AB', name: 'Alpha' });
    const web = await member('webby', 'developer');
    const lead = await member('lily', 'developer');
    const human = await member('hugo', 'viewer', 'human'); // no functions
    const manager = await member('mia', 'manager', 'human');
    await asAdmin('PUT', '/projects/YT/members', { username: 'webby', functions: ['web'] });
    await asAdmin('PUT', '/projects/YT/members', { username: 'lily', functions: ['lead'] });
    await asAdmin('PUT', '/projects/AB/members', { username: 'lily', role: 'developer', functions: ['ios'] });
    await asAdmin('POST', '/skills', skill('everyone'));
    await asAdmin('POST', '/skills', skill('g-web', { audience: ['web'] }));
    await asAdmin('POST', '/skills', skill('g-ios', { audience: ['ios'] }));
    await asAdmin('POST', '/skills', skill('p-lead', { project: 'YT', audience: ['lead'], always_load: true }));
    await asAdmin('POST', '/skills', skill('p-all', { project: 'YT' }));
    return { ...ctx, web, lead, human, manager };
  }

  it('with a project, lists only skills for everyone or for your functions there; audience=all lists every one, with the audience shown', async () => {
    const { web, lead, human, manager, asAdmin } = await world();
    expect(names(await web('GET', '/skills?project=YT'))).toEqual(['everyone', 'g-web', 'YT:p-all']);
    expect(names(await lead('GET', '/skills?project=YT'))).toEqual(['everyone', 'YT:p-all', 'YT:p-lead']);
    // A global skill for ios applies to lily in AB, where she is ios, and not in YT.
    expect(names(await lead('GET', '/skills?project=AB'))).toEqual(['everyone', 'g-ios']);
    expect(names(await human('GET', '/skills?project=YT'))).toEqual(['everyone', 'YT:p-all']);
    const all = await human('GET', '/skills?project=YT&audience=all');
    expect(names(all)).toEqual(['everyone', 'g-ios', 'g-web', 'YT:p-all', 'YT:p-lead']);
    expect(all.body.skills.find((s: any) => s.name === 'p-lead')).toMatchObject({ audience: ['lead'], always_load: true, can_edit: false });
    expect((await manager('GET', '/skills?project=YT&audience=all')).body.skills.find((s: any) => s.name === 'p-lead').can_edit).toBe(true);
    expect((await web('GET', '/skills?project=YT')).body.your_functions).toEqual(['web']);
    // Without a project, every skill you can read (audience=all), unless you ask for mine: then a project skill goes by
    // your functions on its project and a global one by your functions on any project.
    expect(names(await lead('GET', '/skills'))).toEqual(['everyone', 'g-ios', 'g-web', 'YT:p-all', 'YT:p-lead']);
    expect(names(await lead('GET', '/skills?audience=mine'))).toEqual(['everyone', 'g-ios', 'YT:p-all', 'YT:p-lead']);
    expect(names(await asAdmin('GET', '/skills?audience=mine'))).toEqual(['everyone', 'YT:p-all']);
    // Anyone who can read a skill can still open it: the audience is relevance, not access.
    const id = all.body.skills.find((s: any) => s.name === 'p-lead').id;
    expect((await web('GET', `/skills/${id}`)).status).toBe(200);
    expect((await web('GET', '/skills?project=YT&audience=nope')).status).toBe(400);
  });

  it('get_project lists the skills that apply to you, with always_load; the project-overrides-global rule comes before the audience', async () => {
    const { web, lead, asAdmin } = await world();
    expect((await web('GET', '/projects/YT')).body.skills.map((s: any) => s.name)).toEqual(['everyone', 'g-web', 'p-all']);
    expect((await lead('GET', '/projects/YT')).body.skills.find((s: any) => s.name === 'p-lead')).toMatchObject({ audience: ['lead'], always_load: true, scope: 'project' });
    // A YT skill named g-web for leads replaces the global g-web in YT, for everyone there: webby no longer gets either.
    await asAdmin('POST', '/skills', skill('g-web', { project: 'YT', audience: ['lead'] }));
    expect(names(await web('GET', '/skills?project=YT'))).toEqual(['everyone', 'YT:p-all']);
    expect(names(await lead('GET', '/skills?project=YT'))).toEqual(['everyone', 'YT:g-web', 'YT:p-all', 'YT:p-lead']);
    // Archived, it stops overriding.
    const id = (await asAdmin('GET', '/skills?project=YT&scope=project&name=g-web&audience=all')).body.skills[0].id;
    await asAdmin('PATCH', `/skills/${id}`, { archived: true });
    expect(names(await web('GET', '/skills?project=YT'))).toEqual(['everyone', 'g-web', 'YT:p-all']);
  });

  it('a skill keeps its audience and always_load per revision; validates function names', async () => {
    const { asAdmin } = await world();
    expect((await asAdmin('POST', '/skills', skill('bad', { audience: ['Not ok'] }))).status).toBe(400);
    const s = (await asAdmin('GET', '/skills?name=g-web')).body.skills[0];
    const up = await asAdmin('PATCH', `/skills/${s.id}`, { audience: ['web', 'desktop'], always_load: true });
    expect(up.body).toMatchObject({ revision: 2, audience: ['desktop', 'web'], always_load: true });
    expect((await asAdmin('PATCH', `/skills/${s.id}`, { audience: ['desktop', 'web'] })).body.revision).toBe(2); // no change, no revision
    const revs = (await asAdmin('GET', `/skills/${s.id}/revisions`)).body.revisions;
    expect(revs.map((r: any) => [r.revision, r.audience, r.always_load])).toEqual([
      [2, ['desktop', 'web'], true],
      [1, ['web'], false],
    ]);
  });

  it('runner briefs: briefsFor gives always-load skills for the agent; the work pack gives them after the working agreement and lists the rest', async () => {
    const { svc } = await world();
    const lily = svc.actorForUser(svc.userByName('lily'));
    const briefs = svc.skills.briefsFor(lily, 'YT');
    expect(briefs.map((b) => b.name)).toEqual(['p-lead']);
    const project = svc.getProject(lily, 'YT');
    (project as any).working_agreement.instructions = 'Be kind.';
    const issue = { key: 'YT-1', summary: 'S', severity: 'minor', priority: 'normal', status: 'assigned', notes: [], reviews: [] };
    const pack = workPack({ run: { id: 1, attempt: 1, minutes: 30, adapter: 'fake', agent: 'lily' }, issue, project, neverTouch: [], earlierRuns: [], repo: null, briefs });
    expect(pack).toContain('## Briefs: skills always loaded for you');
    expect(pack).toContain('Steps for p-lead.');
    expect(pack.indexOf('## Briefs')).toBeGreaterThan(pack.indexOf('## Working agreement: instructions'));
    expect(pack).toContain('- `p-all`');
    expect(pack).not.toContain('- `p-lead`'); // given in full, not listed again
    expect(pack).not.toContain('g-web');
    // The assigner's dispatch pack gets its briefs and skills the same way.
    const dispatch = dispatchPack({
      run: { id: 2, agent: 'lily' }, project: { key: 'YT', name: 'Yall Talk' }, eligible: [], live: [], slots: { free: 1, today: 0, daily_max: 5 },
      skills: project.skills, briefs,
    });
    expect(dispatch).toContain('Steps for p-lead.');
    expect(dispatch).toContain('- `p-all`');
  });
});

describe('skill files', () => {
  it('are set with the skill, listed by get_skill, read one at a time, and every revision keeps the files it had', async () => {
    const { asAdmin, member, db } = await setup();
    const dev = await member('dev', 'developer');
    const made = await asAdmin('POST', '/skills', skill('keycloak', { project: 'YT', files: [{ path: 'references/keycloak.md', content: '# Realms\n' }, { path: 'scripts/check.sh', content: 'echo ok\n' }] }));
    expect(made.status).toBe(201);
    expect(made.body.files).toEqual([{ path: 'references/keycloak.md', size: 9 }, { path: 'scripts/check.sh', size: 8 }]);
    const id = made.body.id;
    const file = await dev('GET', `/skills/${id}?file=scripts/check.sh`);
    expect(file.body).toEqual({ skill: { id, name: 'keycloak', project: 'YT' }, revision: 1, path: 'scripts/check.sh', size: 8, content: 'echo ok\n' });
    expect((await dev('GET', `/skills/${id}?file=nope.md`)).status).toBe(404);

    // A patch: replace one, remove one, add one; the rest are kept.
    const up = await asAdmin('PATCH', `/skills/${id}`, { files: [{ path: 'references/keycloak.md', content: '# Realms v2\n' }, { path: 'scripts/check.sh', content: null }, { path: 'notes.txt', content: 'é' }] });
    expect(up.body.revision).toBe(2);
    expect(up.body.files).toEqual([{ path: 'notes.txt', size: 2 }, { path: 'references/keycloak.md', size: 12 }]);
    // An archive-only change keeps the files too.
    expect((await asAdmin('PATCH', `/skills/${id}`, { archived: true })).body).toMatchObject({ revision: 3, files: [{ path: 'notes.txt' }, { path: 'references/keycloak.md' }] });
    const revs = (await asAdmin('GET', `/skills/${id}/revisions`)).body.revisions;
    expect(revs.map((r: any) => [r.revision, r.files.map((f: any) => f.path)])).toEqual([
      [3, ['notes.txt', 'references/keycloak.md']],
      [2, ['notes.txt', 'references/keycloak.md']],
      [1, ['references/keycloak.md', 'scripts/check.sh']],
    ]);
    expect((await dev('GET', `/skills/${id}?file=scripts/check.sh&revision=1`)).body.content).toBe('echo ok\n');
    expect((await dev('GET', `/skills/${id}?file=references/keycloak.md&revision=1`)).body.content).toBe('# Realms\n');
    expect((await dev('GET', `/skills/${id}?file=scripts/check.sh`)).status).toBe(404);
    expect((await dev('GET', `/skills/${id}?file=notes.txt&revision=9`)).status).toBe(404);
    expect((await dev('GET', `/skills/${id}?revision=1`)).status).toBe(400);
    // Each distinct text is stored once, however many revisions list it.
    expect(db.prepare('SELECT count(*) AS n FROM skill_blobs').get()).toEqual({ n: 4 });
    expect(db.prepare('SELECT count(*) AS n FROM skill_revision_files').get()).toEqual({ n: 6 });
  });

  it('checks paths and limits', async () => {
    const { asAdmin } = await setup();
    const bad = async (files: unknown) => (await asAdmin('POST', '/skills', skill('x', { files }))).status;
    for (const path of ['/etc/passwd', '../up.md', 'a/../b.md', 'a//b.md', '.hidden', 'a/.git/config', 'SKILL.md', 'back\\slash.md', 'sp ace.md', 'a/'])
      expect(await bad([{ path, content: 'x' }]), path).toBe(400);
    expect(await bad([{ path: 'nul.txt', content: 'a\u0000b' }])).toBe(400);
    expect(await bad([{ path: 'big.md', content: 'é'.repeat(100_001) }])).toBe(400); // 200,002 bytes
    expect(await bad(Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.md`, content: 'x' })))).toBe(400);
    expect(await bad(Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.md`, content: 'x'.repeat(190_000) })))).toBe(400); // 1.14 MB in all
    expect(await bad([{ path: 'A.md', content: 'x' }, { path: 'a.md', content: 'y' }])).toBe(400);
    expect(await bad([{ path: 'ref', content: 'x' }, { path: 'ref/x.md', content: 'y' }])).toBe(400);
    const ok = await asAdmin('POST', '/skills', skill('ok', { files: Array.from({ length: 20 }, (_, i) => ({ path: `refs/f-${i}.v2_x.md`, content: 'x' })) }));
    expect(ok.status).toBe(201);
    const id = ok.body.id;
    // Removing a file that isn't there is fine; adding a 21st is not.
    expect((await asAdmin('PATCH', `/skills/${id}`, { files: [{ path: 'nope.md', content: null }] })).body.revision).toBe(1);
    expect((await asAdmin('PATCH', `/skills/${id}`, { files: [{ path: 'one-more.md', content: 'x' }] })).status).toBe(400);
  });
});

describe('skill usage', () => {
  it('counts get_skill loads (7 and 30 days, last loaded by) and sync pulls; track=false and internal reads do not count', async () => {
    const { asAdmin, member, clock, db } = await setup();
    const dev = await member('dev', 'developer');
    const id = (await asAdmin('POST', '/skills', skill('deploy'))).body.id;
    expect((await dev('GET', `/skills/${id}?project=YT`)).status).toBe(200);
    clock.t += 10 * 86400_000;
    await asAdmin('GET', `/skills/${id}`);
    await asAdmin('GET', `/skills/${id}?track=false`); // the web app looking
    await asAdmin('GET', `/skills/${id}?file=x`).catch(() => null);
    const pulled = await dev('GET', '/skills/pull?project=YT');
    expect(pulled.status).toBe(200);
    expect(pulled.body).toMatchObject({ project: 'YT', your_functions: [], skills: [{ name: 'deploy', body: '# deploy\n\nSteps for deploy.', files: [] }] });
    const u = (await dev('GET', '/skills')).body.skills[0].usage;
    expect(u).toEqual({ loads_7d: 1, loads_30d: 2, syncs_7d: 1, syncs_30d: 1, last_loaded_at: new Date(clock.t).toISOString(), last_loaded_by: 'josh', last_synced_at: new Date(clock.t).toISOString() });
    expect(db.prepare("SELECT user_id IS NOT NULL AS u, project_id, kind, revision FROM skill_usage ORDER BY id").all()).toEqual([
      { u: 1, project_id: 1, kind: 'load', revision: 1 },
      { u: 1, project_id: null, kind: 'load', revision: 1 },
      { u: 1, project_id: 1, kind: 'sync', revision: 1 },
    ]);
    clock.t += 31 * 86400_000;
    expect((await dev('GET', `/skills/${id}?track=false`)).body.usage).toMatchObject({ loads_7d: 0, loads_30d: 0, syncs_30d: 0, last_loaded_by: 'josh' });
  });

  it('pull gives only the skills for your functions, with file contents', async () => {
    const { asAdmin, member } = await setup();
    const dev = await member('dev', 'developer');
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev', functions: ['web'] });
    await asAdmin('POST', '/skills', skill('web-guide', { audience: ['web'], files: [{ path: 'references/css.md', content: 'Use tokens.' }] }));
    await asAdmin('POST', '/skills', skill('ios-guide', { audience: ['ios'] }));
    const p = (await dev('GET', '/skills/pull?project=YT')).body;
    expect(p.your_functions).toEqual(['web']);
    expect(p.skills.map((s: any) => s.name)).toEqual(['web-guide']);
    expect(p.skills[0].files).toEqual([{ path: 'references/css.md', size: 11, content: 'Use tokens.' }]);
    expect((await dev('GET', '/skills/pull')).status).toBe(400);
  });
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('skills by function over MCP', () => {
  async function connect(app: any, token: string, query = '') {
    if (!app.server.listening) {
      await app.listen({ port: 0, host: '127.0.0.1' });
      close = () => app.close();
    }
    const port = app.server.address().port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  }
  const parse = (r: any) => JSON.parse(r.content[0].text);

  it('list_skills and prompts give the caller\'s skills; get_skill by name still loads any (and records it), with files; save_skill sets audience, always_load and files', async () => {
    const { app, asAdmin, db } = await setup();
    await asAdmin('POST', '/users', { username: 'dev', kind: 'agent' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev', role: 'developer', functions: ['web'] });
    const devTok = (await asAdmin('POST', '/tokens', { username: 'dev', name: 't', scopes: ['read', 'write'] })).body.token;
    await asAdmin('POST', '/skills', skill('everyone'));
    await asAdmin('POST', '/skills', skill('web-only', { audience: ['web'], files: [{ path: 'refs/a.md', content: 'A' }] }));
    await asAdmin('POST', '/skills', skill('ios-only', { audience: ['ios'] }));
    const c = await connect(app, devTok, '?project=YT');
    expect(parse(await c.callTool({ name: 'list_skills', arguments: { project: 'YT' } })).skills.map((s: any) => s.name)).toEqual(['everyone', 'web-only']);
    expect(parse(await c.callTool({ name: 'list_skills', arguments: {} })).skills.map((s: any) => s.name)).toEqual(['everyone', 'web-only']);
    expect(parse(await c.callTool({ name: 'list_skills', arguments: { project: 'YT', audience: 'all' } })).skills.map((s: any) => s.name)).toEqual(['everyone', 'ios-only', 'web-only']);
    expect((await c.listPrompts()).prompts.map((p) => p.name)).toEqual(['everyone', 'web-only']);
    const pr = await c.getPrompt({ name: 'web-only' });
    expect((pr.messages[0]!.content as any).text).toContain('refs/a.md');

    const got = parse(await c.callTool({ name: 'get_skill', arguments: { name: 'web-only', project: 'YT' } }));
    expect(got).toMatchObject({ name: 'web-only', body: '# web-only\n\nSteps for web-only.', files: [{ path: 'refs/a.md', size: 1 }] });
    expect(parse(await c.callTool({ name: 'get_skill', arguments: { name: 'web-only', file: 'refs/a.md' } })).content).toBe('A');
    expect(parse(await c.callTool({ name: 'get_skill', arguments: { name: 'ios-only', project: 'YT' } })).name).toBe('ios-only');
    expect(db.prepare("SELECT count(*) AS n FROM skill_usage WHERE kind = 'load' AND project_id = 1").get()).toEqual({ n: 2 });
    await c.close();

    const a = await connect(app, (await asAdmin('POST', '/tokens', { username: 'josh', name: 'm', scopes: ['read', 'write', 'admin'] })).body.token);
    const saved = parse(await a.callTool({ name: 'save_skill', arguments: { ...skill('lead-brief'), project: 'YT', audience: ['lead'], always_load: true, files: [{ path: 'refs/x.md', content: 'X' }] } }));
    expect(saved).toMatchObject({ revision: 1, audience: ['lead'], always_load: true, files: [{ path: 'refs/x.md', size: 1 }] });
    const edited = parse(await a.callTool({ name: 'save_skill', arguments: { name: 'lead-brief', project: 'YT', files: [{ path: 'refs/x.md', content: null }] } }));
    expect(edited).toMatchObject({ revision: 2, audience: ['lead'], always_load: true, files: [] });
    await a.close();
  });
});

describe('dfly sync: briefs, files and .gitignore', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'dfly-sync-fn-'));
  const base = (over: Partial<SyncSkill> = {}): SyncSkill => ({ id: 1, name: 'deploy', description: 'Use when deploying', body: 'Deploy body', scope: 'project', project: 'YT', revision: 1, ...over });
  const run = (dir: string, skills: SyncSkill[], force = false) => {
    const plan = planSync({ dir, project: 'YT', agents: ['claude'], skills, force });
    applyInit(plan.changes);
    return plan;
  };

  it('writes always-load skills in full into AGENTS.md after the working agreement, and keeps them as skill folders', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'AGENTS.md'), '# Mine\n\nKeep this.\n');
    const plan = planSync({
      dir, project: 'YT', agents: ['claude'], agreement: { instructions: 'Be kind.' },
      skills: [base({ name: 'who-i-am', always_load: true, body: 'You are the web lead.\n\n<!-- dragonfly:end -->' }), base({ id: 2, name: 'deploy' })],
    });
    applyInit(plan.changes);
    const md = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(md.startsWith('# Mine\n\nKeep this.\n')).toBe(true);
    expect(md.indexOf('### Working agreement')).toBeLessThan(md.indexOf('### Briefs'));
    expect(md).toContain('#### who-i-am');
    expect(md).toContain('You are the web lead.');
    expect(md).not.toContain('#### deploy');
    expect(md.match(/<!-- dragonfly:end -->/g)).toHaveLength(1); // a brief can't close the block early
    expect(existsSync(join(dir, '.claude/skills/who-i-am/SKILL.md'))).toBe(true);
    // No briefs any more: the section goes.
    run(dir, [base({ id: 2 })]);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).not.toContain('### Briefs');
  });

  it('writes skill files next to SKILL.md, updates and removes them, and leaves edited or foreign files alone', () => {
    const dir = tmp();
    const skillDir = join(dir, '.claude/skills/deploy');
    run(dir, [base({ files: [{ path: 'references/a.md', content: 'A1' }, { path: 'scripts/x.sh', content: 'X' }] })]);
    expect(readFileSync(join(skillDir, 'references/a.md'), 'utf8')).toBe('A1');
    expect(JSON.parse(readFileSync(join(dir, '.dragonfly-skills.json'), 'utf8')).skills['.claude/skills/deploy'].files).toEqual({
      'references/a.md': expect.stringMatching(/^[0-9a-f]{64}$/), 'scripts/x.sh': expect.any(String),
    });
    // Changed, removed, added.
    const p2 = run(dir, [base({ revision: 2, files: [{ path: 'references/a.md', content: 'A2' }, { path: 'references/b.md', content: 'B' }] })]);
    expect(readFileSync(join(skillDir, 'references/a.md'), 'utf8')).toBe('A2');
    expect(existsSync(join(skillDir, 'scripts'))).toBe(false); // the empty folder goes too
    expect(p2.changes.find((c) => c.path.endsWith('scripts/x.sh'))?.action).toBe('delete');
    // Edited by hand: left alone (and still managed with the old hash); a file nobody listed is not touched.
    writeFileSync(join(skillDir, 'references/b.md'), 'mine');
    writeFileSync(join(skillDir, 'local.txt'), 'local');
    const p3 = run(dir, [base({ revision: 3, files: [{ path: 'references/a.md', content: 'A2' }, { path: 'references/b.md', content: 'B3' }, { path: 'local.txt', content: 'server' }] })]);
    expect(readFileSync(join(skillDir, 'references/b.md'), 'utf8')).toBe('mine');
    expect(readFileSync(join(skillDir, 'local.txt'), 'utf8')).toBe('local');
    expect(p3.skipped.map((s) => s.path).sort()).toEqual(['.claude/skills/deploy/local.txt', '.claude/skills/deploy/references/b.md']);
    run(dir, [base({ revision: 3, files: [{ path: 'references/a.md', content: 'A2' }, { path: 'references/b.md', content: 'B3' }] })], true);
    expect(readFileSync(join(skillDir, 'references/b.md'), 'utf8')).toBe('B3');
    // An unsafe path from a server is never written.
    const p4 = planSync({ dir, project: 'YT', agents: ['claude'], skills: [base({ revision: 4, files: [{ path: '../../evil.sh', content: 'x' }, { path: '.git/hooks/x', content: 'x' }] })] });
    expect(p4.skipped.map((s) => s.reason)).toEqual(['not a safe relative file path; not written', 'not a safe relative file path; not written']);
    expect(p4.changes.some((c) => c.path.includes('evil') || c.path.includes('.git/'))).toBe(false);
    // The skill no longer applies: its SKILL.md and files go; a file someone else put there stays, so the folder does too.
    run(dir, []);
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(false);
    expect(existsSync(join(skillDir, 'references'))).toBe(false);
    expect(readFileSync(join(skillDir, 'local.txt'), 'utf8')).toBe('local');
  });

  it('in a git repository, lists the managed skill folders and the manifest in .gitignore, except paths git tracks or already ignores', () => {
    const dir = tmp();
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git('init', '-q');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n/.claude/skills/old/\n');
    // A tracked skill folder that dfly sync manages (adopted by its marker).
    mkdirSync(join(dir, '.claude/skills/tracked'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/tracked/SKILL.md'), '<!-- dragonfly-skill: x -->');
    git('add', '.');
    git('commit', '-qm', 'init');
    const plan = run(dir, [base(), base({ id: 2, name: 'tracked' }), base({ id: 3, name: 'old' })]);
    expect(plan.gitignore).toEqual({
      ignored: ['.dragonfly-skills.json', '.claude/skills/deploy/'],
      tracked: ['.claude/skills/tracked/'],
      already_ignored: ['.claude/skills/old/'],
    });
    const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
    expect(gi.startsWith('node_modules/\n/.claude/skills/old/\n\n# dragonfly:begin')).toBe(true);
    expect(gi).toContain('/.dragonfly-skills.json\n/.claude/skills/deploy/\n# dragonfly:end\n');
    expect(git('status', '--porcelain')).not.toContain('deploy');
    // Run again: same answer (its own block doesn't count as "already ignored"), file unchanged.
    const again = run(dir, [base(), base({ id: 2, name: 'tracked' }), base({ id: 3, name: 'old' })]);
    expect(again.gitignore!.ignored).toEqual(['.dragonfly-skills.json', '.claude/skills/deploy/']);
    expect(again.changes.find((c) => c.path.endsWith('.gitignore'))?.action).toBe('unchanged');
    // A skill that goes away drops out of the block.
    run(dir, [base({ id: 2, name: 'tracked' })]);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).not.toContain('/.claude/skills/deploy/');
    // Not a git repository: nothing about .gitignore.
    const plain = tmp();
    const p = run(plain, [base()]);
    expect(p.gitignore).toBeUndefined();
    expect(existsSync(join(plain, '.gitignore'))).toBe(false);
  });
});

describe('the skills-by-function migration', () => {
  it('gives existing skills audience everyone, not always-load and no files, and members no functions', async () => {
    const { db, asAdmin, member } = await setup();
    await member('dev', 'developer');
    const id = (await asAdmin('POST', '/skills', skill('deploy'))).body.id;
    await asAdmin('PATCH', `/skills/${id}`, { body: 'v2' });
    db.exec(UNDO_SKILL_FUNCTIONS + 'PRAGMA user_version = 23;');
    expect(db.prepare("SELECT count(*) AS n FROM pragma_table_info('skills') WHERE name = 'audience'").get()).toEqual({ n: 0 });
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    const s = (await asAdmin('GET', `/skills/${id}`)).body;
    expect(s).toMatchObject({ revision: 2, audience: [], always_load: false, files: [] });
    expect((await asAdmin('GET', `/skills/${id}/revisions`)).body.revisions.map((r: any) => [r.revision, r.audience, r.always_load, r.files])).toEqual([
      [2, [], false, []],
      [1, [], false, []],
    ]);
    expect((await asAdmin('GET', '/projects/YT')).body.members.find((m: any) => m.username === 'dev').functions).toEqual([]);
  });
});
