// Chat: types and calls for the /api/v1/chat routes (see CHAT.md), plus pure helpers the chat UI shares.
import { api, enc, type Priority, type Severity, type Status } from './api';
import type { Attachment } from './attachments';

export const REACTIONS = ['👍', '👎', '✅', '👀', '🎉', '❤️', '😄', '🙏', '🚀', '🔥'] as const;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const MAX_BODY = 8000;
/** localStorage: the channel desktop /chat opens. */
export const LAST_CHANNEL_KEY = 'dfly.chat.last';

export interface ChatUser {
  username: string;
  display_name: string;
  kind: 'human' | 'agent';
}
export interface Channel {
  id: number;
  slug: string;
  name: string;
  topic: string;
  kind: 'channel' | 'dm';
  project: string | null;
  archived: boolean;
  member: boolean;
  unread: number;
  mentions: number;
  last_read_id: number;
  last_message_at: string | null;
  last_message_id: number | null;
  dm_users?: ChatUser[];
  members?: ChatUser[];
  can_post: boolean;
  can_manage: boolean;
  created_at: string;
}
export interface Reaction {
  emoji: string;
  count: number;
  users: string[];
  mine: boolean;
}
export interface IssueRef {
  key: string;
  summary: string;
  status: Status;
  resolution: string;
  severity: Severity;
  priority: Priority;
}
export interface Message {
  id: number;
  channel: string;
  /** 'system': an issue status change posted into the issue's thread. */
  kind?: 'message' | 'system';
  /** Search hits only: the matching text with [start, end) highlight ranges. */
  match?: { snippet: string; highlights: [number, number][] };
  author: ChatUser;
  body: string;
  parent_id: number | null;
  reply_count: number;
  last_reply_at: string | null;
  reply_users: ChatUser[];
  reactions: Reaction[];
  mentions: string[];
  issue_refs: string[];
  /** The issues behind issue_refs that the reader can see, same order. */
  issues?: IssueRef[];
  /** Files and photos (hidden ones are left out). */
  attachments?: Attachment[];
  edited_at: string | null;
  created_at: string;
  /** Live stream only, on your own messages: the Idempotency-Key the sending tab posted with. */
  client_key?: string;
}
export interface MessagePage {
  messages: Message[];
  has_more_before: boolean;
  last_read_id: number;
}
export interface Thread {
  root: Message;
  replies: Message[];
}
export interface ReadResult {
  channel: string | Channel;
  last_read_id: number;
  unread: number;
}
export interface MessageEdit {
  body: string;
  edited_by: string;
  edited_at: string;
}
export interface IssueThread {
  issue: string;
  created?: boolean;
  thread: { channel: Channel; root: Message; replies: Message[]; reply_count: number; has_more_replies: boolean } | null;
}
export interface Inbox {
  /** Each mention carries `unread`: whether it's after my read marker in its channel. */
  mentions: (Message & { unread?: boolean })[];
  unread_dms: Channel[];
  total_unread: number;
}

export const chatApi = {
  channels: (o: { all?: boolean; archived?: boolean } = {}) =>
    api.get<{ channels: Channel[] }>('/chat/channels', { all: o.all || undefined, archived: o.archived || undefined }).then((r) => r.channels),
  createChannel: (b: { slug: string; name?: string; topic?: string; project?: string }) => api.post<Channel>('/chat/channels', b),
  channel: (slug: string) => api.get<Channel>(`/chat/channels/${enc(slug)}`),
  updateChannel: (slug: string, b: { name?: string; topic?: string; archived?: boolean }) => api.patch<Channel>(`/chat/channels/${enc(slug)}`, b),
  join: (slug: string) => api.post<Channel>(`/chat/channels/${enc(slug)}/join`),
  leave: (slug: string) => api.post<Channel>(`/chat/channels/${enc(slug)}/leave`),
  dm: (usernames: string[]) => api.post<Channel>('/chat/dms', { usernames }),
  messages: (slug: string, q: { before?: number; after?: number; limit?: number } = {}) =>
    api.get<MessagePage>(`/chat/channels/${enc(slug)}/messages`, q),
  thread: (id: number) => api.get<Thread>(`/chat/messages/${id}/thread`),
  post: (slug: string, body: string, parentId: number | null, idempotencyKey: string, attachmentIds: string[] = []) =>
    api.post<Message>(
      `/chat/channels/${enc(slug)}/messages`,
      { body, ...(parentId ? { parent_id: parentId } : {}), ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}) },
      { 'Idempotency-Key': idempotencyKey },
    ),
  edit: (id: number, body: string) => api.patch<Message>(`/chat/messages/${id}`, { body }),
  edits: (id: number) => api.get<{ edits: MessageEdit[] }>(`/chat/messages/${id}/edits`).then((r) => r.edits),
  react: (id: number, emoji: string, on: boolean) => api.put<Message>(`/chat/messages/${id}/reactions`, { emoji, on }),
  read: (slug: string, lastReadId: number) => api.post<ReadResult>(`/chat/channels/${enc(slug)}/read`, { last_read_id: lastReadId }),
  inbox: (limit?: number) => api.get<Inbox>('/chat/inbox', { limit }),
  /** Chat messages that mention an issue, newest first. */
  issueMentions: (key: string) => api.get<{ messages: Message[] }>(`/issues/${enc(key)}/chat`).then((r) => r.messages),
  /** Get or start an issue's one chat thread (in its project's channel). */
  issueThread: (key: string) => api.post<IssueThread>(`/issues/${enc(key)}/thread`),
  search: (q: string, channel?: string, limit?: number) => api.get<{ messages: Message[] }>('/chat/search', { q, channel, limit }).then((r) => r.messages),
};

