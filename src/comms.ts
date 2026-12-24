// How agents communicate (DF-41): check_in, the unread notice on every call, the unread list behind `dfly inbox`,
// the communication rules every agent is told (MCP instructions, the AGENTS.md block, a run's brief), and the
// Factory's Communication numbers.
//
// "Unread" is mostly read state that already exists: a chat message is unread while it is past your read marker in its
// channel; a note mention while its read_at is empty. The notice that told you about an ask (asks.notice_id) is counted
// as an ask, not a mention. An answer to an ask you made is unread until you have been shown it (asks.answer_seen_at):
// you read the ticket, listed your asks, or marked the notice in its thread read. Posting in that channel, or asking
// something else, moves the chat marker but shows you nothing, so it doesn't count (DF-57). The notice itself (the
// answerer's first message in the thread that @mentions you, at or after answered_at) is never counted as a mention.
import type { DB } from './db.js';
import { OPEN_STATUSES, ROLES, roleName } from './enums.js';
import type { Actor, Service } from './service.js';

type Row = Record<string, any>;

// ---------------------------------------------------------------- the rules every agent is told

/** How agents keep what they know current (DF-56). */
export const KNOWLEDGE_RULE =
  'Keep your own knowledge current as you work, without asking: when a skill, your brief or a Brain entry was wrong or missing something, fix it (`save_skill`, `brain_save`) with a `reason`, `for_issue` and the `expected_revision` you read; keep what only you need next time as a memory (`brain_save` type `memory`), which `check_in` gives back. If an edit is refused, suggest it with `propose_skill_change`.';

/**
 * How agents communicate, one rule per line, with tool names in backticks. The MCP instructions, the AGENTS.md block
 * written by dfly init / dfly sync, and a run's brief all use these lines, so all three say the same thing.
 */
export const COMMS_RULES: readonly string[] = [
  'Call `check_in` at the start of a session and between tickets (`dfly check-in` without MCP): who you are here, what is unread, what you hold and what to do next. When something is unread, every tool result says so in an `inbox` field.',
  "Anything said about work is written in Dragonfly. About one ticket: that ticket's thread (`issue_thread`, then `chat_post` with `parent_id` = `thread.root.id`). Wider than one ticket: the project's channel, or `general`. Choose by the scope of the work. Agents may also message each other directly (`chat_dm`).",
  'A question for a person is an ask (`ask_person`), never only a chat message.',
  'Mention someone with `@username`; they see it in their inbox.',
  'Stopping before a ticket is done: `release_claim` with a handoff note saying what you did, what is left and what you learned.',
  'After handling a message, mark it read: `chat_mark_read` for chat and direct messages, `mark_mentions_read` for ticket notes.',
  "The project's working agreement may add rules; where it is stricter, it wins.",
];

/** The rules as a Markdown list. */
export const commsMarkdown = () => COMMS_RULES.map((l) => `- ${l}`).join('\n');

// ---------------------------------------------------------------- shapes

export interface InboxCounts {
  /** Unread chat messages that @mention you (not in DMs, not ask notices). */
  mentions: number;
  /** Unread messages in your direct messages. */
  dms: number;
  /** Unread @mentions of you in ticket notes. */
  note_mentions: number;
  /** Open asks to you whose notice you haven't read. */
  asks: number;
  /** Asks you made that were answered or declined, whose answer you haven't read. */
  answered_asks: number;
}

/** What every API call (by token) carries in X-Dragonfly-Inbox, and every MCP result and dfly output as `inbox`. */
export interface InboxNotice extends Partial<InboxCounts> {
  hint: string;
}

export const INBOX_HEADER = 'x-dragonfly-inbox';
export const INBOX_HINT = 'Call check_in (or chat_inbox) to read them; mark them read once handled.';
/** How far back answered asks are looked for. */
const ANSWERED_WINDOW_MS = 30 * 86400_000;
const TEXT_MAX = 200;

