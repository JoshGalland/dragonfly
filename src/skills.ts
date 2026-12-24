// Skills: instructions an agent loads when its description matches the task (the Agent Skills format: a name, a
// one-line description, and a Markdown body, plus optional extra text files). A skill is global or belongs to one
// project. Global skills are written by administrators, a project's skills by its managers and, where the project's
// knowledge_edits is direct (DF-56), by its developers for everyone or for one of their own functions; anyone who can
// see the project reads them (global: any signed-in user). Nothing is deleted: skills are archived, and every revision is kept
// in skill_revisions together with the files it had (skill_revision_files, contents in skill_blobs).
//
// Skills by function: each project member has zero or more functions (lead, web, ios...), next to the permission role.
// A skill's audience is everyone (an empty list) or a list of functions; it applies to someone when the audience is
// empty or shares a function with theirs on that project. The audience is about relevance, not access: anyone who can
// read a skill can still open it. Lists that ask for the effective set of a project (audience=mine, the default with a
// project), get_project, MCP prompts, dfly sync and the runner's brief give only the skills that apply to the caller.
// An always-load skill (a brief) is read in full at session start instead of on demand.
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import type * as S from './schemas.js';
import { SKILL_FILES_MAX, SKILL_FILES_TOTAL_MAX, SKILL_FILE_MAX } from './schemas.js';
import type { Actor, Service, Warning } from './service.js';
import { cleanTags, diffRevisions, takeCost, type DiffBudget, type RevisionDiff, type RevisionSide } from './knowledge.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

export interface SkillFileInfo {
  path: string;
  /** Bytes (UTF-8). */
  size: number;
}
export interface SkillUsage {
  /** get_skill loads in the last 7 and 30 days. */
  loads_7d: number;
  loads_30d: number;
  /** dfly sync pulls in the last 7 and 30 days. */
  syncs_7d: number;
  syncs_30d: number;
  last_loaded_at: string | null;
  last_loaded_by: string | null;
  last_synced_at: string | null;
}

export interface SkillDto {
  id: number;
  name: string;
  description: string;
  scope: 'global' | 'project';
  project: string | null;
  /** Functions the skill is for; empty means everyone. */
  audience: string[];
  /** A brief: read in full at session start. */
  always_load: boolean;
  /** What it is about, the same tags as on Brain entries and tickets. */
  tags: string[];
  revision: number;
  archived: boolean;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  /** Whether you may edit it. */
  can_edit: boolean;
  /** Whether you may archive or restore it: under direct edits, that takes every function it is for. */
  can_archive: boolean;
  /** The skill's extra files at this revision (get one with GET /skills/:id?file=PATH). */
  files: SkillFileInfo[];
  usage: SkillUsage;
  body?: string;
}

