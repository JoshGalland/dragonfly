// Skills: instructions an agent loads when its description matches the task (the Agent Skills format: a name, a
// one-line description, and a Markdown body). A skill is global or belongs to one project. Global skills are written by
// administrators, a project's skills by its managers; anyone who can see the project reads them (global: any signed-in
// user). Nothing is deleted: skills are archived, and every revision is kept in skill_revisions.
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import type * as S from './schemas.js';
import type { Actor, Service } from './service.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

export interface SkillDto {
  id: number;
  name: string;
  description: string;
  scope: 'global' | 'project';
  project: string | null;
  revision: number;
  archived: boolean;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  /** Whether you may edit or archive it. */
  can_edit: boolean;
  body?: string;
}

const SELECT = `SELECT s.*, p.key AS project_key, cu.username AS created_by_name, uu.username AS updated_by_name
  FROM skills s LEFT JOIN projects p ON p.id = s.project_id
  JOIN users cu ON cu.id = s.created_by JOIN users uu ON uu.id = s.updated_by`;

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

  private canEdit(actor: Actor, projectId: number | null, roles = this.svc.roles(actor)): boolean {
    if (!actor.scopes.includes('write')) return false;
    if (projectId === null) return actor.isAdmin && actor.scopes.includes('admin');
    return (roles.get(projectId) ?? 0) >= ROLES.manager;
  }

  private requireEdit(actor: Actor, projectId: number | null, projectKey: string | null) {
    this.svc.need(actor, 'write');
    if (projectId === null) {
      if (!this.canEdit(actor, null))
        throw forbidden('Only administrators can write global skills', 'Use an admin token, or ask an administrator. Project managers can write skills for their project (pass project).');
      return;
    }
    if (!this.canEdit(actor, projectId))
      throw forbidden(`You need the manager role on ${projectKey} to write its skills`, 'Ask a project manager or an administrator to make the change, or to raise your role.');
  }

  private dto(r: Row, actor: Actor, roles: Map<number, number>, withBody: boolean): SkillDto {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      scope: r.project_id === null ? 'global' : 'project',
      project: r.project_key ?? null,
      revision: r.revision,
      archived: !!r.archived_at,
      archived_at: r.archived_at ?? null,
      created_by: r.created_by_name,
      created_at: r.created_at,
      updated_by: r.updated_by_name,
      updated_at: r.updated_at,
      can_edit: this.canEdit(actor, r.project_id, roles),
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

  list(actor: Actor, q: In<typeof S.SkillsQuery>) {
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
    } else if (scope === 'effective') where.push('(s.project_id IS NULL OR s.project_id = ?)'), args.push(project!.id);
    if (q.name) where.push('s.name = ?'), args.push(q.name);
    if (!q.archived) where.push('s.archived_at IS NULL');
    let rows = this.db.prepare(`${SELECT}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY s.project_id IS NOT NULL, p.key, s.name`).all(...args) as Row[];
    rows = rows.filter((r) => r.project_id === null || roles.has(r.project_id));
    if (scope === 'effective') {
      // A project skill overrides a global skill of the same name; an archived project skill doesn't.
      const own = new Set(rows.filter((r) => r.project_id !== null && !r.archived_at).map((r) => r.name.toLowerCase()));
      rows = rows.filter((r) => r.project_id !== null || !own.has(r.name.toLowerCase()));
    }
    return {
      skills: rows.map((r) => this.dto(r, actor, roles, !!q.include_body)),
      // So a client can tell what it may create.
      can_write_global: this.canEdit(actor, null, roles),
    };
  }

  get(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    return this.dto(r, actor, this.svc.roles(actor), true);
  }

  revisions(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    const revs = this.db
      .prepare(
        `SELECT v.revision, v.description, v.body, v.archived, u.username AS edited_by, v.edited_at
         FROM skill_revisions v JOIN users u ON u.id = v.edited_by WHERE v.skill_id = ? ORDER BY v.revision DESC`,
      )
      .all(r.id) as Row[];
    return { skill: { id: r.id, name: r.name, project: r.project_key ?? null }, revisions: revs.map((v) => ({ ...v, archived: !!v.archived })) };
  }

  create(actor: Actor, input: In<typeof S.CreateSkill>) {
    const project = input.project ? this.project(actor, input.project) : null;
    this.requireEdit(actor, project?.id ?? null, project?.key ?? null);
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
    const now = this.ts();
    const id = tx(this.db, () => {
      const r = this.db
        .prepare('INSERT INTO skills (project_id, name, description, body, revision, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)')
        .run(project?.id ?? null, input.name, input.description, input.body, actor.id, now, actor.id, now);
      const id = Number(r.lastInsertRowid);
      this.db
        .prepare('INSERT INTO skill_revisions (skill_id, revision, description, body, archived, edited_by, edited_at) VALUES (?, 1, ?, ?, 0, ?, ?)')
        .run(id, input.description, input.body, actor.id, now);
      if (project) this.svc.projectEvent(actor, project.id, 'skill_saved', 'skill', null, input.name, { id, revision: 1, created: true });
      return id;
    });
    return this.get(actor, id);
  }

  update(actor: Actor, id: number, input: In<typeof S.UpdateSkill>) {
    const r = this.readable(actor, id);
    this.requireEdit(actor, r.project_id, r.project_key ?? null);
    if (input.expected_revision !== undefined && input.expected_revision !== r.revision)
      throw conflict('REVISION_CONFLICT', `Skill ${r.name} is at revision ${r.revision}, not ${input.expected_revision}`, 'Read it again (get_skill), merge your change, and retry with the current revision.', {
        current_revision: r.revision,
      });
    const description = input.description ?? r.description;
    const body = input.body ?? r.body;
    const archivedAt = input.archived === undefined ? r.archived_at : input.archived ? (r.archived_at ?? this.ts()) : null;
    if (description === r.description && body === r.body && archivedAt === r.archived_at) return this.get(actor, id); // nothing changed
    const now = this.ts();
    const revision = r.revision + 1;
    tx(this.db, () => {
      this.db
        .prepare('UPDATE skills SET description = ?, body = ?, archived_at = ?, revision = ?, updated_by = ?, updated_at = ? WHERE id = ?')
        .run(description, body, archivedAt, revision, actor.id, now, r.id);
      this.db
        .prepare('INSERT INTO skill_revisions (skill_id, revision, description, body, archived, edited_by, edited_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(r.id, revision, description, body, archivedAt ? 1 : 0, actor.id, now);
      if (r.project_id !== null) {
        const type = !!archivedAt !== !!r.archived_at ? (archivedAt ? 'skill_archived' : 'skill_restored') : 'skill_saved';
        this.svc.projectEvent(actor, r.project_id, type, 'skill', null, r.name, { id: r.id, revision });
      }
    });
    return this.get(actor, id);
  }

  /** Name and description of the skills that apply to a project (for get_project). */
  summaryFor(actor: Actor, projectKey: string) {
    return this.list(actor, { project: projectKey }).skills.map((s) => ({ name: s.name, description: s.description, scope: s.scope, id: s.id }));
  }
}
