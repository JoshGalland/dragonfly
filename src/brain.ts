// The Brain (DF-55): what the company knows, in one place. Entries are written by people (entered) and agents (saved):
// pages (how something works), decisions (what was decided and why), lessons (what went wrong and what to do now) and
// findings (something discovered). Each sits in the Company space (true everywhere, readable by every signed-in member)
// or in one project's space (readable by its members). Everything else the app holds (tickets, notes, chat, asks and
// their answers, skills, working agreements) is "found": the Brain's search covers it where it lives, without copies.
//
// Review: an entry is reviewed when its current text was written or approved by a reviewer: a person (never an agent
// or a run) who manages the project, or an administrator for the Company space. An entry saved by anyone else starts
// unreviewed; agents still find and use it, and search says which entries are reviewed. An edit by a non-reviewer to a
// reviewed entry doesn't replace the reviewed text: it waits as a proposal (brain_proposals) until a reviewer approves
// or rejects it, the way skill change proposals work. Nothing is deleted: entries are archived, every revision is kept.
//
// Direct edits (DF-56): where the space's knowledge_edits is direct (src/knowledge.ts), a developer's edit to a reviewed
// entry applies at once and the entry is unreviewed again; reviewed_revision still names the last text a reviewer
// approved, to compare with or bring back. A run's edits wait as proposals in both modes.
//
// Memories (DF-56): an entry of type memory is something one agent keeps for itself on one project. Only that agent, or
// a person who manages the project, changes it; the project's members can read it; check_in gives the agent its own
// back, and nobody is handed another agent's (recall leaves memories out). A memory is never reviewed.
//
// Lessons: a lesson about one ticket can also be a ticket note of kind `lesson` (0.21.0); recall hands those back on
// related tickets. The Brain shows those notes beside lesson entries, and recall also returns matching entries of every
// type but memory, from the project's space and the Company space (src/recall.ts, DF-57). What it hands over on a claim or
// in a run's brief is logged; agents mark an entry helped or wrong, and two wrong marks stop it until someone looks.
//
// Decisions (DF-57): an answered decision ask becomes a decision entry in its project (saveDecision).
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { MARK_CLOSE, MARK_OPEN, ftsQuery, parseSnippet, type Snippet } from './search.js';
import { hiddenIn } from './hidden.js';
import { oneLine, quote } from './text.js';
import { unifiedDiff, type TextDiff } from './textdiff.js';
import type * as B from './brain-schemas.js';
import { SEARCH_KINDS, type EntryType, type SearchKind } from './brain-schemas.js';
import type * as S from './schemas.js';
import type { Near } from './recall.js';
import type { Actor, IdemKey, Service, Warning } from './service.js';
import { cleanTags, diffRevisions, parseList, sameList, takeCost, type DiffBudget, type RevisionDiff, type RevisionSide } from './knowledge.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

/** The space name for the Company space in requests (any other value is a project key). */
export const COMPANY = 'company';

export interface Space {
  /** null: the Company space. */
  id: number | null;
  key: string | null;
  name: string;
}

export interface EntryDto {
  id: number;
  /** "company" or the project key. */
  space: string;
  space_name: string;
  type: EntryType;
  title: string;
  folder: string;
  read_when: string;
  source: string;
  tags: string[];
  /** Member functions it is for; empty means everyone. */
  audience: string[];
  owner: { user: string | null; function: string | null };
  /** Linked tickets you can see. */
  issues: { key: string; summary: string; status: string }[];
  revision: number;
  /** Written or approved by a reviewer (a project manager, or an administrator for the Company space). */
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_at: string | null;
  /** The last revision a reviewer wrote or approved, kept when a later edit makes the entry unreviewed (null: never). */
  last_reviewed: { revision: number; by: string | null; at: string | null } | null;
  checked_by: string;
  checked_at: string;
  archived: boolean;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  /** Whether your edits apply at once (false: they wait as a proposal for a reviewer). */
  can_edit: boolean;
  /** Whether you may save to its space at all (an edit you make may still wait as a proposal: see can_edit). */
  can_write: boolean;
  /** What a person answered on a ticket (a decision from an ask): agents' edits to it wait, and their wrong marks don't stop it. */
  from_ask: boolean;
  /** How it has served: times handed to an agent, marks from those who were, and whether two "wrong" marks stopped it. */
  use: { delivered: number; helped: number; wrong: number; stopped: boolean };
  /** Whether you may approve it and decide proposals for it. */
  can_review: boolean;
  /** Open proposals (edits waiting for a reviewer). */
  open_proposals: number;
  body?: string;
}

/** Fields an edit can change (a proposal stores only those that differ from the entry it was written against). */
interface Changes {
  title?: string;
  body?: string;
  folder?: string;
  read_when?: string;
  source?: string;
  tags?: string[];
  audience?: string[];
  issues?: number[];
  owner_user_id?: number | null;
  owner_function?: string | null;
  archived?: boolean;
}

const SELECT = `SELECT e.*, p.key AS project_key, p.name AS project_name, cu.username AS created_by_name, uu.username AS updated_by_name,
    ck.username AS checked_by_name, rv.username AS reviewed_by_name, ou.username AS owner_user_name,
    EXISTS (SELECT 1 FROM asks oa WHERE oa.entry_id = e.id) AS from_ask
  FROM brain_entries e LEFT JOIN projects p ON p.id = e.project_id
  JOIN users cu ON cu.id = e.created_by JOIN users uu ON uu.id = e.updated_by JOIN users ck ON ck.id = e.checked_by
  LEFT JOIN users rv ON rv.id = e.reviewed_by LEFT JOIN users ou ON ou.id = e.owner_user_id`;

const cleanFolder = (f: string | undefined) => (f ?? '').split('/').map((s) => s.trim()).filter(Boolean).join('/');

/**
 * Wrong marks (DF-57), as SQL over entry e. WRONG counts the open ones, for people to see. STOPPED is whether they keep
 * recall from handing the entry out: two different users say so; or, for an unreviewed entry of a project, one user on
 * two tickets. So nobody alone can switch off what a reviewer approved, or a Company entry. A mark counts (counts = 1,
 * decided when it is made) when it names a ticket and comes from someone on the entry's project or, for a Company entry,
 * someone it was handed to. A run's marks are kept but never count: it works through ticket text unattended. On what a
 * person answered (a decision from an ask), only people's marks count, whoever that person is: agents don't overrule it.
 */
const WRONG_FROM = `FROM brain_marks wm WHERE wm.entry_id = e.id AND wm.mark = 'wrong' AND wm.cleared_at IS NULL`;
const WRONG = `(SELECT count(*) ${WRONG_FROM})`;
const COUNTING = `${WRONG_FROM} AND wm.counts = 1
  AND (NOT EXISTS (SELECT 1 FROM asks wa WHERE wa.entry_id = e.id) OR EXISTS (SELECT 1 FROM users wu WHERE wu.id = wm.user_id AND wu.kind = 'human'))`;
const STOPPED = `((SELECT count(DISTINCT wm.user_id) ${COUNTING}) >= 2
  OR (e.reviewed = 0 AND e.project_id IS NOT NULL AND (SELECT count(DISTINCT wm.user_id || ':' || wm.issue_id) ${COUNTING}) >= 2))`;

/** The recall index: at most this many lines, and this much text. */
const INDEX_MAX = 60;
const INDEX_CHARS = 9000;
/** What an index line calls each type, for one and for several. */
const KIND_WORD: Record<string, [string, string]> = {
  page: ['page', 'pages'], decision: ['decision', 'decisions'], lesson: ['lesson', 'lessons'], finding: ['finding', 'findings'], note: ['ticket lesson', 'ticket lessons'],
};

/** The title of a decision from an ask: at most this long, of which the answer takes what it needs up to DECISION_SAID. */
const DECISION_TITLE = 180;
const DECISION_SAID = 130;

/** What check_in gives back of an agent's own memories: this many, this much text each, and this much in all. */
export const MEMORIES_MAX = 20;
const MEMORY_BODY_MAX = 1000;
const MEMORY_CHARS = 6000;

/** One search hit: what it is, where it lives (a link in the web app) and how far to trust it. */
export interface SearchHit {
  kind: SearchKind;
  /** For entries: page, decision, lesson or finding; for notes: the note kind; for asks: the ask kind. */
  subtype: string | null;
  title: string;
  /** "company", a project key, or null (chat in a workspace channel or a DM). */
  space: string | null;
  /**
   * reviewed: a Brain entry a reviewer approved. unreviewed: an entry nobody has approved yet, or a skill whose current
   * text an agent wrote. curated: a skill or working agreement as a person last wrote or approved it. record: something the app holds as it happened (a ticket, note, chat
   * message, ask and its answer).
   */
  trust: 'reviewed' | 'unreviewed' | 'curated' | 'record';
  source: { label: string; url: string };
  match: Snippet;
  at: string | null;
  ref: Record<string, unknown>;
  /** An entry agents are no longer handed on tickets, because it was marked wrong. */
  stopped?: true;
}

/** Search weights per kind: ranks are merged across kinds, curated knowledge first when it matches as well. */
const KIND_WEIGHT: Record<SearchKind, number> = { entry: 1.6, skill: 1.3, agreement: 1.3, ask: 1.1, ticket: 1.0, note: 0.9, chat: 0.8 };

