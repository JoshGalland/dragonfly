// Self-maintained knowledge (DF-56): what skills and Brain entries share now that agents keep their own current.
//
// The setting: knowledge_edits, per project and for the Company space. review (the default) keeps the older rules:
// managers write skills, and an edit to a reviewed entry waits for a reviewer. direct lets developers, agents included,
// change the project's skills (for everyone, or for one of their own functions) and entries at once. Only a person who
// manages the project (an administrator for the Company space) changes the setting. A run's token never edits directly.
//
// The safety is in the record, not in approval: every change is a revision with its author, time, reason and ticket;
// any two can be compared and any one brought back as a new revision. changes() is one list of them, read straight from
// skill_revisions and brain_revisions; nothing is stored twice.
//
// Tags: skills, entries and tickets use the same lowercase tags. tags() lists the ones in use, and a new tag almost the
// same as one in use is saved with a SIMILAR_TAG warning, so one topic doesn't get three spellings.
import type { z } from 'zod';
import type { DB } from './db.js';
import { ROLES, type KnowledgeEdits } from './enums.js';
import { forbidden, invalid } from './errors.js';
import type * as B from './brain-schemas.js';
import { unifiedDiff, type TextDiff } from './textdiff.js';
import type { Actor, Service, Warning } from './service.js';
import { oneLine } from './text.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

