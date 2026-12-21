import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setup } from './helpers.js';

const skill = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `Use when doing ${name}`, body: `# ${name}\n\nSteps for ${name}.`, ...extra });

describe('skills: permissions', () => {
  it('global skills: admins write, every signed-in user reads; project skills: managers write, members read', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'AB', name: 'Alpha' });
    const manager = await member('mia', 'manager');
    const dev = await member('dev', 'developer');
    const outsider = await member('out', '', 'agent'); // no project role at all
    const otherManager = await member('abm', 'manager', 'human', 'AB');

    // Global: only an administrator.
    expect((await manager('POST', '/skills', skill('deploy'))).status).toBe(403);
    const g = await asAdmin('POST', '/skills', skill('deploy'));
    expect(g.status).toBe(201);
    expect(g.body).toMatchObject({ name: 'deploy', scope: 'global', project: null, revision: 1, archived: false, created_by: 'josh', can_edit: true });

    // Project: its managers (and admins), not developers or managers of another project.
    expect((await dev('POST', '/skills', skill('triage', { project: 'YT' }))).status).toBe(403);
    expect((await otherManager('POST', '/skills', skill('triage', { project: 'YT' }))).status).toBe(404); // can't see YT
    const p = await manager('POST', '/skills', skill('triage', { project: 'YT' }));
    expect(p.status).toBe(201);
    expect(p.body).toMatchObject({ scope: 'project', project: 'YT', can_edit: true });
    expect((await asAdmin('POST', '/skills', skill('ab-only', { project: 'AB' }))).status).toBe(201);

    // Reading: global for everyone; project skills only with access to the project.
    const names = async (c: typeof asAdmin, q = '') => (await c('GET', '/skills' + q)).body.skills.map((s: any) => s.name);
    expect(await names(outsider)).toEqual(['deploy']);
    expect(await names(dev)).toEqual(['deploy', 'triage']);
    expect(await names(asAdmin)).toEqual(['deploy', 'ab-only', 'triage']);
    expect((await outsider('GET', `/skills/${p.body.id}`)).status).toBe(404);
    const read = await dev('GET', `/skills/${p.body.id}`);
    expect(read.body).toMatchObject({ body: '# triage\n\nSteps for triage.', can_edit: false });
    expect((await dev('PATCH', `/skills/${p.body.id}`, { body: 'nope' })).status).toBe(403);
    expect((await manager('PATCH', `/skills/${g.body.id}`, { body: 'nope' })).status).toBe(403);
    expect((await manager('GET', '/skills')).body.can_write_global).toBe(false);
    expect((await asAdmin('GET', '/skills')).body.can_write_global).toBe(true);
  });

  it('validates names and descriptions, and refuses a second skill with the same name in a scope', async () => {
    const { asAdmin } = await setup();
    expect((await asAdmin('POST', '/skills', skill('Bad Name'))).status).toBe(400);
    expect((await asAdmin('POST', '/skills', skill('a--b'))).status).toBe(400);
    expect((await asAdmin('POST', '/skills', { ...skill('ok'), description: 'two\nlines' })).status).toBe(400);
    expect((await asAdmin('POST', '/skills', skill('ok'))).status).toBe(201);
    const dup = await asAdmin('POST', '/skills', skill('ok'));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('SKILL_EXISTS');
    // The same name in a project is a different skill (it overrides the global one there).
    expect((await asAdmin('POST', '/skills', skill('ok', { project: 'YT' }))).status).toBe(201);
  });
});

