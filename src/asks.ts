// Asks (0.18.0): one question from someone (usually an agent) to one person, on a ticket. Asking moves the ticket to
// feedback (remembering where it was), releases the asker's claim and tells the person in the ticket's chat thread.
// The person answers (a note on the ticket, and the ticket goes back), snoozes it ("not now"), or sends it back
// ("not mine"); the asker or a manager can withdraw it. At most one open ask per ticket. Nothing is deleted.
//
// Also here: @username mentions in ticket notes (note_mentions), which show in Waiting on you and chat_inbox until read.
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { DONE_STATUSES, ROLES, WORKFLOW, type AskKind, type AskState, type Status } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import type * as S from './schemas.js';
import type { Actor, Service, Warning } from './service.js';
import { oneLine } from './text.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

export interface AskDto {
  id: number;
  issue: string;
  project: string;
  summary: string;
  to: string;
  kind: AskKind;
  question: string;
  options: string[];
  recommended: string | null;
  asked_by: string;
  asked_at: string;
  state: AskState;
  /** The status the ticket goes back to when the ask is closed. */
  prev_status: Status;
  answer: string;
  choice: string | null;
  answered_by: string | null;
  answered_at: string | null;
  /** The note the answer (or the "not mine" reason) was saved as. */
  note_id: number | null;
  /** The Brain entry a decision's answer was saved as (DF-57). */
  entry_id: number | null;
  withdrawn_by: string | null;
  withdrawn_at: string | null;
  /** Why it was withdrawn or declined. */
  reason: string;
  snoozed_until: string | null;
  /** Made by the 0.18.0 migration from a feedback ticket's owner-/needs-hands tags. */
  migrated: boolean;
  /** What you may do with it. */
  can_answer: boolean;
  can_withdraw: boolean;
  can_snooze: boolean;
}

const SELECT = `SELECT a.*, i.number, i.summary, i.project_id, p.key AS project_key, tu.username AS to_name, bu.username AS by_name,
    au.username AS answered_name, wu.username AS withdrawn_name
  FROM asks a JOIN issues i ON i.id = a.issue_id JOIN projects p ON p.id = i.project_id
  JOIN users tu ON tu.id = a.to_id JOIN users bu ON bu.id = a.asked_by
  LEFT JOIN users au ON au.id = a.answered_by LEFT JOIN users wu ON wu.id = a.withdrawn_by`;

const KIND_WORDS: Record<AskKind, string> = { decision: 'a decision', hands: 'a hands-on test', account: 'an account or purchase', info: 'some information' };