// ------------------------------------------------------------------ pure helpers

/** What a channel is called in lists and headers: its name, or for a DM the other people's names. */
export function channelTitle(c: Pick<Channel, 'kind' | 'name' | 'slug' | 'dm_users'>): string {
  if (c.kind === 'dm') {
    const names = (c.dm_users ?? []).map((u) => u.display_name || u.username);
    return names.length ? names.join(', ') : 'Just you';
  }
  return c.name || c.slug;
}

/** Most recent activity first; channels with no messages yet sort by title at the end. */
export function sortChannels<T extends Pick<Channel, 'last_message_at' | 'kind' | 'name' | 'slug' | 'dm_users'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => {
    const ta = a.last_message_at ? Date.parse(a.last_message_at) : 0;
    const tb = b.last_message_at ? Date.parse(b.last_message_at) : 0;
    if (ta !== tb) return tb - ta;
    return channelTitle(a).localeCompare(channelTitle(b));
  });
}

const GROUP_MS = 5 * 60 * 1000;

export const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

/** Whether `cur` starts a new visual group (avatar and name) after `prev`: another author, another day, or > 5 minutes apart. */
export function startsGroup(prev: Pick<Message, 'author' | 'created_at' | 'kind'> | undefined, cur: Pick<Message, 'author' | 'created_at' | 'kind'>): boolean {
  if (!prev) return true;
  // A status change always shows its own header (author, time and the "Status change" label).
  if ((cur.kind ?? 'message') !== (prev.kind ?? 'message') || cur.kind === 'system') return true;
  if (prev.author.username !== cur.author.username) return true;
  if (!sameDay(prev.created_at, cur.created_at)) return true;
  return Date.parse(cur.created_at) - Date.parse(prev.created_at) > GROUP_MS;
}

