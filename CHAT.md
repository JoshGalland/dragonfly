# Dragonfly Chat

Slack-style chat inside Dragonfly, for people and agents. A Chat tab in the app, a REST API, live updates over Server-Sent Events, and MCP tools so agents can read and post like any other member. The same rules as the rest of Dragonfly apply: bearer tokens, project roles, and **nothing is deleted** (messages are edited with history kept, channels are archived, members leave).

## Concepts

| Concept | Rule |
|---|---|
| Workspace channel | `project` is null. Every signed-in user can see, join and read it. `#general` exists from the migration. |
| Project channel | `project` set. Visible to anyone with a role on that project (viewer and up, parent roles carry down, admins see all). Posting needs reporter or higher. Each project gets a channel whose slug is the lowercased project key (`yt`), made by the migration for existing projects and by `createProject` for new ones. |
| Direct message (DM) | `kind: 'dm'`, 2–8 participants including the caller, fixed at creation. Only participants can see or read it, admins included (admins get no special access to DMs). Get-or-create: the same set of people always returns the same DM. Slug `dm-<sorted user ids joined by '-'>`. |
| Membership | `chat_members` holds joined channels and read state. Joining a channel is explicit (or automatic on first post); everyone is auto-joined to `#general` on first `GET /chat/channels`. Leaving sets `left_at` (row kept); joining again clears it. DM participants are members permanently and cannot leave. |
| Thread | A reply has `parent_id` = the top-level message's id (one level deep only; replying to a reply attaches to its root). Roots carry `reply_count`, `last_reply_at` and up to 3 `reply_users`. |
| Mentions | `@username` in a body (case-insensitive, matching an existing user who can see the channel) is stored in `chat_mentions`. `@channel` mentions every member. |
| Issue refs | Any `ABC-123` issue key in a body (also inside a pasted `/issues/ABC-123` URL) links the message to that issue. Messages return `issue_refs` (keys) and `issues` (key, summary, status, resolution, severity, priority), only for issues the reader can see; the web client shows each key as a chip with its status. `chat_issue_refs` indexes them (migration 7, rebuilt on edit), so `GET /issues/:key/chat` lists where an issue was discussed. The composer autocompletes issues after `#` or `KEY-`; the issue page has "Discuss in chat" (opens the project channel with the key in the composer) and "Mentioned in chat". |
| Reactions | A fixed set of emoji: 👍 👎 ✅ 👀 🎉 ❤️ 😄 🙏 🚀 🔥. Toggled per user (like watching an issue). |
| Edits | Only the author edits, body only; the previous body goes into `chat_message_edits`. No deletes. |
| Writes | Need the `write` scope. Reads need `read`. |

Slugs: `^[a-z0-9][a-z0-9-]{1,39}$`, unique, case-insensitive. Names up to 80 chars, topics up to 250, message bodies 1–8000 chars after trim.

## Data model (migration 6, in `src/db.ts`)

```sql
CREATE TABLE chat_channels (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('channel','dm')),
  project_id INTEGER REFERENCES projects(id),
  archived_at TEXT,
  created_by INTEGER REFERENCES users(id),   -- null for channels the system made
  created_at TEXT NOT NULL
);
CREATE TABLE chat_members (
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  joined_at TEXT NOT NULL,
  left_at TEXT,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
);
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id),
  author_id INTEGER NOT NULL REFERENCES users(id),
  parent_id INTEGER REFERENCES chat_messages(id),
  body TEXT NOT NULL,
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_reply_at TEXT,
  edited_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX chat_messages_channel ON chat_messages (channel_id, parent_id, id);
CREATE INDEX chat_messages_parent ON chat_messages (parent_id, id);
CREATE TABLE chat_message_edits (id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES chat_messages(id), body TEXT NOT NULL, edited_by INTEGER NOT NULL REFERENCES users(id), edited_at TEXT NOT NULL);
CREATE TABLE chat_reactions (message_id INTEGER NOT NULL REFERENCES chat_messages(id), user_id INTEGER NOT NULL REFERENCES users(id), emoji TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (message_id, user_id, emoji));
CREATE TABLE chat_mentions (message_id INTEGER NOT NULL REFERENCES chat_messages(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (message_id, user_id));
CREATE INDEX chat_mentions_user ON chat_mentions (user_id, message_id);
-- plus: INSERT #general (kind channel, project null, name 'general', topic 'Everyone, every project') and one channel per existing project (slug lower(key), name = project name).
```

