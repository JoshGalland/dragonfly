// Chat (see CHAT.md): workspace and project channels, direct messages, threads, mentions and reactions.
// Same rules as the rest of Dragonfly: bearer tokens, project roles, and nothing is deleted (messages are edited with
// history kept, channels are archived, members leave). Every write is announced on the ChatHub for live streams.
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import type { Actor, IdemKey, Service } from './service.js';
import type { ChatEvent, ChatHub } from './chathub.js';
import type * as S from './schemas.js';
import { CHAT_EMOJI } from './schemas.js';
import { MARK_CLOSE, MARK_OPEN, ftsQuery, parseSnippet } from './search.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

/** A route result with an explicit status (POST /chat/dms answers 200 for an existing DM, 201 for a new one). */
export class WithStatus {
  constructor(
    public status: number,
    public body: unknown,
  ) {}
}

export interface ChatUser {
  username: string;
  display_name: string;
  kind: 'human' | 'agent';
}

/** Who is reading, with their project roles worked out once per call. */
interface Reader {
  actor: Actor;
  roles: Map<number, number>;
  refs: Map<string, IssueRef | null>;
}

const GENERAL = 'general';

/** An issue named in a message, as the reader sees it. */
export interface IssueRef {
  key: string;
  summary: string;
  status: string;
  resolution: string;
  severity: string;
  priority: string;
}
const ISSUE_REF = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,9})\b/g;
const MENTION = /(?<![\w@.])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g;
const channelHint = 'List channels with GET /api/v1/chat/channels?all=true.';