const SELECT = `SELECT s.*, p.key AS project_key, cu.username AS created_by_name, uu.username AS updated_by_name
  FROM skills s LEFT JOIN projects p ON p.id = s.project_id
  JOIN users cu ON cu.id = s.created_by JOIN users uu ON uu.id = s.updated_by`;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const parseList = (v: unknown): string[] => {
  if (typeof v !== 'string') return [];
  try {
    const out = JSON.parse(v);
    return Array.isArray(out) ? out.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const noUsage = (): SkillUsage => ({ loads_7d: 0, loads_30d: 0, syncs_7d: 0, syncs_30d: 0, last_loaded_at: null, last_loaded_by: null, last_synced_at: null });

export class SkillService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  private project(actor: Actor, key: string): Row {
    const p = this.db.prepare('SELECT id, key FROM projects WHERE key = ? COLLATE NOCASE').get(key) as Row | undefined;
    if (!p || !this.svc.roles(actor).has(p.id)) throw notFound('Project', key, 'List your projects with GET /api/v1/projects.');
    return p;
  }

  // ---- member functions ------------------------------------------------------------------------------------------

  /**
   * A user's functions per project id. Like roles, membership of a parent project carries down: a subproject's
   * functions are those of the user's memberships on it and on its ancestors, together.
   */
  functionsByProject(userId: number): Map<number, string[]> {
    const direct = new Map<number, string[]>();
    for (const m of this.db.prepare('SELECT project_id, functions FROM memberships WHERE user_id = ?').all(userId) as Row[]) direct.set(m.project_id, parseList(m.functions));
    const out = new Map<number, string[]>();
    if (![...direct.values()].some((l) => l.length)) return out;
    const projects = this.db.prepare('SELECT id, parent_id FROM projects').all() as Row[];
    const parent = new Map(projects.map((p) => [p.id as number, p.parent_id as number | null]));
    for (const p of projects) {
      const set = new Set<string>();
      for (let id: number | null | undefined = p.id, hops = 0; id && hops < 50; id = parent.get(id), hops++) for (const f of direct.get(id) ?? []) set.add(f);
      if (set.size) out.set(p.id, [...set].sort());
    }
    return out;
  }

  /** A user's functions on one project (with those inherited from parent projects). */
  functionsOn(userId: number, projectId: number): string[] {
    return this.functionsByProject(userId).get(projectId) ?? [];
  }

  /** Set a member's functions (the caller has checked they manage the project and that the membership exists). */
  setMemberFunctions(actor: Actor, projectId: number, user: Row, functions: string[]) {
    const cur = this.db.prepare('SELECT functions FROM memberships WHERE project_id = ? AND user_id = ?').get(projectId, user.id) as Row | undefined;
    const old = parseList(cur?.functions);
    if (sameList(old, functions)) return;
    this.db.prepare('UPDATE memberships SET functions = ? WHERE project_id = ? AND user_id = ?').run(JSON.stringify(functions), projectId, user.id);
    this.svc.projectEvent(actor, projectId, 'member_set', 'functions', old.join(', '), functions.join(', '), { username: user.username, functions });
  }

  /** A member row's functions column as a list. */
  static functionsOf(row: Row): string[] {
    return parseList(row.functions);
  }

  // ---- permissions -----------------------------------------------------------------------------------------------

  /** Whether the actor may write every skill in this scope (null: global). Also who may decide proposals (src/proposals.ts). */
  canEdit(actor: Actor, projectId: number | null, roles = this.svc.roles(actor)): boolean {
    if (!actor.scopes.includes('write')) return false;
    if (projectId === null) return actor.isAdmin && actor.scopes.includes('admin');
    return (roles.get(projectId) ?? 0) >= ROLES.manager;
  }

  /**
   * Whether the actor writes every skill in the scope outright. Where agents edit directly (knowledge_edits: direct) that
   * is people only: a manager agent then works under the same audience rules as other agents, and keeps the rest.
   */
  private writesAll(actor: Actor, projectId: number | null, roles = this.svc.roles(actor)): boolean {
    return this.canEdit(actor, projectId, roles) && !(projectId !== null && actor.kind === 'agent' && this.svc.knowledge.mode(projectId) === 'direct');
  }

  /** Whether the actor may edit a skill as it is: `direct` opens those for everyone, or for one of their own functions. */
  mayWrite(actor: Actor, projectId: number | null, audience: string[], roles = this.svc.roles(actor)): boolean {
    if (this.writesAll(actor, projectId, roles)) return true;
    if (projectId === null || !this.svc.knowledge.isDeveloper(actor, projectId, roles) || !this.svc.knowledge.direct(actor, projectId)) return false;
    return !audience.length || audience.some((f) => this.functionsOn(actor.id, projectId).includes(f));
  }

  /**
   * Refuse unless the actor may write a skill, and take its audience from `from` (null: a new skill) to `to`. Under
   * `direct` they add and remove only functions they hold themselves, and only a manager narrows a skill that was for
   * everyone: nobody hands their text to another function, or takes a skill away from one. Archiving or restoring
   * (`moves`) takes it from, or gives it to, everyone it is for, so it asks for all of their functions. And nobody drops
   * their own function from a skill shared with others: what they wrote would stay with those others alone.
   */
  private requireWrite(actor: Actor, projectId: number | null, projectKey: string | null, from: string[] | null, to: string[], moves = false) {
    this.svc.need(actor, 'write');
    if (this.writesAll(actor, projectId)) return;
    const suggest = 'Suggest it with propose_skill_change; a person who manages the project decides.';
    if (projectId === null || !this.svc.knowledge.isDeveloper(actor, projectId) || !this.svc.knowledge.direct(actor, projectId)) return this.requireEdit(actor, projectId, projectKey);
    const mine = this.functionsOn(actor.id, projectId);
    const yours = mine.length ? `your functions there are ${mine.join(', ')}` : 'you have no functions there';
    if (from && !this.mayWrite(actor, projectId, from)) throw forbidden(`This skill is for ${from.join(', ')} on ${projectKey}, and ${yours}`, `You change skills for everyone or for one of your own functions. ${suggest}`);
    if (from && !from.length && to.length && !this.canEdit(actor, projectId)) throw forbidden(`This skill is for everyone on ${projectKey}; only a manager narrows who gets it`, `Make a new skill for your function instead. ${suggest}`);
    if (from && moves && !from.length && !this.canEdit(actor, projectId)) throw forbidden(`This skill is for everyone on ${projectKey}; only a manager archives or restores it`, suggest);
    const others = (from ?? []).filter((f) => !mine.includes(f));
    if (others.length && moves) throw forbidden(`This skill is also for ${others.join(', ')} on ${projectKey}, and ${yours}`, `You archive or restore a skill when you hold every function it is for. ${suggest}`);
    if (others.length && from!.some((f) => !to.includes(f) && mine.includes(f)))
      throw forbidden(`This skill is shared with ${others.join(', ')} on ${projectKey}: your function stays on it`, `Edit its text for all of them, or make a new skill for your function. ${suggest}`);
    const moved = [...to.filter((f) => !(from ?? []).includes(f)), ...(from ?? []).filter((f) => !to.includes(f))].filter((f) => !mine.includes(f));
    if (moved.length)
      throw forbidden(`This would ${from ? 'change who gets the skill for' : 'make a skill for'} ${[...new Set(moved)].join(', ')} on ${projectKey}, and ${yours}`, `You add and remove only functions you hold. ${suggest}`);
  }

  private overridesGlobal(name: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM skills WHERE project_id IS NULL AND name = ? AND archived_at IS NULL').get(name);
  }

  /**
   * A project skill replaces the global one of the same name, so making, changing or archiving one is a way to change what
   * a global skill says there. Only those who manage the project may; direct edits don't allow it.
   */
  private refuseOverride(actor: Actor, projectId: number | null, name: string) {
    if (projectId === null || this.canEdit(actor, projectId) || !this.overridesGlobal(name)) return;
    throw forbidden(`'${name}' is a global skill: the project's skill of that name replaces it here, which only a project manager may do or change`, 'Pick another name, or suggest it with propose_skill_change.');
  }

  /** For a global skill that is new or back: projects whose own skill of that name replaces it, so it won't reach them. */
  private replacedIn(projectId: number | null, name: string): Warning[] {
    if (projectId !== null) return [];
    const keys = (this.db.prepare('SELECT p.key FROM skills s JOIN projects p ON p.id = s.project_id WHERE s.name = ? AND s.archived_at IS NULL ORDER BY p.key').all(name) as Row[]).map((r) => r.key as string);
    return keys.length
      ? [{ code: 'REPLACED_IN_PROJECT', message: `${keys.join(', ')} ${keys.length === 1 ? 'has its' : 'have their'} own skill named '${name}', which replaces this one there`, hint: 'Read it: it may have been written without this one in mind. Archive it, or give one of them another name.' }]
      : [];
  }

  private requireEdit(actor: Actor, projectId: number | null, projectKey: string | null) {
    this.svc.need(actor, 'write');
    if (projectId === null) {
      if (!this.canEdit(actor, null))
        throw forbidden('Only administrators can write global skills', 'Use an admin token, or ask an administrator. Project managers can write skills for their project (pass project).');
      return;
    }
    if (!this.canEdit(actor, projectId))
      throw forbidden(
        `You need the manager role on ${projectKey} to write its skills`,
        actor.run ? "A run's token never changes skills." : 'Suggest the change with propose_skill_change. A person who manages the project can also let its developers edit skills directly (knowledge_edits: direct).',
      );
  }

  // ---- files and usage -------------------------------------------------------------------------------------------

  /** Current files (path and size) of these skills, by skill id. */
  private filesOf(ids: number[]): Map<number, SkillFileInfo[]> {
    const out = new Map<number, SkillFileInfo[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT f.skill_id, f.path, b.size FROM skill_revision_files f JOIN skills s ON s.id = f.skill_id AND s.revision = f.revision
         JOIN skill_blobs b ON b.sha256 = f.sha256 WHERE f.skill_id IN (${ids.map(() => '?').join(',')}) ORDER BY f.path`,
      )
      .all(...ids) as Row[];
    for (const r of rows) {
      if (!out.has(r.skill_id)) out.set(r.skill_id, []);
      out.get(r.skill_id)!.push({ path: r.path, size: r.size });
    }
    return out;
  }

  /** The files a skill had at a revision, with their contents. */
  private revisionFiles(skillId: number, revision: number): { path: string; size: number; sha256: string; content: string }[] {
    return this.db
      .prepare('SELECT f.path, f.sha256, b.size, b.content FROM skill_revision_files f JOIN skill_blobs b ON b.sha256 = f.sha256 WHERE f.skill_id = ? AND f.revision = ? ORDER BY f.path')
      .all(skillId, revision) as any[];
  }

  private writeRevisionFiles(skillId: number, revision: number, files: Map<string, string>) {
    const blob = this.db.prepare('INSERT INTO skill_blobs (sha256, content, size) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING');
    const link = this.db.prepare('INSERT INTO skill_revision_files (skill_id, revision, path, sha256) VALUES (?, ?, ?, ?)');
    for (const [path, content] of files) {
      const h = sha(content);
      blob.run(h, content, bytes(content));
      link.run(skillId, revision, path, h);
    }
  }

  /** Apply a files patch to a file set and check the limits. */
  private patchFiles(cur: Map<string, string>, patch: { path: string; content: string | null }[] | undefined): Map<string, string> {
    const next = new Map(cur);
    for (const f of patch ?? []) {
      if (f.content === null) next.delete(f.path);
      else next.set(f.path, f.content);
    }
    const lower = new Map<string, string>();
    for (const [path, content] of next) {
      const clash = lower.get(path.toLowerCase());
      if (clash && clash !== path) throw invalid('files', `Files "${clash}" and "${path}" differ only in case`, 'Use one spelling: some file systems treat them as the same file.');
      lower.set(path.toLowerCase(), path);
      for (const other of next.keys())
        if (other.toLowerCase().startsWith(path.toLowerCase() + '/')) throw invalid('files', `"${path}" is a file and also the folder of "${other}"`, 'Rename one of them.');
      if (bytes(content) > SKILL_FILE_MAX) throw invalid('files', `File "${path}" is ${bytes(content)} bytes; the limit is ${SKILL_FILE_MAX} per file`, 'Split it, or link to the full text instead.');
    }
    if (next.size > SKILL_FILES_MAX) throw invalid('files', `A skill can have at most ${SKILL_FILES_MAX} files (this would have ${next.size})`, 'Combine files, or remove some with {path, content: null}.');
    const total = [...next.values()].reduce((n, c) => n + bytes(c), 0);
    if (total > SKILL_FILES_TOTAL_MAX) throw invalid('files', `A skill's files can be at most ${SKILL_FILES_TOTAL_MAX} bytes together (this would be ${total})`, 'Trim or remove some files.');
    return next;
  }

  /** A skill's current files with their contents (none for a new skill), for proposals and their diffs. */
  currentFiles(skillId: number | null): Map<string, string> {
    if (!skillId) return new Map();
    const r = this.db.prepare('SELECT revision FROM skills WHERE id = ?').get(skillId) as Row | undefined;
    return new Map(r ? this.revisionFiles(skillId, r.revision).map((f) => [f.path, f.content] as const) : []);
  }

  /** Check a files patch against a skill's current files and the limits (a proposal is checked when it is made). */
  checkFiles(skillId: number | null, patch: { path: string; content: string | null }[] | undefined): Map<string, string> {
    return this.patchFiles(this.currentFiles(skillId), patch);
  }

  /** Usage of these skills, by id (the curator's brief). */
  usage(ids: number[]): Map<number, SkillUsage> {
    return this.usageOf(ids);
  }

  private usageOf(ids: number[]): Map<number, SkillUsage> {
    const out = new Map<number, SkillUsage>();
    if (!ids.length) return out;
    const now = this.now().getTime();
    const d7 = new Date(now - 7 * 86400_000).toISOString();
    const d30 = new Date(now - 30 * 86400_000).toISOString();
    const inList = ids.map(() => '?').join(',');
    for (const id of ids) out.set(id, noUsage());
    const counts = this.db
      .prepare(
        `SELECT skill_id, SUM(kind = 'load' AND at >= ?) AS l7, SUM(kind = 'load') AS l30, SUM(kind = 'sync' AND at >= ?) AS s7, SUM(kind = 'sync') AS s30
         FROM skill_usage WHERE skill_id IN (${inList}) AND at >= ? GROUP BY skill_id`,
      )
      .all(d7, d7, ...ids, d30) as Row[];
    for (const c of counts) Object.assign(out.get(c.skill_id)!, { loads_7d: c.l7 ?? 0, loads_30d: c.l30 ?? 0, syncs_7d: c.s7 ?? 0, syncs_30d: c.s30 ?? 0 });
    const last = this.db
      .prepare(
        `SELECT g.skill_id, g.kind, u.at, us.username FROM (SELECT skill_id, kind, MAX(id) AS id FROM skill_usage WHERE skill_id IN (${inList}) GROUP BY skill_id, kind) g
         JOIN skill_usage u ON u.id = g.id JOIN users us ON us.id = u.user_id`,
      )
      .all(...ids) as Row[];
    for (const l of last) {
      const u = out.get(l.skill_id)!;
      if (l.kind === 'load') Object.assign(u, { last_loaded_at: l.at, last_loaded_by: l.username });
      else if (l.kind === 'sync') u.last_synced_at = l.at;
    }
    return out;
  }

  /** Record loads or sync pulls: one plain insert per skill. */
  private record(kind: 'load' | 'sync', actor: Actor, rows: Row[], projectId: number | null) {
    const ins = this.db.prepare('INSERT INTO skill_usage (skill_id, revision, user_id, project_id, kind, at) VALUES (?, ?, ?, ?, ?, ?)');
    const at = this.ts();
    tx(this.db, () => {
      for (const r of rows) ins.run(r.id, r.revision, actor.id, projectId ?? r.project_id ?? null, kind, at);
    });
  }

  // ---- reading ---------------------------------------------------------------------------------------------------

  private dto(r: Row, actor: Actor, roles: Map<number, number>, withBody: boolean, files: SkillFileInfo[], usage: SkillUsage): SkillDto {
    const audience = parseList(r.audience);
    const canEdit = this.mayWrite(actor, r.project_id, audience, roles) && (r.project_id === null || this.canEdit(actor, r.project_id, roles) || !this.overridesGlobal(r.name));
    const holdsAll = () => (audience.length ? audience.every((f) => this.functionsOn(actor.id, r.project_id).includes(f)) : this.canEdit(actor, r.project_id, roles));
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      scope: r.project_id === null ? 'global' : 'project',
      project: r.project_key ?? null,
      audience,
      always_load: !!r.always_load,
      tags: parseList(r.tags),
      revision: r.revision,
      archived: !!r.archived_at,
      archived_at: r.archived_at ?? null,
      created_by: r.created_by_name,
      created_at: r.created_at,
      updated_by: r.updated_by_name,
      updated_at: r.updated_at,
      can_edit: canEdit,
      can_archive: canEdit && (this.writesAll(actor, r.project_id, roles) || holdsAll()),
      files,
      usage,
      ...(withBody ? { body: r.body } : {}),
    };
  }

  /** The skill row if the actor can read it; 404 otherwise (a project skill you can't see doesn't exist for you). */
  private readable(actor: Actor, id: number): Row {
    this.svc.need(actor, 'read');
    const r = Number.isInteger(id) && id > 0 ? (this.db.prepare(`${SELECT} WHERE s.id = ?`).get(id) as Row | undefined) : undefined;
    if (!r || (r.project_id !== null && !this.svc.roles(actor).has(r.project_id)))
      throw notFound('Skill', String(id), 'List skills with GET /api/v1/skills (or the list_skills tool).');
    return r;
  }

  /** The skill rows a list asks for, and the actor's functions in the project when one is given. */
  private rows(actor: Actor, q: In<typeof S.SkillsQuery>): { rows: Row[]; project: Row | null; functions: string[] | null } {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    const where: string[] = [];
    const args: any[] = [];
    let project: Row | null = null;
    const scope = q.scope ?? (q.project ? 'effective' : undefined);
    if (q.project) project = this.project(actor, q.project);
    if (scope === 'global') where.push('s.project_id IS NULL');
    else if (scope === 'project') {
      if (!project) throw invalid('project', 'scope=project needs a project', 'Pass project, e.g. project=YT.');
      where.push('s.project_id = ?'), args.push(project.id);
    } else if (scope === 'effective') {
      if (!project) throw invalid('project', 'scope=effective needs a project', 'Pass project, e.g. project=YT.');
      where.push('(s.project_id IS NULL OR s.project_id = ?)'), args.push(project.id);
    }
    if (q.name) where.push('s.name = ?'), args.push(q.name);
    if (!q.archived) where.push('s.archived_at IS NULL');
    if (q.function) where.push("(s.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(s.audience) WHERE value = ?))"), args.push(q.function);
    let rows = this.db.prepare(`${SELECT}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY s.project_id IS NOT NULL, p.key, s.name`).all(...args) as Row[];
    rows = rows.filter((r) => r.project_id === null || roles.has(r.project_id));
    if (scope === 'effective') {
      // A project skill overrides a global skill of the same name; an archived project skill doesn't. The override is
      // by name, before the audience is looked at: a project skill for some functions still replaces the global one.
      const own = new Set(rows.filter((r) => r.project_id !== null && !r.archived_at).map((r) => r.name.toLowerCase()));
      rows = rows.filter((r) => r.project_id !== null || !own.has(r.name.toLowerCase()));
    }
    // After the overrides, which go by name whatever the tags.
    if (q.tag) rows = rows.filter((r) => parseList(r.tags).includes(q.tag!));
    const byProject = this.functionsByProject(actor.id);
    const functions = project ? (byProject.get(project.id) ?? []) : null;
    if ((q.audience ?? (q.project ? 'mine' : 'all')) === 'mine') {
      const anywhere = [...new Set([...byProject.values()].flat())];
      rows = rows.filter((r) => {
        const aud = parseList(r.audience);
        if (!aud.length) return true;
        // In a project: your functions there. Without one: a project skill goes by your functions on its project, and
        // a global skill by your functions on any project.
        const mine = functions ?? (r.project_id !== null ? (byProject.get(r.project_id) ?? []) : anywhere);
        return aud.some((f) => mine.includes(f));
      });
    }
    return { rows, project, functions };
  }

  list(actor: Actor, q: In<typeof S.SkillsQuery>) {
    const roles = this.svc.roles(actor);
    const { rows, functions } = this.rows(actor, q);
    const ids = rows.map((r) => r.id as number);
    const files = this.filesOf(ids);
    const usage = this.usageOf(ids);
    return {
      skills: rows.map((r) => this.dto(r, actor, roles, !!q.include_body, files.get(r.id) ?? [], usage.get(r.id)!)),
      // So a client can tell what it may create.
      can_write_global: this.canEdit(actor, null, roles),
      // With project: your functions there (audience=mine, the default with a project, filters by them).
      ...(functions ? { your_functions: functions } : {}),
    };
  }

  /** A skill with its body and file list (no load recorded: GET /skills/:id goes through load). */
  get(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    return this.dto(r, actor, this.svc.roles(actor), true, this.filesOf([r.id]).get(r.id) ?? [], this.usageOf([r.id]).get(r.id)!);
  }

  /** GET /skills/:id: the skill (a load, recorded for usage unless track is false), or one of its files. */
  load(actor: Actor, id: number, q: In<typeof S.SkillGetQuery>) {
    const r = this.readable(actor, id);
    if (q.file !== undefined) {
      const revision = q.revision ?? r.revision;
      if (revision > r.revision) throw notFound('Revision', String(revision), `Skill ${r.name} is at revision ${r.revision}.`);
      const f = this.revisionFiles(r.id, revision).find((x) => x.path === q.file);
      if (!f) throw notFound('File', q.file, `List the skill's files with GET /api/v1/skills/${r.id} (files), or older revisions' files with /revisions.`);
      return { skill: { id: r.id, name: r.name, project: r.project_key ?? null }, revision, path: f.path, size: f.size, content: f.content };
    }
    if (q.revision !== undefined) throw invalid('revision', 'revision goes with file', `Read old revisions with GET /api/v1/skills/${r.id}/revisions.`);
    const projectId = q.project ? this.project(actor, q.project).id : null;
    if (q.track !== false) this.record('load', actor, [r], projectId);
    return this.get(actor, id);
  }

  /**
   * GET /skills/pull?project=KEY, for dfly sync: the skills that apply to you in the project, with bodies and file
   * contents. Each one is recorded as a sync pull.
   */
  pull(actor: Actor, projectKey: string) {
    const { rows, project, functions } = this.rows(actor, { project: projectKey, audience: 'mine' });
    const roles = this.svc.roles(actor);
    const usage = this.usageOf(rows.map((r) => r.id));
    if (rows.length) this.record('sync', actor, rows, project!.id);
    return {
      project: project!.key as string,
      your_functions: functions ?? [],
      skills: rows.map((r) => {
        const files = this.revisionFiles(r.id, r.revision).map((f) => ({ path: f.path, size: f.size, content: f.content }));
        return { ...this.dto(r, actor, roles, true, [], usage.get(r.id)!), files };
      }),
    };
  }

  revisions(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    const revs = this.db
      .prepare(
        `SELECT v.revision, v.description, v.body, v.archived, v.audience, v.always_load, v.tags, v.note, v.issue_id, v.reverted_from, u.username AS edited_by, v.edited_at, v.proposal_id, pu.username AS proposed_by
         FROM skill_revisions v JOIN users u ON u.id = v.edited_by LEFT JOIN skill_proposals sp ON sp.id = v.proposal_id LEFT JOIN users pu ON pu.id = sp.proposed_by
         WHERE v.skill_id = ? ORDER BY v.revision DESC`,
      )
      .all(r.id) as Row[];
    const files = new Map<number, SkillFileInfo[]>();
    for (const f of this.db
      .prepare('SELECT f.revision, f.path, b.size FROM skill_revision_files f JOIN skill_blobs b ON b.sha256 = f.sha256 WHERE f.skill_id = ? ORDER BY f.path')
      .all(r.id) as Row[]) {
      if (!files.has(f.revision)) files.set(f.revision, []);
      files.get(f.revision)!.push({ path: f.path, size: f.size });
    }
    const keys = this.svc.knowledge.issueKeys(revs.map((v) => v.issue_id).filter((x): x is number => typeof x === 'number'), this.svc.roles(actor));
    return {
      skill: { id: r.id, name: r.name, project: r.project_key ?? null },
      revisions: revs.map(({ proposal_id, proposed_by, issue_id, note, ...v }) => ({
        ...v,
        /** Why it changed, and the ticket the change came from. */
        reason: note as string, issue: (issue_id ? (keys.get(issue_id) ?? null) : null) as string | null, tags: parseList(v.tags),
        archived: !!v.archived, audience: parseList(v.audience), always_load: !!v.always_load, files: files.get(v.revision) ?? [],
        // Made by approving a skill change proposal (DF-45): which one, and who proposed it.
        proposal: proposal_id ? { id: proposal_id as number, proposed_by: (proposed_by ?? null) as string | null } : null,
      })),
    };
  }

  // ---- comparing and reverting -----------------------------------------------------------------------------------

  /** One revision as a side of a comparison (null: there is no such revision, or 0 for nothing). */
  private side(id: number, revision: number): { row: Row; side: RevisionSide } | null {
    const v = this.db
      .prepare('SELECT v.*, u.username AS edited_by_name FROM skill_revisions v JOIN users u ON u.id = v.edited_by WHERE v.skill_id = ? AND v.revision = ?')
      .get(id, revision) as Row | undefined;
    if (!v) return null;
    return {
      row: v,
      side: {
        fields: { description: v.description, audience: parseList(v.audience), always_load: !!v.always_load, tags: parseList(v.tags), archived: !!v.archived },
        body: v.body,
        files: new Map(this.revisionFiles(id, revision).map((f) => [f.path, f.content])),
      },
    };
  }

  /** What one revision of a skill changed against another (the caller has checked the skill is readable). */
  revisionDiff(id: number, from: number, to: number, text = true): RevisionDiff {
    return diffRevisions(this.side(id, from)?.side ?? null, this.side(id, to)!.side, text);
  }

  /** Whether the line diffs of a revision against the one before fit a budget (GET /brain/changes). */
  revisionCost(id: number, revision: number, budget: DiffBudget): boolean {
    return takeCost(this.side(id, revision - 1)?.side ?? null, this.side(id, revision)!.side, budget);
  }

  /** GET /skills/:id/compare: any two revisions, with diffs of the instructions and every file. */
  compare(actor: Actor, id: number, q: In<typeof S.CompareRevisions>) {
    const r = this.readable(actor, id);
    const to = q.to ?? (r.revision as number);
    for (const [field, n] of [['from', q.from], ['to', to]] as const)
      if (n > r.revision) throw invalid(field, `Skill ${r.name} has no revision ${n}; it is at ${r.revision}`, `Pick revisions from 1 to ${r.revision} (GET /api/v1/skills/${r.id}/revisions).`);
    const meta = (n: number) => {
      const v = this.side(id, n)?.row;
      return v ? { revision: v.revision as number, edited_by: v.edited_by_name as string, edited_at: v.edited_at as string, reason: v.note as string } : null;
    };
    return { kind: 'skill' as const, id: r.id as number, title: r.name as string, current_revision: r.revision as number, from: meta(q.from), to: meta(to)!, ...this.revisionDiff(id, q.from, to) };
  }

  /** POST /skills/:id/revert: a new revision with everything an earlier one had, its files included. */
  revert(actor: Actor, id: number, input: In<typeof S.RevertRevision>) {
    const r = this.readable(actor, id);
    const old = this.db.prepare('SELECT * FROM skill_revisions WHERE skill_id = ? AND revision = ?').get(r.id, input.revision) as Row | undefined;
    if (!old) throw invalid('revision', `Skill ${r.name} has no revision ${input.revision}; it is at ${r.revision}`, `List them with GET /api/v1/skills/${r.id}/revisions.`);
    const want = new Map(this.revisionFiles(r.id, input.revision).map((f) => [f.path, f.content] as const));
    const now = this.currentFiles(r.id);
    const files = [...[...want].map(([path, content]) => ({ path, content: content as string | null })), ...[...now.keys()].filter((p) => !want.has(p)).map((path) => ({ path, content: null }))];
    const out = this.update(
      actor, id,
      {
        description: old.description, body: old.body, archived: !!old.archived, audience: parseList(old.audience), always_load: !!old.always_load, tags: parseList(old.tags), files,
        reason: input.reason, for_issue: input.for_issue, expected_revision: input.expected_revision,
      },
      { revertedFrom: input.revision },
    );
    if (out.revision === r.revision) throw conflict('NO_CHANGE', `Skill ${r.name} already reads as it did at revision ${input.revision}`, 'Nothing to bring back.');
    return out;
  }

  // ---- writing ---------------------------------------------------------------------------------------------------

  create(actor: Actor, input: In<typeof S.CreateSkill>) {
    const project = input.project ? this.project(actor, input.project) : null;
    this.requireWrite(actor, project?.id ?? null, project?.key ?? null, null, input.audience ?? []);
    this.refuseOverride(actor, project?.id ?? null, input.name);
    const existing = this.db
      .prepare('SELECT id, archived_at FROM skills WHERE COALESCE(project_id, 0) = ? AND name = ?')
      .get(project?.id ?? 0, input.name) as Row | undefined;
    if (existing)
      throw conflict(
        'SKILL_EXISTS',
        `A ${project ? `${project.key} ` : 'global '}skill named '${input.name}' already exists${existing.archived_at ? ' (archived)' : ''}`,
        existing.archived_at
          ? `Bring it back with PATCH /api/v1/skills/${existing.id} {"archived": false}, then edit it.`
          : `Edit it with PATCH /api/v1/skills/${existing.id}, or pick another name.`,
        { id: existing.id },
      );
    const files = this.patchFiles(new Map(), input.files);
    const audience = JSON.stringify(input.audience ?? []);
    const alwaysLoad = input.always_load ? 1 : 0;
    const tagList = cleanTags(input.tags ?? []);
    const warnings = [...this.replacedIn(project?.id ?? null, input.name), ...this.svc.knowledge.tagWarnings(actor, tagList)];
    const tags = JSON.stringify(tagList);
    const issue = this.svc.knowledge.issueId(actor, input.for_issue);
    const now = this.ts();
    const id = tx(this.db, () => {
      const r = this.db
        .prepare(
          'INSERT INTO skills (project_id, name, description, body, audience, always_load, tags, revision, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
        )
        .run(project?.id ?? null, input.name, input.description, input.body, audience, alwaysLoad, tags, actor.id, now, actor.id, now);
      const id = Number(r.lastInsertRowid);
      this.db
        .prepare('INSERT INTO skill_revisions (skill_id, revision, description, body, archived, audience, always_load, tags, note, issue_id, edited_by, edited_at) VALUES (?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.description, input.body, audience, alwaysLoad, tags, input.reason ?? '', issue, actor.id, now);
      this.writeRevisionFiles(id, 1, files);
      if (project) this.svc.projectEvent(actor, project.id, 'skill_saved', 'skill', null, input.name, { id, revision: 1, created: true });
      return id;
    });
    return this.withWarnings(this.get(actor, id), warnings);
  }

  private withWarnings(s: SkillDto, warnings: Warning[]): SkillDto & { warnings?: Warning[] } {
    return warnings.length ? { ...s, warnings } : s;
  }

  update(actor: Actor, id: number, input: In<typeof S.UpdateSkill>, o: { revertedFrom?: number } = {}) {
    const r = this.readable(actor, id);
    this.requireWrite(actor, r.project_id, r.project_key ?? null, parseList(r.audience), input.audience ?? parseList(r.audience), input.archived !== undefined && input.archived !== !!r.archived_at);
    this.refuseOverride(actor, r.project_id, r.name);
    this.svc.knowledge.requireEdit(actor, input, 'get_skill');
    if (input.expected_revision !== undefined && input.expected_revision !== r.revision)
      throw conflict('REVISION_CONFLICT', `Skill ${r.name} is at revision ${r.revision}, not ${input.expected_revision}`, 'Read it again (get_skill), merge your change, and retry with the current revision.', {
        current_revision: r.revision,
      });
    const description = input.description ?? r.description;
    const body = input.body ?? r.body;
    const archivedAt = input.archived === undefined ? r.archived_at : input.archived ? (r.archived_at ?? this.ts()) : null;
    const oldAudience = parseList(r.audience);
    const audience = input.audience ?? oldAudience;
    const alwaysLoad = input.always_load === undefined ? !!r.always_load : input.always_load;
    const oldTags = parseList(r.tags);
    const tags = input.tags ? cleanTags(input.tags) : oldTags;
    const issue = this.svc.knowledge.issueId(actor, input.for_issue);
    const oldFiles = new Map(this.revisionFiles(r.id, r.revision).map((f) => [f.path, f.content] as const));
    const files = this.patchFiles(oldFiles, input.files);
    const filesChanged = files.size !== oldFiles.size || [...files].some(([p, c]) => oldFiles.get(p) !== c);
    if (description === r.description && body === r.body && archivedAt === r.archived_at && sameList(audience, oldAudience) && alwaysLoad === !!r.always_load && sameList(tags, oldTags) && !filesChanged)
      return this.get(actor, id); // nothing changed
    const warnings = [...(input.archived === false && r.archived_at ? this.replacedIn(r.project_id, r.name) : []), ...this.svc.knowledge.tagWarnings(actor, tags, oldTags)];
    const now = this.ts();
    const revision = r.revision + 1;
    tx(this.db, () => {
      this.db
        .prepare('UPDATE skills SET description = ?, body = ?, archived_at = ?, audience = ?, always_load = ?, tags = ?, revision = ?, updated_by = ?, updated_at = ? WHERE id = ?')
        .run(description, body, archivedAt, JSON.stringify(audience), alwaysLoad ? 1 : 0, JSON.stringify(tags), revision, actor.id, now, r.id);
      this.db
        .prepare('INSERT INTO skill_revisions (skill_id, revision, description, body, archived, audience, always_load, tags, note, issue_id, reverted_from, edited_by, edited_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(r.id, revision, description, body, archivedAt ? 1 : 0, JSON.stringify(audience), alwaysLoad ? 1 : 0, JSON.stringify(tags), input.reason ?? '', issue, o.revertedFrom ?? null, actor.id, now);
      // Every revision lists its whole file set, so an old revision never loses the files it had.
      this.writeRevisionFiles(r.id, revision, files);
      if (r.project_id !== null) {
        const type = !!archivedAt !== !!r.archived_at ? (archivedAt ? 'skill_archived' : 'skill_restored') : 'skill_saved';
        this.svc.projectEvent(actor, r.project_id, type, 'skill', null, r.name, { id: r.id, revision, ...(o.revertedFrom ? { reverted_from: o.revertedFrom } : {}) });
      }
    });
    return this.withWarnings(this.get(actor, id), warnings);
  }

  // ---- for other parts of the server -----------------------------------------------------------------------------

  /** The skills that apply to the actor in a project (get_project, the runner's brief). */
  summaryFor(actor: Actor, projectKey: string) {
    return this.rows(actor, { project: projectKey, audience: 'mine' }).rows.map((r) => ({
      name: r.name as string,
      description: r.description as string,
      scope: (r.project_id === null ? 'global' : 'project') as 'global' | 'project',
      id: r.id as number,
      audience: parseList(r.audience),
      always_load: !!r.always_load,
    }));
  }

  /** The always-load skills (briefs) that apply to the actor in a project, with their bodies. */
  briefsFor(actor: Actor, projectKey: string): { id: number; name: string; description: string; body: string; scope: 'global' | 'project' }[] {
    return this.rows(actor, { project: projectKey, audience: 'mine' })
      .rows.filter((r) => r.always_load)
      .map((r) => ({ id: r.id, name: r.name, description: r.description, body: r.body, scope: r.project_id === null ? 'global' : 'project' }));
  }
}
