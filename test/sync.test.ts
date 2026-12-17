import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFEST_FILE, applyInit, parseAgents, planInit, planSync, skillFile, type SyncSkill } from '../src/agentinit.js';
import { setup } from './helpers.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dfly-sync-'));
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');
const all = parseAgents('all');
const sk = (name: string, extra: Partial<SyncSkill> = {}): SyncSkill => ({
  id: 1, name, description: `Use when doing ${name}`, body: `Steps for ${name}.`, scope: 'global', project: null, revision: 1, ...extra,
});
const sync = (dir: string, skills: SyncSkill[], extra: Partial<Parameters<typeof planSync>[0]> = {}) => {
  const plan = planSync({ dir, project: 'YT', agents: all, skills, ...extra });
  applyInit(plan.changes);
  return plan;
};
const changed = (plan: ReturnType<typeof planSync>, dir: string) =>
  plan.changes.filter((c) => c.action !== 'unchanged').map((c) => `${c.action} ${c.path.slice(dir.length + 1)}`).sort();

describe('dfly sync', () => {
  it('writes each skill as SKILL.md (frontmatter name and description, then the body) in Claude Code and .agents folders', () => {
    const dir = tmp();
    const plan = sync(dir, [sk('deploy', { description: 'Deploy: "carefully" #1' }), sk('triage', { id: 2, scope: 'project', project: 'YT', revision: 3 })]);
    expect(changed(plan, dir)).toEqual([
      'create .agents/skills/deploy/SKILL.md', 'create .agents/skills/triage/SKILL.md',
      'create .claude/skills/deploy/SKILL.md', 'create .claude/skills/triage/SKILL.md',
      `create ${MANIFEST_FILE}`, 'create AGENTS.md',
    ]);
    const md = read(dir, '.claude/skills/deploy/SKILL.md');
    expect(md).toMatch(/^---\nname: deploy\ndescription: "Deploy: \\"carefully\\" #1"\n---\n\n<!-- dragonfly-skill:/);
    expect(md.trimEnd().endsWith('Steps for deploy.')).toBe(true);
    expect(read(dir, '.agents/skills/triage/SKILL.md')).toContain('YT skill 2, revision 3');
    expect(Object.keys(JSON.parse(read(dir, MANIFEST_FILE)).skills)).toEqual([
      '.agents/skills/deploy', '.agents/skills/triage', '.claude/skills/deploy', '.claude/skills/triage',
    ]);
    // Cursor has no documented project skill folder; Codex and Gemini share .agents/skills.
    const only = planSync({ dir: tmp(), project: 'YT', agents: parseAgents('cursor'), skills: [sk('deploy')] });
    expect(only.changes.map((c) => c.path.split('/').pop())).toEqual(['AGENTS.md']); // no skill folders, so no manifest
    const codex = planSync({ dir: tmp(), project: 'YT', agents: parseAgents('codex,gemini'), skills: [sk('deploy')] });
    expect(codex.changes.filter((c) => c.path.endsWith('SKILL.md'))).toHaveLength(1);
  });

  it('is idempotent, updates changed skills, and removes archived ones, but only its own folders', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.claude/skills/mine'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/mine/SKILL.md'), '---\nname: mine\ndescription: hand-written\n---\nMine.\n');
    sync(dir, [sk('deploy'), sk('triage', { id: 2 })]);
    expect(changed(planSync({ dir, project: 'YT', agents: all, skills: [sk('deploy'), sk('triage', { id: 2 })] }), dir)).toEqual([]);

    // triage edited (revision 2), deploy archived (no longer listed).
    const plan = sync(dir, [sk('triage', { id: 2, revision: 2, body: 'New steps.' })]);
    expect(changed(plan, dir)).toEqual([
      'delete .agents/skills/deploy/SKILL.md', 'delete .claude/skills/deploy/SKILL.md',
      'update .agents/skills/triage/SKILL.md', 'update .claude/skills/triage/SKILL.md', `update ${MANIFEST_FILE}`,
    ]);
    expect(existsSync(join(dir, '.claude/skills/deploy'))).toBe(false);
    expect(read(dir, '.claude/skills/triage/SKILL.md')).toContain('New steps.');
    expect(read(dir, '.claude/skills/mine/SKILL.md')).toContain('Mine.'); // never touched
    expect(Object.keys(JSON.parse(read(dir, MANIFEST_FILE)).skills)).toEqual(['.agents/skills/triage', '.claude/skills/triage']);
  });

  it('leaves a hand-written skill with the same name alone, and a managed skill someone edited (unless --force)', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.agents/skills/deploy'), { recursive: true });
    writeFileSync(join(dir, '.agents/skills/deploy/SKILL.md'), 'mine');
    const first = sync(dir, [sk('deploy'), sk('triage', { id: 2 })]);
    expect(first.skipped).toEqual([{ path: '.agents/skills/deploy', reason: expect.stringMatching(/did not write/) }]);
    expect(read(dir, '.agents/skills/deploy/SKILL.md')).toBe('mine');
    expect(JSON.parse(read(dir, MANIFEST_FILE)).skills['.agents/skills/deploy']).toBeUndefined();

    writeFileSync(join(dir, '.claude/skills/triage/SKILL.md'), read(dir, '.claude/skills/triage/SKILL.md') + '\nLocal note.\n');
    const upd = sync(dir, [sk('deploy'), sk('triage', { id: 2, revision: 2, body: 'v2' })]);
    expect(upd.skipped.map((s) => s.path)).toContain('.claude/skills/triage');
    expect(read(dir, '.claude/skills/triage/SKILL.md')).toContain('Local note.');
    expect(read(dir, '.agents/skills/triage/SKILL.md')).toContain('v2');
    // Archived while edited locally: left in place, no longer managed.
    const gone = sync(dir, [sk('deploy')]);
    expect(gone.skipped.map((s) => s.path)).toContain('.claude/skills/triage');
    expect(existsSync(join(dir, '.claude/skills/triage/SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, '.agents/skills/triage'))).toBe(false);
    expect(JSON.parse(read(dir, MANIFEST_FILE)).skills['.claude/skills/triage']).toBeUndefined();

    // --force replaces an edited managed file.
    const d2 = tmp();
    sync(d2, [sk('a')]);
    writeFileSync(join(d2, '.claude/skills/a/SKILL.md'), 'changed');
    sync(d2, [sk('a', { revision: 2 })], { force: true });
    expect(read(d2, '.claude/skills/a/SKILL.md')).toContain('revision 2');
  });

  it('adopts a folder whose SKILL.md carries the dfly sync marker (manifest lost), and ignores manifest entries outside skill folders', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.claude/skills/deploy'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/deploy/SKILL.md'), skillFile(sk('deploy')));
    writeFileSync(join(dir, 'SKILL.md'), 'keep');
    writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ skills: { '.': { id: 9, name: 'x', revision: 1, sha256: 'x' }, 'src/../..': { id: 9, name: 'x', revision: 1, sha256: 'x' } } }));
    const plan = sync(dir, [sk('deploy', { revision: 2 })], { agents: parseAgents('claude') });
    expect(plan.skipped).toEqual([]);
    expect(read(dir, '.claude/skills/deploy/SKILL.md')).toContain('revision 2');
    expect(read(dir, 'SKILL.md')).toBe('keep');
  });

  it('puts the working agreement in the managed AGENTS.md block and keeps the rest of the file', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n\nOur own rules.\n');
    sync(dir, [], {
      agreement: { instructions: 'Run `npm test`.', definition_of_done: '- [ ] tests pass', no_go_areas: 'No `deploy/`. <!-- dragonfly:end --> sneaky' },
    });
    const text = read(dir, 'AGENTS.md');
    expect(text).toMatch(/^# Agents\n\nOur own rules\.\n\n<!-- dragonfly:begin -->/);
    expect(text).toContain('### Working agreement for YT');
    expect(text).toContain('#### Instructions\n\nRun `npm test`.');
    expect(text).toContain('#### Definition of done\n\n- [ ] tests pass');
    expect(text).toContain('#### No-go areas\n\nNo `deploy/`.');
    expect(text.match(/dragonfly:end/g)).toHaveLength(1);
    expect(existsSync(join(dir, MANIFEST_FILE))).toBe(false); // nothing to manage yet

    // An empty agreement drops the section; a second identical run changes nothing.
    sync(dir, []);
    expect(read(dir, 'AGENTS.md')).not.toContain('Working agreement');
    expect(changed(planSync({ dir, project: 'YT', agents: all, skills: [] }), dir)).toEqual([]);
  });

  it('dfly init (planInit with the agreement) records the agents, which sync then uses', () => {
    const dir = tmp();
    applyInit(planInit({ dir, url: 'https://df.example.com', profile: 'p', project: 'YT', agents: parseAgents('claude'), agreement: { instructions: 'Be kind.' } }));
    expect(JSON.parse(read(dir, '.dragonfly.json')).agents).toEqual(['claude']);
    expect(read(dir, 'AGENTS.md')).toContain('Be kind.');
  });

  it('works on what the server returns for get_project and the project\'s skills', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/skills', { name: 'deploy', description: 'Deploy it', body: 'Global deploy' });
    await asAdmin('POST', '/skills', { name: 'deploy', description: 'Deploy YT', body: 'YT deploy', project: 'YT' });
    const old = (await asAdmin('POST', '/skills', { name: 'old', description: 'Old', body: 'Old', project: 'YT' })).body;
    await asAdmin('PATCH', '/projects/YT', { working_agreement: { definition_of_done: '- [ ] verified' } });
    const fetch = async () => ({
      skills: (await asAdmin('GET', '/skills?project=YT&include_body=true')).body.skills as SyncSkill[],
      agreement: (await asAdmin('GET', '/projects/YT')).body.working_agreement,
    });
    const dir = tmp();
    sync(dir, ...(await fetch().then((d) => [d.skills, { agreement: d.agreement }] as const)));
    expect(read(dir, '.claude/skills/deploy/SKILL.md')).toContain('YT deploy');
    expect(read(dir, '.agents/skills/old/SKILL.md')).toContain('Old');
    expect(read(dir, 'AGENTS.md')).toContain('- [ ] verified');

    await asAdmin('PATCH', `/skills/${old.id}`, { archived: true });
    const d = await fetch();
    sync(dir, d.skills, { agreement: d.agreement });
    expect(existsSync(join(dir, '.agents/skills/old'))).toBe(false);
    expect(existsSync(join(dir, '.claude/skills/old'))).toBe(false);
    expect(changed(planSync({ dir, project: 'YT', agents: all, skills: d.skills, agreement: d.agreement }), dir)).toEqual([]);
  });
});