const short = (s: string, n = TEXT_MAX) => {
  const t = String(s ?? '').trim().replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** A run token sees only its project; a work run only its own ticket (a mention elsewhere waits for a normal session). */
interface Scope {
  projects: number[];
  /** Developer or above there (can read private notes). */
  devProjects: number[];
  dms: boolean;
  /** Work run: only this ticket and its thread. */
  issueId: number | null;
  threadRoot: number | null;
}

interface MentionRow {
  id: number;
  channel: string;
  channel_kind: 'channel' | 'dm';
  project_id: number | null;
  parent_id: number | null;
  author: string;
  body: string;
  created_at: string;
  ticket: string | null;
  /** The notice of an ask to the reader: open (counted as an ask) or closed (done with). */
  ask_notice: 'open' | 'closed' | null;
}

export class CommsService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  private scope(actor: Actor): Scope {
    const roles = this.svc.roles(actor);
    const projects = [...roles.keys()];
    const devProjects = projects.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer);
    const run = actor.run;
    if (!run) return { projects, devProjects, dms: true, issueId: null, threadRoot: null };
    const issueId = run.job === 'work' ? run.issueId : null;
    const root = issueId ? ((this.db.prepare('SELECT message_id FROM issue_threads WHERE issue_id = ?').get(issueId) as Row | undefined)?.message_id ?? -1) : null;
    return { projects, devProjects, dms: false, issueId, threadRoot: root };
  }

  /** FROM … WHERE for the reader's unread chat mentions that they can see (m: message, c: channel), with its arguments. */
  private mentionFrom(actor: Actor, sc: Scope): { sql: string; args: unknown[] } {
    const where = [
      'x.user_id = ?',
      'm.id > COALESCE(mem.last_read_id, 0)',
      // Visibility, as chat's canSee: a DM by membership, a workspace channel always, a project channel by role.
      `((c.kind = 'dm' AND mem.user_id IS NOT NULL) OR (c.kind = 'channel' AND (c.project_id IS NULL OR c.project_id IN (SELECT value FROM json_each(?)))))`,
    ];
    const args: unknown[] = [actor.id, actor.id, JSON.stringify(sc.projects)];
    if (!sc.dms) where.push("c.kind <> 'dm'");
    if (actor.run) where.push('c.project_id = ?'), args.push(actor.run.projectId);
    if (sc.threadRoot !== null) where.push('(m.id = ? OR m.parent_id = ?)'), args.push(sc.threadRoot, sc.threadRoot);
    return {
      sql: `FROM chat_mentions x JOIN chat_messages m ON m.id = x.message_id JOIN chat_channels c ON c.id = m.channel_id
         LEFT JOIN chat_members mem ON mem.channel_id = m.channel_id AND mem.user_id = ?
         WHERE ${where.join(' AND ')}`,
      args,
    };
  }

  /** Unread chat mentions the reader can see, newest first (at most `cap` rows). */
  private unreadMentions(actor: Actor, sc: Scope, cap: number): MentionRow[] {
    const from = this.mentionFrom(actor, sc);
    const rows = this.db
      .prepare(
        `SELECT m.id, m.parent_id, m.created_at, m.body, c.slug, c.kind AS channel_kind, c.project_id,
           (SELECT username FROM users WHERE id = m.author_id) AS author,
           (SELECT CASE WHEN a.state = 'open' THEN 'open' ELSE 'closed' END FROM asks a WHERE a.to_id = ? AND a.notice_id = m.id LIMIT 1) AS ask_notice,
           (SELECT p.key || '-' || i.number FROM issue_threads t JOIN issues i ON i.id = t.issue_id JOIN projects p ON p.id = i.project_id
              WHERE t.message_id = COALESCE(m.parent_id, m.id)) AS ticket
         ${from.sql} ORDER BY m.id DESC LIMIT ?`,
      )
      .all(actor.id, ...(from.args as any[]), cap) as Row[];
    return rows.map((r) => ({
      id: r.id, channel: r.slug, channel_kind: r.channel_kind, project_id: r.project_id ?? null, parent_id: r.parent_id ?? null, author: r.author,
      body: r.body, created_at: r.created_at, ticket: r.ticket ?? null, ask_notice: r.ask_notice ?? null,
    }));
  }

  /** The answered/declined asks the reader made recently, or hasn't read the answer to, in scope, as SQL, with its arguments. */
  private answeredFrom(actor: Actor, sc: Scope): { sql: string; args: unknown[] } {
    const since = new Date(this.now().getTime() - ANSWERED_WINDOW_MS).toISOString();
    return {
      sql: `FROM asks a JOIN issues i ON i.id = a.issue_id JOIN projects p ON p.id = i.project_id JOIN users tu ON tu.id = a.to_id
         LEFT JOIN issue_threads t ON t.issue_id = a.issue_id
         WHERE a.asked_by = ? AND a.answered_by <> a.asked_by AND a.state IN ('answered', 'declined') AND (a.answered_at >= ? OR a.answer_seen_at IS NULL) AND i.project_id IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR a.issue_id = ?)`,
      args: [actor.id, since, JSON.stringify(sc.projects), sc.issueId, sc.issueId],
    };
  }

  /** The notice that told the asker: the answerer's first message in the ticket's thread that @mentions them, at or after the answer. */
  private static NOTICE_ID = `(SELECT min(m2.id) FROM chat_messages m2 JOIN chat_mentions x2 ON x2.message_id = m2.id AND x2.user_id = a.asked_by
      WHERE m2.parent_id = t.message_id AND m2.author_id = a.answered_by AND m2.created_at >= a.answered_at)`;

  /** Answered or declined asks you made recently, each with the id of the notice that told you (or null). */
  private answeredAsks(actor: Actor, sc: Scope): Row[] {
    const from = this.answeredFrom(actor, sc);
    return this.db
      .prepare(
        `SELECT a.id, a.state, a.issue_id, a.answer_seen_at, a.question, a.answer, a.choice, a.reason, a.answered_at, p.key || '-' || i.number AS ticket, tu.username AS to_name,
           ${CommsService.NOTICE_ID} AS notice_id ${from.sql} ORDER BY a.answered_at DESC, a.id DESC`,
      )
      .all(...(from.args as any[])) as Row[];
  }

  private dmRows(actor: Actor, sc: Scope): Row[] {
    if (!sc.dms) return [];
    return this.db
      .prepare(
        `SELECT c.id, c.slug, count(m.id) AS unread, max(m.id) AS last_id FROM chat_members mem JOIN chat_channels c ON c.id = mem.channel_id AND c.kind = 'dm'
         JOIN chat_messages m ON m.channel_id = c.id AND m.id > mem.last_read_id AND m.author_id <> mem.user_id AND m.kind = 'message'
         WHERE mem.user_id = ? AND mem.left_at IS NULL GROUP BY c.id ORDER BY last_id DESC`,
      )
      .all(actor.id) as Row[];
  }

  private noteWhere(sc: Scope) {
    const where = [
      'x.user_id = ?', 'x.read_at IS NULL', 'i.project_id IN (SELECT value FROM json_each(?))',
      "(n.visibility = 'public' OR i.project_id IN (SELECT value FROM json_each(?)))",
    ];
    if (sc.issueId !== null) where.push(`i.id = ${Number(sc.issueId)}`);
    return where.join(' AND ');
  }

  /** The counts alone: what the inbox notice needs. One statement (after the caller's roles), on indexed columns. */
  counts(actor: Actor): InboxCounts {
    const sc = this.scope(actor);
    const um = this.mentionFrom(actor, sc);
    const ans = this.answeredFrom(actor, sc);
    const dms = sc.dms
      ? `(SELECT count(*) FROM chat_members mem JOIN chat_channels c ON c.id = mem.channel_id AND c.kind = 'dm'
           JOIN chat_messages m ON m.channel_id = c.id AND m.id > mem.last_read_id AND m.author_id <> mem.user_id AND m.kind = 'message'
           WHERE mem.user_id = ? AND mem.left_at IS NULL)`
      : '0';
    const r = this.db
      .prepare(
        `WITH um AS (SELECT m.id, c.kind AS ck, (SELECT a.state FROM asks a WHERE a.to_id = ? AND a.notice_id = m.id LIMIT 1) AS ask_state ${um.sql}),
              ans AS (SELECT ${CommsService.NOTICE_ID} AS notice_id, a.answer_seen_at IS NULL AS unread ${ans.sql})
         SELECT
           (SELECT count(*) FROM um WHERE ck <> 'dm' AND ask_state IS NULL AND id NOT IN (SELECT notice_id FROM ans WHERE notice_id IS NOT NULL)) AS mentions,
           (SELECT count(*) FROM um WHERE ask_state = 'open') AS asks,
           (SELECT count(*) FROM ans WHERE unread) AS answered_asks,
           ${dms} AS dms,
           (SELECT count(*) FROM note_mentions x JOIN notes n ON n.id = x.note_id JOIN issues i ON i.id = n.issue_id WHERE ${this.noteWhere(sc)}) AS note_mentions`,
      )
      .get(
        actor.id, ...(um.args as any[]), ...(ans.args as any[]), ...(sc.dms ? [actor.id] : []),
        actor.id, JSON.stringify(sc.projects), JSON.stringify(sc.devProjects),
      ) as Row;
    return { mentions: r.mentions, dms: r.dms, note_mentions: r.note_mentions, asks: r.asks, answered_asks: r.answered_asks };
  }

  /** The inbox notice for a response, or null when nothing is unread (or the caller can't read). */
  notice(actor: Actor): InboxNotice | null {
    if (!actor.scopes.includes('read')) return null;
    const c = this.counts(actor);
    const parts = Object.entries(c).filter(([, v]) => v > 0);
    if (!parts.length) return null;
    return { ...Object.fromEntries(parts), hint: INBOX_HINT };
  }

  // ---------------------------------------------------------------- the unread list (GET /inbox, dfly inbox)

  /** Everything unread, newest first, at most `limit` of each kind, with a one-paragraph summary. */
  unread(actor: Actor, q: { limit: number }) {
    this.svc.need(actor, 'read');
    const sc = this.scope(actor);
    const lim = q.limit;
    const all = this.unreadMentions(actor, sc, 1000);
    const answered = this.answeredAsks(actor, sc);
    const answeredUnread = answered.filter((a) => !a.answer_seen_at);
    const answeredIds = new Set(answered.map((a) => a.notice_id as number | null));
    const msg = (m: MentionRow) => ({ id: m.id, channel: m.channel, parent_id: m.parent_id, ticket: m.ticket, author: m.author, text: short(m.body), created_at: m.created_at });
    const mentions = all.filter((m) => m.channel_kind !== 'dm' && !m.ask_notice && !answeredIds.has(m.id));
    const asks = all.filter((m) => m.ask_notice === 'open');
    const dmRows = this.dmRows(actor, sc);
    const dms = dmRows.slice(0, lim).map((r) => {
      const last = this.db.prepare('SELECT m.id, m.body, m.created_at, u.username FROM chat_messages m JOIN users u ON u.id = m.author_id WHERE m.id = ?').get(r.last_id) as Row;
      const others = (this.db.prepare('SELECT u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND cm.user_id <> ? ORDER BY u.username').all(r.id, actor.id) as Row[]).map((x) => x.username as string);
      return { channel: r.slug as string, with: others, unread: r.unread as number, last: { id: last.id as number, author: last.username as string, text: short(last.body), created_at: last.created_at as string } };
    });
    const noteRows = this.db
      .prepare(
        `SELECT x.note_id, x.created_at, n.body, u.username AS author, p.key || '-' || i.number AS ticket FROM note_mentions x JOIN notes n ON n.id = x.note_id
         JOIN users u ON u.id = n.author_id JOIN issues i ON i.id = n.issue_id JOIN projects p ON p.id = i.project_id WHERE ${this.noteWhere(sc)} ORDER BY x.note_id DESC`,
      )
      .all(actor.id, JSON.stringify(sc.projects), JSON.stringify(sc.devProjects)) as Row[];
    const askDto = (a: Row) => ({
      id: a.id as number, ticket: a.ticket as string, to: a.to_name as string, state: a.state as string, question: short(a.question),
      answer: short([a.choice, a.state === 'declined' ? a.reason : a.answer].filter(Boolean).join(': ')), answered_at: a.answered_at as string,
      notice: { id: (a.notice_id ?? null) as number | null, channel: a.notice_id ? ((this.db.prepare('SELECT c.slug FROM chat_messages m JOIN chat_channels c ON c.id = m.channel_id WHERE m.id = ?').get(a.notice_id) as Row).slug as string) : null },
    });
    const counts: InboxCounts = {
      mentions: mentions.length, dms: dmRows.reduce((n, r) => n + (r.unread as number), 0), note_mentions: noteRows.length, asks: asks.length, answered_asks: answeredUnread.length,
    };
    const out = {
      counts,
      total: Object.values(counts).reduce((a, b) => a + b, 0),
      mentions: mentions.slice(0, lim).map(msg),
      dms,
      note_mentions: noteRows.slice(0, lim).map((r) => ({ note_id: r.note_id as number, ticket: r.ticket as string, author: r.author as string, text: short(r.body), created_at: r.created_at as string })),
      asks: asks.slice(0, lim).map(msg),
      answered_asks: answeredUnread.slice(0, lim).map(askDto),
      more: {
        mentions: mentions.length > lim, dms: dmRows.length > lim, note_mentions: noteRows.length > lim, asks: asks.length > lim, answered_asks: answeredUnread.length > lim,
      },
    };
    return { ...out, summary: summarize(out) };
  }

  // ---------------------------------------------------------------- check_in

  /** GET /check-in: what an agent needs at the start of a session and between tickets. */
  checkIn(actor: Actor, q: { project?: string; limit: number }) {
    this.svc.need(actor, 'read');
    const lim = q.limit;
    const me = this.svc.me(actor);
    let project: Row | null = null;
    if (q.project) project = this.svc.projectFor(actor, q.project);
    else if (actor.run) project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(actor.run.projectId) as Row;
    const sc = this.scope(actor);
    const projectIds = project ? [project.id as number] : sc.projects;
    const ids = JSON.stringify(projectIds);
    const inbox = this.unread(actor, { limit: lim });
    const section = <T>(items: T[]) => ({ count: items.length, items: items.slice(0, lim), more: items.length > lim });

    // Asks you made that are still open (answered and declined ones come with the inbox while unread).
    const openAsks = (
      this.db
        .prepare(
          `SELECT a.id, a.question, a.asked_at, a.issue_id, tu.username AS to_name, p.key || '-' || i.number AS ticket FROM asks a JOIN issues i ON i.id = a.issue_id
           JOIN projects p ON p.id = i.project_id JOIN users tu ON tu.id = a.to_id
           WHERE a.asked_by = ? AND a.state = 'open' AND i.project_id IN (SELECT value FROM json_each(?)) ORDER BY a.asked_at`,
        )
        .all(actor.id, ids) as Row[]
    )
      .filter((r) => sc.issueId === null || r.issue_id === sc.issueId)
      .map((r) => ({ id: r.id as number, ticket: r.ticket as string, to: r.to_name as string, question: short(r.question), asked_at: r.asked_at as string }));

    // Your tickets: claimed by you (claim active), and assigned to you (handled by you, open, not claimed by you).
    const now = this.ts();
    const open = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
    const ticketRows = this.db
      .prepare(
        `SELECT i.id, p.key || '-' || i.number AS key, i.summary, i.status, i.priority, i.claim_user_id, i.claim_expires_at FROM issues i JOIN projects p ON p.id = i.project_id
         WHERE i.project_id IN (SELECT value FROM json_each(?)) AND i.status IN (${open})
           AND ((i.claim_user_id = ? AND i.claim_expires_at > ?) OR i.handler_id = ?)
         ORDER BY i.claim_expires_at IS NULL, i.claim_expires_at, i.id`,
      )
      .all(ids, actor.id, now, actor.id) as Row[];
    const mine = ticketRows.filter((r) => sc.issueId === null || r.id === sc.issueId);
    const claimed = mine.filter((r) => r.claim_user_id === actor.id && r.claim_expires_at > now)
      .map((r) => ({ key: r.key as string, summary: r.summary as string, status: r.status as string, claim_expires_at: r.claim_expires_at as string }));
    const assigned = mine.filter((r) => !(r.claim_user_id === actor.id && r.claim_expires_at > now))
      .map((r) => ({ key: r.key as string, summary: r.summary as string, status: r.status as string, priority: r.priority as string }));

    // Reviews you could do: in review, in projects where you are a developer, work you didn't do, not claimed by someone else.
    const reviewable = actor.run ? [] : projectIds.filter((id) => sc.devProjects.includes(id));
    const reviews = reviewable.length
      ? (
          this.db
            .prepare(
              `SELECT p.key || '-' || i.number AS key, i.summary, rv.requested_at, u.username AS requested_by FROM issues i JOIN projects p ON p.id = i.project_id
               JOIN reviews rv ON rv.issue_id = i.id AND rv.decided_at IS NULL JOIN users u ON u.id = rv.requested_by
               WHERE i.status = 'review' AND i.project_id IN (SELECT value FROM json_each(?)) AND rv.requested_by <> ? AND COALESCE(rv.author_handler_id, 0) <> ?
                 AND (i.claim_user_id IS NULL OR i.claim_user_id = ? OR i.claim_expires_at <= ?) ORDER BY rv.requested_at`,
            )
            .all(JSON.stringify(reviewable), actor.id, actor.id, actor.id, now) as Row[]
        ).map((r) => ({ key: r.key as string, summary: r.summary as string, requested_by: r.requested_by as string, requested_at: r.requested_at as string }))
      : [];

    // People: the Waiting on you total.
    const waiting = actor.kind === 'human' && !actor.run ? (() => {
      const w = this.svc.waitingOnMe(actor, { project: project?.key, limit: 200 } as any);
      return { total: w.total, counts: w.counts };
    })() : null;

    // Skills (with a project): the ones that apply to you that changed since you last synced or loaded them, and your briefs.
    let skills: { changed: ReturnType<typeof section<{ name: string; revision: number; your_revision: number | null }>>; briefs: string[] } | null = null;
    if (project) {
      const list = this.svc.skills.summaryFor(actor, project.key);
      const revs = new Map(
        (this.db.prepare('SELECT id, revision FROM skills WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(list.map((s) => s.id))) as Row[]).map((r) => [r.id as number, r.revision as number]),
      );
      const seen = new Map(
        (this.db
          .prepare('SELECT skill_id, max(revision) AS rev FROM skill_usage WHERE user_id = ? AND skill_id IN (SELECT value FROM json_each(?)) GROUP BY skill_id')
          .all(actor.id, JSON.stringify(list.map((s) => s.id))) as Row[]).map((r) => [r.skill_id as number, r.rev as number]),
      );
      const changed = list
        .filter((s) => (seen.get(s.id) ?? 0) < (revs.get(s.id) ?? 0))
        .map((s) => ({ name: s.name, revision: revs.get(s.id) ?? 0, your_revision: seen.get(s.id) ?? null }));
      skills = { changed: section(changed), briefs: list.filter((s) => s.always_load).map((s) => s.name) };
    }

    // What this agent keeps for itself on the project (or on each of its projects): its memories, newest first.
    const memories = actor.kind === 'agent' ? this.svc.brain.memoriesOf(actor, projectIds) : null;

    // Entries you keep that someone marked wrong: fix, check or archive them.
    const wrong = actor.run ? [] : this.svc.brain.wrongForOwner(actor, projectIds);

    const p = project ? me.projects.find((x) => x.key === project!.key) : null;
    const out = {
      you: { username: me.username, display_name: me.display_name, kind: me.kind, ...(actor.run ? { run: { id: actor.run.id, job: actor.run.job } } : {}) },
      project: project ? { key: project.key as string, role: p?.role ?? roleName(this.svc.roleLevel(actor, project.id)), functions: p?.functions ?? [], knowledge_edits: this.svc.knowledge.mode(project.id) } : null,
      ...(project ? {} : { projects: me.projects }),
      ...(memories ? { memories } : {}),
      ...(wrong.length ? { entries_marked_wrong: section(wrong) } : {}),
      inbox: {
        total: inbox.total,
        mentions: { count: inbox.counts.mentions, items: inbox.mentions, more: inbox.more.mentions },
        dms: { count: inbox.counts.dms, items: inbox.dms, more: inbox.more.dms },
        note_mentions: { count: inbox.counts.note_mentions, items: inbox.note_mentions, more: inbox.more.note_mentions },
        asks: { count: inbox.counts.asks, items: inbox.asks, more: inbox.more.asks },
      },
      asks_you_made: {
        answered: { count: inbox.counts.answered_asks, items: inbox.answered_asks, more: inbox.more.answered_asks },
        open: section(openAsks),
      },
      tickets: { claimed: section(claimed), assigned: section(assigned) },
      reviews: section(reviews),
      waiting,
      skills,
    };
    return { ...out, next: nextSteps(out, actor) };
  }

  // ---------------------------------------------------------------- the Factory's Communication tile

  /**
   * Communication in a project over a period: chat messages per day (ticket threads, channels, direct messages between
   * members), asks opened and answered, open asks by age and the oldest, the median time to answer, claims released
   * without a handoff note, and members with unread mentions older than a day.
   */
  factory(projectId: number, since: string, days: string[], dayOf: (iso: string) => string) {
    const db = this.db;
    const now = this.now();
    const channelIds = (db.prepare("SELECT id FROM chat_channels WHERE project_id = ? AND kind = 'channel'").all(projectId) as Row[]).map((r) => r.id as number);
    const members = (db.prepare('SELECT user_id FROM memberships WHERE project_id = ?').all(projectId) as Row[]).map((r) => r.user_id as number);
    const msgs = db
      .prepare(
        `SELECT m.created_at, CASE WHEN c.kind = 'dm' THEN 'dm' WHEN EXISTS (SELECT 1 FROM issue_threads t WHERE t.message_id = COALESCE(m.parent_id, m.id)) THEN 'thread' ELSE 'channel' END AS where_
         FROM chat_messages m JOIN chat_channels c ON c.id = m.channel_id
         WHERE m.kind = 'message' AND m.created_at >= ? AND (c.id IN (SELECT value FROM json_each(?))
           OR (c.kind = 'dm' AND NOT EXISTS (SELECT 1 FROM chat_members cm WHERE cm.channel_id = c.id AND cm.user_id NOT IN (SELECT value FROM json_each(?)))))`,
      )
      .all(since, JSON.stringify(channelIds), JSON.stringify(members)) as Row[];
    const perDay = new Map(days.map((d) => [d, { date: d, threads: 0, channels: 0, dms: 0 }]));
    const totals = { threads: 0, channels: 0, dms: 0 };
    for (const m of msgs) {
      const k = m.where_ === 'thread' ? 'threads' : m.where_ === 'dm' ? 'dms' : 'channels';
      totals[k]++;
      const d = perDay.get(dayOf(m.created_at));
      if (d) d[k]++;
    }
    const asks = db
      .prepare(`SELECT a.id, a.state, a.asked_at, a.answered_at, a.issue_id, i.number, i.summary, tu.username AS to_name FROM asks a JOIN issues i ON i.id = a.issue_id JOIN users tu ON tu.id = a.to_id WHERE i.project_id = ?`)
      .all(projectId) as Row[];
    const opened = asks.filter((a) => a.asked_at >= since).length;
    const answeredRows = asks.filter((a) => a.state === 'answered' && a.answered_at && a.answered_at >= since);
    const waits = answeredRows.map((a) => new Date(a.answered_at).getTime() - new Date(a.asked_at).getTime()).sort((x, y) => x - y);
    const median = waits.length ? (waits.length % 2 ? waits[(waits.length - 1) / 2]! : (waits[waits.length / 2 - 1]! + waits[waits.length / 2]!) / 2) : null;
    const key = (db.prepare('SELECT key FROM projects WHERE id = ?').get(projectId) as Row).key as string;
    const openAsks = asks.filter((a) => a.state === 'open').sort((x, y) => (x.asked_at < y.asked_at ? -1 : 1));
    const age = (a: Row) => now.getTime() - new Date(a.asked_at).getTime();
    const H = 3600_000;
    const buckets = [
      { label: 'under a day', count: openAsks.filter((a) => age(a) < 24 * H).length },
      { label: '1 to 3 days', count: openAsks.filter((a) => age(a) >= 24 * H && age(a) < 72 * H).length },
      { label: '3 to 7 days', count: openAsks.filter((a) => age(a) >= 72 * H && age(a) < 168 * H).length },
      { label: 'over a week', count: openAsks.filter((a) => age(a) >= 168 * H).length },
    ];
    const oldest = openAsks[0] ? { id: openAsks[0].id as number, key: `${key}-${openAsks[0].number}`, summary: openAsks[0].summary as string, to: openAsks[0].to_name as string, asked_at: openAsks[0].asked_at as string } : null;
    const noHandoff = (
      db
        .prepare(
          `SELECT e.created_at, i.number, i.summary, u.username FROM events e JOIN issues i ON i.id = e.issue_id JOIN users u ON u.id = e.actor_id
           WHERE e.project_id = ? AND e.type = 'claim_released' AND e.created_at >= ? AND json_extract(e.data, '$.handoff') = 0 ORDER BY e.id DESC`,
        )
        .all(projectId, since) as Row[]
    ).map((r) => ({ key: `${key}-${r.number}`, summary: r.summary as string, by: r.username as string, at: r.created_at as string }));
    // Who is not reading: members with @mentions in this project's channels (or its tickets' notes) unread for over a day.
    const dayAgo = new Date(now.getTime() - 24 * H).toISOString();
    const stale = new Map<string, { username: string; kind: string; chat: number; notes: number; oldest: string }>();
    const add = (r: Row, k: 'chat' | 'notes') => {
      const cur = stale.get(r.username) ?? { username: r.username as string, kind: r.kind as string, chat: 0, notes: 0, oldest: r.oldest as string };
      cur[k] += r.n as number;
      if (r.oldest < cur.oldest) cur.oldest = r.oldest;
      stale.set(r.username, cur);
    };
    for (const r of db
      .prepare(
        `SELECT u.username, u.kind, count(*) AS n, min(m.created_at) AS oldest FROM chat_mentions x JOIN chat_messages m ON m.id = x.message_id JOIN users u ON u.id = x.user_id
         LEFT JOIN chat_members mem ON mem.channel_id = m.channel_id AND mem.user_id = x.user_id
         WHERE m.channel_id IN (SELECT value FROM json_each(?)) AND m.id > COALESCE(mem.last_read_id, 0) AND m.created_at < ? AND u.disabled = 0
           AND x.user_id IN (SELECT value FROM json_each(?)) GROUP BY u.id`,
      )
      .all(JSON.stringify(channelIds), dayAgo, JSON.stringify(members)) as Row[])
      add(r, 'chat');
    for (const r of db
      .prepare(
        `SELECT u.username, u.kind, count(*) AS n, min(x.created_at) AS oldest FROM note_mentions x JOIN notes n ON n.id = x.note_id JOIN issues i ON i.id = n.issue_id JOIN users u ON u.id = x.user_id
         WHERE i.project_id = ? AND x.read_at IS NULL AND x.created_at < ? AND u.disabled = 0 GROUP BY u.id`,
      )
      .all(projectId, dayAgo) as Row[])
      add(r, 'notes');
    const unreadMembers = [...stale.values()].map((s) => ({ ...s, total: s.chat + s.notes })).sort((a, b) => b.total - a.total || a.username.localeCompare(b.username));
    const anything = msgs.length + asks.length + noHandoff.length + unreadMembers.length > 0 || channelIds.length > 0;
    return {
      ...(anything
        ? { status: 'live' as const }
        : { status: 'offline' as const, reason: 'Nothing to measure yet: this project has no chat channel, messages or asks.' }),
      messages: { ...totals, total: msgs.length, per_day: [...perDay.values()] },
      asks: { opened, answered: answeredRows.length, open: openAsks.length, open_by_age: buckets, oldest, median_answer_ms: median },
      no_handoff: { count: noHandoff.length, items: noHandoff.slice(0, 10) },
      unread_over_a_day: unreadMembers,
    };
  }
}

/** One paragraph for a hook or a person: what is unread, in plain words. Empty when nothing is. */
export function summarize(u: { counts: InboxCounts; mentions: { author: string; channel: string; ticket: string | null }[]; dms: { with: string[]; unread: number }[]; note_mentions: { ticket: string; author: string }[]; answered_asks: { ticket: string; to: string; state: string }[]; asks: { ticket: string | null }[] }): string {
  const c = u.counts;
  const bits: string[] = [];
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  if (c.mentions) bits.push(`${n(c.mentions, 'chat mention')} (${[...new Set(u.mentions.map((m) => `${m.author} in ${m.ticket ?? '#' + m.channel}`))].slice(0, 3).join(', ')})`);
  if (c.dms) bits.push(`${n(c.dms, 'direct message')} (from ${[...new Set(u.dms.flatMap((d) => d.with))].slice(0, 3).join(', ')})`);
  if (c.note_mentions) bits.push(`${n(c.note_mentions, 'mention')} in ticket notes (${[...new Set(u.note_mentions.map((m) => `${m.author} on ${m.ticket}`))].slice(0, 3).join(', ')})`);
  if (c.answered_asks) bits.push(`${n(c.answered_asks, 'ask')} you made ${c.answered_asks === 1 ? 'was' : 'were'} answered (${u.answered_asks.slice(0, 3).map((a) => `${a.ticket} by ${a.to}${a.state === 'declined' ? ', declined' : ''}`).join(', ')})`);
  if (c.asks) bits.push(`${n(c.asks, 'question')} for you (${u.asks.slice(0, 3).map((a) => a.ticket).filter(Boolean).join(', ')})`);
  if (!bits.length) return '';
  return `Unread in Dragonfly: ${bits.join('; ')}. Read them (check_in, chat_inbox or dfly inbox), answer each where it was asked (the ticket's thread, the channel, or the direct message), then mark them read (chat_mark_read, mark_mentions_read or dfly inbox --mark-read).`;
}

/** A short list of suggested actions, in plain words. */
function nextSteps(c: any, actor: Actor): string[] {
  const out: string[] = [];
  const key = c.project?.key as string | undefined;
  if (c.inbox.total - c.inbox.asks.count > 0)
    out.push(`Read your ${c.inbox.total - c.inbox.asks.count} unread message(s) above and answer each where it was asked: the ticket's thread, the channel, or the direct message. Then mark them read (chat_mark_read, mark_mentions_read).`);
  if (c.asks_you_made.answered.count)
    out.push(`${c.asks_you_made.answered.count} of your asks came back (${c.asks_you_made.answered.items.map((a: any) => a.ticket).join(', ')}): read the answer and carry on with that ticket.`);
  for (const t of c.tickets.claimed.items.slice(0, 3))
    out.push(`You hold ${t.key} until ${t.claim_expires_at}: finish it, renew the claim (claim_issue), or release_claim with a handoff note.`);
  if (c.skills?.changed.count) out.push(`${c.skills.changed.count} skill(s) changed since you last loaded them (${c.skills.changed.items.map((s: any) => s.name).join(', ')}): run dfly sync, or get_skill each.`);
  if (c.skills?.briefs.length) out.push(`Read your briefs: ${c.skills.briefs.join(', ')} (in AGENTS.md after dfly sync, or get_skill).`);
  if (c.entries_marked_wrong) out.push(`${c.entries_marked_wrong.count} Brain entr${c.entries_marked_wrong.count === 1 ? 'y' : 'ies'} you keep ${c.entries_marked_wrong.count === 1 ? 'was' : 'were'} marked wrong (${c.entries_marked_wrong.items.map((e: any) => `entry ${e.id} by ${e.author}`).join(', ')}): read what was said (brain_get, wrong_marks), then fix it, or check it with a reason (brain_save).`);
  if (c.memories?.more) out.push(`${c.memories.count - c.memories.items.length} of your memories are not shown: brain_list with type memory and owner me. Merge or archive those you no longer need.`);
  if (c.waiting?.total) out.push(`${c.waiting.total} thing(s) wait on you in Waiting on you (waiting_on_me).`);
  if (!actor.run && !c.tickets.claimed.count) {
    if (c.reviews.count) out.push(`${c.reviews.count} review(s) wait for someone who didn't do the work: next_issue with job "review"${key ? ` and project ${key}` : ''}.`);
    if (actor.kind === 'agent') out.push(`Take the next ticket: next_issue${key ? ` with project ${key}` : ''}.`);
  }
  if (!out.length) out.push('Nothing waiting. Carry on with your ticket.');
  return out;
}