export class ChatService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
    readonly hub: ChatHub,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  private emit(e: ChatEvent) {
    this.hub.emit(e);
  }

  private reader(actor: Actor): Reader {
    return { actor, roles: this.svc.roles(actor), refs: new Map() };
  }

  // ---------------------------------------------------------------- access

  private memberRow(channelId: number, userId: number): Row | undefined {
    return this.db.prepare('SELECT * FROM chat_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId) as Row | undefined;
  }

  /** DMs: participants only (admins included). Workspace channels: everyone. Project channels: any role on the project. */
  private canSee(r: Reader, ch: Row): boolean {
    if (ch.kind === 'dm') return !!this.memberRow(ch.id, r.actor.id);
    if (ch.project_id == null) return true;
    return r.roles.has(ch.project_id);
  }

  /**
   * Posting rule before the archived flag and token scope: DM participant, anyone in a workspace channel, reporter+ on a
   * project. A scheduled run's token (viewer) with the chat ability may post in its own project's channels (DF-44).
   */
  private postRule(r: Reader, ch: Row): boolean {
    if (ch.kind === 'dm') return !!this.memberRow(ch.id, r.actor.id);
    if (ch.project_id == null) return true;
    if (r.actor.run?.abilities?.includes('chat') && ch.project_id === r.actor.run.projectId && r.roles.has(ch.project_id)) return true;
    return (r.roles.get(ch.project_id) ?? 0) >= ROLES.reporter;
  }

  private canManage(r: Reader, ch: Row): boolean {
    if (ch.kind === 'dm' || !r.actor.scopes.includes('write')) return false;
    if (r.actor.isAdmin) return true;
    // The creator manages their channel only while they can still post in it (a demoted creator loses it).
    if (ch.created_by != null && ch.created_by === r.actor.id && this.postRule(r, ch)) return true;
    return ch.project_id != null && (r.roles.get(ch.project_id) ?? 0) >= ROLES.manager;
  }

  private requirePost(r: Reader, ch: Row) {
    if (!this.postRule(r, ch)) {
      const have = ch.project_id != null ? (r.roles.get(ch.project_id) ?? 0) : 0;
      throw forbidden(
        'You need the reporter role on this project to post in its channel',
        have ? 'Your role is viewer. Ask a project manager to raise it.' : 'You are not a member of this project.',
      );
    }
    if (ch.archived_at) throw conflict('CHANNEL_ARCHIVED', `#${ch.slug} is archived`, 'Archived channels are read-only; a channel manager can unarchive it.');
  }

  private channelRow(r: Reader, slug: string): Row {
    const ch = this.db.prepare('SELECT * FROM chat_channels WHERE slug = ?').get(String(slug).replace(/^#/, '')) as Row | undefined;
    if (!ch || !this.canSee(r, ch)) throw notFound('Channel', slug, channelHint);
    return ch;
  }

  private messageRow(r: Reader, id: number): { msg: Row; ch: Row } {
    const msg = Number.isInteger(id) ? (this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as Row | undefined) : undefined;
    const ch = msg ? (this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(msg.channel_id) as Row) : undefined;
    if (!msg || !ch || !this.canSee(r, ch)) throw notFound('Message', String(id), 'Read a channel with GET /api/v1/chat/channels/<channel>/messages.');
    return { msg, ch };
  }

  /** Can the actor see this message (its channel)? Used for attachment access. */
  canSeeMessage(actor: Actor, messageId: number): boolean {
    const ch = this.db.prepare('SELECT c.* FROM chat_messages m JOIN chat_channels c ON c.id = m.channel_id WHERE m.id = ?').get(messageId) as Row | undefined;
    return !!ch && this.canSee(this.reader(actor), ch);
  }

  /** Can this user (not the caller) see the channel? Used for @mentions. */
  private userCanSee(u: Row, ch: Row): boolean {
    if (u.disabled) return false;
    const actor: Actor = { id: u.id, username: u.username, kind: u.kind, isAdmin: !!u.is_admin, scopes: [], via: 'token' };
    return this.canSee({ actor, roles: this.svc.roles(actor), refs: new Map() }, ch);
  }

  /** Join, or rejoin after leaving. Returns true when membership changed. */
  private join(channelId: number, userId: number): boolean {
    const m = this.memberRow(channelId, userId);
    if (m && !m.left_at) return false;
    if (m) this.db.prepare('UPDATE chat_members SET left_at = NULL, joined_at = ? WHERE channel_id = ? AND user_id = ?').run(this.ts(), channelId, userId);
    else this.db.prepare('INSERT INTO chat_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)').run(channelId, userId, this.ts());
    return true;
  }

  /** Everyone is in #general from their first look at chat (unless they left it since). */
  private autoJoinGeneral(actor: Actor) {
    this.db
      .prepare("INSERT OR IGNORE INTO chat_members (channel_id, user_id, joined_at) SELECT id, ?, ? FROM chat_channels WHERE slug = 'general'")
      .run(actor.id, this.ts());
  }

  // ---------------------------------------------------------------- DTOs

  private chatUser(id: number): ChatUser {
    const u = this.db.prepare('SELECT username, display_name, kind FROM users WHERE id = ?').get(id) as Row;
    return { username: u.username, display_name: u.display_name, kind: u.kind };
  }

  private lastReadId(channelId: number, userId: number) {
    return (this.memberRow(channelId, userId)?.last_read_id as number | undefined) ?? 0;
  }

  private unreadCount(channelId: number, userId: number, after: number) {
    // System messages (issue status changes in an issue's thread) are shown but never count as unread.
    return (
      this.db.prepare("SELECT count(*) AS n FROM chat_messages WHERE channel_id = ? AND id > ? AND author_id != ? AND kind = 'message'").get(channelId, after, userId) as Row
    ).n as number;
  }

  channelDto(r: Reader, ch: Row, withMembers = false) {
    const uid = r.actor.id;
    const mem = this.memberRow(ch.id, uid);
    const member = !!mem && !mem.left_at;
    const lastRead = (mem?.last_read_id as number | undefined) ?? 0;
    const last = this.db.prepare('SELECT id, created_at FROM chat_messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1').get(ch.id) as Row | undefined;
    const mentions = (
      this.db
        .prepare('SELECT count(*) AS n FROM chat_mentions x JOIN chat_messages m ON m.id = x.message_id WHERE x.user_id = ? AND m.channel_id = ? AND m.id > ?')
        .get(uid, ch.id, lastRead) as Row
    ).n as number;
    const memberIds = () =>
      (this.db.prepare('SELECT user_id FROM chat_members WHERE channel_id = ? AND left_at IS NULL ORDER BY joined_at, user_id').all(ch.id) as Row[]).map(
        (m) => m.user_id as number,
      );
    const project = ch.project_id != null ? ((this.db.prepare('SELECT key FROM projects WHERE id = ?').get(ch.project_id) as Row).key as string) : null;
    return {
      id: ch.id as number,
      slug: ch.slug as string,
      name: ch.name as string,
      topic: ch.topic as string,
      kind: ch.kind as 'channel' | 'dm',
      project,
      archived: !!ch.archived_at,
      member,
      unread: member ? this.unreadCount(ch.id, uid, lastRead) : 0,
      mentions,
      last_read_id: lastRead,
      last_message_at: (last?.created_at as string | undefined) ?? null,
      last_message_id: (last?.id as number | undefined) ?? null,
      ...(ch.kind === 'dm' ? { dm_users: memberIds().filter((id) => id !== uid).map((id) => this.chatUser(id)) } : {}),
      ...(withMembers ? { members: memberIds().map((id) => this.chatUser(id)) } : {}),
      can_post: !ch.archived_at && r.actor.scopes.includes('write') && this.postRule(r, ch),
      can_manage: this.canManage(r, ch),
      created_at: ch.created_at as string,
    };
  }

  /** Issues named in a body (keys, also inside /issues/KEY links) that this reader can see, in order. */
  private issueRefs(r: Reader, body: string): IssueRef[] {
    const out: IssueRef[] = [];
    for (const m of body.matchAll(ISSUE_REF)) {
      const key = `${m[1]}-${Number(m[2])}`;
      if (out.some((x) => x.key === key)) continue;
      let ref = r.refs.get(key);
      if (ref === undefined) {
        const row = this.db
          .prepare(
            'SELECT p.id AS pid, i.summary, i.status, i.resolution, i.severity, i.priority FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ?',
          )
          .get(m[1]!, Number(m[2])) as Row | undefined;
        ref = row && r.roles.has(row.pid) ? { key, summary: row.summary, status: row.status, resolution: row.resolution, severity: row.severity, priority: row.priority } : null;
        r.refs.set(key, ref);
      }
      if (ref) out.push(ref);
    }
    return out;
  }

  /** Rebuild the message → issue index for one message from its body. */
  private storeIssueRefs(messageId: number, body: string) {
    this.db.prepare('DELETE FROM chat_issue_refs WHERE message_id = ?').run(messageId);
    const find = this.db.prepare('SELECT i.id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ?');
    const ins = this.db.prepare('INSERT OR IGNORE INTO chat_issue_refs (message_id, issue_id) VALUES (?, ?)');
    for (const m of body.matchAll(ISSUE_REF)) {
      const row = find.get(m[1]!, Number(m[2])) as Row | undefined;
      if (row) ins.run(messageId, row.id);
    }
  }

  /** Messages that reference an issue, newest first, from channels this reader can see. */
  issueChat(actor: Actor, ref: string, limit = 20) {
    this.svc.need(actor, 'read');
    const issue = this.svc.issueRef(actor, ref);
    const r = this.reader(actor);
    const rows = this.db
      .prepare(
        `SELECT m.*, c.kind AS c_kind, c.project_id AS c_project_id, c.id AS c_id FROM chat_issue_refs x
         JOIN chat_messages m ON m.id = x.message_id JOIN chat_channels c ON c.id = m.channel_id
         WHERE x.issue_id = ? ORDER BY m.id DESC`,
      )
      .all(issue.id) as Row[];
    const visible = rows.filter((m) => this.canSee(r, { id: m.c_id, kind: m.c_kind, project_id: m.c_project_id })).slice(0, limit);
    return { issue: issue.key, messages: this.messageDtos(r, visible) };
  }

  private messageDtos(r: Reader, rows: Row[]) {
    if (!rows.length) return [];
    const ids = rows.map((m) => m.id as number);
    const marks = ids.map(() => '?').join(',');
    const slugs = new Map<number, string>();
    const slugOf = (id: number) => {
      if (!slugs.has(id)) slugs.set(id, (this.db.prepare('SELECT slug FROM chat_channels WHERE id = ?').get(id) as Row).slug);
      return slugs.get(id)!;
    };
    const users = new Map<number, ChatUser>();
    const user = (id: number) => {
      if (!users.has(id)) users.set(id, this.chatUser(id));
      return users.get(id)!;
    };
    const reactions = new Map<number, Row[]>();
    for (const x of this.db
      .prepare(`SELECT x.message_id, x.emoji, x.user_id, u.username FROM chat_reactions x JOIN users u ON u.id = x.user_id WHERE x.message_id IN (${marks}) ORDER BY x.created_at, u.username`)
      .all(...ids) as Row[])
      (reactions.get(x.message_id) ?? reactions.set(x.message_id, []).get(x.message_id)!).push(x);
    const mentions = new Map<number, string[]>();
    for (const x of this.db
      .prepare(`SELECT x.message_id, u.username FROM chat_mentions x JOIN users u ON u.id = x.user_id WHERE x.message_id IN (${marks}) ORDER BY u.username`)
      .all(...ids) as Row[])
      (mentions.get(x.message_id) ?? mentions.set(x.message_id, []).get(x.message_id)!).push(x.username);
    const files = this.svc.attachments.forMessages(ids);
    return rows.map((m) => {
      const rx = reactions.get(m.id) ?? [];
      const grouped = CHAT_EMOJI.map((emoji) => {
        const list = rx.filter((x) => x.emoji === emoji);
        return { emoji, count: list.length, users: list.map((x) => x.username as string), mine: list.some((x) => x.user_id === r.actor.id) };
      }).filter((g) => g.count > 0);
      const replyUsers =
        m.reply_count > 0
          ? (this.db.prepare('SELECT author_id FROM chat_messages WHERE parent_id = ? GROUP BY author_id ORDER BY max(id) DESC LIMIT 3').all(m.id) as Row[]).map((x) =>
              user(x.author_id),
            )
          : [];
      return {
        id: m.id as number,
        channel: slugOf(m.channel_id),
        /** 'system' for issue status changes posted into an issue's thread. */
        kind: ((m.kind as string | undefined) ?? 'message') as 'message' | 'system',
        author: user(m.author_id),
        body: m.body as string,
        parent_id: (m.parent_id as number | null) ?? null,
        reply_count: m.reply_count as number,
        last_reply_at: (m.last_reply_at as string | null) ?? null,
        reply_users: replyUsers,
        reactions: grouped,
        mentions: mentions.get(m.id) ?? [],
        ...(() => {
          const issues = this.issueRefs(r, m.body);
          return { issue_refs: issues.map((i) => i.key), issues };
        })(),
        attachments: files.get(m.id) ?? [],
        edited_at: (m.edited_at as string | null) ?? null,
        created_at: m.created_at as string,
      };
    });
  }

  private messageDto(r: Reader, id: number) {
    return this.messageDtos(r, [this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as Row])[0]!;
  }

  /** Who a body mentions: @username (people who can see the channel) and @channel (its members), never the author. */
  private mentionedIds(ch: Row, body: string, authorId: number): Set<number> {
    const userIds = new Set<number>();
    const find = this.db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0');
    for (const m of body.matchAll(MENTION)) {
      const name = m[1]!;
      if (name.toLowerCase() === 'channel') {
        for (const x of this.db.prepare('SELECT user_id FROM chat_members WHERE channel_id = ? AND left_at IS NULL').all(ch.id) as Row[]) userIds.add(x.user_id);
        continue;
      }
      // "@josh." at the end of a sentence means josh.
      const u = (find.get(name) ?? find.get(name.replace(/[._-]+$/, ''))) as Row | undefined;
      if (u && this.userCanSee(u, ch)) userIds.add(u.id);
    }
    userIds.delete(authorId);
    return userIds;
  }

  /**
   * Record that a message mentions these people. Someone mentioned in a channel they can see but have never joined is
   * added to it, read up to just before the mention, so it shows in their list with the mention unread. Someone who
   * left keeps out (Mentions still has it). Everyone affected hears about it, since their mention count changed.
   */
  private addMentions(ch: Row, messageId: number, userIds: Iterable<number>) {
    const ins = this.db.prepare('INSERT OR IGNORE INTO chat_mentions (message_id, user_id) VALUES (?, ?)');
    const add = this.db.prepare(
      `INSERT OR IGNORE INTO chat_members (channel_id, user_id, joined_at, last_read_id)
       SELECT ?, ?, ?, COALESCE((SELECT MAX(id) FROM chat_messages WHERE channel_id = ? AND id < ?), 0)`,
    );
    for (const id of userIds) {
      ins.run(messageId, id);
      add.run(ch.id, id, this.ts(), ch.id, messageId);
      this.emit({ type: 'channel', channelId: ch.id, userId: id });
    }
  }

  /** Store a new message's @username and @channel mentions (never the author); returns the step to run once it exists. */
  private storeMentions(ch: Row, body: string, authorId: number) {
    const userIds = this.mentionedIds(ch, body, authorId);
    return (messageId: number) => this.addMentions(ch, messageId, userIds);
  }

  /**
   * After an edit: mentions match the new body. Ones no longer in it are removed; new ones are added as for a new
   * message. A newly mentioned member who has already read past the message isn't wound back (that would mark everything
   * after it unread too); they find it in Mentions, read.
   */
  private rebuildMentions(ch: Row, messageId: number, body: string, authorId: number) {
    const want = this.mentionedIds(ch, body, authorId);
    const had = new Set((this.db.prepare('SELECT user_id FROM chat_mentions WHERE message_id = ?').all(messageId) as Row[]).map((r) => r.user_id as number));
    const del = this.db.prepare('DELETE FROM chat_mentions WHERE message_id = ? AND user_id = ?');
    for (const id of had)
      if (!want.has(id)) {
        del.run(messageId, id);
        this.emit({ type: 'channel', channelId: ch.id, userId: id });
      }
    this.addMentions(ch, messageId, [...want].filter((id) => !had.has(id)));
  }

  // ---------------------------------------------------------------- channels

  /** Called by createProject: the project's channel, slug = lowercased key. */
  createProjectChannel(projectId: number, key: string, name: string) {
    const base = key.toLowerCase();
    const taken = (s: string) => !!this.db.prepare('SELECT 1 FROM chat_channels WHERE slug = ?').get(s);
    let slug = base === GENERAL ? `${base}-project` : base;
    // A workspace channel made earlier under the project's key gives the name up: it moves to <key>-channel(-N), so
    // #<key> is always the project's own (private) channel and nobody posts project talk into a public look-alike.
    const squatter = this.db.prepare("SELECT id FROM chat_channels WHERE slug = ? AND kind = 'channel' AND project_id IS NULL").get(slug) as Row | undefined;
    if (squatter && slug !== GENERAL) {
      let moved = `${base}-channel`;
      for (let n = 2; taken(moved); n++) moved = `${base}-channel-${n}`;
      this.db.prepare('UPDATE chat_channels SET slug = ? WHERE id = ?').run(moved, squatter.id);
      this.emit({ type: 'channel', channelId: squatter.id });
    }
    for (let n = 2; taken(slug); n++) slug = `${base}-${n}`;
    const r = this.db
      .prepare("INSERT INTO chat_channels (slug, name, topic, kind, project_id, created_at) VALUES (?, ?, '', 'channel', ?, ?)")
      .run(slug, name.slice(0, 80), projectId, this.ts());
    this.emit({ type: 'channel', channelId: Number(r.lastInsertRowid) });
  }

  listChannels(actor: Actor, q: In<typeof S.ChatChannelsQuery>) {
    this.svc.need(actor, 'read');
    this.autoJoinGeneral(actor);
    const r = this.reader(actor);
    const rows = this.db
      .prepare(
        `SELECT c.*, m.left_at AS m_left, m.user_id AS m_user FROM chat_channels c
         LEFT JOIN chat_members m ON m.channel_id = c.id AND m.user_id = ?
         WHERE c.kind = 'channel' OR m.user_id IS NOT NULL ORDER BY c.kind, c.name COLLATE NOCASE, c.slug`,
      )
      .all(actor.id) as Row[];
    const channels = rows
      .filter((c) => (q.archived || !c.archived_at) && (q.all || (c.m_user != null && !c.m_left)) && this.canSee(r, c))
      .map((c) => this.channelDto(r, c));
    return { channels };
  }

  createChannel(actor: Actor, input: In<typeof S.CreateChannel>) {
    this.svc.need(actor, 'write');
    if (input.slug.startsWith('dm-')) throw invalid('slug', 'Slugs starting with "dm-" are kept for direct messages', 'Pick another slug.');
    if (!input.project && this.db.prepare('SELECT 1 FROM projects WHERE lower(key) = lower(?)').get(input.slug))
      throw invalid('slug', `#${input.slug} is kept for the project with that key`, 'Pick another slug, or create the channel for that project.');
    const r = this.reader(actor);
    let projectId: number | null = null;
    if (input.project) {
      const p = this.db.prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE').get(input.project) as Row | undefined;
      if (!p || !r.roles.has(p.id)) throw notFound('Project', input.project, 'List your projects with GET /api/v1/projects.');
      if ((r.roles.get(p.id) ?? 0) < ROLES.developer)
        throw forbidden('You need the developer role on this project to create a channel for it', 'Ask a project manager, or create a workspace channel (no project).');
      projectId = p.id;
    }
    return tx(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM chat_channels WHERE slug = ?').get(input.slug))
        throw conflict('CHANNEL_EXISTS', `Channel #${input.slug} already exists`, 'Join it, or pick another slug.');
      const res = this.db
        .prepare("INSERT INTO chat_channels (slug, name, topic, kind, project_id, created_by, created_at) VALUES (?, ?, ?, 'channel', ?, ?, ?)")
        .run(input.slug, input.name ?? input.slug, input.topic, projectId, actor.id, this.ts());
      const id = Number(res.lastInsertRowid);
      this.join(id, actor.id);
      this.emit({ type: 'channel', channelId: id });
      return this.channelDto(r, this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(id) as Row);
    });
  }

  getChannel(actor: Actor, slug: string) {
    this.svc.need(actor, 'read');
    const r = this.reader(actor);
    return this.channelDto(r, this.channelRow(r, slug), true);
  }

  updateChannel(actor: Actor, slug: string, input: In<typeof S.UpdateChannel>) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    if (!this.canManage(r, ch))
      throw forbidden(
        ch.kind === 'dm' ? 'Direct messages cannot be renamed or archived' : 'Only the channel creator, a project manager or an admin can change this channel',
      );
    if (input.archived && ch.slug === GENERAL && ch.project_id == null)
      throw conflict('CHANNEL_PROTECTED', '#general cannot be archived', 'Everyone is in #general; archive another channel instead.');
    const archivedAt = input.archived === undefined ? ch.archived_at : input.archived ? (ch.archived_at ?? this.ts()) : null;
    this.db
      .prepare('UPDATE chat_channels SET name = ?, topic = ?, archived_at = ? WHERE id = ?')
      .run(input.name ?? ch.name, input.topic ?? ch.topic, archivedAt, ch.id);
    this.emit({ type: 'channel', channelId: ch.id });
    return this.channelDto(r, this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(ch.id) as Row);
  }

  joinChannel(actor: Actor, slug: string) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    if (ch.kind === 'channel' && this.join(ch.id, actor.id)) this.emit({ type: 'channel', channelId: ch.id, userId: actor.id });
    return this.channelDto(r, ch);
  }

  leaveChannel(actor: Actor, slug: string) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    if (ch.kind === 'dm') throw conflict('CANNOT_LEAVE_DM', 'You cannot leave a direct message', 'Participants of a DM are fixed; just stop reading it.');
    const res = this.db.prepare('UPDATE chat_members SET left_at = ? WHERE channel_id = ? AND user_id = ? AND left_at IS NULL').run(this.ts(), ch.id, actor.id);
    if (res.changes) this.emit({ type: 'channel', channelId: ch.id, userId: actor.id });
    return this.channelDto(r, ch);
  }

  /** Get or create the DM between the caller and these users: 200 when it exists, 201 when new. */
  openDm(actor: Actor, input: In<typeof S.OpenDm>) {
    this.svc.need(actor, 'write');
    const others = new Map<number, Row>();
    for (const name of input.usernames) {
      const u = this.svc.userByName(name);
      if (u.id !== actor.id) others.set(u.id, u);
    }
    if (!others.size) throw invalid('usernames', 'A direct message needs at least one other person', 'List the usernames of the people to message.');
    if (others.size > 7) throw invalid('usernames', 'A direct message has at most 8 people, you included');
    const ids = [actor.id, ...others.keys()].sort((a, b) => a - b);
    const slug = `dm-${ids.join('-')}`;
    const r = this.reader(actor);
    return tx(this.db, () => {
      const found = this.db.prepare('SELECT * FROM chat_channels WHERE slug = ?').get(slug) as Row | undefined;
      if (found) return new WithStatus(200, this.channelDto(r, found));
      const names = ids.map((id) => (id === actor.id ? actor.username : others.get(id)!.username)).sort((a, b) => a.localeCompare(b));
      const res = this.db
        .prepare("INSERT INTO chat_channels (slug, name, topic, kind, project_id, created_by, created_at) VALUES (?, ?, '', 'dm', NULL, ?, ?)")
        .run(slug, names.join(', ').slice(0, 80), actor.id, this.ts());
      const id = Number(res.lastInsertRowid);
      for (const uid of ids) this.join(id, uid);
      this.emit({ type: 'channel', channelId: id });
      return new WithStatus(201, this.channelDto(r, this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(id) as Row));
    });
  }

  // ---------------------------------------------------------------- messages

  listMessages(actor: Actor, slug: string, q: In<typeof S.ChatMessagesQuery>) {
    this.svc.need(actor, 'read');
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    let rows: Row[];
    let hasMoreBefore: boolean;
    if (q.after !== undefined) {
      rows = this.db
        .prepare(`SELECT * FROM chat_messages WHERE channel_id = ? AND parent_id IS NULL AND id > ? ${q.before ? 'AND id < ?' : ''} ORDER BY id LIMIT ?`)
        .all(...([ch.id, q.after, ...(q.before ? [q.before] : []), q.limit] as number[])) as Row[];
      hasMoreBefore = !!this.db
        .prepare('SELECT 1 FROM chat_messages WHERE channel_id = ? AND parent_id IS NULL AND id < ? LIMIT 1')
        .get(ch.id, rows[0]?.id ?? q.after + 1);
    } else {
      rows = this.db
        .prepare(`SELECT * FROM chat_messages WHERE channel_id = ? AND parent_id IS NULL ${q.before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`)
        .all(...([ch.id, ...(q.before ? [q.before] : []), q.limit + 1] as number[])) as Row[];
      hasMoreBefore = rows.length > q.limit;
      rows = rows.slice(0, q.limit).reverse();
    }
    return { messages: this.messageDtos(r, rows), has_more_before: hasMoreBefore, last_read_id: this.lastReadId(ch.id, actor.id) };
  }

  getThread(actor: Actor, id: number) {
    this.svc.need(actor, 'read');
    const r = this.reader(actor);
    const { msg } = this.messageRow(r, id);
    const root = msg.parent_id ? (this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msg.parent_id) as Row) : msg;
    const replies = this.db.prepare('SELECT * FROM chat_messages WHERE parent_id = ? ORDER BY id').all(root.id) as Row[];
    return { root: this.messageDtos(r, [root])[0]!, replies: this.messageDtos(r, replies) };
  }

  postMessage(actor: Actor, slug: string, input: In<typeof S.PostMessage>, idempotencyKey?: IdemKey) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    return this.svc.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        this.requirePost(r, ch);
        let rootId: number | null = null;
        if (input.parent_id !== undefined) {
          const p = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(input.parent_id) as Row | undefined;
          if (!p || p.channel_id !== ch.id)
            throw invalid('parent_id', `Message ${input.parent_id} is not in #${ch.slug}`, 'Reply with the id of a message in the same channel.');
          rootId = (p.parent_id as number | null) ?? p.id;
        }
        const at = this.ts();
        const addMentions = this.storeMentions(ch, input.body, actor.id);
        const res = this.db
          .prepare('INSERT INTO chat_messages (channel_id, author_id, parent_id, body, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ch.id, actor.id, rootId, input.body, at);
        const id = Number(res.lastInsertRowid);
        this.svc.attachments.attach(actor, input.attachment_ids, { message: id });
        addMentions(id);
        this.storeIssueRefs(id, input.body);
        if (rootId) this.db.prepare('UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?').run(at, rootId);
        const joined = this.join(ch.id, actor.id);
        this.db.prepare('UPDATE chat_members SET last_read_id = max(last_read_id, ?) WHERE channel_id = ? AND user_id = ?').run(id, ch.id, actor.id);
        // The Idempotency-Key goes back to the poster's own streams as client_key, so the tab that sent it can swap its
        // unsent copy for this one by key (never by matching text, which another tab could repeat).
        this.emit({ type: 'message', channelId: ch.id, messageId: id, ...(idempotencyKey ? { clientKey: idempotencyKey.key } : {}) });
        if (rootId) this.emit({ type: 'message_updated', channelId: ch.id, messageId: rootId });
        if (joined) this.emit({ type: 'channel', channelId: ch.id, userId: actor.id });
        this.emit({ type: 'read', channelId: ch.id, userId: actor.id, slug: ch.slug, lastReadId: id });
        return this.messageDto(r, id);
      }),
    );
  }

  editMessage(actor: Actor, id: number, input: In<typeof S.EditMessage>) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const { msg, ch } = this.messageRow(r, id);
    if (msg.author_id !== actor.id) throw forbidden('Only the author can edit a message', 'Reply in its thread instead.');
    if (msg.kind === 'system') throw forbidden('Status messages cannot be edited', 'Reply in its thread instead.');
    this.requirePost(r, ch);
    const body = input.body ?? msg.body;
    const files = input.attachment_ids?.length ?? 0;
    if (body === msg.body && !files) return this.messageDto(r, id);
    tx(this.db, () => {
      if (files) this.svc.attachments.attach(actor, input.attachment_ids, { message: id });
      const visible = (this.db.prepare('SELECT count(*) AS n FROM attachments WHERE message_id = ? AND hidden_at IS NULL').get(id) as Row).n as number;
      if (!body && !visible) throw invalid('body', 'a message needs some text or an attachment');
      if (body === msg.body) return;
      const at = this.ts();
      this.db.prepare('INSERT INTO chat_message_edits (message_id, body, edited_by, edited_at) VALUES (?, ?, ?, ?)').run(id, msg.body, actor.id, at);
      this.db.prepare('UPDATE chat_messages SET body = ?, edited_at = ? WHERE id = ?').run(body, at, id);
      this.rebuildMentions(ch, id, body, actor.id);
      this.storeIssueRefs(id, body);
    });
    this.emit({ type: 'message_updated', channelId: ch.id, messageId: id });
    return this.messageDto(r, id);
  }

  /** Earlier bodies of a message, oldest first. */
  listEdits(actor: Actor, id: number) {
    this.svc.need(actor, 'read');
    this.messageRow(this.reader(actor), id);
    const edits = this.db
      .prepare('SELECT e.body, u.username AS edited_by, e.edited_at FROM chat_message_edits e JOIN users u ON u.id = e.edited_by WHERE e.message_id = ? ORDER BY e.id')
      .all(id) as Row[];
    return { edits };
  }

  react(actor: Actor, id: number, input: In<typeof S.React>) {
    this.svc.need(actor, 'write');
    const r = this.reader(actor);
    const { ch } = this.messageRow(r, id);
    this.requirePost(r, ch);
    const res = input.on
      ? this.db.prepare('INSERT OR IGNORE INTO chat_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)').run(id, actor.id, input.emoji, this.ts())
      : this.db.prepare('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(id, actor.id, input.emoji);
    if (res.changes) this.emit({ type: 'message_updated', channelId: ch.id, messageId: id });
    return this.messageDto(r, id);
  }

  /** Move your read marker forward (never back). On a channel you never joined it does nothing (and doesn't join it). */
  markRead(actor: Actor, slug: string, input: In<typeof S.MarkRead>) {
    this.svc.need(actor, 'write');
    this.autoJoinGeneral(actor);
    const r = this.reader(actor);
    const ch = this.channelRow(r, slug);
    const latest = ((this.db.prepare('SELECT max(id) AS id FROM chat_messages WHERE channel_id = ?').get(ch.id) as Row).id as number | null) ?? 0;
    const target = Math.min(input.last_read_id, latest);
    const before = this.memberRow(ch.id, actor.id);
    // A channel you never joined keeps no marker: a stored row would count as having left it, and people who left are
    // never added back by an @mention.
    if (!before) return { channel: ch.slug as string, last_read_id: 0, unread: 0 };
    if (target > before.last_read_id) this.db.prepare('UPDATE chat_members SET last_read_id = ? WHERE channel_id = ? AND user_id = ?').run(target, ch.id, actor.id);
    this.svc.asks.answerNoticesRead(actor, ch.id, target);
    const after = this.memberRow(ch.id, actor.id)!;
    if (after.last_read_id !== before.last_read_id)
      this.emit({ type: 'read', channelId: ch.id, userId: actor.id, slug: ch.slug, lastReadId: after.last_read_id });
    const member = !after.left_at;
    return { channel: ch.slug as string, last_read_id: after.last_read_id as number, unread: member ? this.unreadCount(ch.id, actor.id, after.last_read_id) : 0 };
  }

  /** What is addressed to you: mentions (unread first, newest first) and DMs with unread messages. */
  inbox(actor: Actor, q: In<typeof S.ChatInboxQuery>) {
    this.svc.need(actor, 'read');
    this.autoJoinGeneral(actor);
    const r = this.reader(actor);
    const seen = new Map<number, boolean>();
    const visible = (channelId: number) => {
      if (!seen.has(channelId)) seen.set(channelId, this.canSee(r, this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(channelId) as Row));
      return seen.get(channelId)!;
    };
    const rows = (
      this.db
        .prepare(
          `SELECT m.*, (m.id > COALESCE(mem.last_read_id, 0)) AS is_unread FROM chat_mentions x
           JOIN chat_messages m ON m.id = x.message_id
           LEFT JOIN chat_members mem ON mem.channel_id = m.channel_id AND mem.user_id = x.user_id
           WHERE x.user_id = ? ORDER BY is_unread DESC, m.id DESC LIMIT 1000`,
        )
        .all(actor.id) as Row[]
    )
      .filter((m) => visible(m.channel_id))
      .slice(0, q.limit);
    const dtos = this.messageDtos(r, rows);
    const mentions = dtos.map((d, i) => ({ ...d, source: 'chat' as const, unread: !!rows[i]!.is_unread }));
    const joined = this.db
      .prepare('SELECT c.* FROM chat_channels c JOIN chat_members m ON m.channel_id = c.id WHERE m.user_id = ? AND m.left_at IS NULL ORDER BY c.id')
      .all(actor.id) as Row[];
    let total = 0;
    const unreadDms = [];
    for (const ch of joined) {
      if (!this.canSee(r, ch)) continue;
      const dto = this.channelDto(r, ch);
      total += dto.unread;
      if (ch.kind === 'dm' && dto.unread > 0) unreadDms.push(dto);
    }
    unreadDms.sort((a, b) => (b.last_message_id ?? 0) - (a.last_message_id ?? 0));
    // @mentions in ticket notes (0.18.0) come separately, each with the ticket and note id; cleared with POST /mentions/read.
    const noteMentions = this.svc.asks.noteMentions(actor, { unreadOnly: false, limit: q.limit });
    return { mentions, note_mentions: noteMentions, unread_note_mentions: this.svc.asks.noteMentions(actor, { unreadOnly: true, limit: 1000 }).length, unread_dms: unreadDms, total_unread: total };
  }

  /** Full-text search (FTS5, bm25) over messages in channels and DMs the actor can see. Each hit carries a snippet. */
  search(actor: Actor, q: In<typeof S.ChatSearchQuery>) {
    this.svc.need(actor, 'read');
    const r = this.reader(actor);
    let ids: number[];
    if (q.channel) ids = [this.channelRow(r, q.channel).id];
    else
      ids = (
        this.db
          .prepare(
            `SELECT c.* FROM chat_channels c WHERE c.kind = 'channel' OR c.id IN (SELECT channel_id FROM chat_members WHERE user_id = ?)`,
          )
          .all(actor.id) as Row[]
      )
        .filter((c) => this.canSee(r, c))
        .map((c) => c.id);
    const fts = ftsQuery(q.q);
    if (!ids.length || !fts) return { messages: [] };
    const rows = this.db
      .prepare(
        `SELECT m.*, snippet(chat_fts, 0, ?, ?, '…', 24) AS fts_snippet FROM chat_fts JOIN chat_messages m ON m.id = chat_fts.rowid
         WHERE chat_fts MATCH ? AND m.channel_id IN (${ids.map(() => '?').join(',')})
         ORDER BY ${q.sort === 'newest' ? 'm.id DESC' : 'bm25(chat_fts), m.id DESC'} LIMIT ?`,
      )
      .all(MARK_OPEN, MARK_CLOSE, fts, ...ids, q.limit) as Row[];
    const dtos = this.messageDtos(r, rows);
    return { messages: dtos.map((d, i) => ({ ...d, match: parseSnippet(rows[i]!.fts_snippet ?? '') })) };
  }

  // ---------------------------------------------------------------- issue threads

  /** The project's own channel: the one made with the project (its first). */
  private projectChannel(projectId: number): Row | undefined {
    return this.db.prepare("SELECT * FROM chat_channels WHERE project_id = ? AND kind = 'channel' ORDER BY id LIMIT 1").get(projectId) as Row | undefined;
  }

  /**
   * An issue's discussion thread in its project's channel: get it (null when there is none, or when the reader can't
   * see its channel), or with create make it on first use. The root message names the issue, so it is linked like any
   * mention; replies are ordinary thread replies (post with parent_id = root.id).
   */
  issueThread(actor: Actor, ref: string, create: boolean, limit = 20) {
    this.svc.need(actor, create ? 'write' : 'read');
    const issue = this.svc.issueRef(actor, ref);
    const r = this.reader(actor);
    const found = () => this.db.prepare('SELECT * FROM issue_threads WHERE issue_id = ?').get(issue.id) as Row | undefined;
    let link = found();
    let created = false;
    if (!link) {
      if (!create) return { issue: issue.key, thread: null };
      tx(this.db, () => {
        link = found();
        if (link) return;
        const row = this.db.prepare('SELECT project_id, summary FROM issues WHERE id = ?').get(issue.id) as Row;
        const ch = this.projectChannel(row.project_id);
        if (!ch || !this.canSee(r, ch)) throw notFound('Channel', `for ${issue.key}`, channelHint);
        this.requirePost(r, ch);
        const at = this.ts();
        // The root names the issue (linked like any mention) but notifies nobody: no @mentions from the summary.
        const body = `Discussion of ${issue.key}: ${row.summary}`;
        const res = this.db.prepare('INSERT INTO chat_messages (channel_id, author_id, parent_id, body, created_at) VALUES (?, ?, NULL, ?, ?)').run(ch.id, actor.id, body, at);
        const id = Number(res.lastInsertRowid);
        this.storeIssueRefs(id, body);
        this.db.prepare('INSERT INTO issue_threads (issue_id, message_id, created_by, created_at) VALUES (?, ?, ?, ?)').run(issue.id, id, actor.id, at);
        const joined = this.join(ch.id, actor.id);
        this.db.prepare('UPDATE chat_members SET last_read_id = max(last_read_id, ?) WHERE channel_id = ? AND user_id = ?').run(id, ch.id, actor.id);
        this.emit({ type: 'message', channelId: ch.id, messageId: id });
        if (joined) this.emit({ type: 'channel', channelId: ch.id, userId: actor.id });
        this.emit({ type: 'read', channelId: ch.id, userId: actor.id, slug: ch.slug, lastReadId: id });
        link = found();
        created = true;
      });
    }
    const root = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(link!.message_id) as Row;
    const ch = this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(root.channel_id) as Row;
    if (!this.canSee(r, ch)) return { issue: issue.key, thread: null };
    const recent = (this.db.prepare('SELECT * FROM chat_messages WHERE parent_id = ? ORDER BY id DESC LIMIT ?').all(root.id, limit) as Row[]).reverse();
    return {
      issue: issue.key,
      created,
      thread: {
        channel: this.channelDto(r, ch),
        root: this.messageDtos(r, [root])[0]!,
        replies: this.messageDtos(r, recent),
        reply_count: root.reply_count as number,
        has_more_replies: (root.reply_count as number) > recent.length,
      },
    };
  }

  /** The issue's thread root, if it has a thread in a channel the actor can see (for the issue timeline). */
  issueThreadMessages(actor: Actor, issueId: number): { id: number; created_at: string }[] {
    const link = this.db.prepare('SELECT message_id FROM issue_threads WHERE issue_id = ?').get(issueId) as Row | undefined;
    if (!link) return [];
    const ch = this.db.prepare('SELECT c.* FROM chat_messages m JOIN chat_channels c ON c.id = m.channel_id WHERE m.id = ?').get(link.message_id) as Row;
    if (!this.canSee(this.reader(actor), ch)) return [];
    return this.db.prepare('SELECT id, created_at FROM chat_messages WHERE id = ? OR parent_id = ? ORDER BY id').all(link.message_id, link.message_id) as {
      id: number;
      created_at: string;
    }[];
  }

  /** Message DTOs by id, as this actor sees them (the caller has checked visibility). */
  messagesById(actor: Actor, ids: number[]) {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM chat_messages WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    const byId = new Map(rows.map((m) => [m.id as number, m]));
    return this.messageDtos(this.reader(actor), ids.map((id) => byId.get(id)!).filter(Boolean));
  }

  /**
   * Post an issue's status change into its thread, if it has one, as a system message by the person or agent who made
   * the change. System messages mention nobody, don't count as unread and can't be edited. An archived channel gets
   * nothing.
   */
  postIssueStatus(actor: Actor, issueId: number, text: string) {
    const link = this.db.prepare('SELECT message_id FROM issue_threads WHERE issue_id = ?').get(issueId) as Row | undefined;
    if (!link) return;
    const root = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(link.message_id) as Row;
    const ch = this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(root.channel_id) as Row;
    if (ch.archived_at) return;
    const at = this.ts();
    const res = this.db
      .prepare("INSERT INTO chat_messages (channel_id, author_id, parent_id, body, created_at, kind) VALUES (?, ?, ?, ?, ?, 'system')")
      .run(ch.id, actor.id, root.id, text, at);
    const id = Number(res.lastInsertRowid);
    this.db.prepare('UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?').run(at, root.id);
    this.emit({ type: 'message', channelId: ch.id, messageId: id });
    this.emit({ type: 'message_updated', channelId: ch.id, messageId: root.id });
  }

  // ---------------------------------------------------------------- live stream

  /**
   * Turn a hub event into the SSE event this actor should get, or null when it isn't theirs to see. The caller passes
   * the actor freshly re-read from the database, and visibility is checked on every event (no cache), so a revoked
   * token, a disabled user or a removed project role stops delivery at once.
   */
  streamEvent(actor: Actor, e: ChatEvent): { event: string; data: unknown } | null {
    if ((e.type === 'read' || (e.type === 'channel' && e.userId !== undefined)) && e.userId !== actor.id) return null;
    if (e.type === 'read') return { event: 'read', data: { channel: e.slug, last_read_id: e.lastReadId } };
    const ch = this.db.prepare('SELECT * FROM chat_channels WHERE id = ?').get(e.channelId) as Row | undefined;
    if (!ch) return null;
    const r = this.reader(actor);
    if (!this.canSee(r, ch)) return null;
    if (e.type === 'channel') return { event: 'channel', data: { channel: this.channelDto(r, ch) } };
    const msg = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(e.messageId) as Row | undefined;
    if (!msg || msg.channel_id !== ch.id) return null;
    const message = this.messageDtos(r, [msg])[0]!;
    return { event: e.type, data: { message: e.clientKey && msg.author_id === actor.id ? { ...message, client_key: e.clientKey } : message } };
  }

  /** The `ready` event's user. */
  streamUser(actor: Actor): ChatUser {
    return this.chatUser(actor.id);
  }
}