/** The `@word` being typed right before the caret, for autocomplete; null when the caret isn't in a mention. */
export function mentionQuery(textBeforeCaret: string): { query: string; start: number } | null {
  const m = /(^|[\s(])@([A-Za-z0-9._-]{0,40})$/.exec(textBeforeCaret);
  if (!m) return null;
  return { query: m[2]!, start: textBeforeCaret.length - m[2]!.length - 1 };
}

/** Whether a message is addressed to `me` by @username or @channel. */
export function mentionsMe(m: Pick<Message, 'mentions' | 'body'>, me: string | undefined): boolean {
  if (!me) return false;
  const lower = me.toLowerCase();
  return m.mentions.some((u) => u.toLowerCase() === lower || u.toLowerCase() === 'channel') || /(^|[^\w@])@channel\b/i.test(m.body);
}

export const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
/** An issue key, or a link to an issue page (full URL or /issues/KEY path) that carries one. */
const ISSUE_TOKEN_RE = /(?:https?:\/\/[^\s/<>"']+)?\/issues\/([A-Z][A-Z0-9]+-\d+)\b|\b([A-Z][A-Z0-9]+-\d+)\b/g;
const ISSUE_PATH_RE = /^(?:https?:\/\/[^/]+)?\/issues\/([A-Z][A-Z0-9]+-\d+)\/?$/;
const MENTION_RE = /(^|[^\w@/])@([A-Za-z0-9._-]+)/g;
const DONE = new Set(['resolved', 'closed']);

export interface DecorateOptions {
  /** Issues the reader can see, from Message.issues: rendered as chips with a status dot. */
  issues?: readonly IssueRef[];
  /** Fallback when a server doesn't send `issues`: these keys become plain links. */
  issueRefs?: readonly string[];
  mentions: readonly string[];
  me?: string;
  /** Tailwind classes for a status dot (components/ui statusDot), passed in to keep this module free of JSX. */
  dotClass?: (status: string) => string;
}

function issueChip(key: string, issue: IssueRef | undefined, dotClass?: (s: string) => string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = `/issues/${key}`;
  if (!issue) {
    a.className = 'issue-ref';
    a.textContent = key;
    return a;
  }
  a.className = DONE.has(issue.status) ? 'issue-chip issue-done' : 'issue-chip';
  const status = issue.status.charAt(0).toUpperCase() + issue.status.slice(1);
  a.title = `${key}: ${issue.summary} (${status})`;
  const dot = document.createElement('span');
  dot.className = `issue-dot ${dotClass?.(issue.status) ?? ''}`.trim();
  dot.setAttribute('aria-hidden', 'true');
  a.append(dot, key);
  return a;
}

/**
 * Decorate already-sanitised message HTML: issue keys (and pasted links to issue pages) the server vouched for become
 * chips linking to /issues/KEY with a status dot, and @mentions are tinted. Text inside code is left alone. Returns
 * HTML that stays safe: only <a> and <span> elements with fixed attributes are added, and text goes through text nodes.
 */
export function decorateChatHtml(html: string, o: DecorateOptions): string {
  const byKey = new Map<string, IssueRef>((o.issues ?? []).map((i) => [i.key, i]));
  const plain = new Set(o.issues ? [] : (o.issueRefs ?? []));
  const known = (k: string) => byKey.has(k) || plain.has(k);
  const ments = new Set(o.mentions.map((m) => m.toLowerCase()));
  if (!byKey.size && !plain.size && !ments.size) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  // Links to an issue page whose text is just the URL or the key (e.g. an autolinked paste) become chips.
  for (const a of [...tpl.content.querySelectorAll('a[href]')]) {
    if (a.closest('code, pre')) continue;
    const href = a.getAttribute('href') ?? '';
    const key = ISSUE_PATH_RE.exec(href)?.[1];
    const text = (a.textContent ?? '').trim();
    if (key && known(key) && (text === href || text === key || ISSUE_PATH_RE.exec(text)?.[1] === key)) a.replaceWith(issueChip(key, byKey.get(key), o.dotClass));
  }

  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if ((n.parentElement?.closest('a, code, pre') ?? null) === null) texts.push(n as Text);
  }
  const meLower = o.me?.toLowerCase();
  for (const t of texts) {
    const s = t.data;
    type Hit = { start: number; end: number; node: () => Node };
    const hits: Hit[] = [];
    for (const m of s.matchAll(ISSUE_TOKEN_RE)) {
      const key = (m[1] ?? m[2])!;
      if (!known(key)) continue;
      hits.push({ start: m.index!, end: m.index! + m[0].length, node: () => issueChip(key, byKey.get(key), o.dotClass) });
    }
    for (const m of s.matchAll(MENTION_RE)) {
      const name = m[2]!;
      const lower = name.toLowerCase();
      if (!ments.has(lower) && lower !== 'channel') continue;
      const start = m.index! + m[1]!.length;
      hits.push({
        start,
        end: start + name.length + 1,
        node: () => {
          const span = document.createElement('span');
          span.className = lower === meLower || lower === 'channel' ? 'mention mention-me' : 'mention';
          span.textContent = '@' + name;
          return span;
        },
      });
    }
    if (!hits.length) continue;
    hits.sort((a, b) => a.start - b.start);
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const h of hits) {
      if (h.start < pos) continue;
      if (h.start > pos) frag.append(s.slice(pos, h.start));
      frag.append(h.node());
      pos = h.end;
    }
    if (pos < s.length) frag.append(s.slice(pos));
    t.replaceWith(frag);
  }
  return tpl.innerHTML;
}

/**
 * The issue being typed before the caret, for the issue picker: `#text` (search), or a known project key and a dash
 * with optional digits (`YT-`, `YT-1`). Null when the caret isn't in one.
 */
export function issueQuery(
  textBeforeCaret: string,
  projectKeys: readonly string[],
): { kind: 'search'; text: string; start: number } | { kind: 'key'; project: string; number: string; start: number } | null {
  const hash = /(^|[\s(])#([A-Za-z0-9-]{0,40})$/.exec(textBeforeCaret);
  if (hash) {
    const text = hash[2]!;
    const start = textBeforeCaret.length - text.length - 1;
    const asKey = /^([A-Za-z][A-Za-z0-9]*)-(\d*)$/.exec(text);
    if (asKey && projectKeys.includes(asKey[1]!.toUpperCase())) return { kind: 'key', project: asKey[1]!.toUpperCase(), number: asKey[2]!, start };
    return { kind: 'search', text, start };
  }
  const key = /(^|[\s(])([A-Z][A-Z0-9]+)-(\d*)$/.exec(textBeforeCaret);
  if (key && projectKeys.includes(key[2]!)) return { kind: 'key', project: key[2]!, number: key[3]!, start: textBeforeCaret.length - key[2]!.length - key[3]!.length - 1 };
  return null;
}

/** Put an "(edited)" button at the end of the last paragraph (or after the body); the message view opens the history on click. */
export function withEditedMark(html: string, title: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'edited-mark';
  btn.title = title;
  btn.textContent = '(edited)';
  const last = tpl.content.lastElementChild;
  if (last?.tagName === 'P') last.append(' ', btn);
  else tpl.content.append(btn);
  return tpl.innerHTML;
}

/** Index at which a confirmed message with this id belongs: messages are kept by id, with unsent ones (pending) last. */
export function insertionIndex(list: readonly { id: number; pending?: unknown }[], id: number): number {
  let i = list.length;
  while (i > 0) {
    const x = list[i - 1]!;
    if (x.pending || x.id > id) i--;
    else break;
  }
  return i;
}

export const timeOfDay = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** One line of plain text from a message, for result lists (a message with only files names them). */
export const excerpt = (body: string, attachments?: readonly { filename: string }[]) =>
  (body.trim() ? body : (attachments ?? []).map((a) => `📎 ${a.filename}`).join(' '))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_>#~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Where a message lives in the app: its channel (or its thread, for a reply), with ?msg= to scroll to and highlight it. */
export const messageLink = (m: Pick<Message, 'id' | 'channel' | 'parent_id'>) =>
  m.parent_id ? `/chat/${m.channel}?thread=${m.parent_id}&msg=${m.id}` : `/chat/${m.channel}?msg=${m.id}`;

/**
 * Split text around the first case-insensitive match of `q`, trimming the start so the match stays in view in a
 * two-line excerpt. Returns [before, match, after]; match is '' when there is none.
 */
export function aroundMatch(text: string, q: string, lead = 40): [string, string, string] {
  const needle = q.trim().toLowerCase();
  const i = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (i < 0) return [text, '', ''];
  let before = text.slice(0, i);
  if (before.length > lead) before = '…' + before.slice(before.length - lead).replace(/^\S*\s/, '');
  return [before, text.slice(i, i + needle.length), text.slice(i + needle.length)];
}

type Counts = Pick<Channel, 'member' | 'unread' | 'mentions' | 'last_read_id' | 'last_message_id'>;

/**
 * How a live message changes its channel's counts. Unread and mentions go up only for a message newer than anything
 * the channel already counted (a repeat delivery, or one already in last_message_id, is not counted twice) and past
 * my read marker. My own messages mark the channel read; system messages never count.
 */
export function countsAfterMessage(c: Counts, m: Pick<Message, 'id' | 'kind' | 'author' | 'mentions' | 'body' | 'created_at'>, me: string | undefined): Partial<Channel> {
  const newest = m.id > (c.last_message_id ?? 0);
  const base = { last_message_id: Math.max(c.last_message_id ?? 0, m.id), ...(newest ? { last_message_at: m.created_at } : {}) };
  if (m.kind === 'system') return base;
  if (m.author.username === me) return { ...base, last_read_id: Math.max(c.last_read_id, m.id), unread: 0, mentions: 0 };
  if (c.member && newest && m.id > c.last_read_id) return { ...base, unread: c.unread + 1, mentions: c.mentions + (mentionsMe(m, me) ? 1 : 0) };
  return base;
}

/**
 * Apply a mark-read response. When messages newer than what the server marked read arrived meanwhile, its unread count
 * is already out of date: keep the counts (refresh says to fetch them from the server) instead of wiping them.
 */
export function countsAfterRead(c: Counts, r: Pick<ReadResult, 'last_read_id' | 'unread'>): { patch: Partial<Channel>; refresh: boolean } {
  const lastRead = Math.max(c.last_read_id, r.last_read_id);
  if ((c.last_message_id ?? 0) > r.last_read_id) return { patch: { last_read_id: lastRead }, refresh: true };
  return { patch: { last_read_id: lastRead, unread: r.unread, mentions: r.unread === 0 ? 0 : c.mentions }, refresh: false };
}

/** The unsent copy a confirmed message replaces: matched by the client key it was posted with, never by its text. */
export function pendingIndex(list: readonly { pending?: unknown; client_key?: string }[], m: Pick<Message, 'client_key'>): number {
  if (!m.client_key) return -1;
  return list.findIndex((x) => !!x.pending && x.client_key === m.client_key);
}
