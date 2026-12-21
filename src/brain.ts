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
// Lessons: a lesson about one ticket can also be a ticket note of kind `lesson` (0.21.0); recall hands those back on
// related tickets. The Brain shows those notes beside lesson entries, and recall also returns matching lesson entries
// from the project's space and the Company space (src/recall.ts), so the two are one set of lessons to read.
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { MARK_CLOSE, MARK_OPEN, ftsQuery, parseSnippet, type Snippet } from './search.js';
import { unifiedDiff, type TextDiff } from './textdiff.js';
import type * as B from './brain-schemas.js';
import { SEARCH_KINDS, type EntryType, type SearchKind } from './brain-schemas.js';
import type { Actor, IdemKey, Service } from './service.js';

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
  owner: { user: string | null; function: string | null };
  /** Linked tickets you can see. */
  issues: { key: string; summary: string; status: string }[];
  revision: number;
  /** Written or approved by a reviewer (a project manager, or an administrator for the Company space). */
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_at: string | null;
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
  issues?: number[];
  owner_user_id?: number | null;
  owner_function?: string | null;
  archived?: boolean;
}

const SELECT = `SELECT e.*, p.key AS project_key, p.name AS project_name, cu.username AS created_by_name, uu.username AS updated_by_name,
    ck.username AS checked_by_name, rv.username AS reviewed_by_name, ou.username AS owner_user_name
  FROM brain_entries e LEFT JOIN projects p ON p.id = e.project_id
  JOIN users cu ON cu.id = e.created_by JOIN users uu ON uu.id = e.updated_by JOIN users ck ON ck.id = e.checked_by
  LEFT JOIN users rv ON rv.id = e.reviewed_by LEFT JOIN users ou ON ou.id = e.owner_user_id`;

