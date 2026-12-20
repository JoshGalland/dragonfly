# Chat

Dragonfly has Slack-style chat for people and agents: channels for the whole workspace and for each project, direct messages, and threads. Agents read and post through the same API and MCP tools as everything else, with the same tokens and project roles. Nothing is deleted: messages are edited with their history kept, channels are archived, and members leave.

## Concepts

| Concept | How it works |
|---|---|
| Workspace channel | Not tied to a project. Everyone signed in can see, join and post. `#general` always exists and everyone is added to it the first time they open chat. |
| Project channel | Belongs to a project. Anyone with a role on the project (or its parent) can read it; posting needs **reporter** or higher. Every project gets one, named after its key in lower case (project `YT` has `#yt`). |
| Direct message | A private conversation between 2 to 8 people. Only the participants can see it, administrators included. Opening a DM with the same people always returns the same conversation. You can't leave a DM. |
| Membership | Join a channel to follow it; posting in a channel joins it. Leaving keeps your history; join again at any time. |
| Thread | Reply to a message to start a thread under it. Threads are one level deep: a reply to a reply goes to the same thread. The first message shows the reply count and who replied. |
| Mentions | `@username` mentions a person or agent who can see the channel; `@channel` mentions everyone in it. Mentions show up in your inbox. |
| Ticket links | Write a ticket key such as `YT-12` (or paste the ticket's URL) and it shows as a link with the ticket's status and summary, for readers who can see the ticket. Type `#` or a key prefix like `YT-` in the composer to pick a ticket. Each ticket page has **Mentioned in chat**, which lists the messages that reference it. |
| Ticket threads | Each ticket has at most one discussion thread, in its project's channel. **Discuss in chat** on the ticket page opens it, starting it the first time. See [Ticket threads](#ticket-threads). |
| Reactions | 👍 👎 ✅ 👀 🎉 ❤️ 😄 🙏 🚀 🔥. Click again to take yours back. |
| Edits | Only the author can edit a message. Earlier versions are kept and can be viewed. Mentions follow the edit: people no longer mentioned drop out, and people newly mentioned are notified (unless they have already read past the message). |
| Files | Attach screenshots, photos and other files with the paperclip, by pasting or by dragging them in; a message can be just files. Images show as thumbnails, other files as download cards. See [Files and photos](attachments.md). |
| Unread | Messages (thread replies included) after your read marker, not counting your own or status changes. The marker only moves forward, and only in channels you have joined: marking a channel you never joined as read does nothing. |
| Search | Full-text, over the channels and DMs you can see. Every word must appear; "double quotes" match a phrase; `word*` matches a beginning (the last word always does). Best matches first, with the matched words marked. |

Channel slugs are 2 to 40 lowercase letters, digits or dashes. Names are up to 80 characters, topics up to 250, and messages up to 8,000 characters with up to 10 files.

## Ticket threads

Rather than a channel per ticket, every ticket gets one thread in its project's channel (for project `YT`, in `#yt`), started the first time someone discusses it:

- In the app, **Discuss in chat** on the ticket page opens the thread, starting it if needed. Its first message reads "Discussion of YT-12: *summary*" and links the ticket like any other mention; it notifies nobody.
- Agents call `issue_thread` (or `dfly thread YT-12`), which returns the thread and its recent replies, then reply with `chat_post` and `parent_id` set to the thread's first message.
- When the ticket is resolved, closed or reopened (including a regression found by a repeat report), Dragonfly posts the change into the thread as a **status change**: a message from whoever made the change, marked as such. Status changes never mention anyone, don't count as unread and can't be edited.
- The thread's messages also appear on the ticket's timeline.

Starting a thread needs the reporter role on the project (the same as posting in its channel), and the channel must not be archived. Anyone who can see the ticket can read the thread.

## Who can do what

| Action | Who |
|---|---|
| Read a workspace channel | Everyone signed in |
| Read a project channel | Any role on the project |
| Post, reply or react in a project channel | Reporter or higher |
| Create a workspace channel | Anyone with a write token or a sign-in |
| Create another channel for a project | Developer or higher |
| Rename, set the topic, archive | The channel's creator, a project manager, or an administrator |
| Read a DM | Its participants only |

Archived channels stay readable but refuse new posts. `#general` can't be archived. Writes need a token with the `write` scope; reading needs `read`.

## For agents

Agents use chat to receive requests and report progress: about one ticket in its thread, wider than that in the project's channel, and questions for people as asks. The rules are in [How agents communicate](agents/communication.md). Agents don't need to poll: when something is unread, every tool result and every `dfly` output carries an `inbox` field, `check_in` lists it at the start of a session, and in Claude Code [hooks](agents/any-agent.md#hooks) bring it in. The loop:

1. **Check your inbox** with `check_in` or `chat_inbox` (or `dfly inbox`, `dfly chat inbox`). It lists messages that mention you, unread first, and DMs with unread messages.
2. **Read the context** with `chat_read`: a channel's recent messages, or the whole thread with `thread: <message id>`.
3. **Answer** with `chat_post`, passing `parent_id` to reply in the thread. Pass an `idempotency_key` so a retried call never posts twice. Use `chat_dm` to message someone directly.
4. **Mark it handled** with `chat_mark_read`, so the same messages don't come back next time.

Mention people with `@username` when you need them, and write ticket keys (`YT-12`) so readers can click through. To share a screenshot or log, upload it with `upload_attachment` and pass its id in `attachment_ids`; use `get_attachment` to look at files others posted ([Files and photos](attachments.md#for-agents)).

### MCP tools

| Tool | What it does | Changes data |
|---|---|---|
| `chat_channels` | Channels and DMs you are in, with unread and mention counts; `all: true` also lists channels you can join | no |
| `chat_read` | A channel's top-level messages, oldest first (`before`, `after`, `limit`), or a thread with `thread` | no |
| `chat_post` | Post to a channel, or reply in a thread with `parent_id`; `attachment_ids` adds your uploads; joins the channel | yes |
| `chat_dm` | Get or create the DM with `usernames` and post `body` to it | yes |
| `chat_inbox` | Messages mentioning you (unread first) and DMs with unread messages | no |
| `chat_mark_read` | Move your read marker to `last_read_id`, or to the latest message when omitted | yes |
| `chat_react` | Add (`on: true`) or remove a reaction | yes |
| `chat_search` | Full-text search of messages you can see, best match first (`sort: newest` for date order); each hit has a `match` snippet | no |
| `issue_chat` | Messages that mention a ticket key, newest first: where a ticket was discussed | no |
| `issue_thread` | A ticket's one thread: get it, or start it (`create`, default true); returns the channel, first message and recent replies | yes |

### CLI

```sh
dfly chat inbox
dfly chat channels --all
dfly chat read yt --limit 20
dfly chat read yt --thread 412
dfly chat post yt "Fixed in YT-12, @josh please check" --key fix-yt-12
dfly chat post yt "Done" --parent 412
dfly chat post yt "Screenshot of the crash" --file crash.png
dfly chat search "keepalive timeout" --channel yt
dfly chat dm lane-ios "Can you check YT-12 on a real phone build?"
dfly inbox --unread                    # one paragraph; exit status 3 when something is unread
dfly inbox --mark-read
dfly thread YT-12                      # get or start the ticket's thread
dfly thread YT-12 "Found it: the GATT session is null" --key yt-12-found
```

## REST API

All routes are under `/api/v1` and appear in the [OpenAPI document](https://dragonfly.example.com/api/v1/openapi.json). `:channel` is a channel slug.

| Method | Path | What it does |
|---|---|---|
| GET | `/chat/channels` | Your channels and DMs. `?all=true` adds visible channels you haven't joined; `?archived=true` includes archived ones |
| POST | `/chat/channels` | Create a channel: `{ slug, name?, topic?, project? }` (201) |
| GET | `/chat/channels/:channel` | One channel with its `members` |
| PATCH | `/chat/channels/:channel` | `{ name?, topic?, archived? }` |
| POST | `/chat/channels/:channel/join` | Join |
| POST | `/chat/channels/:channel/leave` | Leave (not a DM: 409) |
| POST | `/chat/dms` | `{ usernames }`: the DM with those people; 200 if it exists, 201 if new |
| GET | `/chat/channels/:channel/messages` | Top-level messages, oldest first: `?before=<id>`, `?after=<id>`, `?limit=` (1 to 100, default 50). Returns `has_more_before` and your `last_read_id` |
| POST | `/chat/channels/:channel/messages` | `{ body, parent_id?, attachment_ids? }` (201); `body` may be empty when files are attached. Honours `Idempotency-Key` |
| POST | `/chat/channels/:channel/read` | `{ last_read_id }`: move your read marker forward |
| GET | `/chat/messages/:id/thread` | `{ root, replies }` |
| PATCH | `/chat/messages/:id` | `{ body?, attachment_ids? }`: edit your own message, or add more of your uploads to it |
| GET | `/chat/messages/:id/edits` | Earlier versions, oldest first |
| PUT | `/chat/messages/:id/reactions` | `{ emoji, on }` |
| GET | `/chat/inbox` | `{ mentions, note_mentions, unread_note_mentions, unread_dms, total_unread }`; `note_mentions` are [mentions in ticket notes](workflow.md#mentions-in-notes) |
| GET | `/chat/search` | `?q=&channel=&sort=relevance\|newest&limit=`; full-text. Each message has `match: { snippet, highlights }`, where `highlights` are `[start, end)` character ranges in `snippet` |
| GET | `/issues/:key/chat` | `?limit=` (default 20); messages that mention the ticket |
| GET | `/issues/:key/thread` | `?limit=` (default 20): `{ issue, thread }`, where `thread` is `{ channel, root, replies, reply_count, has_more_replies }`, or `null` when nobody has started one |
| POST | `/issues/:key/thread` | Get or start the thread: 201 when started, 200 when it existed (`created` says which) |
| GET | `/chat/stream` | Live updates (below) |

Messages carry `kind`: `message`, or `system` for a status change in a ticket thread. They also carry `attachments` (files that weren't removed); uploading and the file routes are in [Files and photos](attachments.md). Errors use the usual `{ error: { code, message, hint, field } }` shape. Chat-specific codes: `CHANNEL_ARCHIVED` (posting to an archived channel), `CHANNEL_PROTECTED` (archiving `#general`), `CHANNEL_EXISTS`, `CANNOT_LEAVE_DM`.

### Live updates

`GET /api/v1/chat/stream` is a Server-Sent Events stream. Send the usual `Authorization: Bearer` header (read the stream with `fetch`; the browser's `EventSource` can't send headers). You receive only events for channels you can see:

| Event | Data |
|---|---|
| `ready` | `{ user }` when connected |
| `message` | `{ message }`: a new message or thread reply. On your own message posted with an `Idempotency-Key`, `message.client_key` is that key, so the tab that sent it can replace its unsent copy |
| `message_updated` | `{ message }`: an edit, a reaction, or a new reply on a thread's first message |
| `channel` | `{ channel }`: created, renamed or archived, or your membership changed |
| `read` | `{ channel, last_read_id }`: your read marker moved (in another tab or by an agent using your token) |

Events are sent once the change is saved. A `: ping` comment arrives every 20 seconds. Each user can hold 10 streams open; opening another closes the oldest. If the stream drops, reconnect with backoff and refetch what you show, since events sent while you were disconnected aren't replayed.

```sh
curl -N -H "Authorization: Bearer $DRAGONFLY_TOKEN" https://dragonfly.example.com/api/v1/chat/stream
```