/** Text with fenced code blocks and inline code spans blanked out, so @names inside code mention nobody. */
export function withoutCode(body: string): string {
  return body
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/~~~[\s\S]*?(~~~|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

const MENTION = /(?<![\w@.`])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g;

/** One line, at most n characters, for chat messages. Quoted text mentions nobody: the notice mentions who it is for. */
const said = (s: string, n = 400) => oneLine(oneLine(s).replace(/(^|[^\w@.])@(?=[a-zA-Z0-9])/g, '$1'), n);

export class AskService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  /** A user's role on a project (administrators: every project), for checking who can be asked or mentioned. */
  private levelOf(u: Row, projectId: number): number {
    return this.svc.roles({ ...this.svc.actorForUser(u), isAdmin: !!u.is_admin }).get(projectId) ?? 0;
  }

  // ---------------------------------------------------------------- reading

  private row(id: number): Row | undefined {
    return this.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as Row | undefined;
  }

  /** An ask the actor can see (its ticket's project), or 404. */
  private visible(actor: Actor, id: number): Row {
    const r = Number.isInteger(id) ? this.row(id) : undefined;
    if (!r || !this.svc.roles(actor).has(r.project_id)) throw notFound('Ask', String(id), 'List asks with GET /api/v1/asks, or read the ticket (get_issue: ask, asks).');
    return r;
  }

  /** A person (never an agent) who is the one asked, or who manages the ticket's project. */
  private canAnswer(actor: Actor, r: Row) {
    return actor.kind === 'human' && actor.scopes.includes('write') && (r.to_id === actor.id || this.svc.canSignOff(actor, r.project_id));
  }

  private canWithdraw(actor: Actor, r: Row) {
    return actor.scopes.includes('write') && (r.asked_by === actor.id || this.svc.roleLevel(actor, r.project_id) >= ROLES.manager);
  }

  dto(actor: Actor, r: Row): AskDto {
    const open = r.state === 'open';
    return {
      id: r.id,
      issue: `${r.project_key}-${r.number}`,
      project: r.project_key,
      summary: r.summary,
      to: r.to_name,
      kind: r.kind,
      question: r.question,
      options: JSON.parse(r.options ?? '[]'),
      recommended: r.recommended ?? null,
      asked_by: r.by_name,
      asked_at: r.asked_at,
      state: r.state,
      prev_status: r.prev_status,
      answer: r.answer ?? '',
      choice: r.choice ?? null,
      answered_by: r.answered_name ?? null,
      answered_at: r.answered_at ?? null,
      note_id: r.note_id ?? null,
      entry_id: r.entry_id ?? null,
      withdrawn_by: r.withdrawn_name ?? null,
      withdrawn_at: r.withdrawn_at ?? null,
      reason: r.reason ?? '',
      snoozed_until: r.snoozed_until ?? null,
      migrated: !!r.migrated,
      can_answer: open && this.canAnswer(actor, r),
      can_withdraw: open && this.canWithdraw(actor, r),
      can_snooze: open && actor.kind === 'human' && r.to_id === actor.id,
    };
  }

  /** A ticket's open ask (null when none) and its closed asks, oldest first, for get_issue. */
  forIssue(actor: Actor, issueId: number): { ask: AskDto | null; asks: AskDto[] } {
    const rows = this.db.prepare(`${SELECT} WHERE a.issue_id = ? ORDER BY a.id`).all(issueId) as Row[];
    const open = rows.find((r) => r.state === 'open');
    return { ask: open ? this.dto(actor, open) : null, asks: rows.filter((r) => r.state !== 'open').map((r) => this.dto(actor, r)) };
  }

  /** Open tickets that this ticket blocks (they are blocked_by it), that the actor can see. */
  unblocks(actor: Actor, issueIds: number[]): Map<number, string[]> {
    const out = new Map<number, string[]>();
    if (!issueIds.length) return out;
    const roles = this.svc.roles(actor);
    const rows = this.db
      .prepare(
        `SELECT rl.source_id, p.key, t.number, t.project_id FROM relationships rl JOIN issues t ON t.id = rl.target_id JOIN projects p ON p.id = t.project_id
         WHERE rl.type = 'blocks' AND rl.source_id IN (SELECT value FROM json_each(?)) AND t.status NOT IN (${DONE_STATUSES.map(() => '?').join(',')})
         ORDER BY t.id`,
      )
      .all(JSON.stringify(issueIds), ...DONE_STATUSES) as Row[];
    for (const r of rows) {
      if (!roles.has(r.project_id)) continue;
      (out.get(r.source_id) ?? out.set(r.source_id, []).get(r.source_id)!).push(`${r.key}-${r.number}`);
    }
    return out;
  }

  /**
   * The asker has now been shown the answers to these asks (reading the ticket, listing their asks, or marking the chat
   * notice read), so check_in stops repeating them. where picks among the actor's own asks.
   */
  answersSeen(actor: Actor, where: string, ...args: (number | string)[]) {
    this.db.prepare(`UPDATE asks SET answer_seen_at = ? WHERE asked_by = ? AND answer_seen_at IS NULL AND state IN ('answered', 'declined') AND ${where}`).run(this.ts(), actor.id, ...args);
  }

  /** The asker marked a channel read up to a message: the answers whose notices are up to there are read. Posting there isn't. */
  answerNoticesRead(actor: Actor, channelId: number, upTo: number) {
    this.answersSeen(
      actor,
      `EXISTS (SELECT 1 FROM issue_threads t JOIN chat_messages m ON m.parent_id = t.message_id JOIN chat_mentions x ON x.message_id = m.id AND x.user_id = asks.asked_by
         WHERE t.issue_id = asks.issue_id AND m.channel_id = ? AND m.author_id = asks.answered_by AND m.created_at >= asks.answered_at AND m.id <= ?)`,
      channelId, upTo,
    );
  }

  /** GET /issues/:ref/asks: every ask on a ticket, oldest first. */
  listForIssue(actor: Actor, ref: string) {
    this.svc.need(actor, 'read');
    const { row } = this.svc.issueFor(actor, ref);
    const rows = this.db.prepare(`${SELECT} WHERE a.issue_id = ? ORDER BY a.id`).all(row.id) as Row[];
    this.answersSeen(actor, 'issue_id = ?', row.id);
    return { issue: `${row.project_key}-${row.number}`, asks: rows.map((r) => this.dto(actor, r)) };
  }

  /** GET /asks: asks to or by someone (default: to you), in projects you can see. */
  list(actor: Actor, q: In<typeof S.AsksQuery>) {
    this.svc.need(actor, 'read');
    const who = (v: string) => (v === 'me' ? actor.id : (this.svc.userByName(v).id as number));
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.to === undefined && q.asked_by === undefined) (where.push('a.to_id = ?'), args.push(actor.id));
    if (q.to !== undefined) (where.push('a.to_id = ?'), args.push(who(q.to)));
    if (q.asked_by !== undefined) (where.push('a.asked_by = ?'), args.push(who(q.asked_by)));
    if (q.state === 'closed') where.push("a.state <> 'open'");
    else if (q.state !== 'all') (where.push('a.state = ?'), args.push(q.state));
    const roles = this.svc.roles(actor);
    let ids = [...roles.keys()];
    if (q.project) ids = [this.svc.projectFor(actor, q.project).id as number];
    where.push(`i.project_id IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(ids));
    const rows = this.db
      .prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY COALESCE(a.answered_at, a.withdrawn_at, a.asked_at) DESC, a.id DESC LIMIT ?`)
      .all(...(args as any[]), q.limit) as Row[];
    this.answersSeen(actor, 'id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))', JSON.stringify(rows.map((r) => r.id)));
    return { asks: rows.map((r) => this.dto(actor, r)) };
  }

  /**
   * Open asks to the actor for Waiting on you: not snoozed past now, in these projects; with what each unblocks and its
   * ticket's tags. Most unblocking first, then oldest.
   */
  waiting(actor: Actor, projectIds: number[], limit: number) {
    const rows = this.db
      .prepare(
        `${SELECT} WHERE a.state = 'open' AND a.to_id = ? AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?)
           AND i.project_id IN (SELECT value FROM json_each(?)) ORDER BY a.asked_at, a.id`,
      )
      .all(actor.id, this.ts(), JSON.stringify(projectIds)) as Row[];
    const unblocks = this.unblocks(actor, rows.map((r) => r.issue_id as number));
    const tags = new Map<number, string[]>();
    for (const t of this.db
      .prepare('SELECT it.issue_id, tg.name FROM issue_tags it JOIN tags tg ON tg.id = it.tag_id WHERE it.issue_id IN (SELECT value FROM json_each(?)) ORDER BY tg.name')
      .all(JSON.stringify(rows.map((r) => r.issue_id))) as Row[])
      (tags.get(t.issue_id) ?? tags.set(t.issue_id, []).get(t.issue_id)!).push(t.name);
    const status = new Map(
      (this.db.prepare('SELECT id, status FROM issues WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(rows.map((r) => r.issue_id))) as Row[]).map((r) => [r.id, r.status]),
    );
    return rows
      .map((r) => {
        const keys = unblocks.get(r.issue_id) ?? [];
        return {
          ask_id: r.id as number,
          key: `${r.project_key}-${r.number}`,
          project: r.project_key as string,
          summary: r.summary as string,
          status: status.get(r.issue_id) as Status,
          kind: r.kind as AskKind,
          question: r.question as string,
          options: JSON.parse(r.options ?? '[]') as string[],
          recommended: (r.recommended ?? null) as string | null,
          asked_by: r.by_name as string,
          asked_at: r.asked_at as string,
          unblocks: { count: keys.length, keys },
          tags: tags.get(r.issue_id) ?? [],
        };
      })
      .sort((a, b) => b.unblocks.count - a.unblocks.count || (a.asked_at < b.asked_at ? -1 : a.asked_at > b.asked_at ? 1 : a.ask_id - b.ask_id))
      .slice(0, limit);
  }

  // ---------------------------------------------------------------- writing

  /** Tell people in the ticket's chat thread (started if needed), as the actor. Best effort, like sign-off notices. */
  private notice(actor: Actor, key: string, body: string): number | null {
    try {
      const t = this.svc.chat.issueThread(actor, key, true, 1);
      if (!t.thread) return null;
      // Posting marks the channel read for the poster; a notice sent from an ask shouldn't clear their other unread
      // messages there, so their read marker goes back to where it was (their own message never counts as unread).
      const chId = (this.db.prepare('SELECT id FROM chat_channels WHERE slug = ?').get(t.thread.channel.slug) as Row).id;
      const before = this.db.prepare('SELECT last_read_id FROM chat_members WHERE channel_id = ? AND user_id = ?').get(chId, actor.id) as Row | undefined;
      const msg = this.svc.chat.postMessage(actor, t.thread.channel.slug, { body, parent_id: t.thread.root.id } as any);
      if (before) this.db.prepare('UPDATE chat_members SET last_read_id = ? WHERE channel_id = ? AND user_id = ?').run(before.last_read_id, chId, actor.id);
      return msg.id as number;
    } catch {
      // no channel, archived, or the actor can't post there: the ask still stands, and shows in Waiting on you
      return null;
    }
  }

  /** Who an ask goes to when `to` is omitted: the project's one person who manages it, if there is exactly one. */
  private defaultTo(project: Row): Row {
    const people = this.svc.humanManagers(project.id);
    if (people.length === 1) return people[0]!;
    throw invalid(
      'to',
      `Say who to ask: ${project.key} has ${people.length ? `${people.length} people who manage it (${people.map((u) => u.username).join(', ')})` : 'nobody who manages it'}`,
      'Pass to with the username of a person (a human member of the project). get_project lists the members.',
    );
  }

  /** POST /issues/:ref/asks: ask one person one question about a ticket. */
  create(actor: Actor, ref: string, input: In<typeof S.AskPerson>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.svc.issueFor(actor, ref);
      const key = `${row.project_key}-${row.number}`;
      if (this.svc.roleLevel(actor, project.id) < ROLES.updater)
        throw forbidden(`You need the updater role on ${project.key} to ask about its tickets`, 'Ask a project manager to raise your role, or comment with add_note.');
      if (project.archived) throw conflict('PROJECT_ARCHIVED', `Project ${project.key} is archived`, 'Nothing there needs an answer any more.');
      const open = this.db.prepare(`${SELECT} WHERE a.issue_id = ? AND a.state = 'open'`).get(row.id) as Row | undefined;
      if (open)
        throw conflict(
          'ASK_OPEN',
          `${key} already has an open question for ${open.to_name} (ask ${open.id}, asked by ${open.by_name} ${open.asked_at})`,
          open.asked_by === actor.id
            ? `One open ask per ticket. Wait for the answer (list_asks with asked_by "me"), or withdraw_ask ${open.id} and ask again with everything in one question.`
            : `One open ask per ticket. Add what you need to the ticket with add_note, or work on something else until ${open.to_name} answers.`,
          { ask_id: open.id, to: open.to_name },
        );
      if (DONE_STATUSES.includes(row.status)) throw conflict('ISSUE_NOT_OPEN', `${key} is ${row.status}`, 'Reopen it first (transition_issue) if it needs a decision.');
      if (row.status !== 'feedback' && !WORKFLOW[row.status as Status].includes('feedback'))
        throw conflict('INVALID_TRANSITION', `Can't ask while ${key} is ${row.status}: it can't move to feedback from there`, row.status === 'review'
          ? 'Ask after the review is decided, or withdraw the review request (transition_issue status=assigned) first.'
          : `Allowed from ${row.status}: ${WORKFLOW[row.status as Status].join(', ')}.`);
      const to = input.to === undefined ? this.defaultTo(project) : this.person(input.to, project, key);
      if (to.id === actor.id) throw invalid('to', "You can't ask yourself", 'Ask someone else, or just decide and note it with add_note.');

      const now = this.ts();
      // A ticket already in feedback (an older question, by tag) goes back to where it was before that, else confirmed.
      const prev = row.status === 'feedback' ? this.statusBeforeFeedback(row.id) : (row.status as Status);
      const id = Number(
        this.db
          .prepare('INSERT INTO asks (issue_id, to_id, kind, question, options, recommended, asked_by, asked_at, prev_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(row.id, to.id, input.kind, input.question, JSON.stringify(input.options ?? []), input.recommended ?? null, actor.id, now, prev).lastInsertRowid,
      );
      this.svc.runEvent(actor, project.id, row.id, 'ask_created', { ask_id: id, to: to.username, kind: input.kind });
      if (row.claim_user_id === actor.id) this.svc.dropClaim(actor, row);
      if (row.status !== 'feedback') this.svc.statusAs(actor, row, 'feedback');
      else this.svc.noteActivity(row.id);
      const opts = input.options?.length
        ? ` Options: ${input.options.map((o) => (o === input.recommended ? `${o} (recommended)` : o)).join(' · ')}.`
        : '';
      const noticeId = this.notice(actor, key, `@${to.username} ${actor.username} needs ${KIND_WORDS[input.kind]} from you on ${key}: ${said(input.question)}${opts} Answer it in Waiting on you or on the ticket page.`);
      if (noticeId) this.db.prepare('UPDATE asks SET notice_id = ? WHERE id = ?').run(noticeId, id);
      return { ask: this.dto(actor, this.row(id)!), status: 'feedback' as Status };
    });
  }

  /** Tell someone in a ticket's thread what was done to something of theirs; reason is somebody's text, so it mentions nobody. */
  tell(actor: Actor, key: string, to: string, what: string, reason: string) {
    this.notice(actor, key, `@${to} ${actor.username} ${what}${reason.trim() ? `: ${said(reason)}` : '.'}`);
  }

  private person(name: string, project: Row, key: string): Row {
    const u = this.db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0').get(name) as Row | undefined;
    if (!u) throw invalid('to', `No user '${name}'`, 'Pass the username of a person in the project; get_project lists its members.');
    if (u.kind !== 'human') throw invalid('to', `${u.username} is an agent: asks go to people`, 'To hand work to an agent, assign the ticket or leave a handoff note; ask a person here.');
    if (!this.levelOf(u, project.id))
      throw invalid('to', `${u.username} can't see ${key}`, `Ask a member of ${project.key}, or ask a project manager to add ${u.username}.`);
    return u;
  }

  /** The status a ticket had before its latest move into feedback, when that is somewhere feedback can go back to. */
  private statusBeforeFeedback(issueId: number): Status {
    const e = this.db
      .prepare("SELECT old_value FROM events WHERE issue_id = ? AND type = 'status_changed' AND new_value = 'feedback' ORDER BY id DESC LIMIT 1")
      .get(issueId) as Row | undefined;
    const v = e?.old_value as Status | undefined;
    return v && ['new', 'acknowledged', 'confirmed', 'assigned'].includes(v) ? v : 'confirmed';
  }

  private openAsk(actor: Actor, id: number): Row {
    const r = this.visible(actor, id);
    if (r.state !== 'open') {
      const by = r.state === 'withdrawn' ? r.withdrawn_name : r.answered_name;
      throw conflict('ASK_CLOSED', `Ask ${id} on ${r.project_key}-${r.number} is already ${r.state}${by ? ` (by ${by})` : ''}`, 'Nothing to do; read the ticket for the latest.', {
        state: r.state,
      });
    }
    return r;
  }

  /**
   * Put the ticket back where it was before the ask, if it is still in feedback and that move is allowed. Returns
   * whether it moved, and a warning when it didn't.
   */
  private restore(actor: Actor, r: Row): { restored: boolean; warnings: Warning[] } {
    const { row } = this.svc.issueFor(actor, String(r.issue_id));
    const key = `${row.project_key}-${row.number}`;
    if (row.status !== 'feedback')
      return {
        restored: false,
        warnings: [{ code: 'STATUS_NOT_RESTORED', message: `${key} is ${row.status} now, not feedback, so it was left there`, hint: 'Someone moved it while the question was open; check it is where it should be.' }],
      };
    const to = r.prev_status as Status;
    if (to === 'feedback') return { restored: false, warnings: [] };
    if (!WORKFLOW.feedback.includes(to))
      return {
        restored: false,
        warnings: [{ code: 'STATUS_NOT_RESTORED', message: `${key} can't go back to ${to} from feedback, so it was left in feedback`, hint: `Move it on with transition_issue (allowed: ${WORKFLOW.feedback.join(', ')}).` }],
      };
    this.svc.statusAs(actor, row, to);
    return { restored: true, warnings: [] };
  }

  private result(actor: Actor, id: number, restored: { restored: boolean; warnings: Warning[] }) {
    const a = this.row(id)!;
    const st = this.db.prepare('SELECT status, revision FROM issues WHERE id = ?').get(a.issue_id) as Row;
    return {
      ask: this.dto(actor, a),
      issue: { key: `${a.project_key}-${a.number}`, status: st.status as Status, revision: st.revision as number },
      restored: restored.restored,
      ...(restored.warnings.length ? { warnings: restored.warnings } : {}),
    };
  }

  /** POST /asks/:id/answer: the person asked (or a person who manages the project) answers. Never an agent. */
  answer(actor: Actor, id: number, input: In<typeof S.AnswerAsk>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.openAsk(actor, id);
      const key = `${r.project_key}-${r.number}`;
      if (!this.canAnswer(actor, r))
        throw forbidden(
          actor.kind === 'agent' ? "Agents can't answer asks: they are questions for a person" : `Only ${r.to_name}, or a person who manages ${r.project_key}, can answer this`,
          actor.kind === 'agent' ? 'Wait for the answer; list_asks with asked_by "me" shows what you asked and what came back.' : `Leave a note on ${key} instead, or ask ${r.to_name}.`,
        );
      const options = JSON.parse(r.options ?? '[]') as string[];
      let choice: string | null = null;
      if (input.choice !== undefined) {
        choice = options.find((o) => o.toLowerCase() === input.choice!.toLowerCase()) ?? null;
        if (!choice)
          throw invalid('choice', `'${input.choice}' isn't one of the options`, options.length ? `Pick one of: ${options.join(', ')}; or leave choice out and write an answer.` : 'This ask has no options: write an answer instead.');
      }
      const now = this.ts();
      const answer = input.answer.trim();
      const quoted = said(r.question, 300);
      const body = [`**Answer to ${r.by_name}'s question** (${KIND_WORDS[r.kind as AskKind]}): ${quoted}`, choice ? `**${choice}**` : '', answer].filter(Boolean).join('\n\n');
      const { row } = this.svc.issueFor(actor, String(r.issue_id));
      const noteId = this.svc.noteAs(actor, row as any, 'comment', body);
      this.db
        .prepare("UPDATE asks SET state = 'answered', answer = ?, choice = ?, answered_by = ?, answered_at = ?, note_id = ? WHERE id = ?")
        .run(answer, choice, actor.id, now, noteId, id);
      // A decision outlives its ticket: it becomes a decision entry in the project's Brain. An answered ask can't be
      // answered again (ASK_CLOSED), so it becomes one entry, once.
      const entryId = r.kind === 'decision' ? this.svc.brain.saveDecision(actor, { ...r, choice, answer }) : null;
      if (entryId) this.db.prepare('UPDATE asks SET entry_id = ? WHERE id = ?').run(entryId, id);
      this.svc.runEvent(actor, r.project_id, r.issue_id, 'ask_answered', { ask_id: id, choice, note_id: noteId, ...(entryId ? { entry_id: entryId } : {}) });
      const restored = this.restore(actor, r);
      if (r.asked_by !== actor.id)
        this.notice(actor, key, `@${r.by_name} ${actor.username} answered your question on ${key}: ${said([choice, answer].filter(Boolean).join(': ') || '(no text)')}${restored.restored ? ` It is back in ${r.prev_status}.` : ''}`);
      return this.result(actor, id, restored);
    });
  }

  /** POST /asks/:id/withdraw: the asker, or a project manager, takes the question back. */
  withdraw(actor: Actor, id: number, input: In<typeof S.WithdrawAsk>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.openAsk(actor, id);
      if (!this.canWithdraw(actor, r))
        throw forbidden(`Only ${r.by_name} (who asked) or a manager of ${r.project_key} can withdraw this`, r.to_id === actor.id ? 'Answer it, snooze it (not now), or decline it (not mine) instead.' : 'Leave a note on the ticket instead.');
      this.db.prepare("UPDATE asks SET state = 'withdrawn', withdrawn_by = ?, withdrawn_at = ?, reason = ? WHERE id = ?").run(actor.id, this.ts(), input.reason.trim(), id);
      this.svc.runEvent(actor, r.project_id, r.issue_id, 'ask_withdrawn', { ask_id: id, reason: input.reason.trim() });
      return this.result(actor, id, this.restore(actor, r));
    });
  }

  /** POST /asks/:id/snooze: the person asked hides it from their Waiting on you until a time ("not now"). */
  snooze(actor: Actor, id: number, input: In<typeof S.SnoozeAsk>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.openAsk(actor, id);
      if (r.to_id !== actor.id || actor.kind !== 'human') throw forbidden(`Only ${r.to_name} can snooze this ask`, 'It is theirs to put off.');
      const until = input.until === null ? null : new Date(input.until).toISOString();
      if (until !== null && until <= this.ts()) throw invalid('until', 'Snooze until a time in the future', 'e.g. tomorrow morning; pass null to show it again now.');
      this.db.prepare('UPDATE asks SET snoozed_until = ? WHERE id = ?').run(until, id);
      this.svc.runEvent(actor, r.project_id, r.issue_id, 'ask_snoozed', { ask_id: id, until });
      return { ask: this.dto(actor, this.row(id)!) };
    });
  }

  /** POST /asks/:id/decline: the person asked sends it back ("not mine"), with a reason. */
  decline(actor: Actor, id: number, input: In<typeof S.DeclineAsk>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.openAsk(actor, id);
      const key = `${r.project_key}-${r.number}`;
      if (r.to_id !== actor.id || actor.kind !== 'human') throw forbidden(`Only ${r.to_name} can send this ask back`, 'Withdraw it instead if you asked it, or leave a note.');
      const { row } = this.svc.issueFor(actor, String(r.issue_id));
      const noteId = this.svc.noteAs(actor, row as any, 'comment', `**Not mine:** ${actor.username} sent back ${r.by_name}'s question (${said(r.question, 200)}).\n\n${input.reason}`);
      this.db.prepare("UPDATE asks SET state = 'declined', answered_by = ?, answered_at = ?, reason = ?, note_id = ? WHERE id = ?").run(actor.id, this.ts(), input.reason, noteId, id);
      this.svc.runEvent(actor, r.project_id, r.issue_id, 'ask_declined', { ask_id: id, reason: input.reason, note_id: noteId });
      const restored = this.restore(actor, r);
      if (r.asked_by !== actor.id) this.notice(actor, key, `@${r.by_name} ${actor.username} says your question on ${key} isn't theirs: ${said(input.reason)}`);
      return this.result(actor, id, restored);
    });
  }

  // ---------------------------------------------------------------- @mentions in ticket notes

  /**
   * Record the @username mentions in a new note: people who can see the ticket (and, for a private note, read private
   * notes), never the author, ignoring names inside code. Called by Service.insertNote.
   */
  mentionNote(actor: Actor, issue: { id: number; project_id: number }, noteId: number, visibility: string, body: string) {
    if (!body.includes('@')) return;
    const find = this.db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0');
    const ins = this.db.prepare('INSERT OR IGNORE INTO note_mentions (note_id, user_id, created_at) VALUES (?, ?, ?)');
    const seen = new Set<number>();
    for (const m of withoutCode(body).matchAll(MENTION)) {
      const name = m[1]!;
      const u = (find.get(name) ?? find.get(name.replace(/[._-]+$/, ''))) as Row | undefined;
      if (!u || u.id === actor.id || seen.has(u.id)) continue;
      seen.add(u.id);
      const level = this.levelOf(u, issue.project_id);
      if (!level || (visibility === 'private' && level < ROLES.developer)) continue;
      ins.run(noteId, u.id, this.ts());
    }
  }

  /** Mentions of the actor in notes they can still read, unread first then newest; for Waiting on you and chat_inbox. */
  noteMentions(actor: Actor, opts: { unreadOnly: boolean; limit: number; projectIds?: number[] }) {
    const roles = this.svc.roles(actor);
    const rows = this.db
      .prepare(
        `SELECT x.note_id, x.created_at, x.read_at, n.body, n.visibility, n.issue_id, u.username AS author, i.number, i.summary, i.project_id, p.key AS project_key
         FROM note_mentions x JOIN notes n ON n.id = x.note_id JOIN users u ON u.id = n.author_id JOIN issues i ON i.id = n.issue_id JOIN projects p ON p.id = i.project_id
         WHERE x.user_id = ? ${opts.unreadOnly ? 'AND x.read_at IS NULL' : ''} ORDER BY x.read_at IS NULL DESC, x.note_id DESC LIMIT 1000`,
      )
      .all(actor.id) as Row[];
    return rows
      .filter((r) => {
        const level = roles.get(r.project_id) ?? 0;
        if (!level || (opts.projectIds && !opts.projectIds.includes(r.project_id))) return false;
        return r.visibility === 'public' || level >= ROLES.developer;
      })
      .slice(0, opts.limit)
      .map((r) => ({
        source: 'note' as const,
        note_id: r.note_id as number,
        issue: `${r.project_key}-${r.number}`,
        project: r.project_key as string,
        summary: r.summary as string,
        author: r.author as string,
        body: (r.body as string).length > 280 ? `${(r.body as string).slice(0, 280)}…` : (r.body as string),
        created_at: r.created_at as string,
        unread: r.read_at === null,
      }));
  }

  /** POST /mentions/read: mark your mentions in these notes, or in every note of a ticket, read. */
  markRead(actor: Actor, input: In<typeof S.MentionsRead>) {
    this.svc.need(actor, 'read');
    const now = this.ts();
    let n = 0;
    tx(this.db, () => {
      if (input.issue !== undefined) {
        const { row } = this.svc.issueFor(actor, input.issue);
        n += Number(
          this.db
            .prepare('UPDATE note_mentions SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND note_id IN (SELECT id FROM notes WHERE issue_id = ?)')
            .run(now, actor.id, row.id).changes,
        );
      }
      if (input.note_ids?.length)
        n += Number(
          this.db
            .prepare('UPDATE note_mentions SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND note_id IN (SELECT value FROM json_each(?))')
            .run(now, actor.id, JSON.stringify(input.note_ids)).changes,
        );
    });
    return { marked: n, unread: this.noteMentions(actor, { unreadOnly: true, limit: 1000 }).length };
  }
}