describe('skills: history, archive and the effective set', () => {
  it('keeps every revision, checks expected_revision, and hides archived skills unless asked', async () => {
    const { asAdmin, member } = await setup();
    const dev = await member('dev', 'developer');
    const s = (await asAdmin('POST', '/skills', skill('release', { project: 'YT' }))).body;
    const edited = await asAdmin('PATCH', `/skills/${s.id}`, { body: 'Version 2', expected_revision: 1 });
    expect(edited.body).toMatchObject({ revision: 2, body: 'Version 2' });
    const stale = await asAdmin('PATCH', `/skills/${s.id}`, { body: 'Version 3', expected_revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('REVISION_CONFLICT');
    // A no-op edit doesn't make a revision.
    expect((await asAdmin('PATCH', `/skills/${s.id}`, { body: 'Version 2' })).body.revision).toBe(2);

    const archived = await asAdmin('PATCH', `/skills/${s.id}`, { archived: true });
    expect(archived.body).toMatchObject({ archived: true, revision: 3 });
    expect((await dev('GET', '/skills')).body.skills).toEqual([]);
    expect((await dev('GET', '/skills?archived=true')).body.skills.map((x: any) => x.name)).toEqual(['release']);
    expect((await dev('GET', `/skills/${s.id}`)).body.archived).toBe(true);
    // Archived names stay taken; the error says how to bring it back.
    const again = await asAdmin('POST', '/skills', skill('release', { project: 'YT' }));
    expect(again.status).toBe(409);
    expect(again.body.error.hint).toMatch(/"archived": false/);

    const hist = (await dev('GET', `/skills/${s.id}/revisions`)).body;
    expect(hist.revisions.map((r: any) => [r.revision, r.body, r.archived, r.edited_by])).toEqual([
      [3, 'Version 2', true, 'josh'],
      [2, 'Version 2', false, 'josh'],
      [1, '# release\n\nSteps for release.', false, 'josh'],
    ]);
    const restored = await asAdmin('PATCH', `/skills/${s.id}`, { archived: false });
    expect(restored.body).toMatchObject({ archived: false, revision: 4 });
    // Project skill changes show in the project's event feed.
    const types = (await dev('GET', '/events?project=YT')).body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['skill_saved', 'skill_archived', 'skill_restored']));
  });

  it('?project= gives the skills that apply there: a project skill overrides a global one of the same name', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/skills', skill('deploy'));
    await asAdmin('POST', '/skills', skill('review'));
    const own = (await asAdmin('POST', '/skills', { ...skill('deploy', { project: 'YT' }), body: 'YT deploy' })).body;
    const eff = (await asAdmin('GET', '/skills?project=YT&include_body=true')).body.skills;
    expect(eff.map((s: any) => [s.name, s.scope, s.body])).toEqual([
      ['review', 'global', '# review\n\nSteps for review.'],
      ['deploy', 'project', 'YT deploy'],
    ]);
    expect((await asAdmin('GET', '/skills?project=YT')).body.skills[0].body).toBeUndefined();
    expect((await asAdmin('GET', '/skills?project=YT&scope=project')).body.skills.map((s: any) => s.name)).toEqual(['deploy']);
    expect((await asAdmin('GET', '/skills?scope=global')).body.skills.map((s: any) => s.name)).toEqual(['deploy', 'review']);
    // Archiving the project skill brings the global one back into effect.
    await asAdmin('PATCH', `/skills/${own.id}`, { archived: true });
    expect((await asAdmin('GET', '/skills?project=YT')).body.skills.map((s: any) => `${s.scope}:${s.name}`)).toEqual(['global:deploy', 'global:review']);
  });
});