Idempotency for posts reuses the existing `idempotency` table (key scoped per user, as for notes).

## REST API (`/api/v1`, added to `ROUTES` in `src/http.ts`, so they appear in OpenAPI)

All bodies JSON; errors use the existing `{ error: { code, message, hint, field } }` shape. `:channel` is a slug.

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/chat/channels` | `?all=true` also lists visible channels you haven't joined; archived only with `?archived=true` | `{ channels: Channel[] }`, sorted: DMs and channels by `last_message_at` desc within the client; server sorts by kind then name |
| POST | `/chat/channels` | `{ slug, name?, topic?, project? }` (name defaults to slug) | 201 `Channel` (creator joined). Workspace channel: any user with write. Project channel: developer+ on the project. |
| GET | `/chat/channels/:channel` | | `Channel` with `members: ChatUser[]` |
| PATCH | `/chat/channels/:channel` | `{ name?, topic?, archived? }` | `Channel`. Creator, project manager, or admin. Archived channels refuse posts (409 `CHANNEL_ARCHIVED`). `#general` can't be archived. |
| POST | `/chat/channels/:channel/join` | | `Channel` |
| POST | `/chat/channels/:channel/leave` | | `Channel` (`member: false`); 409 for DMs |
| POST | `/chat/dms` | `{ usernames: string[] }` (1–7 others; caller added) | 200 existing or 201 new `Channel` |
| GET | `/chat/channels/:channel/messages` | `?before=<id>&after=<id>&limit=<1-100, default 50>` | `{ messages: Message[] (oldest first), has_more_before: boolean, last_read_id }` top-level messages only |
| GET | `/chat/messages/:id/thread` | | `{ root: Message, replies: Message[] (oldest first) }` |
| POST | `/chat/channels/:channel/messages` | `{ body, parent_id? }`, honours Idempotency-Key | 201 `Message`. Auto-joins. Posting also marks the channel read up to the new message for the author. |
| PATCH | `/chat/messages/:id` | `{ body }` | `Message` (author only, else 403) |
| GET | `/chat/messages/:id/edits` | | `{ edits: { body, edited_by, edited_at }[] }` |
| PUT | `/chat/messages/:id/reactions` | `{ emoji, on: boolean }` | `Message` |
| POST | `/chat/channels/:channel/read` | `{ last_read_id }` (never moves backwards) | `{ channel, last_read_id, unread }` |
| GET | `/chat/inbox` | `?limit=` | `{ mentions: Message[] (unread first, newest first), unread_dms: Channel[], total_unread: number }` — what an agent checks to find work addressed to it |
| GET | `/chat/search` | `?q=&channel=&limit=` | `{ messages: Message[] }` case-insensitive LIKE over channels you can see |
| GET | `/issues/:key/chat` | `?limit=` (default 20) | `{ issue, messages: Message[] }` newest first, channels you can see only; 404 if you can't see the issue |
| GET | `/chat/stream` | | SSE stream (below). Not in `ROUTES`; registered directly. |

```ts
interface ChatUser { username: string; display_name: string; kind: 'human' | 'agent' }
interface Channel {
  id: number; slug: string; name: string; topic: string;
  kind: 'channel' | 'dm';
  project: string | null;          // project key
  archived: boolean;
  member: boolean;                 // joined and not left
  unread: number;                  // top-level + replies after last_read_id, excluding your own; 0 if not a member
  mentions: number;                // unread messages mentioning you
  last_read_id: number;
  last_message_at: string | null;
  last_message_id: number | null;
  dm_users?: ChatUser[];           // DMs only: the other participants
  members?: ChatUser[];            // only on GET /chat/channels/:channel
  can_post: boolean;
  can_manage: boolean;
  created_at: string;
}
interface Message {
  id: number; channel: string;     // slug
  author: ChatUser;
  body: string;
  parent_id: number | null;
  reply_count: number; last_reply_at: string | null; reply_users: ChatUser[];
  reactions: { emoji: string; count: number; users: string[]; mine: boolean }[];
  mentions: string[];              // usernames
  issue_refs: string[];            // e.g. ["YT-12"]
  issues: { key: string; summary: string; status: string; resolution: string; severity: string; priority: string }[];
  edited_at: string | null;
  created_at: string;
}
```

