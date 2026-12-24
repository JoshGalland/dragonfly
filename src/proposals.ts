// Skill change proposals (DF-45): a suggested change to the skills, made by anyone who can read the scope and decided
// only by a person who may write it. Kinds:
//
//   create   a new skill (name, description, body, audience, always_load, files), global or for a project
//   edit     an existing skill, based on a stated revision: any of description, body, audience, always_load, files
//   archive  an existing skill
//   merge    edit one skill and archive one or more others, as one decision
//
// Who proposes: project scope, a member with the developer role or above; global scope, any signed-in user. A run's
// token may not, except a scheduled run whose job kind grants the ability propose_skill_change (the nightly curator),
// and then only for its own project's skills. Who decides: people only (never an agent, whatever its role), and only
// those who may write the scope (SkillService.canEdit: managers for a project, administrators for global skills). The
// proposer may withdraw.
//
// Approving applies the change through the skill service (validation, revisions, nothing deleted) as the approver, in
// one transaction, and marks each revision it made with the proposal. If the skill moved past the proposal's base
// revision, approving is refused (SKILL_CHANGED) unless the approver passes the current revision. Rejecting needs a
// reason; rejected reasons go to later curator runs so they don't propose the same again. A proposal never touches a
// project's working agreement: it only carries skill fields.
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { DfError, conflict, forbidden, invalid, notFound } from './errors.js';
import { runAbility } from './runs/jobs.js';
import { hiddenIn } from './hidden.js';
import { oneLine } from './text.js';
import { unifiedDiff, type TextDiff } from './textdiff.js';
import { REJECTED_DAYS, gatherCuratorData } from './curator.js';
import type { Actor, Service } from './service.js';

type Row = Record<string, any>;

export * from './proposal-schemas.js';
import { CURATOR_MIN_EVIDENCE, PROPOSALS_PER_DAY, PROPOSAL_STATES, type ApproveProposal, type ProposalKind, type ProposalsQuery, type ProposeSkillChange, type RejectProposal, type WithdrawProposal } from './proposal-schemas.js';

type Fields = { description?: string; body?: string; audience?: string[]; always_load?: boolean; files?: { path: string; content: string | null }[] };

// ---------------------------------------------------------------- helpers