export const parseList = <T = string>(v: unknown): T[] => {
  if (typeof v !== 'string') return [];
  try {
    const out = JSON.parse(v);
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
};
export const sameList = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Tags as stored: trimmed, lowercase, sorted, no repeats. */
export const cleanTags = (t: string[]) => [...new Set(t.map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();

// ---------------------------------------------------------------- comparing revisions

export interface FileDiff extends TextDiff {
  path: string;
  status: 'added' | 'removed' | 'modified';
}
/** What differs between two revisions: short fields as from and to, the long text and files as unified diffs. */
export interface RevisionDiff {
  /** Names of what changed, e.g. ["body", "tags"]. */
  changed: string[];
  fields: Record<string, { from: unknown; to: unknown }>;
  body: TextDiff | null;
  files: FileDiff[];
}
/** One side of a comparison: short fields, the body, and (skills) the files. */
export interface RevisionSide {
  fields: Record<string, unknown>;
  body: string;
  files?: Map<string, string>;
}

/** Compare two revisions; with text false, only name what changed (no line diffs: cheap, for lists). */
export function diffRevisions(from: RevisionSide | null, to: RevisionSide, text = true): RevisionDiff {
  const fields: RevisionDiff['fields'] = {};
  for (const k of Object.keys(to.fields)) {
    const empty = Array.isArray(to.fields[k]) ? [] : typeof to.fields[k] === 'boolean' ? false : to.fields[k] === null ? null : '';
    const a = from ? from.fields[k] : empty;
    if (JSON.stringify(a) !== JSON.stringify(to.fields[k])) fields[k] = { from: from ? a : null, to: to.fields[k] };
  }
  const before = from?.body ?? '';
  const none: TextDiff = { patch: '', additions: 0, deletions: 0 };
  const body = before === to.body ? null : text ? unifiedDiff(before, to.body) : none;
  const files: FileDiff[] = [];
  const a = from?.files ?? new Map<string, string>();
  const b = to.files ?? new Map<string, string>();
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(path);
    const y = b.get(path);
    if (x === y) continue;
    files.push({ path, status: x === undefined ? 'added' : y === undefined ? 'removed' : 'modified', ...(text ? unifiedDiff(x ?? '', y ?? '') : none) });
  }
  return { changed: [...Object.keys(fields), ...(body ? ['body'] : []), ...(files.length ? ['files'] : [])], fields, body, files };
}

/** What the line diffs of one GET /brain/changes may cost together: cells of the comparison table, and characters read. */
const DIFF_CELLS = 4_000_000;
const DIFF_CHARS = 1_000_000;
export type DiffBudget = { cells: number; chars: number };

/** Whether diffing two revisions fits what is left of the budget, taking it out if so. */
export function takeCost(from: RevisionSide | null, to: RevisionSide, budget: DiffBudget): boolean {
  let cells = 0;
  let chars = 0;
  const lines = (s: string) => (s ? s.split('\n').length : 0);
  const add = (a: string, b: string) => {
    if (a === b) return;
    cells += lines(a) * lines(b);
    chars += a.length + b.length;
  };
  add(from?.body ?? '', to.body);
  for (const path of new Set([...(from?.files?.keys() ?? []), ...(to.files?.keys() ?? [])])) add(from?.files?.get(path) ?? '', to.files?.get(path) ?? '');
  if (cells > budget.cells || chars > budget.chars) return false;
  budget.cells -= cells;
  budget.chars -= chars;
  return true;
}

// ---------------------------------------------------------------- tags that are almost the same

/** A tag without its separators and plural ending: "Blue-tooth" and "bluetooths" both read "bluetooth". */
const bare = (t: string) => {
  const s = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return s.length > 3 && s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s;
};

/** Whether two strings are at most `max` single-letter edits (or swaps of neighbours) apart. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j]!, before[j - 2]! + 1);
    }
    before = prev;
    prev = cur;
  }
  return prev[b.length]! <= max;
}

/** Tags in use that a new tag is almost the same as: the same but for separators or a plural, or a letter or two off. */
export function similarTags(tag: string, inUse: Iterable<string>): string[] {
  const t = bare(tag);
  const out: string[] = [];
  for (const u of inUse) {
    if (u === tag) return [];
    const b = bare(u);
    // Digits carry meaning (ios17, ios18), so only tags with the same digits can be a misspelling of each other.
    const digits = (s: string) => s.replace(/\D+/g, '.');
    const max = Math.min(t.length, b.length) >= 8 ? 2 : Math.min(t.length, b.length) >= 5 ? 1 : 0;
    if (t && (t === b || (max > 0 && digits(t) === digits(b) && within(t, b, max)))) out.push(u);
  }
  return out.slice(0, 3);
}

// ---------------------------------------------------------------- the service

const COMPANY_KEY = 'company_knowledge_edits';

export type ChangeAction = 'created' | 'edited' | 'archived' | 'restored' | 'reverted' | 'checked' | 'replaced';

export class KnowledgeService {
  constructor(
    private db: DB,
    private svc: Service,
  ) {}

  /** The knowledge_edits setting of a project, or of the Company space (null). */
  mode(projectId: number | null): KnowledgeEdits {
    const v =
      projectId === null
        ? (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(COMPANY_KEY) as Row | undefined)?.value
        : (this.db.prepare('SELECT knowledge_edits FROM projects WHERE id = ?').get(projectId) as Row | undefined)?.knowledge_edits;
    return v === 'direct' ? 'direct' : 'review';
  }

  /** Whether this actor's changes to skills and reviewed entries in the space can apply at once under `direct`. */
  direct(actor: Actor, projectId: number | null): boolean {
    return !actor.run && this.mode(projectId) === 'direct';
  }

  /** Only a person sets knowledge_edits: an agent never decides how freely agents may edit, whatever its role. */
  requirePerson(actor: Actor) {
    if (actor.kind !== 'human' || actor.run)
      throw forbidden('Only a person can change knowledge_edits; agents never do, whatever their role', 'Ask a person who manages the project (an administrator, for the Company space).');
  }

  /**
   * Where agents edit knowledge directly, the rules they work under are a person's: the working agreement, the Definition
   * of Done, sign-off, members' roles and functions (which decide whose skills an agent may edit), and what runs may do
   * and when (runner settings, schedules). A manager agent keeps those rights in projects on review, as before. Membership
   * of a project holds in those below it, so what is set there counts for them too.
   */
  requirePersonWhereDirect(actor: Actor, project: Row, what: string) {
    const direct = actor.kind === 'agent' ? this.directBelow(project.id) : null;
    if (direct)
      throw forbidden(
        `In ${direct} agents edit knowledge directly (knowledge_edits: direct), so only a person changes ${what}`,
        `Ask a person who manages ${project.key} (ask_person), or suggest it on a ticket.`,
      );
  }

  /** The key of this project, or of one below it at any depth, where agents edit knowledge directly (null: none). */
  directBelow(projectId: number): string | null {
    const r = this.db
      .prepare(
        `WITH RECURSIVE below(id, depth) AS (SELECT ?, 0 UNION SELECT p.id, b.depth + 1 FROM projects p JOIN below b ON p.parent_id = b.id WHERE b.depth < 50)
         SELECT p.key FROM below b JOIN projects p ON p.id = b.id WHERE p.knowledge_edits = 'direct' ORDER BY b.depth, p.key LIMIT 1`,
      )
      .get(projectId) as Row | undefined;
    return (r?.key ?? null) as string | null;
  }

  /** PATCH /brain/settings: the Company space's knowledge_edits (administrators). */
  setCompany(actor: Actor, input: In<typeof B.BrainSettings>) {
    this.svc.need(actor, 'write');
    this.requirePerson(actor);
    if (!actor.isAdmin || !actor.scopes.includes('admin')) throw forbidden('Only administrators can change the Company space settings', 'Ask an administrator.');
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(COMPANY_KEY, input.knowledge_edits);
    return { space: 'company', knowledge_edits: this.mode(null) };
  }

  /**
   * An agent's edit must say why and which revision it started from, so the change log explains itself and two agents
   * never overwrite each other. People may leave both out.
   */
  requireEdit(actor: Actor, input: { reason?: string; note?: string; expected_revision?: number }, read: string) {
    if (actor.kind !== 'agent') return;
    if (input.expected_revision === undefined)
      throw invalid('expected_revision', "An agent's edit needs expected_revision, the revision you read", `Read it with ${read}, make your change to that text, and send its revision as expected_revision.`);
    if (!(input.reason ?? input.note ?? '').trim())
      throw invalid('reason', "An agent's edit needs a reason", 'Add reason: one sentence on why you change it, and for_issue with the ticket key when it came from a ticket.');
  }

  /** The id of the ticket a change names (for_issue), when given: one the actor can see. */
  issueId(actor: Actor, key: string | undefined): number | null {
    return key ? this.svc.issueRef(actor, key).id : null;
  }

  // ---- tags --------------------------------------------------------------------------------------------------------

  /** Tags in use where the actor can read, with how many entries, skills and tickets have each. */
  private tagCounts(actor: Actor, only?: number | null): Map<string, { entries: number; skills: number; tickets: number }> {
    const roles = this.svc.roles(actor);
    const ids = JSON.stringify(only === undefined ? [...roles.keys()] : only === null ? [] : [only]);
    const company = only === undefined || only === null ? 1 : 0;
    const out = new Map<string, { entries: number; skills: number; tickets: number }>();
    const add = (rows: Row[], k: 'entries' | 'skills' | 'tickets') => {
      for (const r of rows) {
        const t = String(r.tag).toLowerCase();
        const cur = out.get(t) ?? { entries: 0, skills: 0, tickets: 0 };
        cur[k] += r.n as number;
        out.set(t, cur);
      }
    };
    const mine = (a: string) => `((? AND ${a}.project_id IS NULL) OR ${a}.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`;
    add(this.db.prepare(`SELECT j.value AS tag, count(*) AS n FROM brain_entries e, json_each(e.tags) j WHERE e.archived_at IS NULL AND ${mine('e')} GROUP BY j.value`).all(company, ids) as Row[], 'entries');
    add(this.db.prepare(`SELECT j.value AS tag, count(*) AS n FROM skills s, json_each(s.tags) j WHERE s.archived_at IS NULL AND ${mine('s')} GROUP BY j.value`).all(company, ids) as Row[], 'skills');
    add(
      this.db
        .prepare(`SELECT t.name AS tag, count(*) AS n FROM issue_tags it JOIN tags t ON t.id = it.tag_id JOIN issues i ON i.id = it.issue_id WHERE i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) GROUP BY t.id`)
        .all(ids) as Row[],
      'tickets',
    );
    return out;
  }

  /** GET /brain/tags: tags in use, those on skills and entries first, then by how often they are used. */
  tags(actor: Actor, q: In<typeof B.TagsQuery>) {
    this.svc.need(actor, 'read');
    const sp = q.space ? this.svc.brain.space(actor, q.space) : undefined;
    const all = [...this.tagCounts(actor, sp ? sp.id : undefined)].map(([tag, n]) => ({ tag, ...n })).filter((t) => !q.q || t.tag.includes(q.q));
    all.sort((a, b) => b.entries + b.skills - (a.entries + a.skills) || b.tickets - a.tickets || a.tag.localeCompare(b.tag));
    return { tags: all.slice(0, q.limit), total: all.length };
  }

  /** A warning for each new tag almost the same as one in use. Call before saving, or the new tags count as in use. */
  tagWarnings(actor: Actor, next: string[], had: string[] = []): Warning[] {
    const added = next.filter((t) => !had.includes(t));
    if (!added.length) return [];
    const inUse = this.tagCounts(actor);
    return added
      .map((t) => ({ t, near: similarTags(t, inUse.keys()) }))
      .filter((x) => x.near.length)
      .map(({ t, near }) => ({
        code: 'SIMILAR_TAG',
        message: `The new tag '${t}' is almost the same as ${near.map((n) => `'${n}'`).join(', ')}, already in use`,
        hint: 'If they mean the same, save again with the existing tag, so the topic keeps one spelling.',
      }));
  }

  // ---- the log of changes ------------------------------------------------------------------------------------------

  /**
   * GET /brain/changes: every change to the skills, briefs, memories and entries the actor can read, newest first. One
   * row per revision, read from brain_revisions and skill_revisions; and one per lesson note replaced or brought back.
   */
  changes(actor: Actor, q: In<typeof B.ChangesQuery>) {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    const sp = q.space ? this.svc.brain.space(actor, q.space) : null;
    const ids = JSON.stringify(sp ? (sp.id === null ? [] : [sp.id]) : [...roles.keys()]);
    const company = !sp || sp.id === null ? 1 : 0;
    const user = q.agent ? (q.agent === 'me' ? actor.id : (this.svc.userByName(q.agent).id as number)) : null;
    const issue = q.issue ? this.svc.issueRef(actor, q.issue).id : null;
    const cur = q.cursor ? /^([0-9TZ:.-]+)~(entry|lesson|skill)~(\d+)$/.exec(q.cursor) : null;
    if (q.cursor && !cur) throw invalid('cursor', 'Not a cursor from this list', 'Pass next_cursor from the previous page, or leave it out to start at the newest.');

    /** One half of the union: its conditions, with their arguments. */
    const half = (kind: 'entry' | 'skill') => {
      const where = [`((? AND x.project_id IS NULL) OR x.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`];
      const args: any[] = [company, ids];
      if (user !== null) where.push('(v.edited_by = ? OR pr.proposed_by = ?)'), args.push(user, user);
      if (q.tag) where.push('(EXISTS (SELECT 1 FROM json_each(x.tags) WHERE value = ?) OR EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value = ?))'), args.push(q.tag, q.tag);
      if (issue !== null) where.push('v.issue_id = ?'), args.push(issue);
      if (q.audience) where.push("(x.audience = '[]' OR EXISTS (SELECT 1 FROM json_each(x.audience) WHERE value = ?))"), args.push(q.audience);
      if (q.type?.length) {
        where.push(`${kind === 'entry' ? 'x.type' : "CASE x.always_load WHEN 1 THEN 'brief' ELSE 'skill' END"} IN (${q.type.map(() => '?').join(',')})`);
        args.push(...q.type);
      }
      if (cur) where.push(`(v.edited_at, '${kind}', v.id) < (?, ?, CAST(? AS INTEGER))`), args.push(cur[1], cur[2], Number(cur[3]));
      const cols =
        kind === 'entry'
          ? `'entry' AS kind, v.id AS rid, v.entry_id AS item, x.type AS type, x.title AS title, v.reviewed, v.checked`
          : `'skill' AS kind, v.id AS rid, v.skill_id AS item, CASE x.always_load WHEN 1 THEN 'brief' ELSE 'skill' END AS type, x.name AS title, NULL AS reviewed, 0 AS checked`;
      const from =
        kind === 'entry'
          ? 'brain_revisions v JOIN brain_entries x ON x.id = v.entry_id LEFT JOIN brain_proposals pr ON pr.id = v.proposal_id'
          : 'skill_revisions v JOIN skills x ON x.id = v.skill_id LEFT JOIN skill_proposals pr ON pr.id = v.proposal_id';
      return {
        sql: `SELECT ${cols}, v.revision, x.revision AS current_revision, x.project_id, x.tags, x.audience, x.owner_user_id, x.archived_at, v.archived, v.note, v.issue_id, v.reverted_from, v.edited_by, v.edited_at,
            v.proposal_id, pr.proposed_by FROM ${from} WHERE ${where.join(' AND ')}`,
        args,
      };
    };
    const skillHalf = { ...half('skill') };
    skillHalf.sql = skillHalf.sql.replace('x.owner_user_id', 'NULL AS owner_user_id');
    // Lessons on tickets have no revisions: a later one replaces an earlier one, which can be brought back.
    const lessonHalf = () => {
      const dev = JSON.stringify([...roles].filter(([, r]) => r >= ROLES.developer).map(([id]) => id));
      const where = ['i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))', "(x.visibility = 'public' OR x.author_id = ? OR i.project_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))"];
      const args: any[] = [ids, actor.id, dev];
      if (user !== null) where.push('v.changed_by = ?'), args.push(user);
      if (issue !== null) where.push('x.issue_id = ?'), args.push(issue);
      if (cur) where.push(`(v.changed_at, 'lesson', v.id) < (?, ?, CAST(? AS INTEGER))`), args.push(cur[1], cur[2], Number(cur[3]));
      return {
        sql: `SELECT 'lesson' AS kind, v.id AS rid, v.note_id AS item, 'lesson' AS type, x.body AS title, NULL AS reviewed, 0 AS checked, v.other_id AS revision, x.superseded_by AS current_revision, i.project_id,
            '[]' AS tags, '[]' AS audience, NULL AS owner_user_id, NULL AS archived_at, v.action AS archived, v.reason AS note, x.issue_id, NULL AS reverted_from, v.changed_by AS edited_by, v.changed_at AS edited_at,
            NULL AS proposal_id, NULL AS proposed_by FROM lesson_changes v JOIN notes x ON x.id = v.note_id JOIN issues i ON i.id = x.issue_id WHERE ${where.join(' AND ')}`,
        args,
      };
    };
    const halves = [half('entry'), skillHalf, ...(!q.tag && (!q.type?.length || q.type.includes('lesson')) ? [lessonHalf()] : [])];
    const rows = this.db
      .prepare(`${halves.map((h) => h.sql).join(' UNION ALL ')} ORDER BY edited_at DESC, kind DESC, rid DESC LIMIT ?`)
      .all(...halves.flatMap((h) => h.args), q.limit + 1) as Row[];
    const page = rows.slice(0, q.limit);
    // Line diffs cost lines times lines, and a page can hold a hundred: they share a budget, and what doesn't fit is left out.
    const budget = { cells: DIFF_CELLS, chars: DIFF_CHARS };
    const names = new Map((this.db.prepare('SELECT id, username, kind FROM users').all() as Row[]).map((u) => [u.id as number, u]));
    const projects = new Map((this.db.prepare('SELECT id, key FROM projects').all() as Row[]).map((p) => [p.id as number, p.key as string]));
    const keys = this.issueKeys(page.map((r) => r.issue_id).filter((x): x is number => typeof x === 'number'), roles);
    const last = page[page.length - 1];
    return {
      changes: page.map((r) => {
        if (r.kind === 'lesson') return this.lessonChange(r, keys, projects, names, q.diff ? budget : null);
        const diff = (text: boolean) =>
          r.kind === 'entry' ? this.svc.brain.revisionDiff(actor, r.item, r.revision - 1, r.revision, text) : this.svc.skills.revisionDiff(r.item, r.revision - 1, r.revision, text);
        const fits = !!q.diff && (r.kind === 'entry' ? this.svc.brain.revisionCost(actor, r.item, r.revision, budget) : this.svc.skills.revisionCost(r.item, r.revision, budget));
        const d = diff(fits);
        const was = d.fields.archived;
        const editor = names.get(r.edited_by);
        return {
          kind: r.kind as 'entry' | 'skill' | 'lesson',
          /** Entry type, or skill or brief. */
          type: r.type as B.ChangeType,
          id: r.item as number,
          title: r.title as string,
          space: r.project_id === null ? 'company' : projects.get(r.project_id)!,
          url: r.kind === 'entry' ? `/brain/entries/${r.item}` : `/skills/${r.item}`,
          revision: r.revision as number,
          current: r.revision === r.current_revision,
          action: (r.reverted_from ? 'reverted' : r.checked ? 'checked' : r.revision === 1 ? 'created' : was ? (was.to ? 'archived' : 'restored') : 'edited') as ChangeAction,
          reverted_from: (r.reverted_from ?? null) as number | null,
          by: (editor?.username ?? '?') as string,
          by_kind: (editor?.kind ?? 'agent') as 'human' | 'agent',
          at: r.edited_at as string,
          reason: r.note as string,
          issue: (r.issue_id ? (keys.get(r.issue_id) ?? null) : null) as string | null,
          proposal: r.proposal_id ? { id: r.proposal_id as number, proposed_by: (names.get(r.proposed_by)?.username ?? null) as string | null } : null,
          /** Entries: whether this revision was written or approved by a reviewer. */
          reviewed: r.reviewed === null || r.type === 'memory' ? null : !!r.reviewed,
          tags: parseList(r.tags),
          audience: parseList(r.audience),
          changed: r.revision === 1 ? [] : d.changed,
          ...(q.diff ? (fits ? { diff: d } : { diff_omitted: true as const }) : {}),
        };
      }),
      next_cursor: rows.length > page.length && last ? `${last.edited_at}~${last.kind}~${last.rid}` : null,
    };
  }

  /** One row of changes() for a lesson note: replaced by another on its ticket (note.by), or brought back in place of it. */
  private lessonChange(r: Row, keys: Map<number, string>, projects: Map<number, string>, names: Map<number, Row>, budget: DiffBudget | null) {
    const side = (id: number): RevisionSide => {
      const n = this.db.prepare('SELECT body, read_when FROM notes WHERE id = ?').get(id) as Row;
      return { fields: { read_when: n.read_when }, body: n.body };
    };
    const replaced = r.archived === 'replaced';
    const [was, is] = replaced ? [r.item, r.revision] : [r.revision, r.item];
    const [from, to] = [side(was), side(is)];
    const fits = !!budget && takeCost(from, to, budget);
    const d = diffRevisions(from, to, fits);
    const by = names.get(r.edited_by);
    const key = keys.get(r.issue_id) ?? null;
    return {
      kind: 'lesson' as const, type: 'lesson' as B.ChangeType, id: r.item as number, title: oneLine(r.title, 100), space: projects.get(r.project_id)!, url: `/issues/${key}#note-${r.item}`,
      revision: 1, current: replaced && r.current_revision === r.revision, action: r.archived as ChangeAction, reverted_from: null as number | null,
      /** The other lesson note: what replaced this one, or what this one was brought back in place of. */
      note: { by: r.revision as number },
      by: (by?.username ?? '?') as string, by_kind: (by?.kind ?? 'agent') as 'human' | 'agent', at: r.edited_at as string, reason: r.note as string, issue: key,
      proposal: null, reviewed: null, tags: [] as string[], audience: [] as string[], changed: d.changed, ...(budget ? (fits ? { diff: d } : { diff_omitted: true as const }) : {}),
    };
  }

  /** Ticket keys for ticket ids, only those the reader can see. */
  issueKeys(ids: number[], roles: Map<number, number>): Map<number, string> {
    const out = new Map<number, string>();
    if (!ids.length) return out;
    for (const r of this.db
      .prepare('SELECT i.id, i.number, i.project_id, p.key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
      .all(JSON.stringify([...new Set(ids)])) as Row[])
      if (roles.has(r.project_id)) out.set(r.id, `${r.key}-${r.number}`);
    return out;
  }

  /** Whether the actor holds the developer role on a project (what `direct` asks for). */
  isDeveloper(actor: Actor, projectId: number, roles = this.svc.roles(actor)): boolean {
    return actor.scopes.includes('write') && (roles.get(projectId) ?? 0) >= ROLES.developer;
  }
}