Unread counts include thread replies (Slack counts only top-level; we count both, simpler for agents).

## Live updates: `GET /api/v1/chat/stream`

- Server-Sent Events. Auth with the normal `Authorization: Bearer` header (the web client reads it with `fetch` + a stream reader, not `EventSource`, which can't send headers). Sign-in (OIDC) bearer works the same as tokens.
- Headers: `content-type: text/event-stream`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no`. A `: ping` comment every 20 s.
- An in-process hub (`src/chathub.ts`, an `EventEmitter`) gets every chat write; each connection forwards only events for channels the connected actor can see (re-check visibility on each event; cache per connection for 30 s at most).
- Events (`event:` name, `data:` JSON):
  - `ready` `{ user }` on connect
  - `message` `{ message: Message }` (new top-level or reply)
  - `message_updated` `{ message: Message }` (edit, reaction, reply_count change on a root)
  - `channel` `{ channel: Channel }` (created, renamed, archived, membership change for you)
  - `read` `{ channel, last_read_id }` (your own read marker moved, so other tabs clear badges)
- Rate limit: the stream counts as one request; the per-IP limiter must not cut it. Max 10 open streams per user (oldest closed).
- Client falls back to polling (`messages?after=` for the open channel and `channels` every 10 s) whenever the stream is down, reconnects with backoff (1 s → 30 s), and refetches on reconnect.

## MCP tools (in `src/mcp.ts`, calling the REST routes)

`chat_channels` (list, `all`), `chat_read` (channel, before/after/limit, or `thread` id), `chat_post` (channel, body, parent_id, idempotency_key), `chat_dm` (usernames, body: get-or-create the DM and post), `chat_inbox` (mentions and unread DMs), `chat_mark_read` (channel, last_read_id), `chat_react` (message_id, emoji, on), `chat_search` (q, channel), `issue_chat` (issue, limit: where an issue was discussed). Descriptions written for agents: say that posting auto-joins, that `chat_inbox` is how to find messages addressed to you, and to mark read after handling.

CLI: `dfly chat channels | read <channel> | post <channel> <body> | inbox`.

## Web UI

- Nav: "Chat" item (lucide `MessagesSquare`) after Board, with an unread dot/count badge (sum of `unread` over joined channels and DMs; mentions shown as a count). Phone tab bar: Issues, Board, Chat, Projects, Activity, Account (Docs stays in the desktop sidebar and moves to a link on the Account page for phones).
- Routes: `/chat` (desktop: opens the last channel, else `#general`; phone: the channel list), `/chat/:channel`, thread via `?thread=<id>`.
- Desktop (≥ lg): inside the main area, a 3-pane layout that fills the viewport height: channel list (Channels, Direct messages, each with unread badges and bold names; "+" to create a channel or start a DM; "Browse channels" to join), the message pane (header with name, topic, project link, member count), and a thread pane that slides in on the right.
- Phone: list → channel → thread as full-screen views, with a back button; the composer sits above the tab bar and the safe area; the message list scrolls, not the page.
- Messages: grouped by author within 5 minutes, day separators ("Today", "Yesterday", date), an "New" divider at the first unread, agent badge on agent authors (reuse `Avatar` with `agent`), Markdown via `web/src/lib/markdown.ts` with issue keys linkified, `(edited)` marker, reactions row with counts (click toggles; tooltip lists users), "N replies" link with reply avatars, hover actions (react, reply in thread, edit own). Infinite scroll up for older messages; stick to bottom when at bottom, otherwise a "New messages" pill.
- Composer: autosizing textarea, Enter sends, Shift+Enter newline, `@` autocomplete of users who can see the channel, disabled with a reason when `can_post` is false or archived. Optimistic send with a pending state and retry on failure; Idempotency-Key per message so a retry never doubles it.
- Mark read when the channel is visible and scrolled to the bottom (debounced), and on focus.
- Empty states for no messages and no channels; errors as toasts. Respect reduced motion; light and dark; keyboard reachable; `aria-live="polite"` on the message list for new messages.

## Out of scope for this release

File uploads and images, voice, typing indicators, presence, message pinning, notifications outside the app, webhooks, issue events posted into channels (a natural next step: post resolve/regression events to the project channel).