const parseList = <T>(v: unknown): T[] => {
  if (typeof v !== 'string') return [];
  try {
    const out = JSON.parse(v);
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
};
const sameList = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const cleanFolder = (f: string | undefined) => (f ?? '').split('/').map((s) => s.trim()).filter(Boolean).join('/');
const cleanTags = (t: string[]) => [...new Set(t.map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();
const excerpt = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n).trimEnd() + '…' : t;
};

/** One search hit: what it is, where it lives (a link in the web app) and how far to trust it. */
export interface SearchHit {
  kind: SearchKind;
  /** For entries: page, decision, lesson or finding; for notes: the note kind; for asks: the ask kind. */
  subtype: string | null;
  title: string;
  /** "company", a project key, or null (chat in a workspace channel or a DM). */
  space: string | null;
  /**
   * reviewed / unreviewed: a Brain entry, approved by a reviewer or not yet. curated: a skill or working agreement,
   * written by managers or administrators. record: something the app holds as it happened (a ticket, note, chat
   * message, ask and its answer).
   */
  trust: 'reviewed' | 'unreviewed' | 'curated' | 'record';
  source: { label: string; url: string };
  match: Snippet;
  at: string | null;
  ref: Record<string, unknown>;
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

  private dtos(actor: Actor, rows: Row[], withBody: boolean): EntryDto[] {
    const roles = this.svc.roles(actor);
    const ids = rows.map((r) => r.id as number);
    const issues = this.issuesOf(ids, roles);
    const open = this.openCounts(ids);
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
        owner: { user: r.owner_user_name ?? null, function: r.owner_function ?? null },
        issues: issues.get(r.id) ?? [],
        revision: r.revision,
        reviewed: !!r.reviewed,
        reviewed_by: r.reviewed_by_name ?? null,
        reviewed_at: r.reviewed_at ?? null,
        checked_by: r.checked_by_name,
        checked_at: r.checked_at,
        archived: !!r.archived_at,
        archived_at: r.archived_at ?? null,
        created_by: r.created_by_name,
        created_at: r.created_at,
        updated_by: r.updated_by_name,
        updated_at: r.updated_at,
        can_edit: review || (!r.reviewed && this.canWrite(actor, r.project_id ?? null, roles)),
        can_write: this.canWrite(actor, r.project_id ?? null, roles),
        can_review: review,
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
    if (q.folder !== undefined && cleanFolder(q.folder)) {
      const f = cleanFolder(q.folder);
      where.push("(e.folder = ? COLLATE NOCASE OR e.folder LIKE ? ESCAPE '\\')"), args.push(f, f.replace(/[\\%_]/g, (c) => '\\' + c) + '/%');
    }
    if (q.tag) where.push('EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)'), args.push(q.tag);
    if (q.reviewed !== undefined) where.push('e.reviewed = ?'), args.push(q.reviewed ? 1 : 0);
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
    const out: Record<string, unknown> = {
      entries: this.dtos(actor, rows, !!q.include_body),
      total,
      next_offset: q.offset + rows.length < total ? q.offset + rows.length : null,
    };
    if (sp) Object.assign(out, { can_write: this.canWrite(actor, sp.id, roles), can_review: this.canReview(actor, sp.id, roles) });
    // Lessons also live as ticket notes of kind lesson (0.21.0): list them beside the lesson entries.
    if (q.type?.length === 1 && q.type[0] === 'lesson' && !q.issue && (!sp || sp.id !== null)) out.ticket_lessons = this.ticketLessons(actor, sp?.id ?? null, 100);
    return out;
  }

  /** Lesson notes on tickets the actor can read (private ones only for developers and their author), newest first. */
  ticketLessons(actor: Actor, projectId: number | null, limit: number) {
    const roles = this.svc.roles(actor);
    const projects = projectId === null ? [...roles.keys()] : roles.has(projectId) ? [projectId] : [];
    if (!projects.length) return [];
    const dev = projects.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer);
    return (
      this.db
        .prepare(
          `SELECT n.id, n.body, n.created_at, n.visibility, u.username AS author, p.key, i.number, i.summary FROM notes n JOIN issues i ON i.id = n.issue_id
           JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = n.author_id
           WHERE n.kind = 'lesson' AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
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
      body: n.body as string,
    }));
  }

  get(actor: Actor, id: number) {
    const r = this.readable(actor, id);
    const entry = this.dto(actor, r.id);
    return { ...entry, proposals: this.proposalsFor(actor, r, 'open') };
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
    const keys = this.issueKeys(revs.flatMap((v) => parseList<number>(v.issues)), roles);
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
        issues: parseList<number>(v.issues).map((i) => keys.get(i)).filter((k): k is string => !!k),
        owner: { user: v.owner_user_name ?? null, function: v.owner_function ?? null },
        archived: !!v.archived,
        reviewed: !!v.reviewed,
        note: v.note as string,
        edited_by: v.edited_by_name as string,
        edited_at: v.edited_at as string,
        proposal: v.proposal_id ? { id: v.proposal_id as number, proposed_by: (v.proposed_by_name ?? null) as string | null } : null,
      })),
    };
  }

  /** Ticket keys for ticket ids, only those the reader can see. */
  private issueKeys(ids: number[], roles: Map<number, number>): Map<number, string> {
    const out = new Map<number, string>();
    if (!ids.length) return out;
    for (const r of this.db
      .prepare('SELECT i.id, i.number, i.project_id, p.key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
      .all(JSON.stringify([...new Set(ids)])) as Row[])
      if (roles.has(r.project_id)) out.set(r.id, `${r.key}-${r.number}`);
    return out;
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
        `SELECT COALESCE(project_id, 0) AS sp, type, count(*) AS n, sum(CASE WHEN reviewed = 0 THEN 1 ELSE 0 END) AS unreviewed FROM brain_entries WHERE archived_at IS NULL GROUP BY sp, type`,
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
          counts: { page: n('page'), decision: n('decision'), lesson: n('lesson'), finding: n('finding') },
          ticket_lessons: s.id === null ? 0 : (lessonNotes.get(s.id) ?? 0),
          unreviewed: mine.reduce((a, c) => a + ((c.unreviewed ?? 0) as number), 0),
          open_proposals: (proposals.find((p) => p.sp === (s.id ?? 0))?.n ?? 0) as number,
          can_write: this.canWrite(actor, s.id, roles),
          can_review: this.canReview(actor, s.id, roles),
        };
      }),
    };
  }

  private ticketLessonCount(actor: Actor, projectId: number, roles: Map<number, number>): number {
    const dev = (roles.get(projectId) ?? 0) >= ROLES.developer ? 1 : 0;
    return (
      this.db
        .prepare(`SELECT count(*) AS n FROM notes n JOIN issues i ON i.id = n.issue_id WHERE i.project_id = ? AND n.kind = 'lesson' AND (n.visibility = 'public' OR ? OR n.author_id = ?)`)
        .get(projectId, dev, actor.id) as Row
    ).n as number;
  }

  /** Counts for one project's space and the Company space, for the Factory's Company brain tile. */
  countsFor(projectId: number): { page: number; decision: number; lesson: number; finding: number; unreviewed: number; company: { page: number; decision: number; lesson: number; finding: number } } {
    const rows = this.db
      .prepare(
        `SELECT project_id IS NULL AS company, type, count(*) AS n, sum(CASE WHEN reviewed = 0 THEN 1 ELSE 0 END) AS unreviewed FROM brain_entries
         WHERE archived_at IS NULL AND (project_id = ? OR project_id IS NULL) GROUP BY company, type`,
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

  private checkTitle(projectId: number | null, type: string, title: string, except: number | null) {
    const taken = this.db
      .prepare('SELECT id FROM brain_entries WHERE COALESCE(project_id, 0) = ? AND type = ? AND title = ? COLLATE NOCASE AND archived_at IS NULL AND id <> ?')
      .get(projectId ?? 0, type, title, except ?? 0) as Row | undefined;
    if (taken)
      throw conflict('ENTRY_EXISTS', `This space already has a ${type} titled '${title}'`, `Edit it instead (brain_save with id ${taken.id}, or PATCH /api/v1/brain/entries/${taken.id}), or pick another title.`, {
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
        if (input.owner_user && input.owner_function) throw invalid('owner_function', 'Give owner_user or owner_function, not both', 'An entry has one owner: a person or agent, or a member function.');
        this.checkTitle(sp.id, input.type, input.title, null);
        const issues = this.issueIds(actor, input.issues ?? []);
        const tags = cleanTags(input.tags ?? []);
        const owner = input.owner_user ? this.userId(input.owner_user) : null;
        const reviewed = this.canReview(actor, sp.id);
        const now = this.ts();
        const folder = input.type === 'page' ? cleanFolder(input.folder) : '';
        const r = this.db
          .prepare(
            `INSERT INTO brain_entries (project_id, type, title, folder, body, read_when, source, tags, owner_user_id, owner_function, revision, reviewed, reviewed_by, reviewed_at,
               checked_by, checked_at, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sp.id, input.type, input.title, folder, input.body, input.read_when ?? '', input.source ?? '', JSON.stringify(tags), owner, input.owner_function ?? null,
            reviewed ? 1 : 0, reviewed ? actor.id : null, reviewed ? now : null, actor.id, now, actor.id, now, actor.id, now,
          );
        const id = Number(r.lastInsertRowid);
        this.setLinks(id, issues);
        this.db
          .prepare(
            `INSERT INTO brain_revisions (entry_id, revision, title, folder, body, read_when, source, tags, issues, owner_user_id, owner_function, archived, reviewed, note, edited_by, edited_at)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(id, input.title, folder, input.body, input.read_when ?? '', input.source ?? '', JSON.stringify(tags), JSON.stringify(issues), owner, input.owner_function ?? null, reviewed ? 1 : 0, input.note ?? '', actor.id, now);
        if (sp.id !== null) this.svc.projectEvent(actor, sp.id, 'brain_saved', 'entry', null, input.title, { id, type: input.type, revision: 1, created: true, reviewed });
        return this.dto(actor, id);
      }),
    );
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

  update(actor: Actor, id: number, input: In<typeof B.UpdateEntry>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.readable(actor, id);
      const sp = this.spaceOf(r);
      this.requireWrite(actor, sp);
      if (input.expected_revision !== undefined && input.expected_revision !== r.revision)
        throw conflict('REVISION_CONFLICT', `Entry ${r.id} is at revision ${r.revision}, not ${input.expected_revision}`, 'Read it again (brain_get), merge your change, and retry with the current revision.', {
          current_revision: r.revision,
        });
      const c = this.changesOf(actor, r, input);
      const reviewer = this.canReview(actor, sp.id);
      const owner = r.owner_user_id === actor.id;
      if (!Object.keys(c).length) {
        if (input.checked) {
          if (!reviewer && r.reviewed && !owner)
            throw forbidden('Only a reviewer or the entry\'s owner can mark a reviewed entry checked', 'Propose an edit instead if something in it is wrong.');
          const now = this.ts();
          this.db.prepare('UPDATE brain_entries SET checked_by = ?, checked_at = ? WHERE id = ?').run(actor.id, now, r.id);
        }
        return { ...this.dto(actor, r.id), applied: true };
      }
      if (c.title !== undefined || c.archived === false) this.checkTitle(sp.id, r.type, c.title ?? r.title, r.id);
      if (!reviewer && r.reviewed) {
        // A reviewed entry keeps its reviewed text: the edit waits as a proposal. Your own older open proposal is superseded.
        const now = this.ts();
        const res = this.db
          .prepare('INSERT INTO brain_proposals (entry_id, base_revision, changes, note, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(r.id, r.revision, JSON.stringify(c), input.note ?? '', actor.id, now);
        const pid = Number(res.lastInsertRowid);
        this.db
          .prepare("UPDATE brain_proposals SET state = 'superseded', decided_at = ?, decision_note = ? WHERE entry_id = ? AND proposed_by = ? AND state = 'open' AND id <> ?")
          .run(now, `Replaced by proposal #${pid}`, r.id, actor.id, pid);
        if (sp.id !== null) this.svc.projectEvent(actor, sp.id, 'brain_proposed', 'entry', null, r.title, { id: r.id, proposal: pid });
        return {
          ...this.dto(actor, r.id),
          applied: false,
          proposal: this.proposalsFor(actor, r, 'open').find((p) => p.id === pid)!,
          hint: 'This entry is reviewed, so your edit waits for a reviewer (a project manager, or an administrator for the Company space). The entry keeps its reviewed text meanwhile.',
        };
      }
      this.apply(actor, r, c, { reviewed: reviewer, note: input.note ?? '', proposalId: null });
      return { ...this.dto(actor, r.id), applied: true };
    });
  }

  /** Apply changes as a new revision. reviewed: whether the result counts as reviewed (written or approved by a reviewer). */
  private apply(actor: Actor, r: Row, c: Changes, o: { reviewed: boolean; note: string; proposalId: number | null }) {
    const now = this.ts();
    const revision = r.revision + 1;
    const next = {
      title: c.title ?? r.title,
      folder: c.folder ?? r.folder,
      body: c.body ?? r.body,
      read_when: c.read_when ?? r.read_when,
      source: c.source ?? r.source,
      tags: c.tags ?? parseList<string>(r.tags),
      issues: c.issues ?? this.linksOf(r.id),
      owner_user_id: c.owner_user_id !== undefined ? c.owner_user_id : (r.owner_user_id ?? null),
      owner_function: c.owner_function !== undefined ? c.owner_function : (r.owner_function ?? null),
      archived_at: c.archived === undefined ? (r.archived_at ?? null) : c.archived ? (r.archived_at ?? now) : null,
    };
    this.db
      .prepare(
        `UPDATE brain_entries SET title = ?, folder = ?, body = ?, read_when = ?, source = ?, tags = ?, owner_user_id = ?, owner_function = ?, archived_at = ?, revision = ?,
           reviewed = ?, reviewed_by = ?, reviewed_at = ?, checked_by = ?, checked_at = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.title, next.folder, next.body, next.read_when, next.source, JSON.stringify(next.tags), next.owner_user_id, next.owner_function, next.archived_at, revision,
        o.reviewed ? 1 : 0, o.reviewed ? actor.id : null, o.reviewed ? now : null, actor.id, now, actor.id, now, r.id,
      );
    if (c.issues) this.setLinks(r.id, c.issues);
    this.db
      .prepare(
        `INSERT INTO brain_revisions (entry_id, revision, title, folder, body, read_when, source, tags, issues, owner_user_id, owner_function, archived, reviewed, note, edited_by, edited_at, proposal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id, revision, next.title, next.folder, next.body, next.read_when, next.source, JSON.stringify(next.tags), JSON.stringify(next.issues), next.owner_user_id, next.owner_function,
        next.archived_at ? 1 : 0, o.reviewed ? 1 : 0, o.note, actor.id, now, o.proposalId,
      );
    if (r.project_id !== null) {
      const type = c.archived === true ? 'brain_archived' : c.archived === false ? 'brain_restored' : 'brain_saved';
      this.svc.projectEvent(actor, r.project_id, type, 'entry', null, next.title, { id: r.id, type: r.type, revision, reviewed: o.reviewed, ...(o.proposalId ? { proposal: o.proposalId } : {}) });
    }
  }

  // ---- review ------------------------------------------------------------------------------------------------------

  /** Approve an entry as it is now, or one of its open proposals (applied as a new revision by the reviewer). */
  approve(actor: Actor, id: number, input: In<typeof B.ApproveEntry>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.readable(actor, id);
      this.requireReview(actor, this.spaceOf(r));
      const now = this.ts();
      if (input.proposal === undefined) {
        if (r.reviewed) return { ...this.dto(actor, r.id), approved: false, hint: 'Already reviewed. To approve an edit waiting on it, pass proposal.' };
        this.db.prepare('UPDATE brain_entries SET reviewed = 1, reviewed_by = ?, reviewed_at = ?, checked_by = ?, checked_at = ? WHERE id = ?').run(actor.id, now, actor.id, now, r.id);
        this.db.prepare('UPDATE brain_revisions SET reviewed = 1 WHERE entry_id = ? AND revision = ?').run(r.id, r.revision);
        if (r.project_id !== null) this.svc.projectEvent(actor, r.project_id, 'brain_approved', 'entry', null, r.title, { id: r.id, revision: r.revision });
        return { ...this.dto(actor, r.id), approved: true };
      }
      const p = this.db.prepare('SELECT * FROM brain_proposals WHERE id = ? AND entry_id = ?').get(input.proposal, r.id) as Row | undefined;
      if (!p) throw notFound('Proposal', String(input.proposal), `Open proposals for this entry are listed by GET /api/v1/brain/entries/${r.id}.`);
      if (p.state !== 'open') throw conflict('PROPOSAL_DECIDED', `Proposal #${p.id} is ${p.state}`, 'Only open proposals can be approved.');
      const c = JSON.parse(p.changes) as Changes;
      if (c.title !== undefined || c.archived === false) this.checkTitle(r.project_id ?? null, r.type, c.title ?? r.title, r.id);
      const stale = p.base_revision !== r.revision;
      this.apply(actor, r, c, { reviewed: true, note: input.note ?? p.note ?? '', proposalId: p.id });
      this.db.prepare("UPDATE brain_proposals SET state = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(actor.id, now, input.note ?? '', p.id);
      return {
        ...this.dto(actor, r.id),
        approved: true,
        ...(stale
          ? { warnings: [{ code: 'PROPOSAL_STALE', message: `Proposal #${p.id} was written against revision ${p.base_revision}; its changed fields were applied over revision ${r.revision}.`, hint: 'Check the result.' }] }
          : {}),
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
      /** The entry has moved on since: approving applies the changed fields over the newer text. */
      stale: p.base_revision !== r.revision,
      note: p.note as string,
      proposed_by: p.proposed_by_name as string,
      proposed_at: p.proposed_at as string,
      decided_by: (p.decided_by_name ?? null) as string | null,
      decided_at: (p.decided_at ?? null) as string | null,
      decision_note: p.decision_note as string,
      changes,
      body: c.body !== undefined ? { proposed: c.body, diff: body } : null,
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
    // Projects in scope: the space's project, or every project the actor can read; none for the Company space.
    const projects = sp ? (sp.id === null ? [] : [sp.id]) : [...roles.keys()];
    const pj = JSON.stringify(projects);
    const dev = JSON.stringify(projects.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer));
    const per = Math.min(50, q.limit);
    const lists: SearchHit[][] = [];
    const snip = (s: string | null | undefined): Snippet => parseSnippet(s ?? '');
    const best = (...s: (string | null | undefined)[]) => s.find((x) => x && x.includes(MARK_OPEN)) ?? s.find((x) => x) ?? '';

    if (kinds.has('entry')) {
      const where = sp ? (sp.id === null ? 'e.project_id IS NULL' : 'e.project_id = ?') : `(e.project_id IS NULL OR e.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`;
      const args = sp ? (sp.id === null ? [] : [sp.id]) : [pj];
      const rows = this.db
        .prepare(
          `SELECT e.id, e.type, e.title, e.reviewed, e.updated_at, p.key, highlight(brain_fts, 0, ?, ?) AS t, snippet(brain_fts, 1, ?, ?, '…', 16) AS w,
             snippet(brain_fts, 2, ?, ?, '…', 24) AS b
           FROM brain_fts JOIN brain_entries e ON e.id = brain_fts.rowid LEFT JOIN projects p ON p.id = e.project_id
           WHERE brain_fts MATCH ? AND e.archived_at IS NULL AND ${where} ORDER BY bm25(brain_fts, 10.0, 5.0, 1.0, 3.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, ...args, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'entry' as const, subtype: r.type, title: r.title, space: r.key ?? COMPANY, trust: r.reviewed ? ('reviewed' as const) : ('unreviewed' as const),
          source: { label: `${r.key ?? 'Company'} ${r.type}`, url: `/brain/entries/${r.id}` }, match: snip(best(r.b, r.w, r.t)), at: r.updated_at, ref: { entry: r.id },
        })),
      );
    }
    if (kinds.has('skill')) {
      // Company space: global skills; a project: its own skills; everything: global ones and those of readable projects.
      const where = sp ? (sp.id === null ? 's.project_id IS NULL' : 's.project_id = ?') : `(s.project_id IS NULL OR s.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`;
      const args = sp ? (sp.id === null ? [] : [sp.id]) : [pj];
      const rows = this.db
        .prepare(
          `SELECT s.id, s.name, s.description, s.updated_at, p.key, snippet(skill_fts, 1, ?, ?, '…', 16) AS d, snippet(skill_fts, 2, ?, ?, '…', 24) AS b
           FROM skill_fts JOIN skills s ON s.id = skill_fts.rowid LEFT JOIN projects p ON p.id = s.project_id
           WHERE skill_fts MATCH ? AND s.archived_at IS NULL AND ${where} ORDER BY bm25(skill_fts, 8.0, 4.0, 1.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, ...args, per) as Row[];
      lists.push(
        rows.map((r) => ({
          kind: 'skill' as const, subtype: null, title: r.name, space: r.key ?? COMPANY, trust: 'curated' as const,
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
          kind: 'ask' as const, subtype: r.kind, title: excerpt(r.question, 140), space: r.key, trust: 'record' as const,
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
           WHERE issue_fts MATCH ? AND i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY bm25(issue_fts, 8.0, 3.0, 2.0, 1.0, 2.0, 2.0) LIMIT ?`,
        )
        .all(MARK_OPEN, MARK_CLOSE, MARK_OPEN, MARK_CLOSE, fts, pj, per) as Row[];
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

  // ---- for recall --------------------------------------------------------------------------------------------------

  /**
   * Lesson entries in a project's space and the Company space that match any of these FTS terms (for recall). Visible
   * to anyone who can read the project, since the Company space is readable by every signed-in member.
   */
  lessonCandidates(projectId: number, anyTerms: string, limit = 20): Row[] {
    return this.db
      .prepare(
        `SELECT e.id, e.title, e.read_when, e.body, e.reviewed, e.updated_at, e.project_id, p.key, u.username AS author FROM brain_fts JOIN brain_entries e ON e.id = brain_fts.rowid
         LEFT JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = e.created_by
         WHERE brain_fts MATCH ? AND e.type = 'lesson' AND e.archived_at IS NULL AND (e.project_id = ? OR e.project_id IS NULL) ORDER BY bm25(brain_fts, 10.0, 5.0, 1.0, 3.0) LIMIT ?`,
      )
      .all(anyTerms, projectId, limit) as Row[];
  }
}