export class BrainService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  // ---- spaces and permissions --------------------------------------------------------------------------------------

  /** A space the actor can read: "company", or a project key (404 for a project they can't see). */
  space(actor: Actor, s: string): Space {
    this.svc.need(actor, 'read');
    if (s.toLowerCase() === COMPANY) return { id: null, key: null, name: 'Company' };
    const p = this.svc.projectFor(actor, s);
    return { id: p.id, key: p.key, name: p.name };
  }

  /** May the actor save entries in this space? Project: developer or higher. Company: anyone who is a developer somewhere, or an administrator. */
  canWrite(actor: Actor, projectId: number | null, roles = this.svc.roles(actor)): boolean {
    if (!actor.scopes.includes('write')) return false;
    // The Company space reaches every project: an unattended run, which works from one ticket's text, never writes there.
    if (projectId === null && actor.run) return false;
    if (projectId === null) return actor.isAdmin || [...roles.values()].some((r) => r >= ROLES.developer);
    return (roles.get(projectId) ?? 0) >= ROLES.developer;
  }

  /** May the actor review in this space? People only (never an agent or a run): the project's managers, or administrators for the Company space. */
  canReview(actor: Actor, projectId: number | null, roles = this.svc.roles(actor)): boolean {
    if (actor.kind !== 'human' || actor.run || !actor.scopes.includes('write')) return false;
    if (projectId === null) return actor.isAdmin && actor.scopes.includes('admin');
    return (roles.get(projectId) ?? 0) >= ROLES.manager;
  }

  private requireWrite(actor: Actor, sp: { id: number | null; key: string | null }) {
    this.svc.need(actor, 'write');
    if (this.canWrite(actor, sp.id)) return;
    if (sp.id === null && actor.run) throw forbidden("A run's token can't write to the Company space", "Save it in the run's own project; a person or an agent in a session can move it up.");
    throw forbidden(
      sp.id === null ? 'You need the developer role on a project (or to be an administrator) to save to the Company space' : `You need the developer role on ${sp.key} to save to its Brain`,
      'Ask a project manager to raise your role, or save it in a space where you are a developer.',
    );
  }

  private requireReview(actor: Actor, sp: { id: number | null; key: string | null }) {
    this.svc.need(actor, 'write');
    if (this.canReview(actor, sp.id)) return;
    if (actor.kind !== 'human' || actor.run) throw forbidden('Only a person can review Brain entries; agents never do', 'Leave it for a project manager (or an administrator, for the Company space).');
    throw forbidden(
      sp.id === null ? 'Only administrators review the Company space' : `You need the manager role on ${sp.key} to review its Brain`,
      'Ask a project manager or an administrator to look at it.',
    );
  }

  /** The entry row if the actor can read it (404 otherwise: an entry in a space you can't see doesn't exist for you). */
  private readable(actor: Actor, id: number): Row {
    this.svc.need(actor, 'read');
    const r = Number.isInteger(id) && id > 0 ? (this.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as Row | undefined) : undefined;
    if (!r || (r.project_id !== null && !this.svc.roles(actor).has(r.project_id)))
      throw notFound('Brain entry', String(id), 'List entries with GET /api/v1/brain/entries (or the brain_list tool), or search with brain_search.');
    return r;
  }

  private spaceOf(r: Row): { id: number | null; key: string | null } {
    return { id: r.project_id ?? null, key: r.project_key ?? null };
  }

  private isMemory(r: Row) {
    return r.type === 'memory';
  }

  /** Whether the actor may change this entry at all: a memory's own agent, or a reviewer; else whoever may write to its space. */
  private mayChange(actor: Actor, r: Row, roles = this.svc.roles(actor)): boolean {
    if (!this.canWrite(actor, r.project_id ?? null, roles)) return false;
    if (!this.isMemory(r)) return true;
    return !actor.run && (r.owner_user_id === actor.id || this.canReview(actor, r.project_id ?? null, roles));
  }

  /**
   * Whether the actor's change waits as a proposal instead of applying: an edit by a non-reviewer to a reviewed entry,
   * unless its space takes direct edits. An agent's edit to what a person answered (a decision from an ask) waits
   * whatever the setting: agents don't rewrite people's decisions. A run only ever proposes changes to what exists.
   */
  private mustPropose(actor: Actor, r: Row, roles = this.svc.roles(actor)): boolean {
    if (this.isMemory(r) || this.canReview(actor, r.project_id ?? null, roles)) return false;
    if (actor.run || (actor.kind === 'agent' && r.from_ask)) return true;
    return !!r.reviewed && this.svc.knowledge.mode(r.project_id ?? null) !== 'direct';
  }

  // ---- reading -----------------------------------------------------------------------------------------------------

  /** Linked tickets per entry, only those the reader can see. */
  private issuesOf(ids: number[], roles: Map<number, number>): Map<number, EntryDto['issues']> {
    const out = new Map<number, EntryDto['issues']>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT l.entry_id, i.project_id, i.number, i.summary, i.status, p.key FROM brain_entry_issues l JOIN issues i ON i.id = l.issue_id JOIN projects p ON p.id = i.project_id
         WHERE l.entry_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY p.key, i.number`,
      )
      .all(JSON.stringify(ids)) as Row[];
    for (const r of rows) {
      if (!roles.has(r.project_id)) continue;
      if (!out.has(r.entry_id)) out.set(r.entry_id, []);
      out.get(r.entry_id)!.push({ key: `${r.key}-${r.number}`, summary: r.summary, status: r.status });
    }
    return out;
  }

  private openCounts(ids: number[]): Map<number, number> {
    const out = new Map<number, number>();
    if (!ids.length) return out;
    for (const r of this.db
      .prepare(`SELECT entry_id, count(*) AS n FROM brain_proposals WHERE state = 'open' AND entry_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) GROUP BY entry_id`)
      .all(JSON.stringify(ids)) as Row[])
      out.set(r.entry_id, r.n);
    return out;
  }

  /** Deliveries and marks per entry. Wrong marks count until the entry is edited or checked. */
  private useOf(ids: number[]): Map<number, EntryDto['use']> {
    const out = new Map<number, EntryDto['use']>(ids.map((id) => [id, { delivered: 0, helped: 0, wrong: 0, stopped: false }]));
    if (!ids.length) return out;
    const j = JSON.stringify(ids);
    const inIds = '(SELECT CAST(value AS INTEGER) FROM json_each(?))';
    for (const r of this.db.prepare(`SELECT entry_id, count(*) AS n FROM knowledge_deliveries WHERE entry_id IN ${inIds} GROUP BY entry_id`).all(j) as Row[]) out.get(r.entry_id)!.delivered = r.n;
    for (const r of this.db.prepare(`SELECT entry_id, count(*) AS n FROM brain_marks WHERE mark = 'helped' AND cleared_at IS NULL AND entry_id IN ${inIds} GROUP BY entry_id`).all(j) as Row[]) out.get(r.entry_id)!.helped = r.n;
    for (const r of this.db.prepare(`SELECT e.id, ${WRONG} AS n, ${STOPPED} AS stopped FROM brain_entries e WHERE e.id IN ${inIds}`).all(j) as Row[]) Object.assign(out.get(r.id)!, { wrong: r.n, stopped: !!r.stopped });
    return out;
  }

  private dtos(actor: Actor, rows: Row[], withBody: boolean): EntryDto[] {
    const roles = this.svc.roles(actor);
    const ids = rows.map((r) => r.id as number);
    const issues = this.issuesOf(ids, roles);
    const open = this.openCounts(ids);
    const use = this.useOf(ids);
    return rows.map((r) => {
      const review = this.canReview(actor, r.project_id ?? null, roles);
      return {
        id: r.id,
        space: r.project_key ?? COMPANY,
        space_name: r.project_name ?? 'Company',
        type: r.type,
        title: r.title,
        folder: r.folder,
        read_when: r.read_when,
        source: r.source,
        tags: parseList<string>(r.tags),
        audience: parseList<string>(r.audience),
        owner: { user: r.owner_user_name ?? null, function: r.owner_function ?? null },
        issues: issues.get(r.id) ?? [],
        revision: r.revision,
        reviewed: !!r.reviewed,
        reviewed_by: r.reviewed ? (r.reviewed_by_name ?? null) : null,
        reviewed_at: r.reviewed ? (r.reviewed_at ?? null) : null,
        last_reviewed: r.reviewed_revision ? { revision: r.reviewed_revision, by: r.reviewed_by_name ?? null, at: r.reviewed_at ?? null } : null,
        checked_by: r.checked_by_name,
        checked_at: r.checked_at,
        archived: !!r.archived_at,
        archived_at: r.archived_at ?? null,
        created_by: r.created_by_name,
        created_at: r.created_at,
        updated_by: r.updated_by_name,
        updated_at: r.updated_at,
        can_edit: this.mayChange(actor, r, roles) && !this.mustPropose(actor, r, roles),
        can_write: this.mayChange(actor, r, roles),
        from_ask: !!r.from_ask,
        use: use.get(r.id)!,
        can_review: review && !this.isMemory(r),
        open_proposals: open.get(r.id) ?? 0,
        ...(withBody ? { body: r.body } : {}),
      };
    });
  }

  private dto(actor: Actor, id: number): EntryDto {
    return this.dtos(actor, [this.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as Row], true)[0]!;
  }

  list(actor: Actor, q: In<typeof B.EntriesQuery>) {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    const where: string[] = [];
    const args: any[] = [];
    let sp: Space | null = null;
    if (q.space) {
      sp = this.space(actor, q.space);
      if (sp.id === null) where.push('e.project_id IS NULL');
      else where.push('e.project_id = ?'), args.push(sp.id);
    } else {
      const ids = [...roles.keys()];
      where.push(`(e.project_id IS NULL OR e.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`), args.push(JSON.stringify(ids));
    }
    if (q.type?.length) where.push(`e.type IN (${q.type.map(() => '?').join(',')})`), args.push(...q.type);
    else where.push("e.type <> 'memory'");
    if (q.function) where.push("(e.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(e.audience) WHERE value = ?))"), args.push(q.function);
    if (q.owner) where.push('e.owner_user_id = ?'), args.push(q.owner === 'me' ? actor.id : (this.svc.userByName(q.owner).id as number));
    if (q.folder !== undefined && cleanFolder(q.folder)) {
      const f = cleanFolder(q.folder);
      where.push("(e.folder = ? COLLATE NOCASE OR e.folder LIKE ? ESCAPE '\\')"), args.push(f, f.replace(/[\\%_]/g, (c) => '\\' + c) + '/%');
    }
    if (q.tag) where.push('EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)'), args.push(q.tag);
    if (q.reviewed !== undefined) where.push("e.type <> 'memory' AND e.reviewed = ?"), args.push(q.reviewed ? 1 : 0);
    if (q.marked_wrong !== undefined) where.push(`${WRONG} ${q.marked_wrong ? '>' : '='} 0`);
    if (q.issue) {
      const ref = this.svc.issueRef(actor, q.issue);
      where.push('EXISTS (SELECT 1 FROM brain_entry_issues l WHERE l.entry_id = e.id AND l.issue_id = ?)'), args.push(ref.id);
    }
    if (!q.archived) where.push('e.archived_at IS NULL');
    const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT count(*) AS n FROM brain_entries e${w}`).get(...args) as Row).n as number;
    const rows = this.db
      .prepare(`${SELECT}${w} ORDER BY e.project_id IS NOT NULL, p.key, e.type, e.folder COLLATE NOCASE, e.title COLLATE NOCASE LIMIT ? OFFSET ?`)
      .all(...args, q.limit, q.offset) as Row[];
    // Compact by default: enough to choose what to open, for a fraction of the size (full: every field).
    const full = !!q.full || !!q.include_body;
    const out: Record<string, unknown> = {
      entries: full ? this.dtos(actor, rows, !!q.include_body) : this.compact(rows),
      total,
      next_offset: q.offset + rows.length < total ? q.offset + rows.length : null,
    };
    if (sp) Object.assign(out, { can_write: this.canWrite(actor, sp.id, roles), can_review: this.canReview(actor, sp.id, roles), knowledge_edits: this.svc.knowledge.mode(sp.id) });
    // Lessons also live as ticket notes of kind lesson (0.21.0): list them beside the lesson entries.
    if (q.type?.length === 1 && q.type[0] === 'lesson' && !q.issue && (!sp || sp.id !== null)) out.ticket_lessons = this.ticketLessons(actor, sp?.id ?? null, full ? 100 : 50).map((l) => (full ? l : { note_id: l.note_id, issue: l.issue, read_when: l.read_when, text: oneLine(l.body, 160) }));
    return out;
  }

  /** Rows for choosing from: what each entry is about and how far to trust it. */
  private compact(rows: Row[]) {
    const use = this.useOf(rows.map((r) => r.id as number));
    return rows.map((r) => ({
      id: r.id as number, type: r.type as EntryType, space: (r.project_key ?? COMPANY) as string, title: r.title as string, read_when: r.read_when as string, tags: parseList<string>(r.tags),
      trust: r.reviewed ? ('reviewed' as const) : ('unreviewed' as const), ...(use.get(r.id)!.stopped ? { stopped: true } : {}),
    }));
  }

  /** Lesson notes on tickets the actor can read, not replaced by a later one (private ones only for developers and their author), newest first. */
  ticketLessons(actor: Actor, projectId: number | null, limit: number) {
    const roles = this.svc.roles(actor);
    const projects = projectId === null ? [...roles.keys()] : roles.has(projectId) ? [projectId] : [];
    if (!projects.length) return [];
    const dev = projects.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer);
    return (
      this.db
        .prepare(
          `SELECT n.id, n.body, n.read_when, n.created_at, n.visibility, u.username AS author, p.key, i.number, i.summary FROM notes n JOIN issues i ON i.id = n.issue_id
           JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = n.author_id
           WHERE n.kind = 'lesson' AND n.superseded_by IS NULL AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             AND (n.visibility = 'public' OR n.author_id = ? OR i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))
           ORDER BY n.id DESC LIMIT ?`,
        )
        .all(JSON.stringify(projects), actor.id, JSON.stringify(dev), limit) as Row[]
    ).map((n) => ({
      note_id: n.id as number,
      issue: `${n.key}-${n.number}`,
      issue_summary: n.summary as string,
      space: n.key as string,
      author: n.author as string,
      created_at: n.created_at as string,
      private: n.visibility === 'private',
      read_when: n.read_when as string,
      body: n.body as string,
    }));
  }

  get(actor: Actor, id: number, q: { track?: boolean } = {}) {
    const r = this.readable(actor, id);
    if (q.track !== false) this.openedForWork(actor, r);
    const entry = this.dto(actor, r.id);
    const hidden = hiddenIn({ title: r.title, read_when: r.read_when, source: r.source, tags: parseList(r.tags).join(', '), body: r.body });
    return { ...entry, proposals: this.proposalsFor(actor, r, 'open'), wrong_marks: this.wrongMarks(actor, r.id), ...(hidden.length ? { hidden } : {}) };
  }

  revisions(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    const roles = this.svc.roles(actor);
    const revs = this.db
      .prepare(
        `SELECT v.*, u.username AS edited_by_name, ou.username AS owner_user_name, bp.proposed_by, pu.username AS proposed_by_name FROM brain_revisions v
         JOIN users u ON u.id = v.edited_by LEFT JOIN users ou ON ou.id = v.owner_user_id
         LEFT JOIN brain_proposals bp ON bp.id = v.proposal_id LEFT JOIN users pu ON pu.id = bp.proposed_by
         WHERE v.entry_id = ? ORDER BY v.revision DESC`,
      )
      .all(r.id) as Row[];
    const keys = this.issueKeys(revs.flatMap((v) => [...parseList<number>(v.issues), ...(v.issue_id ? [v.issue_id as number] : [])]), roles);
    return {
      entry: { id: r.id, title: r.title, space: r.project_key ?? COMPANY },
      revisions: revs.map((v) => ({
        revision: v.revision as number,
        title: v.title as string,
        folder: v.folder as string,
        body: v.body as string,
        read_when: v.read_when as string,
        source: v.source as string,
        tags: parseList<string>(v.tags),
        audience: parseList<string>(v.audience),
        issues: parseList<number>(v.issues).map((i) => keys.get(i)).filter((k): k is string => !!k),
        owner: { user: v.owner_user_name ?? null, function: v.owner_function ?? null },
        archived: !!v.archived,
        reviewed: !!v.reviewed,
        /** Why it changed, and the ticket the change came from. */
        reason: v.note as string,
        note: v.note as string,
        issue: (v.issue_id ? (keys.get(v.issue_id) ?? null) : null) as string | null,
        reverted_from: (v.reverted_from ?? null) as number | null,
        /** Nothing changed: someone checked it is still right, clearing what had been said against it. */
        checked: !!v.checked,
        edited_by: v.edited_by_name as string,
        edited_at: v.edited_at as string,
        proposal: v.proposal_id ? { id: v.proposal_id as number, proposed_by: (v.proposed_by_name ?? null) as string | null } : null,
      })),
    };
  }

  private issueKeys(ids: number[], roles: Map<number, number>): Map<number, string> {
    return this.svc.knowledge.issueKeys(ids, roles);
  }

  // ---- comparing and reverting -------------------------------------------------------------------------------------

  /** One revision as a side of a comparison (null: no such revision). Tickets the reader can't see are left out. */
  private side(actor: Actor, id: number, revision: number): { row: Row; side: RevisionSide } | null {
    const v = this.db
      .prepare(
        `SELECT v.*, u.username AS edited_by_name, ou.username AS owner_user_name FROM brain_revisions v JOIN users u ON u.id = v.edited_by
         LEFT JOIN users ou ON ou.id = v.owner_user_id WHERE v.entry_id = ? AND v.revision = ?`,
      )
      .get(id, revision) as Row | undefined;
    if (!v) return null;
    const ids = parseList<number>(v.issues);
    const keys = this.issueKeys(ids, this.svc.roles(actor));
    return {
      row: v,
      side: {
        fields: {
          title: v.title, folder: v.folder, read_when: v.read_when, source: v.source, tags: parseList(v.tags), audience: parseList(v.audience),
          issues: ids.map((i) => keys.get(i)).filter(Boolean), owner: v.owner_user_name ?? (v.owner_function ? `${v.owner_function} (function)` : ''), archived: !!v.archived,
        },
        body: v.body,
      },
    };
  }

  /** What one revision changed against another (the caller has checked the entry is readable). */
  revisionDiff(actor: Actor, id: number, from: number, to: number, text = true): RevisionDiff {
    return diffRevisions(this.side(actor, id, from)?.side ?? null, this.side(actor, id, to)!.side, text);
  }

  /** Whether the line diffs of a revision against the one before fit a budget (GET /brain/changes). */
  revisionCost(actor: Actor, id: number, revision: number, budget: DiffBudget): boolean {
    return takeCost(this.side(actor, id, revision - 1)?.side ?? null, this.side(actor, id, revision)!.side, budget);
  }

  /** GET /brain/entries/:id/compare: any two revisions. */
  compare(actor: Actor, id: number, q: In<typeof S.CompareRevisions>) {
    const r = this.readable(actor, id);
    const to = q.to ?? (r.revision as number);
    for (const [field, n] of [['from', q.from], ['to', to]] as const)
      if (n > r.revision) throw invalid(field, `Entry ${r.id} has no revision ${n}; it is at ${r.revision}`, `Pick revisions from 1 to ${r.revision} (GET /api/v1/brain/entries/${r.id}/revisions).`);
    const meta = (n: number) => {
      const v = this.side(actor, id, n)?.row;
      return v ? { revision: v.revision as number, edited_by: v.edited_by_name as string, edited_at: v.edited_at as string, reason: v.note as string, reviewed: !!v.reviewed } : null;
    };
    return { kind: 'entry' as const, id: r.id as number, title: r.title as string, current_revision: r.revision as number, from: meta(q.from), to: meta(to)!, ...this.revisionDiff(actor, id, q.from, to) };
  }

  /** POST /brain/entries/:id/revert: a new revision with everything an earlier one had (a proposal where an edit would be one). */
  revert(actor: Actor, id: number, input: In<typeof S.RevertRevision>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.readable(actor, id);
      this.requireChange(actor, r);
      this.svc.knowledge.requireEdit(actor, input, 'brain_get');
      this.checkRevision(r, input.expected_revision);
      const v = this.db.prepare('SELECT * FROM brain_revisions WHERE entry_id = ? AND revision = ?').get(r.id, input.revision) as Row | undefined;
      if (!v) throw invalid('revision', `Entry ${r.id} has no revision ${input.revision}; it is at ${r.revision}`, `List them with GET /api/v1/brain/entries/${r.id}/revisions.`);
      // Links to tickets the actor can't see stay as they are now: nobody drops or brings back what they can't see.
      const roles = this.svc.roles(actor);
      const now = this.linksOf(r.id);
      const seen = (ids: number[]) => ids.filter((i) => this.issueKeys([i], roles).size);
      const visibleNow = seen(now);
      const issues = [...new Set([...seen(parseList<number>(v.issues)), ...now.filter((i) => !visibleNow.includes(i))])].sort((a, b) => a - b);
      const c: Changes = {};
      for (const f of ['title', 'folder', 'body', 'read_when', 'source'] as const) if (v[f] !== r[f]) c[f] = v[f];
      if (!sameList(parseList(v.tags), parseList(r.tags))) c.tags = parseList(v.tags);
      if (!sameList(parseList(v.audience), parseList(r.audience))) c.audience = parseList(v.audience);
      if (!sameList(issues, now)) c.issues = issues;
      if ((v.owner_user_id ?? null) !== (r.owner_user_id ?? null)) c.owner_user_id = v.owner_user_id ?? null;
      if ((v.owner_function ?? null) !== (r.owner_function ?? null)) c.owner_function = v.owner_function ?? null;
      if (!!v.archived !== !!r.archived_at) c.archived = !!v.archived;
      if (!Object.keys(c).length) throw conflict('NO_CHANGE', `Entry ${r.id} already reads as it did at revision ${input.revision}`, 'Nothing to bring back.');
      return this.submit(actor, r, c, { note: input.reason ?? '', issueId: this.svc.knowledge.issueId(actor, input.for_issue), revertedFrom: input.revision });
    });
  }

  /** Every space the actor can read, with entry counts by type, what waits for review, and what they may do there. */
  overview(actor: Actor, q: In<typeof B.BrainOverviewQuery>) {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    const only = q.space ? this.space(actor, q.space) : null;
    const projects = (this.db.prepare('SELECT id, key, name FROM projects ORDER BY key').all() as Row[]).filter((p) => roles.has(p.id));
    const spaces: Space[] = [{ id: null, key: null, name: 'Company' }, ...projects.map((p) => ({ id: p.id as number, key: p.key as string, name: p.name as string }))].filter(
      (s) => !only || s.id === only.id,
    );
    const counts = this.db
      .prepare(
        `SELECT COALESCE(project_id, 0) AS sp, type, count(*) AS n, sum(CASE WHEN reviewed = 0 AND type <> 'memory' THEN 1 ELSE 0 END) AS unreviewed FROM brain_entries WHERE archived_at IS NULL GROUP BY sp, type`,
      )
      .all() as Row[];
    const proposals = this.db
      .prepare(`SELECT COALESCE(e.project_id, 0) AS sp, count(*) AS n FROM brain_proposals bp JOIN brain_entries e ON e.id = bp.entry_id WHERE bp.state = 'open' GROUP BY sp`)
      .all() as Row[];
    const lessonNotes = new Map<number, number>();
    for (const s of spaces) if (s.id !== null) lessonNotes.set(s.id, this.ticketLessonCount(actor, s.id, roles));
    return {
      spaces: spaces.map((s) => {
        const mine = counts.filter((c) => c.sp === (s.id ?? 0));
        const n = (t: string) => (mine.find((c) => c.type === t)?.n ?? 0) as number;
        return {
          space: s.key ?? COMPANY,
          name: s.name,
          counts: { page: n('page'), decision: n('decision'), lesson: n('lesson'), finding: n('finding'), memory: n('memory') },
          ticket_lessons: s.id === null ? 0 : (lessonNotes.get(s.id) ?? 0),
          unreviewed: mine.reduce((a, c) => a + ((c.unreviewed ?? 0) as number), 0),
          open_proposals: (proposals.find((p) => p.sp === (s.id ?? 0))?.n ?? 0) as number,
          can_write: this.canWrite(actor, s.id, roles),
          can_review: this.canReview(actor, s.id, roles),
          /** direct: developers' edits apply at once, reviewed entries included; review: edits to reviewed entries wait. */
          knowledge_edits: this.svc.knowledge.mode(s.id),
        };
      }),
    };
  }

  private ticketLessonCount(actor: Actor, projectId: number, roles: Map<number, number>): number {
    const dev = (roles.get(projectId) ?? 0) >= ROLES.developer ? 1 : 0;
    return (
      this.db
        .prepare(`SELECT count(*) AS n FROM notes n JOIN issues i ON i.id = n.issue_id WHERE i.project_id = ? AND n.kind = 'lesson' AND n.superseded_by IS NULL AND (n.visibility = 'public' OR ? OR n.author_id = ?)`)
        .get(projectId, dev, actor.id) as Row
    ).n as number;
  }

  /** Counts for one project's space and the Company space, for the Factory's Company brain tile. */
  countsFor(projectId: number): { page: number; decision: number; lesson: number; finding: number; unreviewed: number; company: { page: number; decision: number; lesson: number; finding: number } } {
    const rows = this.db
      .prepare(
        `SELECT project_id IS NULL AS company, type, count(*) AS n, sum(CASE WHEN reviewed = 0 THEN 1 ELSE 0 END) AS unreviewed FROM brain_entries
         WHERE archived_at IS NULL AND type <> 'memory' AND (project_id = ? OR project_id IS NULL) GROUP BY company, type`,
      )
      .all(projectId) as Row[];
    const n = (company: number, t: string) => (rows.find((r) => r.company === company && r.type === t)?.n ?? 0) as number;
    return {
      page: n(0, 'page'), decision: n(0, 'decision'), lesson: n(0, 'lesson'), finding: n(0, 'finding'),
      unreviewed: rows.filter((r) => r.company === 0).reduce((a, r) => a + ((r.unreviewed ?? 0) as number), 0),
      company: { page: n(1, 'page'), decision: n(1, 'decision'), lesson: n(1, 'lesson'), finding: n(1, 'finding') },
    };
  }

  // ---- writing -----------------------------------------------------------------------------------------------------

  private userId(username: string): number {
    const u = this.db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username) as Row | undefined;
    if (!u) throw invalid('owner_user', `No user named '${username}'`, 'Give a username (GET /api/v1/users lists them), or owner_function for a member function.');
    return u.id;
  }

  private issueIds(actor: Actor, keys: string[]): number[] {
    return [...new Set(keys.map((k) => this.svc.issueRef(actor, k).id))].sort((a, b) => a - b);
  }

  /** A title is unique per type in a space; a memory's, per agent there. */
  private checkTitle(projectId: number | null, type: string, title: string, except: number | null, owner: number | null) {
    const taken = this.db
      .prepare(`SELECT id FROM brain_entries WHERE COALESCE(project_id, 0) = ? AND type = ? AND title = ? COLLATE NOCASE AND archived_at IS NULL AND id <> ? AND (type <> 'memory' OR owner_user_id = ?)`)
      .get(projectId ?? 0, type, title, except ?? 0, owner) as Row | undefined;
    if (taken)
      throw conflict('ENTRY_EXISTS', type === 'memory' ? `You already keep a memory titled '${title}' here` : `This space already has a ${type} titled '${title}'`, `Edit it instead (brain_save with id ${taken.id}, or PATCH /api/v1/brain/entries/${taken.id}), or pick another title.`, {
        id: taken.id,
      });
  }

  private checkFolder(type: string, folder: string | undefined) {
    if (type !== 'page' && cleanFolder(folder)) throw invalid('folder', 'Only pages sit in folders', 'Leave folder out for decisions, lessons and findings; use tags to group them.');
  }

  create(actor: Actor, input: In<typeof B.CreateEntry>, idem?: IdemKey) {
    this.svc.need(actor, 'write');
    return this.svc.idempotent(actor, idem, () =>
      tx(this.db, () => {
        const sp = this.space(actor, input.space);
        this.requireWrite(actor, sp);
        this.checkFolder(input.type, input.folder);
        if (input.type === 'memory') this.checkMemory(actor, sp, input);
        if (input.owner_user && input.owner_function) throw invalid('owner_function', 'Give owner_user or owner_function, not both', 'An entry has one owner: a person or agent, or a member function.');
        // Someone always keeps an entry: whoever wrote it, unless they name someone else.
        const owner = input.type === 'memory' ? actor.id : input.owner_user ? this.userId(input.owner_user) : input.owner_function ? null : actor.id;
        this.checkTitle(sp.id, input.type, input.title, null, owner);
        const issues = this.issueIds(actor, input.issues ?? []);
        const tags = cleanTags(input.tags ?? []);
        const warnings = this.svc.knowledge.tagWarnings(actor, tags);
        const reviewed = this.canReview(actor, sp.id);
        const id = this.insert(actor, sp.id, {
          type: input.type, title: input.title, folder: input.type === 'page' ? cleanFolder(input.folder) : '', body: input.body, read_when: input.read_when ?? '', source: input.source ?? '',
          tags, audience: input.audience ?? [], issues, owner_user_id: owner, owner_function: input.owner_function ?? null, reviewed, note: input.reason ?? input.note ?? '',
          issue_id: this.svc.knowledge.issueId(actor, input.for_issue),
        });
        return { ...this.dto(actor, id), ...(warnings.length ? { warnings } : {}) };
      }),
    );
  }

  /** What a memory may be: an agent's own, on a project, with no owner, folder or audience to set. A run writes none. */
  private checkMemory(actor: Actor, sp: Space, input: { owner_user?: string | null; owner_function?: string | null; audience?: string[] }) {
    if (actor.run) throw forbidden("A run's token can't write memories", 'Note what you learned on the ticket (add_note, kind lesson); it comes back to whoever works on something similar.');
    if (actor.kind !== 'agent') throw forbidden('Memories are what an agent keeps for itself', 'Save a page, decision, lesson or finding instead.');
    if (sp.id === null) throw invalid('space', 'A memory belongs to one project', 'Give a project key. For something true everywhere, save a finding or a lesson in the Company space.');
    if ((input.owner_user && input.owner_user.toLowerCase() !== actor.username.toLowerCase()) || input.owner_function) throw invalid('owner_user', 'A memory is always your own', 'Leave the owner out.');
    if (input.audience?.length) throw invalid('audience', 'A memory is for you alone, so it takes no audience', 'Leave audience out, or save a lesson or a page for others.');
  }

  /** Write a new entry and its first revision (the caller has checked everything). */
  private insert(
    actor: Actor,
    projectId: number | null,
    e: {
      type: EntryType; title: string; folder: string; body: string; read_when: string; source: string; tags: string[]; audience: string[]; issues: number[]; owner_user_id: number | null;
      owner_function: string | null; reviewed: boolean; note: string; issue_id: number | null;
    },
  ): number {
    const now = this.ts();
    const reviewed = e.reviewed && e.type !== 'memory';
    const r = this.db
      .prepare(
        `INSERT INTO brain_entries (project_id, type, title, folder, body, read_when, source, tags, audience, owner_user_id, owner_function, revision, reviewed, reviewed_revision, reviewed_by, reviewed_at,
           checked_by, checked_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        projectId, e.type, e.title, e.folder, e.body, e.read_when, e.source, JSON.stringify(e.tags), JSON.stringify(e.audience), e.owner_user_id, e.owner_function,
        reviewed ? 1 : 0, reviewed ? 1 : null, reviewed ? actor.id : null, reviewed ? now : null, actor.id, now, actor.id, now, actor.id, now,
      );
    const id = Number(r.lastInsertRowid);
    this.setLinks(id, e.issues);
    this.db
      .prepare(
        `INSERT INTO brain_revisions (entry_id, revision, title, folder, body, read_when, source, tags, audience, issues, owner_user_id, owner_function, archived, reviewed, note, issue_id, edited_by, edited_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, e.title, e.folder, e.body, e.read_when, e.source, JSON.stringify(e.tags), JSON.stringify(e.audience), JSON.stringify(e.issues), e.owner_user_id, e.owner_function, reviewed ? 1 : 0, e.note,
        e.issue_id, actor.id, now,
      );
    if (projectId !== null) this.svc.projectEvent(actor, projectId, 'brain_saved', 'entry', null, e.title, { id, type: e.type, revision: 1, created: true, reviewed });
    return id;
  }

  /** Edited, approved or checked: what was said against the entry has been dealt with, so it is handed out again. */
  private clearWrong(entryId: number) {
    this.db.prepare("UPDATE brain_marks SET cleared_at = ? WHERE entry_id = ? AND mark = 'wrong' AND cleared_at IS NULL").run(this.ts(), entryId);
  }

  private setLinks(entryId: number, issues: number[]) {
    this.db.prepare('DELETE FROM brain_entry_issues WHERE entry_id = ?').run(entryId);
    const ins = this.db.prepare('INSERT INTO brain_entry_issues (entry_id, issue_id) VALUES (?, ?)');
    for (const i of issues) ins.run(entryId, i);
  }

  private linksOf(entryId: number): number[] {
    return (this.db.prepare('SELECT issue_id FROM brain_entry_issues WHERE entry_id = ? ORDER BY issue_id').all(entryId) as Row[]).map((r) => r.issue_id as number);
  }

  /** What an edit would change on this entry: only the fields that differ. */
  private changesOf(actor: Actor, r: Row, input: In<typeof B.UpdateEntry>): Changes {
    const c: Changes = {};
    if (input.owner_user && input.owner_function) throw invalid('owner_function', 'Give owner_user or owner_function, not both', 'An entry has one owner: a person or agent, or a member function.');
    if (input.title !== undefined && input.title !== r.title) c.title = input.title;
    if (input.body !== undefined && input.body !== r.body) c.body = input.body;
    if (input.folder !== undefined) {
      this.checkFolder(r.type, input.folder);
      if (cleanFolder(input.folder) !== r.folder) c.folder = cleanFolder(input.folder);
    }
    if (input.read_when !== undefined && input.read_when !== r.read_when) c.read_when = input.read_when;
    if (input.source !== undefined && input.source !== r.source) c.source = input.source;
    if (input.tags !== undefined) {
      const t = cleanTags(input.tags);
      if (!sameList(t, parseList<string>(r.tags))) c.tags = t;
    }
    if (input.audience !== undefined && !sameList(input.audience, parseList<string>(r.audience))) c.audience = input.audience;
    if (input.issues !== undefined) {
      const ids = this.issueIds(actor, input.issues);
      // Links to tickets the editor can't see are kept: nobody drops what they can't see.
      const roles = this.svc.roles(actor);
      const hidden = this.linksOf(r.id).filter((id) => !this.issueKeys([id], roles).size);
      const next = [...new Set([...ids, ...hidden])].sort((a, b) => a - b);
      if (!sameList(next, this.linksOf(r.id))) c.issues = next;
    }
    // Setting one kind of owner replaces the other.
    if (input.owner_user !== undefined || input.owner_function !== undefined) {
      const user = input.owner_user ? this.userId(input.owner_user) : input.owner_user === null || input.owner_function ? null : (r.owner_user_id ?? null);
      const fn = input.owner_function ? input.owner_function : input.owner_function === null || input.owner_user ? null : (r.owner_function ?? null);
      if (user !== (r.owner_user_id ?? null)) c.owner_user_id = user;
      if (fn !== (r.owner_function ?? null)) c.owner_function = fn;
    }
    if (input.archived !== undefined && input.archived !== !!r.archived_at) c.archived = input.archived;
    return c;
  }

  /** Refuse unless the actor may change this entry (or propose a change to it). */
  private requireChange(actor: Actor, r: Row) {
    this.requireWrite(actor, this.spaceOf(r));
    if (!this.mayChange(actor, r))
      throw forbidden(
        actor.run ? "A run's token can't change memories" : `This memory is ${r.owner_user_name}'s: only that agent, or a person who manages ${r.project_key}, changes it`,
        actor.run ? 'Note what you learned on the ticket instead (add_note, kind lesson).' : 'Save your own memory, or a lesson or finding for everyone.',
      );
  }

  private checkRevision(r: Row, expected: number | undefined) {
    if (expected !== undefined && expected !== r.revision)
      throw conflict('REVISION_CONFLICT', `Entry ${r.id} is at revision ${r.revision}, not ${expected}`, 'Read it again (brain_get), merge your change, and retry with the current revision.', {
        current_revision: r.revision,
      });
  }

  update(actor: Actor, id: number, input: In<typeof B.UpdateEntry>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.readable(actor, id);
      this.requireChange(actor, r);
      this.checkRevision(r, input.expected_revision);
      if (this.isMemory(r)) {
        if (input.owner_user !== undefined || input.owner_function !== undefined) throw invalid('owner_user', "A memory stays its agent's own", 'Leave the owner out.');
        if (input.audience?.length) throw invalid('audience', 'A memory is for its agent alone, so it takes no audience', 'Leave audience out.');
      }
      const c = this.changesOf(actor, r, input);
      if (!Object.keys(c).length) {
        if (input.checked) {
          if (actor.run) throw forbidden("A run's token can't mark entries checked", 'Say what you found on the ticket (add_note).');
          if (this.mustPropose(actor, r) && r.owner_user_id !== actor.id)
            throw forbidden('Only a reviewer or the entry\'s owner can mark a reviewed entry checked', 'Propose an edit instead if something in it is wrong.');
          const now = this.ts();
          this.db.prepare('UPDATE brain_entries SET checked_by = ?, checked_at = ? WHERE id = ?').run(actor.id, now, r.id);
          // Clearing what was said against an entry puts it back in front of agents, so it leaves a revision saying who and why.
          const open = (this.db.prepare(`SELECT ${WRONG} AS n FROM brain_entries e WHERE e.id = ?`).get(r.id) as Row).n as number;
          if (open) {
            const why = (input.reason ?? input.note ?? '').trim();
            if (actor.kind === 'agent' && !why)
              throw invalid('reason', `Entry ${r.id} was marked wrong: say why it is right after all`, 'Read what was said (wrong_marks on brain_get), then send reason with checked; or fix the entry.');
            this.apply(actor, r, {}, { reviewed: false, checked: true, note: why, proposalId: null, issueId: this.svc.knowledge.issueId(actor, input.for_issue), revertedFrom: null });
          }
        }
        return { ...this.dto(actor, r.id), applied: true };
      }
      this.svc.knowledge.requireEdit(actor, input, 'brain_get');
      return this.submit(actor, r, c, { note: input.reason ?? input.note ?? '', issueId: this.svc.knowledge.issueId(actor, input.for_issue), revertedFrom: null });
    });
  }

  /** Apply changes at once, or keep them as a proposal for a reviewer when this actor's edits to the entry wait. */
  private submit(actor: Actor, r: Row, c: Changes, o: { note: string; issueId: number | null; revertedFrom: number | null }) {
    const sp = this.spaceOf(r);
    if (c.title !== undefined || c.archived === false) this.checkTitle(sp.id, r.type, c.title ?? r.title, r.id, r.owner_user_id ?? null);
    const warnings: Warning[] = c.tags ? this.svc.knowledge.tagWarnings(actor, c.tags, parseList(r.tags)) : [];
    const warned = warnings.length ? { warnings } : {};
    if (this.mustPropose(actor, r)) {
      // The entry keeps its text: the edit waits as a proposal. Your own older open proposal is superseded.
      const now = this.ts();
      const note = o.revertedFrom && !o.note ? `Back to revision ${o.revertedFrom}` : o.note;
      const res = this.db
        .prepare('INSERT INTO brain_proposals (entry_id, base_revision, changes, note, issue_id, reverted_from, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(r.id, r.revision, JSON.stringify(c), note, o.issueId, o.revertedFrom, actor.id, now);
      const pid = Number(res.lastInsertRowid);
      this.db
        .prepare("UPDATE brain_proposals SET state = 'superseded', decided_at = ?, decision_note = ? WHERE entry_id = ? AND proposed_by = ? AND state = 'open' AND id <> ?")
        .run(now, `Replaced by proposal #${pid}`, r.id, actor.id, pid);
      if (sp.id !== null) this.svc.projectEvent(actor, sp.id, 'brain_proposed', 'entry', null, r.title, { id: r.id, proposal: pid });
      return {
        ...this.dto(actor, r.id),
        applied: false,
        proposal: this.proposalsFor(actor, r, 'open').find((p) => p.id === pid)!,
        hint: actor.run
          ? "A run's edits to entries wait for a reviewer (a project manager, or an administrator for the Company space). The entry keeps its text meanwhile."
          : r.from_ask
            ? 'This entry is what a person answered, so an agent\'s edit to it always waits for a reviewer (a project manager). The entry keeps its text meanwhile.'
            : 'This entry is reviewed, so your edit waits for a reviewer (a project manager, or an administrator for the Company space). The entry keeps its reviewed text meanwhile.',
        ...warned,
      };
    }
    this.apply(actor, r, c, { reviewed: this.canReview(actor, sp.id), note: o.note, proposalId: null, issueId: o.issueId, revertedFrom: o.revertedFrom });
    return { ...this.dto(actor, r.id), applied: true, ...warned };
  }

  /** Apply changes as a new revision. reviewed: whether the result counts as reviewed (written or approved by a reviewer). */
  private apply(actor: Actor, r: Row, c: Changes, o: { reviewed: boolean; checked?: boolean; note: string; proposalId: number | null; issueId: number | null; revertedFrom: number | null }) {
    const now = this.ts();
    // Checking changes no text, so a reviewed entry stays reviewed, by whoever reviewed it.
    const kept = !!o.checked && !!r.reviewed;
    const reviewed = (o.reviewed || kept) && !this.isMemory(r);
    const revision = r.revision + 1;
    const next = {
      title: c.title ?? r.title,
      folder: c.folder ?? r.folder,
      body: c.body ?? r.body,
      read_when: c.read_when ?? r.read_when,
      source: c.source ?? r.source,
      tags: c.tags ?? parseList<string>(r.tags),
      audience: c.audience ?? parseList<string>(r.audience),
      issues: c.issues ?? this.linksOf(r.id),
      owner_user_id: c.owner_user_id !== undefined ? c.owner_user_id : (r.owner_user_id ?? null),
      owner_function: c.owner_function !== undefined ? c.owner_function : (r.owner_function ?? null),
      archived_at: c.archived === undefined ? (r.archived_at ?? null) : c.archived ? (r.archived_at ?? now) : null,
    };
    this.db
      .prepare(
        `UPDATE brain_entries SET title = ?, folder = ?, body = ?, read_when = ?, source = ?, tags = ?, audience = ?, owner_user_id = ?, owner_function = ?, archived_at = ?, revision = ?,
           reviewed = ?, reviewed_revision = ?, reviewed_by = ?, reviewed_at = ?, checked_by = ?, checked_at = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.title, next.folder, next.body, next.read_when, next.source, JSON.stringify(next.tags), JSON.stringify(next.audience), next.owner_user_id, next.owner_function, next.archived_at, revision,
        // An unreviewed edit keeps who last reviewed the entry, when, and at which revision.
        reviewed ? 1 : 0, reviewed ? revision : (r.reviewed_revision ?? null), reviewed && !kept ? actor.id : (r.reviewed_by ?? null),
        reviewed && !kept ? now : (r.reviewed_at ?? null), actor.id, now, actor.id, now, r.id,
      );
    if (c.issues) this.setLinks(r.id, c.issues);
    this.clearWrong(r.id);
    this.db
      .prepare(
        `INSERT INTO brain_revisions (entry_id, revision, title, folder, body, read_when, source, tags, audience, issues, owner_user_id, owner_function, archived, reviewed, checked, note, issue_id, reverted_from, edited_by, edited_at, proposal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id, revision, next.title, next.folder, next.body, next.read_when, next.source, JSON.stringify(next.tags), JSON.stringify(next.audience), JSON.stringify(next.issues), next.owner_user_id,
        next.owner_function, next.archived_at ? 1 : 0, reviewed ? 1 : 0, o.checked ? 1 : 0, o.note, o.issueId, o.revertedFrom, actor.id, now, o.proposalId,
      );
    if (r.project_id !== null) {
      const type = o.checked ? 'brain_checked' : c.archived === true ? 'brain_archived' : c.archived === false ? 'brain_restored' : 'brain_saved';
      this.svc.projectEvent(actor, r.project_id, type, 'entry', null, next.title, { id: r.id, type: r.type, revision, reviewed, ...(o.proposalId ? { proposal: o.proposalId } : {}), ...(o.revertedFrom ? { reverted_from: o.revertedFrom } : {}) });
    }
  }

  // ---- review ------------------------------------------------------------------------------------------------------

  /**
   * Approve an entry as it is now, or one of its open proposals (applied as a new revision by the reviewer). Either names
   * the revision the reviewer read: approving vouches for a text, so it is refused when the entry has moved on. A
   * proposal written against an older revision is refused too, until the reviewer says they have read the current one.
   */
  approve(actor: Actor, id: number, input: In<typeof B.ApproveEntry>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.readable(actor, id);
      this.requireReview(actor, this.spaceOf(r));
      if (this.isMemory(r)) throw conflict('NOT_REVIEWED', 'Memories are not reviewed: they are an agent\'s own notes', 'Edit or archive it if it is wrong.');
      this.checkRevision(r, input.revision);
      const now = this.ts();
      if (input.proposal === undefined) {
        if (r.reviewed) return { ...this.dto(actor, r.id), approved: false, hint: 'Already reviewed. To approve an edit waiting on it, pass proposal.' };
        this.db.prepare('UPDATE brain_entries SET reviewed = 1, reviewed_revision = revision, reviewed_by = ?, reviewed_at = ?, checked_by = ?, checked_at = ? WHERE id = ?').run(actor.id, now, actor.id, now, r.id);
        this.db.prepare('UPDATE brain_revisions SET reviewed = 1 WHERE entry_id = ? AND revision = ?').run(r.id, r.revision);
        this.clearWrong(r.id);
        if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'brain_approved', 'entry', null, r.title, { id: r.id, revision: r.revision });
        return { ...this.dto(actor, r.id), approved: true };
      }
      const p = this.db.prepare('SELECT * FROM brain_proposals WHERE id = ? AND entry_id = ?').get(input.proposal, r.id) as Row | undefined;
      if (!p) throw notFound('Proposal', String(input.proposal), `Open proposals for this entry are listed by GET /api/v1/brain/entries/${r.id}.`);
      if (p.state !== 'open') throw conflict('PROPOSAL_DECIDED', `Proposal #${p.id} is ${p.state}`, 'Only open proposals can be approved.');
      const c = JSON.parse(p.changes) as Changes;
      if (c.title !== undefined || c.archived === false) this.checkTitle(r.project_id ?? null, r.type, c.title ?? r.title, r.id, r.owner_user_id ?? null);
      const stale = p.base_revision !== r.revision;
      if (stale && input.current_revision !== r.revision)
        throw conflict(
          'PROPOSAL_STALE',
          `Entry ${r.id} changed since proposal #${p.id} was made: it was at revision ${p.base_revision}, it is at ${r.revision} now`,
          `Read what the proposal would change now (its diff is against the current text), then approve with current_revision: ${r.revision} to apply its fields over it; or reject it.`,
          { base_revision: p.base_revision, current_revision: r.revision },
        );
      this.apply(actor, r, c, { reviewed: true, note: input.note ?? p.note ?? '', proposalId: p.id, issueId: p.issue_id ?? null, revertedFrom: p.reverted_from ?? null });
      this.db.prepare("UPDATE brain_proposals SET state = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, now, input.note ?? '', p.id);
      return {
        ...this.dto(actor, r.id),
        approved: true,
      };
    });
  }

  reject(actor: Actor, proposalId: number, input: In<typeof B.RejectProposal>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const p = this.proposalRow(actor, proposalId);
      const r = this.readable(actor, p.entry_id);
      this.requireReview(actor, this.spaceOf(r));
      if (p.state !== 'open') throw conflict('PROPOSAL_DECIDED', `Proposal #${p.id} is ${p.state}`, 'Only open proposals can be rejected.');
      this.db.prepare("UPDATE brain_proposals SET state = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, this.ts(), input.reason, p.id);
      if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'brain_rejected', 'entry', null, r.title, { id: r.id, proposal: p.id });
      return this.get(actor, r.id);
    });
  }

  withdraw(actor: Actor, proposalId: number, input: In<typeof B.WithdrawProposal>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const p = this.proposalRow(actor, proposalId);
      if (p.proposed_by !== actor.id) throw forbidden('Only whoever proposed it can withdraw a proposal', 'A reviewer can reject it instead.');
      if (p.state !== 'open') throw conflict('PROPOSAL_DECIDED', `Proposal #${p.id} is ${p.state}`, 'Only open proposals can be withdrawn.');
      this.db.prepare("UPDATE brain_proposals SET state = 'withdrawn', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, this.ts(), input.reason ?? '', p.id);
      return this.get(actor, p.entry_id);
    });
  }

  private proposalRow(actor: Actor, id: number): Row {
    const p = Number.isInteger(id) && id > 0 ? (this.db.prepare('SELECT * FROM brain_proposals WHERE id = ?').get(id) as Row | undefined) : undefined;
    if (!p) throw notFound('Proposal', String(id), 'List open proposals with GET /api/v1/brain/proposals.');
    this.readable(actor, p.entry_id);
    return p;
  }

  /** An entry's proposals in a state, each with what it changes (and a diff of the body against the entry now). */
  private proposalsFor(actor: Actor, r: Row, state: string) {
    const roles = this.svc.roles(actor);
    const rows = this.db
      .prepare(
        `SELECT bp.*, u.username AS proposed_by_name, d.username AS decided_by_name FROM brain_proposals bp JOIN users u ON u.id = bp.proposed_by
         LEFT JOIN users d ON d.id = bp.decided_by WHERE bp.entry_id = ? AND bp.state = ? ORDER BY bp.id DESC`,
      )
      .all(r.id, state) as Row[];
    return rows.map((p) => this.proposalDto(p, r, roles));
  }

  private proposalDto(p: Row, r: Row, roles: Map<number, number>) {
    const c = JSON.parse(p.changes) as Changes;
    const users = (id: number | null | undefined) => (id ? ((this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as Row | undefined)?.username ?? null) : null);
    const changes: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c)) {
      if (k === 'issues') changes.issues = (v as number[]).map((i) => this.issueKeys([i], roles).get(i)).filter(Boolean);
      else if (k === 'owner_user_id') changes.owner_user = users(v as number | null);
      else if (k !== 'body') changes[k] = v;
    }
    const body: TextDiff | null = c.body !== undefined ? unifiedDiff(r.body ?? '', c.body) : null;
    return {
      id: p.id as number,
      entry: r.id as number,
      entry_title: r.title as string,
      space: (r.project_key ?? COMPANY) as string,
      state: p.state as string,
      base_revision: p.base_revision as number,
      reverted_from: (p.reverted_from ?? null) as number | null,
      /** The entry has moved on since: approving needs current_revision, and applies the changed fields over the newer text. */
      stale: p.base_revision !== r.revision,
      note: p.note as string,
      proposed_by: p.proposed_by_name as string,
      proposed_at: p.proposed_at as string,
      decided_by: (p.decided_by_name ?? null) as string | null,
      decided_at: (p.decided_at ?? null) as string | null,
      decision_note: p.decision_note as string,
      changes,
      body: c.body !== undefined ? { proposed: c.body, diff: body } : null,
      /** What the rendered page would not show of the entry as approving would leave it: whoever approves should read these. */
      hidden: p.state === 'open' ? hiddenIn({ title: c.title ?? r.title, read_when: c.read_when ?? r.read_when, source: c.source ?? r.source, tags: (c.tags ?? parseList<string>(r.tags)).join(', '), body: c.body ?? r.body }) : [],
    };
  }

  /** Proposals you can see (default: open ones), newest first, with whether you may decide each. */
  proposals(actor: Actor, q: In<typeof B.BrainProposalsQuery>) {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    const sp = q.space ? this.space(actor, q.space) : null;
    const rows = this.db
      .prepare(
        `SELECT bp.*, u.username AS proposed_by_name, d.username AS decided_by_name, e.project_id FROM brain_proposals bp JOIN brain_entries e ON e.id = bp.entry_id
         JOIN users u ON u.id = bp.proposed_by LEFT JOIN users d ON d.id = bp.decided_by
         WHERE bp.state = ? ${sp ? (sp.id === null ? 'AND e.project_id IS NULL' : 'AND e.project_id = ?') : ''} ORDER BY bp.id DESC`,
      )
      .all(...[q.state, ...(sp && sp.id !== null ? [sp.id] : [])]) as Row[];
    const visible = rows.filter((p) => p.project_id === null || roles.has(p.project_id)).slice(0, q.limit);
    const entries = new Map<number, Row>();
    for (const p of visible) if (!entries.has(p.entry_id)) entries.set(p.entry_id, this.db.prepare(`${SELECT} WHERE e.id = ?`).get(p.entry_id) as Row);
    return {
      proposals: visible.map((p) => ({ ...this.proposalDto(p, entries.get(p.entry_id)!, roles), can_decide: this.canReview(actor, p.project_id ?? null, roles) })),
    };
  }

  // ---- search ------------------------------------------------------------------------------------------------------

  /**
   * One search over everything in the app the actor can read: Brain entries, skills, working agreements, asks and their
   * answers, tickets, ticket notes (private ones only for developers and their author) and chat. Each kind is ranked
   * with bm25 in its own index; the lists are merged by rank, weighted so curated knowledge comes first when it matches
   * as well as a record does.
   */
  search(actor: Actor, q: In<typeof B.BrainSearchQuery>) {
    this.svc.need(actor, 'read');
    const fts = ftsQuery(q.q);
    const kinds = new Set<SearchKind>(q.kinds?.length ? q.kinds : SEARCH_KINDS);
    if (!fts) return { query: q.q, results: [], counts: {} };
    const roles = this.svc.roles(actor);
    const sp = q.space ? this.space(actor, q.space) : null;
    // A project's space includes the Company space: its entries and global skills hold there too, labelled company.
    // Projects in scope: the space's project, or every project the actor can read; none for the Company space.
    const projects = sp ? (sp.id === null ? [] : [sp.id]) : [...roles.keys()];
    const pj = JSON.stringify(projects);
    const dev = JSON.stringify(projects.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer));
    const per = Math.min(50, q.limit);
    const lists: SearchHit[][] = [];
    // A tag or a function narrows the search to what carries one: entries and skills, and (tags only) tickets.
    if (q.tag || q.function) for (const k of [...kinds]) if (!(k === 'entry' || k === 'skill' || (k === 'ticket' && !q.function))) kinds.delete(k);
    const marked = (a: string) => ({
      sql: `${q.tag ? ` AND EXISTS (SELECT 1 FROM json_each(${a}.tags) WHERE value = ?)` : ''}${q.function ? ` AND (${a}.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(${a}.audience) WHERE value = ?))` : ''}`,
      args: [...(q.tag ? [q.tag] : []), ...(q.function ? [q.function] : [])],
    });
    const snip = (s: string | null | undefined): Snippet => parseSnippet(s ?? '');
    const best = (...s: (string | null | undefined)[]) => s.find((x) => x && x.includes(MARK_OPEN)) ?? s.find((x) => x) ?? '';

    if (kinds.has('entry')) {
      const where = sp ? (sp.id === null ? 'e.project_id IS NULL' : '(e.project_id = ? OR e.project_id IS NULL)') : `(e.project_id IS NULL OR e.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`;
      const args = sp ? (sp.id === null ? [] : [sp.id]) : [pj];
      const rows = this.db
        .prepare(
          `SELECT e.id, e.type, e.title, e.reviewed, e.updated_at, p.key, ${STOPPED} AS stopped, highlight(brain_fts, 0, ?, ?) AS t, snippet(brain_fts, 1, ?, ?, '…', 16) AS w,
             snippet(brain_fts, 2, ?, ?, '…', 24) AS b
           FROM brain_fts JOIN brain_entries e ON e.id = brain_fts.rowid LEFT JOIN projects p ON p.id = e.project_id
           WHERE brain_fts MATCH ? AND e.archived_at IS NULL${q.include_memories ? '' : " AND (e.type <> 'memory' OR e.owner_user_id = ?)"} AND ${where}${marked('e').sql} ORDER BY bm25(brain_fts, 10.0, 5.0, 1.0, 3.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, ...(q.include_memories ? [] : [actor.id]), ...args, ...marked('e').args, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'entry' as const, subtype: r.type, title: r.title, space: r.key ?? COMPANY, trust: r.reviewed ? ('reviewed' as const) : ('unreviewed' as const),
          source: { label: `${r.key ?? 'Company'} ${r.type}`, url: `/brain/entries/${r.id}` }, match: snip(best(r.b, r.w, r.t)), at: r.updated_at, ref: { entry: r.id }, ...(r.stopped ? { stopped: true } : {}),
        })),
      );
    }
    if (kinds.has('skill')) {
      // Company space: global skills; a project: its own skills and the global ones it doesn't replace; everything: global ones and those of readable projects.
      const where = sp ? (sp.id === null ? 's.project_id IS NULL' : '(s.project_id = ? OR (s.project_id IS NULL AND NOT EXISTS (SELECT 1 FROM skills o WHERE o.project_id = ? AND o.name = s.name AND o.archived_at IS NULL)))') : `(s.project_id IS NULL OR s.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`;
      const args = sp ? (sp.id === null ? [] : [sp.id, sp.id]) : [pj];
      const rows = this.db
        .prepare(
          `SELECT s.id, s.name, s.description, s.updated_at, p.key, (SELECT kind FROM users WHERE id = s.updated_by) AS by_kind, snippet(skill_fts, 1, ?, ?, '…', 16) AS d, snippet(skill_fts, 2, ?, ?, '…', 24) AS b
           FROM skill_fts JOIN skills s ON s.id = skill_fts.rowid LEFT JOIN projects p ON p.id = s.project_id
           WHERE skill_fts MATCH ? AND s.archived_at IS NULL AND ${where}${marked('s').sql} ORDER BY bm25(skill_fts, 8.0, 4.0, 1.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, ...args, ...marked('s').args, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'skill' as const, subtype: null, title: r.name, space: r.key ?? COMPANY, trust: r.by_kind === 'agent' ? ('unreviewed' as const) : ('curated' as const),
          source: { label: r.key ? `${r.key} skill` : 'Global skill', url: `/skills/${r.id}` }, match: snip(best(r.b, r.d) || r.description), at: r.updated_at, ref: { skill: r.id },
        })),
      );
    }
    if (kinds.has('agreement') && projects.length) {
      const rows = this.db
        .prepare(
          `SELECT p.id, p.key, p.name, snippet(agreement_fts, 0, ?, ?, '…', 20) AS i, snippet(agreement_fts, 1, ?, ?, '…', 20) AS d, snippet(agreement_fts, 2, ?, ?, '…', 20) AS n
           FROM agreement_fts JOIN projects p ON p.id = agreement_fts.rowid WHERE agreement_fts MATCH ? AND p.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
           ORDER BY bm25(agreement_fts) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, pj, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'agreement' as const, subtype: r.i?.includes(MARK_OPEN) ? 'instructions' : r.d?.includes(MARK_OPEN) ? 'definition_of_done' : 'no_go_areas',
          title: `${r.name} working agreement`, space: r.key, trust: 'curated' as const,
          source: { label: `${r.key} working agreement`, url: `/projects/${r.key}?tab=agents` }, match: snip(best(r.i, r.d, r.n)), at: null, ref: { project: r.key },
        })),
      );
    }
    if (kinds.has('ask') && projects.length) {
      const rows = this.db
        .prepare(
          `SELECT a.id, a.kind, a.state, a.question, a.asked_at, a.answered_at, i.number, p.key, highlight(ask_fts, 0, ?, ?) AS qn, snippet(ask_fts, 1, ?, ?, '…', 20) AS an
           FROM ask_fts JOIN asks a ON a.id = ask_fts.rowid JOIN issues i ON i.id = a.issue_id JOIN projects p ON p.id = i.project_id
           WHERE ask_fts MATCH ? AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY bm25(ask_fts, 2.0, 1.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, pj, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'ask' as const, subtype: r.kind, title: oneLine(r.question, 140), space: r.key, trust: 'record' as const,
          source: { label: `Ask on ${r.key}-${r.number} (${r.state})`, url: `/issues/${r.key}-${r.number}` }, match: snip(best(r.an, r.qn)), at: r.answered_at ?? r.asked_at,
          ref: { ask: r.id, issue: `${r.key}-${r.number}`, state: r.state },
        })),
      );
    }
    if (kinds.has('ticket') && projects.length) {
      const rows = this.db
        .prepare(
          `SELECT i.id, i.number, i.summary, i.status, i.updated_at, p.key, snippet(issue_fts, 1, ?, ?, '…', 20) AS d, highlight(issue_fts, 0, ?, ?) AS s
           FROM issue_fts JOIN issues i ON i.id = issue_fts.rowid JOIN projects p ON p.id = i.project_id
           WHERE issue_fts MATCH ? AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))${q.tag ? ' AND EXISTS (SELECT 1 FROM issue_tags it JOIN tags tg ON tg.id = it.tag_id WHERE it.issue_id = i.id AND tg.name = ? COLLATE NOCASE)' : ''} ORDER BY bm25(issue_fts, 8.0, 3.0, 2.0, 1.0, 2.0, 2.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, pj, ...(q.tag ? [q.tag] : []), per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'ticket' as const, subtype: r.status, title: `${r.key}-${r.number}: ${r.summary}`, space: r.key, trust: 'record' as const,
          source: { label: `${r.key}-${r.number} (${r.status})`, url: `/issues/${r.key}-${r.number}` }, match: snip(best(r.d, r.s)), at: r.updated_at, ref: { issue: `${r.key}-${r.number}` },
        })),
      );
    }
    if (kinds.has('note') && projects.length) {
      const rows = this.db
        .prepare(
          `SELECT n.id, n.kind, n.created_at, n.visibility, i.number, i.summary, p.key, u.username AS author, snippet(note_fts, 0, ?, ?, '…', 24) AS b
           FROM note_fts JOIN notes n ON n.id = note_fts.rowid JOIN issues i ON i.id = n.issue_id JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = n.author_id
           WHERE note_fts MATCH ? AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             AND (n.visibility = 'public' OR n.author_id = ? OR i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))
           ORDER BY bm25(note_fts) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, fts, pj, actor.id, dev, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'note' as const, subtype: r.kind, title: `${r.kind[0].toUpperCase()}${r.kind.slice(1)} note on ${r.key}-${r.number}: ${r.summary}`, space: r.key, trust: 'record' as const,
          source: { label: `${r.key}-${r.number}, ${r.kind} note by ${r.author}`, url: `/issues/${r.key}-${r.number}#note-${r.id}` }, match: snip(r.b), at: r.created_at,
          ref: { note: r.id, issue: `${r.key}-${r.number}`, private: r.visibility === 'private' },
        })),
      );
    }
    if (kinds.has('chat') && (!sp || sp.id !== null)) {
      const found = this.svc.chat.search(actor, { q: q.q, sort: 'relevance', limit: per } as any).messages as any[];
      // A project's space covers chat in that project's channels only.
      const channelProject = new Map<string, string>();
      for (const c of this.db.prepare('SELECT c.slug, p.key FROM chat_channels c JOIN projects p ON p.id = c.project_id').all() as Row[]) channelProject.set(c.slug, c.key);
      lists.push(
        found
          .filter((m) => !sp || channelProject.get(m.channel) === sp.key)
          .map((m) => ({
            kind: 'chat' as const, subtype: m.parent_id ? 'reply' : 'message', title: `#${m.channel} · ${m.author?.username ?? 'someone'}`, space: channelProject.get(m.channel) ?? null,
            trust: 'record' as const,
            source: { label: `#${m.channel}`, url: m.parent_id ? `/chat/${m.channel}?thread=${m.parent_id}&msg=${m.id}` : `/chat/${m.channel}?msg=${m.id}` },
            match: m.match as Snippet, at: m.created_at, ref: { message: m.id, channel: m.channel },
          })),
      );
    }
    // Merge by weighted reciprocal rank.
    const scored = lists.flatMap((list) => list.map((h, i) => ({ h, s: KIND_WEIGHT[h.kind] / (10 + i) })));
    scored.sort((a, b) => b.s - a.s);
    const counts: Partial<Record<SearchKind, number>> = {};
    for (const l of lists) if (l.length) counts[l[0]!.kind] = l.length;
    return { query: q.q, results: scored.slice(0, q.limit).map((x) => x.h), counts };
  }

  // ---- decisions from asks -----------------------------------------------------------------------------------------

  /**
   * An answered decision ask as a decision entry in the ticket's project, linked to the ticket; reviewed when whoever
   * answered may review there. The server saves it on their behalf, so it needs no role beyond being allowed to answer.
   *
   * What was decided comes first, in the title and in the body, so nothing that cuts either can cut it off. The question
   * and the ticket's summary are an agent's text inside an entry that will count as a person's word: the summary is taken
   * as it was when the question was asked, the question is quoted, and read_when says that someone asks it.
   */
  saveDecision(actor: Actor, a: Row): number {
    const key = `${a.project_key}-${a.number}`;
    const tags = (this.db.prepare('SELECT tg.name FROM issue_tags it JOIN tags tg ON tg.id = it.tag_id WHERE it.issue_id = ?').all(a.issue_id) as Row[]).map((x) => x.name as string);
    const summary = this.summaryWhenAsked(a);
    const end = (s: string) => oneLine(s).replace(/[\s.:]+$/, '');
    const said = oneLine([a.choice, a.answer].filter(Boolean).map((x: string) => end(x)).join('. '), DECISION_SAID) || 'Answered';
    const taken = (x: string) => !!this.db.prepare("SELECT 1 FROM brain_entries WHERE project_id = ? AND type = 'decision' AND title = ? COLLATE NOCASE AND archived_at IS NULL").get(a.project_id, x);
    // The same answer on the same summary is still another decision: tell them apart by ticket, then by ask.
    const titled = (which: string) => `${said}: ${oneLine(summary, DECISION_TITLE - said.length - 2 - which.length)}${which}`;
    const title = ['', ` (${key})`, ` (${key}, ask ${a.id})`].map(titled).find((x) => !taken(x)) ?? titled(` (${key}, ask ${a.id})`);
    const options = parseList<string>(a.options).map((o) => oneLine(o, 120));
    const quoted = quote(String(a.question).trim());
    const body = [
      a.choice ? `**${oneLine(a.choice, 120)}**` : '',
      a.answer,
      `Decided by ${actor.username} on ${key}. ${a.by_name} had asked:`,
      quoted + (options.length ? `\n>\n> Options: ${options.map((o) => (o === a.recommended ? `${o} (recommended)` : o)).join(', ')}` : ''),
    ].filter(Boolean).join('\n\n');
    return this.insert(actor, a.project_id, {
      type: 'decision', title, folder: '', body, read_when: `someone asks: “${oneLine(String(a.question).replace(/[“”]/g, '"'), 100)}”`, source: `Ask on ${key}`,
      // The ticket's own tags; not the ones that route it to someone (owner-sam, needs-hands), which say nothing of the subject.
      tags: cleanTags(tags.filter((x) => !/^(owner|needs)-/i.test(x) && x.length <= 50)).slice(0, 20),
      audience: [], issues: [a.issue_id], owner_user_id: actor.id, owner_function: null, reviewed: this.canReview(actor, a.project_id), note: 'Answered on the ticket', issue_id: a.issue_id,
    });
  }

  /** The ticket's summary when the question was put: a later change to it must not change what the person's answer is about. */
  private summaryWhenAsked(a: Row): string {
    const asked = this.db.prepare("SELECT id FROM events WHERE issue_id = ? AND type = 'ask_created' AND json_extract(data, '$.ask_id') = ?").get(a.issue_id, a.id) as Row | undefined;
    const changed = asked && (this.db.prepare("SELECT old_value FROM events WHERE issue_id = ? AND id > ? AND type = 'updated' AND field = 'summary' ORDER BY id LIMIT 1").get(a.issue_id, asked.id) as Row | undefined);
    return (changed?.old_value ?? a.summary) as string;
  }

  // ---- deliveries and marks ----------------------------------------------------------------------------------------

  /** Log what recall handed over: one row per Brain entry and per lesson note (those listed under a ticket included). */
  recordDelivery(actor: Actor, issueId: number, via: 'claim' | 'run', r: { entries: { id: number; revision: number }[]; tickets: { lessons: { id: number }[] }[]; lessons: { id: number }[] }, runId: number | null = null) {
    const ins = this.db.prepare('INSERT INTO knowledge_deliveries (entry_id, note_id, revision, issue_id, user_id, run_id, via, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const now = this.ts();
    const run = runId ?? actor.run?.id ?? null;
    for (const e of r.entries) ins.run(e.id, null, e.revision, issueId, actor.id, run, via, now);
    for (const n of new Set([...r.tickets.flatMap((t) => t.lessons), ...r.lessons].map((l) => l.id))) ins.run(null, n, null, issueId, actor.id, run, via, now);
  }

  /**
   * Opening an entry while you hold a ticket is taking it from the claim's index (or a search) for that ticket: logged as
   * a delivery, once per ticket, so marks and tuning see what was used and not only what matched.
   */
  private openedForWork(actor: Actor, r: Row) {
    if (this.isMemory(r)) return;
    const issue = actor.run
      ? actor.run.issueId
      : (
          this.db
            .prepare('SELECT id FROM issues WHERE claim_user_id = ? AND claim_expires_at > ? AND (? IS NULL OR project_id = ?) ORDER BY claim_expires_at DESC LIMIT 1')
            .get(actor.id, this.ts(), r.project_id ?? null, r.project_id ?? null) as Row | undefined
        )?.id;
    if (!issue || this.db.prepare('SELECT 1 FROM knowledge_deliveries WHERE entry_id = ? AND issue_id = ? AND user_id = ?').get(r.id, issue, actor.id)) return;
    this.db
      .prepare("INSERT INTO knowledge_deliveries (entry_id, note_id, revision, issue_id, user_id, run_id, via, delivered_at) VALUES (?, NULL, ?, ?, ?, ?, 'index', ?)")
      .run(r.id, r.revision, issue, actor.id, actor.run?.id ?? null, this.ts());
  }

  /** POST /brain/entries/:id/mark. */
  mark(actor: Actor, id: number, input: In<typeof B.MarkEntry>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      this.recordMark(actor, id, input.mark, input.issue ? this.svc.issueRef(actor, input.issue).id : null, input.reason ?? '', 'id');
      return this.dto(actor, id);
    });
  }

  /** Record a mark; the same user marking the same entry on the same ticket again replaces their earlier word. */
  recordMark(actor: Actor, id: number, mark: 'helped' | 'wrong', issueId: number | null, reason: string, field: string) {
    const r = this.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as Row | undefined;
    if (!r || (r.project_id !== null && !this.svc.roles(actor).has(r.project_id)) || this.isMemory(r))
      throw invalid(field, `There is no Brain entry ${id} you can mark`, 'Use the ids in recall.entries, or from brain_list and brain_search. Lesson notes and memories are not marked.');
    this.requireWrite(actor, this.spaceOf(r));
    if (mark === 'wrong' && !reason.trim()) throw invalid('reason', `Say what is wrong with entry ${id}`, 'Send {id, reason}: whoever fixes the entry needs to know.');
    const handed = () => !!this.db.prepare('SELECT 1 FROM knowledge_deliveries WHERE entry_id = ? AND user_id = ?').get(id, actor.id);
    const counts = mark === 'wrong' && issueId !== null && !actor.run && (r.project_id !== null || handed());
    this.db.prepare('UPDATE brain_marks SET cleared_at = ? WHERE entry_id = ? AND user_id = ? AND issue_id IS ? AND run_id IS ? AND cleared_at IS NULL').run(this.ts(), id, actor.id, issueId, actor.run?.id ?? null);
    this.db
      .prepare('INSERT INTO brain_marks (entry_id, revision, issue_id, user_id, run_id, mark, reason, counts, marked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, r.revision, issueId, actor.id, actor.run?.id ?? null, mark, reason, counts ? 1 : 0, this.ts());
    if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'brain_marked', 'entry', null, r.title, { id, mark, ...(reason ? { reason } : {}) });
  }

  /** Open wrong marks on an entry, for whoever fixes it. */
  private wrongMarks(actor: Actor, id: number) {
    const rows = this.db
      .prepare("SELECT m.*, u.username FROM brain_marks m JOIN users u ON u.id = m.user_id WHERE m.entry_id = ? AND m.mark = 'wrong' AND m.cleared_at IS NULL ORDER BY m.id DESC")
      .all(id) as Row[];
    const keys = this.issueKeys(rows.map((m) => m.issue_id).filter((x): x is number => typeof x === 'number'), this.svc.roles(actor));
    return rows.map((m) => ({ by: m.username as string, at: m.marked_at as string, reason: m.reason as string, issue: m.issue_id ? (keys.get(m.issue_id) ?? null) : null, revision: m.revision as number, from_run: !!m.run_id, counts: !!m.counts }));
  }

  /** Entries this user (or one of their functions) keeps, or wrote when nobody does, that someone marked wrong, for check_in. */
  wrongForOwner(actor: Actor, projectIds: number[]) {
    const fns = this.svc.skills.functionsByProject(actor.id);
    return (
      this.db
        .prepare(
          `SELECT e.id, e.title, e.project_id, e.owner_user_id, e.owner_function, e.created_by, p.key, u.username AS author FROM brain_entries e LEFT JOIN projects p ON p.id = e.project_id
           JOIN users u ON u.id = e.updated_by
           WHERE e.archived_at IS NULL AND e.type <> 'memory' AND (e.owner_user_id = ? OR e.owner_function IS NOT NULL OR (e.owner_user_id IS NULL AND e.created_by = ?))
             AND (e.project_id IS NULL OR e.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))) AND ${WRONG} > 0 ORDER BY e.id`,
        )
        .all(actor.id, actor.id, JSON.stringify(projectIds)) as Row[]
    )
      .filter((e) => e.owner_user_id === actor.id || (e.owner_user_id === null && !e.owner_function && e.created_by === actor.id) || (e.project_id !== null && (fns.get(e.project_id) ?? []).includes(e.owner_function)))
      .map((e) => ({ id: e.id as number, title: e.title as string, author: e.author as string, space: (e.key ?? COMPANY) as string }));
  }

  // ---- memories ----------------------------------------------------------------------------------------------------

  /**
   * An agent's own memories in these projects for check_in, newest first: at most MEMORIES_MAX, and MEMORY_CHARS of text
   * together, so a long list can't crowd out the rest. count is the full number; more says some were left out.
   */
  memoriesOf(actor: Actor, projectIds: number[]) {
    const from = `FROM brain_entries e JOIN projects p ON p.id = e.project_id WHERE e.type = 'memory' AND e.owner_user_id = ? AND e.archived_at IS NULL AND e.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`;
    const ids = JSON.stringify(projectIds);
    const count = (this.db.prepare(`SELECT count(*) AS n ${from}`).get(actor.id, ids) as Row).n as number;
    const items: { id: number; project: string; title: string; body: string; cut: boolean; tags: string[]; revision: number; updated_at: string }[] = [];
    let left = MEMORY_CHARS;
    for (const r of this.db.prepare(`SELECT e.*, p.key ${from} ORDER BY e.updated_at DESC, e.id DESC LIMIT ?`).all(actor.id, ids, MEMORIES_MAX) as Row[]) {
      if (left <= 0) break;
      const max = Math.min(MEMORY_BODY_MAX, left);
      const body = String(r.body).trim();
      const text = body.length > max ? body.slice(0, max).trimEnd() + '…' : body;
      left -= text.length + r.title.length;
      items.push({ id: r.id, project: r.key, title: r.title, body: text, cut: body.length > max, tags: parseList(r.tags), revision: r.revision, updated_at: r.updated_at });
    }
    return { count, items, more: count > items.length };
  }

  // ---- for recall --------------------------------------------------------------------------------------------------

  /**
   * Entries in a project's space and the Company space that match any of these FTS terms, for recall: every type except
   * memory, for everyone or for one of these functions, not archived and not stopped by wrong marks. Visible to anyone
   * who can read the project, since the Company space is readable by every signed-in member.
   */
  recallCandidates(projectId: number, anyTerms: string, functions: string[], limit = 60): Row[] {
    return this.db
      .prepare(
        `SELECT e.id, e.type, e.title, e.read_when, e.body, e.reviewed, e.revision, e.updated_at, e.project_id, p.key, u.username AS author FROM brain_fts JOIN brain_entries e ON e.id = brain_fts.rowid
         LEFT JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = e.created_by
         WHERE brain_fts MATCH ? AND e.type <> 'memory' AND e.archived_at IS NULL AND (e.project_id = ? OR e.project_id IS NULL)
           AND (e.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(e.audience) a JOIN json_each(?) f ON f.value = a.value)) AND NOT ${STOPPED}
         ORDER BY e.project_id IS NULL, bm25(brain_fts, 10.0, 5.0, 1.0, 3.0) LIMIT ?`,
      )
      .all(anyTerms, projectId, JSON.stringify(functions), limit) as Row[];
  }

  /**
   * The index that goes with recall (DF-57): one line per entry and ticket lesson the reader could be handed here, apart
   * from the ones already matched. Matching compares words; the reader understands meaning, and picks what fits, so each
   * line starts with when to read it. The near misses first, best first; then reviewed ones, then the newest; capped,
   * with how many of which kind are left out and how to list them.
   */
  recallIndex(actor: Actor, project: { id: number; key: string }, functions: string[], seePrivate: boolean, shown: { entries: number[]; notes: number[]; issueId: number | null; near: Near[] }) {
    const entryFrom = `FROM brain_entries e WHERE e.type <> 'memory' AND e.archived_at IS NULL AND (e.project_id = ? OR e.project_id IS NULL)
        AND (e.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(e.audience) a JOIN json_each(?) f ON f.value = a.value)) AND NOT ${STOPPED}
        AND e.id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`;
    const entryArgs = [project.id, JSON.stringify(functions), JSON.stringify(shown.entries)];
    const noteFrom = `FROM notes n JOIN issues i ON i.id = n.issue_id WHERE n.kind = 'lesson' AND n.superseded_by IS NULL AND i.project_id = ? AND i.id <> ? AND trim(n.body) <> ''
        AND (n.visibility = 'public' OR ? OR n.author_id = ?) AND n.id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`;
    const noteArgs = [project.id, shown.issueId ?? 0, seePrivate ? 1 : 0, actor.id, JSON.stringify(shown.notes)];
    const near = (kind: 'entry' | 'note') => JSON.stringify(shown.near.flatMap((x) => (x.kind === kind ? [x.id] : [])));
    const rows = this.db
      .prepare(
        `SELECT * FROM (SELECT 'entry' AS k, e.id, e.type, e.title AS text, e.read_when, e.reviewed, e.project_id IS NULL AS company, NULL AS number, e.updated_at AS at, e.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) AS near ${entryFrom} ORDER BY near DESC, e.reviewed DESC, e.updated_at DESC, e.id DESC LIMIT ${INDEX_MAX})
         UNION ALL SELECT * FROM (SELECT 'note', n.id, 'note', n.body, n.read_when, 0, 0, i.number, n.created_at, n.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) AS near ${noteFrom} ORDER BY near DESC, n.id DESC LIMIT ${INDEX_MAX})
         ORDER BY near DESC, reviewed DESC, at DESC, k, id DESC`,
      )
      .all(near('entry'), ...entryArgs, near('note'), ...noteArgs) as Row[];
    // Its own bars would pass for ours, and so for another key or another trust.
    const plain = (s: string, n: number) => oneLine(s.replace(/\|/g, '/'), n);
    /** When to read it, then what it says, then what to open: "entry 8" for the Brain, "ticket YT-8" for a ticket. */
    const line = (r: Row) =>
      [
        r.read_when ? `read when: ${plain(r.read_when, 120)}` : '',
        // A decision's title starts with what was decided, and is kept whole.
        plain(r.text, r.type === 'decision' ? DECISION_TITLE : r.read_when ? 80 : 120),
        r.k === 'entry' ? `entry ${r.id}, ${r.type}${r.company ? ', Company' : ''}, ${r.reviewed ? 'reviewed' : 'unreviewed'}` : `ticket ${project.key}-${r.number}, lesson`,
      ].filter(Boolean).join(' | ');
    const first = shown.near.flatMap((x): { type: string | null; text: string }[] => {
      if (x.kind === 'ticket') return [{ type: null, text: `${plain(x.summary, 120)} | ticket ${x.key}, fixed` }];
      const r = rows.find((y) => y.k === x.kind && y.id === x.id);
      return r ? [{ type: r.type as string, text: line(r) }] : [];
    });
    const lines: string[] = [];
    const left = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT e.type, count(*) AS n ${entryFrom} GROUP BY e.type UNION ALL SELECT 'note', count(*) ${noteFrom}`).all(...entryArgs, ...noteArgs) as Row[]) left.set(r.type, r.n);
    let room = INDEX_CHARS;
    for (const l of [...first, ...rows.filter((r) => !r.near).map((r) => ({ type: r.type as string, text: line(r) }))]) {
      if (lines.length === INDEX_MAX || l.text.length + 1 > room) break;
      room -= l.text.length + 1;
      lines.push(l.text);
      if (l.type) left.set(l.type, left.get(l.type)! - 1);
    }
    const kinds = [...left].filter(([, n]) => n > 0);
    const more = kinds.reduce((a, [, n]) => a + n, 0);
    return {
      how: 'Everything else known here, one line each, nearest first. Read them all and open what fits your ticket: brain_get for an entry, get_issue for a ticket.',
      lines,
      more,
      ...(more
        ? {
            rest: `${more} more left out: ${kinds.map(([k, n]) => `${n} ${KIND_WORD[k]![n === 1 ? 0 : 1]}`).join(', ')}. List them with brain_list, space "${project.key}" or "company" (type lesson also lists ticket lessons), or search with brain_search.`,
          }
        : {}),
    };
  }
}