const parse = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};
const list = (v: unknown): string[] => parse<unknown[]>(v, []).filter((x): x is string => typeof x === 'string');
const hasFields = (f: Fields) => f.description !== undefined || f.body !== undefined || f.audience !== undefined || f.always_load !== undefined || f.files !== undefined;
const pick = (f: Fields): Fields => {
  const out: Fields = {};
  if (f.description !== undefined) out.description = f.description;
  if (f.body !== undefined) out.body = f.body;
  if (f.audience !== undefined) out.audience = [...new Set(f.audience)];
  if (f.always_load !== undefined) out.always_load = f.always_load;
  if (f.files !== undefined) out.files = f.files;
  return out;
};
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const clamp = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export class ProposalService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  private skillRow(id: number): Row | undefined {
    return this.db.prepare('SELECT s.*, p.key AS project_key FROM skills s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id = ?').get(id) as Row | undefined;
  }

  /** A skill the actor can read, by id or name (with a project: its own skill of that name first, then the global one). */
  private resolveSkill(actor: Actor, ref: number | string, project: Row | null, field: string): Row {
    let id: number | undefined;
    if (typeof ref === 'number') id = ref;
    else {
      const r = (project ? this.db.prepare('SELECT id FROM skills WHERE project_id = ? AND name = ?').get(project.id, ref) : undefined) as Row | undefined;
      id = (r ?? (this.db.prepare('SELECT id FROM skills WHERE project_id IS NULL AND name = ?').get(ref) as Row | undefined))?.id;
      if (!id) throw notFound('Skill', ref, `List skills with GET /api/v1/skills${project ? `?project=${project.key}&audience=all` : ''} (or list_skills).`);
    }
    try {
      this.svc.skills.get(actor, id); // 404 unless the actor can read it
    } catch (e) {
      if (e instanceof DfError && e.status === 404) throw new DfError(404, 'NOT_FOUND', `Skill '${ref}' not found`, 'List skills with GET /api/v1/skills (or list_skills).', field);
      throw e;
    }
    return this.skillRow(id)!;
  }

  private userName(id: number | null | undefined): string | null {
    return id ? (((this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as Row | undefined)?.username as string | undefined) ?? null) : null;
  }

  /** May the actor decide proposals in this scope? People who may write it; never an agent or a run. */
  canDecide(actor: Actor, projectId: number | null): boolean {
    return actor.kind === 'human' && !actor.run && this.svc.skills.canEdit(actor, projectId);
  }

  private requireDecide(actor: Actor, p: Row) {
    this.svc.need(actor, 'write');
    if (actor.kind !== 'human' || actor.run)
      throw forbidden("Agents can't decide skill proposals, whatever their role: a person has to", 'Proposals show in the Waiting on you of the people who may write those skills; ask one of them.');
    if (!this.svc.skills.canEdit(actor, p.project_id))
      throw forbidden(
        p.project_id === null ? 'Only administrators can decide proposals for global skills' : `You need the manager role on ${p.project_key} to decide its skill proposals`,
        'Ask a project manager or an administrator.',
      );
  }

  /** Who may propose in this scope (null: global). */
  private requirePropose(actor: Actor, project: Row | null) {
    this.svc.need(actor, 'write');
    if (actor.run) {
      if (actor.run.job !== 'scheduled')
        throw forbidden("A work run's token can't propose skill changes", 'Note what you learned on the ticket (add_note); the nightly skills curator reads those notes.');
      if (!runAbility(actor, 'propose_skill_change'))
        throw forbidden("This scheduled run's job kind doesn't let it propose skill changes", 'Only kinds with the propose_skill_change ability can, such as curate_skills.');
      if (!project || project.id !== actor.run.projectId)
        throw forbidden("A scheduled run proposes changes to its own project's skills only", 'Say in your report which global skill should change, and why; an administrator can act on it.');
      return;
    }
    if (project && this.svc.roleLevel(actor, project.id) < ROLES.developer)
      throw forbidden(`You need the developer role on ${project.key} to propose changes to its skills`, 'Ask a project manager to raise your role, or to make the change.');
  }

  // ---------------------------------------------------------------- proposing

  propose(actor: Actor, input: z.output<typeof ProposeSkillChange>) {
    this.svc.need(actor, 'read');
    const named = input.project ? this.svc.projectFor(actor, input.project) : null;
    const f = pick(input);
    let scope: Row | null; // the project the change is in (null: global)
    let target: Row | null = null;
    let mergeFrom: Row[] = [];
    let name: string;
    const no = (field: string, what: string) => {
      throw invalid(field, `${input.kind} takes no ${what}`, 'See the kinds: create (name, fields), edit (skill, fields), archive (skill), merge (skill, merge_from, fields).');
    };
    if (input.kind === 'create') {
      if (!input.name) throw invalid('name', 'create needs the new skill\'s name', 'Give name, e.g. "release-checklist".');
      if (input.skill !== undefined) no('skill', 'skill (it makes a new one: give name)');
      if (input.merge_from) no('merge_from', 'merge_from');
      if (input.base_revision !== undefined) no('base_revision', 'base_revision');
      if (f.description === undefined || f.body === undefined) throw invalid(f.description === undefined ? 'description' : 'body', 'A new skill needs a description and a body', 'Give description (one line) and body (Markdown).');
      scope = named;
      name = input.name;
      const taken = this.db.prepare('SELECT id, archived_at FROM skills WHERE COALESCE(project_id, 0) = ? AND name = ?').get(scope?.id ?? 0, name) as Row | undefined;
      if (taken)
        throw conflict('SKILL_EXISTS', `A ${scope ? `${scope.key} ` : 'global '}skill named '${name}' already exists${taken.archived_at ? ' (archived)' : ''}`, `Propose an edit to it instead (kind edit, skill ${taken.id}).`, { id: taken.id });
    } else {
      if (input.skill === undefined) throw invalid('skill', `${input.kind} needs the skill to change`, 'Give skill: its id, or its name with project.');
      if (input.name !== undefined) no('name', 'name (give skill)');
      target = this.resolveSkill(actor, input.skill, named, 'skill');
      scope = target.project_id === null ? null : (this.db.prepare('SELECT * FROM projects WHERE id = ?').get(target.project_id) as Row);
      name = target.name;
      if (target.archived_at) throw conflict('SKILL_ARCHIVED', `Skill ${target.name} is archived`, 'Propose creating a new skill instead, or ask someone who may write it to restore it.');
      if (input.base_revision !== undefined && input.base_revision > target.revision)
        throw invalid('base_revision', `Skill ${target.name} is at revision ${target.revision}`, 'Pass the revision you read (get_skill), or leave it out for the current one.');
      if (input.kind === 'archive' && hasFields(f)) no('description', 'skill fields (it archives the skill as it is)');
      if (input.kind !== 'merge' && input.merge_from) no('merge_from', 'merge_from');
      if (input.kind === 'edit' && !hasFields(f)) throw invalid('body', 'An edit needs at least one change', 'Give description, body, audience, always_load or files.');
      if (input.kind === 'merge') {
        if (!input.merge_from) throw invalid('merge_from', 'merge needs the skills to archive', 'Give merge_from: ids or names of the skills folded into `skill`.');
        mergeFrom = input.merge_from.map((r) => this.resolveSkill(actor, r, scope ?? named, 'merge_from'));
        const ids = new Set<number>();
        for (const m of mergeFrom) {
          if (m.id === target.id) throw invalid('merge_from', `merge_from names ${m.name}, the skill being kept`, 'List only the skills to archive.');
          if (ids.has(m.id)) throw invalid('merge_from', `merge_from names ${m.name} twice`, 'List each skill once.');
          ids.add(m.id);
          if ((m.project_id ?? 0) !== (target.project_id ?? 0)) throw invalid('merge_from', `${m.name} is not in the same scope as ${target.name}`, 'Merge skills of one scope: all global, or all of one project.');
          if (m.archived_at) throw conflict('SKILL_ARCHIVED', `Skill ${m.name} is already archived`, 'Leave it out of merge_from.');
        }
      }
    }
    this.requirePropose(actor, scope);
    // Changes must be valid against the skill as it is now (files and their limits), and must change something.
    if (f.files) this.svc.skills.checkFiles(target?.id ?? null, f.files);
    if (input.kind === 'edit' && target && !this.changes(target, f)) throw conflict('NO_CHANGE', `That is what ${target.name} already says`, 'Propose a change that differs from the current skill.');
    // Evidence: tickets the proposer can see (each 404s otherwise), each once.
    const evidence: string[] = [];
    for (const k of input.evidence) {
      let ref: { key: string };
      try {
        ref = this.svc.issueRef(actor, k);
      } catch (e) {
        if (e instanceof DfError && e.status === 404) throw new DfError(400, 'INVALID_INPUT', `Evidence ticket ${k} not found`, 'Give keys of tickets you can see (search_issues).', 'evidence');
        throw e;
      }
      if (!evidence.includes(ref.key)) evidence.push(ref.key);
    }
    if (actor.run && input.kind !== 'archive' && evidence.length < CURATOR_MIN_EVIDENCE)
      throw invalid('evidence', `A scheduled run's proposal needs at least ${CURATOR_MIN_EVIDENCE} evidence tickets (archive: 1)`, 'One ticket is an anecdote: propose when the same thing shows up at least twice.');

    return tx(this.db, () => {
      const since = new Date(this.now().getTime() - 86400_000).toISOString();
      const made = (
        this.db
          .prepare("SELECT count(*) AS n FROM skill_proposals WHERE proposed_by = ? AND COALESCE(project_id, 0) = ? AND proposed_at > ? AND state <> 'superseded'")
          .get(actor.id, scope?.id ?? 0, since) as Row
      ).n as number;
      if (made >= PROPOSALS_PER_DAY)
        throw new DfError(
          429,
          'TOO_MANY_PROPOSALS',
          `You have made ${made} skill proposals ${scope ? `in ${scope.key}` : 'for global skills'} in the last 24 hours, the limit (${PROPOSALS_PER_DAY})`,
          'Keep the few that matter most: withdraw or wait for decisions, and propose again tomorrow.',
        );
      // One open proposal per skill per kind (create: per new name). The proposer's own older one is superseded.
      const same = this.db
        .prepare(
          `SELECT * FROM skill_proposals WHERE state = 'open' AND kind = ? AND COALESCE(project_id, 0) = ? AND ${target ? 'skill_id = ?' : 'skill_id IS NULL AND name = ? COLLATE NOCASE'}`,
        )
        .all(input.kind, scope?.id ?? 0, target ? target.id : name) as Row[];
      const others = same.filter((s) => s.proposed_by !== actor.id);
      if (others.length)
        throw conflict(
          'PROPOSAL_EXISTS',
          `Proposal #${others[0]!.id} by ${this.userName(others[0]!.proposed_by)} is already open to ${input.kind} ${name}`,
          `Read it (GET /api/v1/skills/proposals/${others[0]!.id}) and wait for a person to decide it; one open proposal per skill per kind.`,
          { id: others[0]!.id },
        );
      const sched = actor.run ? ((this.db.prepare('SELECT schedule_id FROM runs WHERE id = ?').get(actor.run.id) as Row | undefined)?.schedule_id ?? null) : null;
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO skill_proposals (kind, project_id, skill_id, name, base_revision, changes, merge_from, reason, evidence, proposed_by, proposed_at, run_id, schedule_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.kind, scope?.id ?? null, target?.id ?? null, name, target ? (input.base_revision ?? target.revision) : null, JSON.stringify(f),
            JSON.stringify(mergeFrom.map((m) => ({ id: m.id, revision: m.revision }))), input.reason, JSON.stringify(evidence), actor.id, this.ts(), actor.run?.id ?? null, sched,
          ).lastInsertRowid,
      );
      for (const s of same) this.db.prepare("UPDATE skill_proposals SET state = 'superseded', superseded_by = ?, decided_at = ? WHERE id = ?").run(id, this.ts(), s.id);
      if (scope) this.svc.projectEvent(actor, scope.id, 'skill_proposed', 'skill', null, name, { proposal: id, kind: input.kind, ...(same.length ? { supersedes: same.map((s) => s.id) } : {}) });
      return this.dto(this.row(id)!, actor);
    });
  }

  /** Whether fields change the skill as it is now. */
  private changes(target: Row, f: Fields): boolean {
    if (f.description !== undefined && f.description !== target.description) return true;
    if (f.body !== undefined && f.body !== target.body) return true;
    if (f.audience !== undefined && !sameList(f.audience, list(target.audience))) return true;
    if (f.always_load !== undefined && f.always_load !== !!target.always_load) return true;
    if (f.files !== undefined) {
      const cur = this.svc.skills.currentFiles(target.id);
      const next = this.svc.skills.checkFiles(target.id, f.files);
      if (cur.size !== next.size || [...next].some(([p, c]) => cur.get(p) !== c)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- reading

  private row(id: number): Row | undefined {
    return this.db.prepare('SELECT sp.*, p.key AS project_key FROM skill_proposals sp LEFT JOIN projects p ON p.id = sp.project_id WHERE sp.id = ?').get(id) as Row | undefined;
  }

  /** A proposal the actor can see: global ones to anyone signed in, a project's to those who can see the project. */
  private visible(actor: Actor, id: number | string): Row {
    this.svc.need(actor, 'read');
    const r = /^\d+$/.test(String(id)) ? this.row(Number(id)) : undefined;
    if (!r || (r.project_id !== null && !this.svc.roleLevel(actor, r.project_id)))
      throw notFound('Proposal', String(id), 'List proposals with GET /api/v1/skills/proposals (or list_skill_proposals).');
    return r;
  }

  private dto(r: Row, actor: Actor) {
    const f = parse<Fields>(r.changes, {});
    const skill = r.skill_id ? this.skillRow(r.skill_id) : undefined;
    const run = r.run_id ? (this.db.prepare('SELECT id FROM runs WHERE id = ?').get(r.run_id) as Row | undefined) : undefined;
    const sched = r.schedule_id ? (this.db.prepare('SELECT id, name FROM run_schedules WHERE id = ?').get(r.schedule_id) as Row | undefined) : undefined;
    const mergeFrom = parse<{ id: number; revision: number }[]>(r.merge_from, []).map((m) => {
      const s = this.skillRow(m.id);
      return { id: m.id, name: (s?.name ?? '?') as string, revision: m.revision, current_revision: (s?.revision ?? m.revision) as number, archived: !!s?.archived_at, description: (s?.description ?? '') as string,
        // Changed since the proposal: its text now, to read before it is archived.
        ...(s && s.revision !== m.revision && !s.archived_at ? { body: s.body as string } : {}) };
    });
    const open = r.state === 'open';
    return {
      id: r.id as number,
      kind: r.kind as ProposalKind,
      scope: (r.project_id === null ? 'global' : 'project') as 'global' | 'project',
      project: (r.project_key ?? null) as string | null,
      name: r.name as string,
      skill: skill ? { id: skill.id as number, name: skill.name as string, revision: skill.revision as number, archived: !!skill.archived_at } : null,
      base_revision: (r.base_revision ?? null) as number | null,
      changes: {
        ...(f.description !== undefined ? { description: f.description } : {}),
        ...(f.body !== undefined ? { body: f.body } : {}),
        ...(f.audience !== undefined ? { audience: f.audience } : {}),
        ...(f.always_load !== undefined ? { always_load: f.always_load } : {}),
        ...(f.files !== undefined ? { files: f.files.map((x) => ({ path: x.path, size: x.content === null ? null : Buffer.byteLength(x.content, 'utf8') })) } : {}),
      },
      merge_from: mergeFrom,
      reason: r.reason as string,
      evidence: list(r.evidence),
      state: r.state as (typeof PROPOSAL_STATES)[number],
      proposed_by: this.userName(r.proposed_by)!,
      proposed_at: r.proposed_at as string,
      from_run: run ? { id: run.id as number, schedule: sched ? { id: sched.id as number, name: sched.name as string } : null } : null,
      decided_by: this.userName(r.decided_by),
      decided_at: (r.decided_at ?? null) as string | null,
      decision_note: r.decision_note as string,
      superseded_by: (r.superseded_by ?? null) as number | null,
      applied: r.applied ? parse<{ skill_id: number; name: string; revision: number }[]>(r.applied, []) : null,
      /** Open, and the skill (or one a merge archives) has moved past the revision it was based on. */
      stale: open && ((!!skill && r.base_revision !== null && skill.revision !== r.base_revision) || mergeFrom.some((m) => m.current_revision !== m.revision)),
      can_decide: open && this.canDecide(actor, r.project_id),
      can_withdraw: open && actor.id === r.proposed_by,
    };
  }

  list(actor: Actor, q: z.output<typeof ProposalsQuery>) {
    this.svc.need(actor, 'read');
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.project) {
      const p = this.svc.projectFor(actor, q.project);
      where.push('sp.project_id = ?'), args.push(p.id);
    } else if (q.scope === 'global') where.push('sp.project_id IS NULL');
    else if (q.scope === 'project') where.push('sp.project_id IS NOT NULL');
    const state = q.state ?? 'open';
    if (state !== 'all') where.push('sp.state = ?'), args.push(state);
    if (q.skill) where.push(`(sp.skill_id = ? OR EXISTS (SELECT 1 FROM json_each(sp.merge_from) j WHERE json_extract(j.value, '$.id') = ?))`), args.push(q.skill, q.skill);
    const roles = this.svc.roles(actor);
    const rows = (
      this.db
        .prepare(`SELECT sp.*, p.key AS project_key FROM skill_proposals sp LEFT JOIN projects p ON p.id = sp.project_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY sp.id DESC`)
        .all(...args) as Row[]
    ).filter((r) => r.project_id === null || roles.has(r.project_id));
    return { proposals: rows.slice(0, q.limit).map((r) => this.dto(r, actor)), total: rows.length };
  }

  /** One proposal with a readable diff against the skill as it is now. */
  get(actor: Actor, id: string) {
    const r = this.visible(actor, id);
    const dto = this.dto(r, actor);
    const f = parse<Fields>(r.changes, {});
    const cur = r.skill_id ? this.skillRow(r.skill_id) : undefined;
    const before = {
      description: (cur?.description ?? '') as string,
      body: (cur?.body ?? '') as string,
      audience: cur ? list(cur.audience) : [],
      always_load: !!cur?.always_load,
    };
    const after = r.kind === 'archive' ? before : {
      description: f.description ?? before.description,
      body: f.body ?? before.body,
      audience: f.audience ?? before.audience,
      always_load: f.always_load ?? before.always_load,
    };
    const curFiles = this.svc.skills.currentFiles(cur?.id ?? null);
    const files: { path: string; status: 'added' | 'removed' | 'modified'; additions: number; deletions: number; patch: string }[] = [];
    if (f.files && r.kind !== 'archive') {
      let next: Map<string, string>;
      try {
        next = this.svc.skills.checkFiles(cur?.id ?? null, f.files);
      } catch {
        next = new Map(curFiles);
        for (const x of f.files) x.content === null ? next.delete(x.path) : next.set(x.path, x.content);
      }
      for (const path of [...new Set([...curFiles.keys(), ...next.keys()])].sort()) {
        const a = curFiles.get(path);
        const b = next.get(path);
        if (a === b) continue;
        const d = unifiedDiff(a ?? '', b ?? '');
        files.push({ path, status: a === undefined ? 'added' : b === undefined ? 'removed' : 'modified', additions: d.additions, deletions: d.deletions, patch: d.patch });
      }
    }
    const text = (a: string, b: string): TextDiff | null => (a === b ? null : unifiedDiff(a, b));
    return {
      ...dto,
      /** The skill as it is now (null for create). */
      current: cur ? { revision: cur.revision as number, archived: !!cur.archived_at, ...before } : null,
      /** The skill as it would be after approving (archive: unchanged text, archived). */
      proposed: after,
      diff: {
        description: text(before.description, after.description),
        body: text(before.body, after.body),
        audience: sameList(before.audience, after.audience) ? null : { from: before.audience, to: after.audience },
        always_load: before.always_load === after.always_load ? null : { from: before.always_load, to: after.always_load },
        files,
      },
      /** What a rendered page would not show of the proposed text: the diffs above are raw. */
      hidden: r.kind === 'archive' ? [] : hiddenIn({ description: after.description, body: after.body }),
      /** For a full edit-then-approve: the proposed files with their contents. */
      files_proposed: (f.files ?? []).map((x) => ({ path: x.path, content: x.content })),
    };
  }

  // ---------------------------------------------------------------- deciding

  private openRow(actor: Actor, id: string): Row {
    const r = this.visible(actor, id);
    if (r.state !== 'open')
      throw conflict('PROPOSAL_CLOSED', `Proposal #${r.id} is ${r.state}`, r.state === 'superseded' ? `Its proposer replaced it with #${r.superseded_by}.` : 'Nothing to decide.');
    return r;
  }

  approve(actor: Actor, id: string, input: z.output<typeof ApproveProposal>) {
    return tx(this.db, () => {
      const r = this.openRow(actor, id);
      this.requireDecide(actor, r);
      const { note, current_revision, merge_revisions, ...over } = input;
      const o = pick(over);
      if (r.kind === 'archive' && hasFields(o)) throw invalid('body', 'An archive proposal takes no edits', 'Approve it as it is, or reject it with a reason.');
      const f: Fields = { ...parse<Fields>(r.changes, {}), ...o };
      const applied: { skill_id: number; name: string; revision: number }[] = [];
      // The change log shows why: the approver's note, else the proposal's reason (cut to a revision note's length).
      const why = clamp((note || (r.reason as string)).trim(), 990);
      const mark = (s: { id: number; name: string; revision: number }, before: number) => {
        if (s.revision === before) return;
        this.db.prepare('UPDATE skill_revisions SET proposal_id = ? WHERE skill_id = ? AND revision = ?').run(r.id, s.id, s.revision);
        applied.push({ skill_id: s.id, name: s.name, revision: s.revision });
      };
      if (r.kind === 'create') {
        const s = this.svc.skills.create(actor, {
          name: r.name, project: r.project_key ?? undefined, description: f.description!, body: f.body!, audience: f.audience, always_load: f.always_load, files: f.files, reason: why,
        });
        mark(s, 0);
      } else {
        const target = this.skillRow(r.skill_id)!;
        const moved = target.revision !== r.base_revision;
        if (moved && current_revision !== target.revision)
          throw conflict(
            'SKILL_CHANGED',
            `Skill ${target.name} changed since this was proposed: it was at revision ${r.base_revision}, it is at ${target.revision} now`,
            current_revision === undefined
              ? `Read the current text (GET /api/v1/skills/proposals/${r.id} shows it), then approve with current_revision: ${target.revision} to apply the proposal over it, edited if needed; or reject it.`
              : `current_revision ${current_revision} is not the current revision (${target.revision}): read it again.`,
            { base_revision: r.base_revision, current_revision: target.revision, current: { description: target.description, body: target.body, audience: list(target.audience), always_load: !!target.always_load } },
          );
        if (target.archived_at && r.kind !== 'archive') throw conflict('SKILL_ARCHIVED', `Skill ${target.name} was archived since this was proposed`, 'Restore it first if the change is still wanted, or reject the proposal.');
        // What a merge archives must read as it did when the proposal was made, too: its text goes with it.
        if (r.kind === 'merge')
          for (const m of parse<{ id: number; revision: number }[]>(r.merge_from, [])) {
            const s = this.skillRow(m.id)!;
            if (s.archived_at || s.revision === m.revision || merge_revisions?.[String(m.id)] === s.revision) continue;
            throw conflict(
              'SKILL_CHANGED',
              `Skill ${s.name}, which this archives, changed since this was proposed: it was at revision ${m.revision}, it is at ${s.revision} now`,
              `Read it (GET /api/v1/skills/${s.id}): what changed is lost to agents unless the merged text says it. Then approve with merge_revisions: {"${s.id}": ${s.revision}}, or reject the proposal.`,
              { skill: s.name, base_revision: m.revision, current_revision: s.revision, current: { description: s.description, body: s.body, audience: list(s.audience), always_load: !!s.always_load } },
            );
          }
        if (r.kind === 'archive') mark(this.svc.skills.update(actor, target.id, { archived: true, expected_revision: target.revision, reason: why }), target.revision);
        else {
          if (hasFields(f)) mark(this.svc.skills.update(actor, target.id, { ...f, expected_revision: target.revision, reason: why }), target.revision);
          if (r.kind === 'merge')
            for (const m of parse<{ id: number }[]>(r.merge_from, [])) {
              const s = this.skillRow(m.id)!;
              if (!s.archived_at) mark(this.svc.skills.update(actor, s.id, { archived: true, reason: why }), s.revision);
            }
        }
      }
      this.db
        .prepare("UPDATE skill_proposals SET state = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, applied = ? WHERE id = ?")
        .run(actor.id, this.ts(), note ?? '', JSON.stringify(applied), r.id);
      if (r.project_id !== null)
        this.svc.projectEvent(actor, r.project_id, 'skill_proposal_decided', 'skill', null, 'approved', { proposal: r.id, name: r.name, kind: r.kind, edited: hasFields(o), applied });
      return this.get(actor, String(r.id));
    });
  }

  reject(actor: Actor, id: string, input: z.output<typeof RejectProposal>) {
    return tx(this.db, () => {
      const r = this.openRow(actor, id);
      this.requireDecide(actor, r);
      this.db.prepare("UPDATE skill_proposals SET state = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, this.ts(), input.reason, r.id);
      if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'skill_proposal_decided', 'skill', null, 'rejected', { proposal: r.id, name: r.name, kind: r.kind, reason: input.reason });
      return this.get(actor, String(r.id));
    });
  }

  withdraw(actor: Actor, id: string, input: z.output<typeof WithdrawProposal>) {
    return tx(this.db, () => {
      const r = this.openRow(actor, id);
      this.svc.need(actor, 'write');
      if (r.proposed_by !== actor.id) throw forbidden('Only the proposer can withdraw a proposal', 'Reject it instead, with a reason, if you may decide it.');
      this.db.prepare("UPDATE skill_proposals SET state = 'withdrawn', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, this.ts(), input.note ?? '', r.id);
      if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'skill_proposal_decided', 'skill', null, 'withdrawn', { proposal: r.id, name: r.name, kind: r.kind });
      return this.get(actor, String(r.id));
    });
  }

  // ---------------------------------------------------------------- for other parts of the server

  /** GET /waiting: open proposals the actor may decide (people who may write the scope), oldest first. */
  waiting(actor: Actor, projectIds: number[], includeGlobal: boolean, limit: number) {
    if (actor.kind !== 'human' || actor.run) return [];
    const roles = this.svc.roles(actor);
    const ids = projectIds.filter((id) => this.svc.skills.canEdit(actor, id, roles));
    const global = includeGlobal && this.svc.skills.canEdit(actor, null, roles);
    if (!ids.length && !global) return [];
    const scope = [ids.length ? `sp.project_id IN (${ids.map(() => '?').join(',')})` : '', global ? 'sp.project_id IS NULL' : ''].filter(Boolean).join(' OR ');
    const rows = this.db
      .prepare(`SELECT sp.*, p.key AS project_key FROM skill_proposals sp LEFT JOIN projects p ON p.id = sp.project_id WHERE sp.state = 'open' AND (${scope}) ORDER BY sp.proposed_at, sp.id LIMIT ?`)
      .all(...ids, limit) as Row[];
    return rows.map((r) => {
      const d = this.dto(r, actor);
      return {
        id: d.id, kind: d.kind, name: d.name, scope: d.scope, project: d.project, proposed_by: d.proposed_by, proposed_at: d.proposed_at,
        reason: oneLine(d.reason, 280), evidence: d.evidence, stale: d.stale, from_run: d.from_run,
      };
    });
  }

  /** The curator's brief data for a project (src/curator.ts): its recent history, and its open and recently rejected proposals. */
  curatorData(projectKey: string, windowHours: number) {
    const p = this.db.prepare('SELECT id FROM projects WHERE key = ? COLLATE NOCASE').get(projectKey) as Row;
    return { data: gatherCuratorData(this.db, this.now(), p.id, windowHours), proposals: this.forCurator(p.id, REJECTED_DAYS) };
  }

  /** Recent proposals in a project for the curator's brief: open ones, and those rejected in the last `days` days with the reason. */
  forCurator(projectId: number, days: number) {
    const since = new Date(this.now().getTime() - days * 86400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT sp.*, u.username AS proposer, d.username AS decider FROM skill_proposals sp JOIN users u ON u.id = sp.proposed_by LEFT JOIN users d ON d.id = sp.decided_by
         WHERE sp.project_id = ? AND (sp.state = 'open' OR (sp.state = 'rejected' AND sp.decided_at >= ?)) ORDER BY sp.id DESC LIMIT 60`,
      )
      .all(projectId, since) as Row[];
    return rows.map((r) => ({
      id: r.id as number, kind: r.kind as string, name: r.name as string, state: r.state as string, proposed_by: r.proposer as string, proposed_at: r.proposed_at as string,
      reason: r.reason as string, evidence: list(r.evidence), decided_by: (r.decider ?? null) as string | null, decided_at: (r.decided_at ?? null) as string | null,
      decision_note: r.decision_note as string,
    }));
  }
}