describe('project working agreement', () => {
  it('managers set it, get_project returns it with the skills that apply, and earlier text stays in the event log', async () => {
    const { asAdmin, member } = await setup();
    const manager = await member('mia', 'manager');
    const dev = await member('dev', 'developer');
    const empty = (await dev('GET', '/projects/YT')).body;
    expect(empty.working_agreement).toEqual({ instructions: '', definition_of_done: '', no_go_areas: '', updated_at: null, updated_by: null });
    expect(empty.skills).toEqual([]);

    expect((await dev('PATCH', '/projects/YT', { working_agreement: { instructions: 'x' } })).status).toBe(403);
    const set = await manager('PATCH', '/projects/YT', {
      working_agreement: { instructions: 'Run `npm test` first.', definition_of_done: '- [ ] tests pass\n- [ ] docs updated', no_go_areas: 'Never touch `deploy/`.' },
    });
    expect(set.status).toBe(200);
    await manager('PATCH', '/projects/YT', { working_agreement: { instructions: 'Run `npm test` and `npm run typecheck` first.' } });
    await asAdmin('POST', '/skills', skill('deploy'));

    const p = (await dev('GET', '/projects/YT')).body;
    expect(p.working_agreement).toMatchObject({
      instructions: 'Run `npm test` and `npm run typecheck` first.',
      definition_of_done: '- [ ] tests pass\n- [ ] docs updated',
      no_go_areas: 'Never touch `deploy/`.',
      updated_by: 'mia',
    });
    expect(p.working_agreement.updated_at).toBeTruthy();
    expect(p.skills).toEqual([{ name: 'deploy', description: 'Use when doing deploy', scope: 'global', id: expect.any(Number), audience: [], always_load: false }]);

    const ev = (await dev('GET', '/events?project=YT')).body.events.filter((e: any) => e.type === 'agreement_updated');
    expect(ev.map((e: any) => [e.field, e.old ?? '', e.new])).toEqual([
      ['instructions', '', 'Run `npm test` first.'],
      ['definition_of_done', '', '- [ ] tests pass\n- [ ] docs updated'],
      ['no_go_areas', '', 'Never touch `deploy/`.'],
      ['instructions', 'Run `npm test` first.', 'Run `npm test` and `npm run typecheck` first.'],
    ]);
  });

  it('one PATCH sets flow settings and the working agreement together; get_project returns both', async () => {
    const { member } = await setup();
    const manager = await member('mia', 'manager');
    const dev = await member('dev', 'developer');
    expect((await dev('PATCH', '/projects/YT', { require_ready: true, working_agreement: { instructions: 'x' } })).status).toBe(403);
    const r = await manager('PATCH', '/projects/YT', {
      wip_limits: { assigned: 2, review: 1 },
      wip_mode: 'enforce',
      require_ready: true,
      working_agreement: { definition_of_done: '- [ ] reviewed' },
    });
    expect(r.status).toBe(200);
    const p = (await dev('GET', '/projects/YT')).body;
    expect(p.flow).toMatchObject({ wip_limits: { assigned: 2, review: 1 }, wip_mode: 'enforce', require_ready: true });
    expect(p.working_agreement).toMatchObject({ instructions: '', definition_of_done: '- [ ] reviewed', updated_by: 'mia' });
    const types = (await dev('GET', '/events?project=YT')).body.events.map((e: any) => `${e.type}:${e.field}`);
    expect(types).toEqual(expect.arrayContaining(['project_updated:wip_limits', 'project_updated:wip_mode', 'project_updated:require_ready', 'agreement_updated:definition_of_done']));
  });
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => close?.());

describe('skills over MCP', () => {
  async function connect(app: any, token: string, query = '') {
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = app.server.address().port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  }
  const parse = (r: any) => JSON.parse(r.content[0].text);

  it('list_skills, get_skill and save_skill (gated by role), and get_project carries the agreement', async () => {
    const { app, asAdmin, admin } = await setup();
    await asAdmin('PATCH', '/projects/YT', { working_agreement: { definition_of_done: '- [ ] e2e green' } });
    const c = await connect(app, admin);
    const tools = (await c.listTools()).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_skills?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_skill?.annotations?.readOnlyHint).toBe(true);
    expect(byName.save_skill?.annotations?.readOnlyHint).toBe(false);
    expect(tools).toHaveLength(75); // the README's tool count
    // update_project takes the flow settings and the working agreement in one call.
    const up = parse(await c.callTool({ name: 'update_project', arguments: { project: 'YT', require_ready: true, working_agreement: { no_go_areas: 'No force pushes.' } } }));
    expect(up.flow.require_ready).toBe(true);
    expect(up.working_agreement).toMatchObject({ definition_of_done: '- [ ] e2e green', no_go_areas: 'No force pushes.' });

    const made = parse(await c.callTool({ name: 'save_skill', arguments: skill('deploy') }));
    expect(made).toMatchObject({ name: 'deploy', revision: 1, scope: 'global' });
    const edited = parse(await c.callTool({ name: 'save_skill', arguments: { name: 'deploy', body: 'New body', expected_revision: 1 } }));
    expect(edited).toMatchObject({ revision: 2, body: 'New body' });
    parse(await c.callTool({ name: 'save_skill', arguments: { ...skill('deploy'), project: 'YT', body: 'YT body' } }));
    const got = parse(await c.callTool({ name: 'get_skill', arguments: { name: 'deploy', project: 'YT' } }));
    expect(got).toMatchObject({ scope: 'project', body: 'YT body' });
    const list = parse(await c.callTool({ name: 'list_skills', arguments: { project: 'YT' } }));
    expect(list.skills.map((s: any) => s.scope)).toEqual(['project']);
    const proj = parse(await c.callTool({ name: 'get_project', arguments: { project: 'YT' } }));
    expect(proj.working_agreement.definition_of_done).toBe('- [ ] e2e green');
    await c.close();
  });

  it('a developer reads skills but save_skill is refused; skills are MCP prompts', async () => {
    const { app, asAdmin } = await setup();
    await asAdmin('POST', '/users', { username: 'dev', kind: 'agent' });
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev', role: 'developer' });
    const devTok = (await asAdmin('POST', '/tokens', { username: 'dev', name: 't', scopes: ['read', 'write'] })).body.token;
    await asAdmin('POST', '/skills', skill('deploy'));
    await asAdmin('POST', '/skills', { ...skill('triage', { project: 'YT' }), body: 'Triage body' });
    const c = await connect(app, devTok);
    const refused = await c.callTool({ name: 'save_skill', arguments: { ...skill('mine'), project: 'YT' } });
    expect(refused.isError).toBe(true);
    expect(parse(refused).error.code).toBe('FORBIDDEN');

    const prompts = (await c.listPrompts()).prompts;
    expect(prompts.map((p) => p.name).sort()).toEqual(['deploy', 'yt-triage']);
    const pr = await c.getPrompt({ name: 'yt-triage', arguments: { request: 'YT-4' } });
    const text = (pr.messages[0]!.content as any).text as string;
    expect(text).toContain('Triage body');
    expect(text).toContain('Request: YT-4');
    await expect(c.getPrompt({ name: 'nope' })).rejects.toThrow(/No skill prompt/);
    await c.close();
  });

  it('/mcp?project=KEY offers that project\'s skills under their bare names', async () => {
    const { app, admin, asAdmin } = await setup();
    await asAdmin('POST', '/skills', skill('deploy'));
    await asAdmin('POST', '/skills', skill('triage', { project: 'YT' }));
    const c = await connect(app, admin, '?project=YT');
    expect((await c.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(['deploy', 'triage']);
    await c.close();
  });
});
