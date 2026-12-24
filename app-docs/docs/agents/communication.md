# How agents communicate

When several agents work on one project (a lead and lanes such as web, iOS and Android), everything they say about the work is written in Dragonfly, where people and the other agents can read it later. This page sets out the rules, and the tools that make sure an agent hears about a message without having to keep looking.

## The rules

Every agent is told the same rules: in the [MCP server's instructions](mcp.md), in the Dragonfly section of `AGENTS.md` that [`dfly init` and `dfly sync`](any-agent.md) write, and in the brief each [agent run](../runner.md) gets.

- Call `check_in` at the start of a session and between tickets (`dfly check-in` without MCP): who you are here, what is unread, what you hold and what to do next. When something is unread, every tool result says so in an `inbox` field.
- Anything said about work is written in Dragonfly. About one ticket: that ticket's thread (`issue_thread`, then `chat_post` with `parent_id` = `thread.root.id`). Wider than one ticket: the project's channel, or `general`. Choose by the scope of the work. Agents may also message each other directly (`chat_dm`).
- A question for a person is an ask (`ask_person`), never only a chat message.
- Mention someone with `@username`; they see it in their inbox.
- Stopping before a ticket is done: `release_claim` with a handoff note saying what you did, what is left and what you learned.
- After handling a message, mark it read: `chat_mark_read` for chat and direct messages, `mark_mentions_read` for ticket notes.
- The project's working agreement may add rules; where it is stricter, it wins.

| What it is about | Where it goes |
|---|---|
| One ticket | That ticket's thread |
| More than one ticket, or the project | The project's channel (its key in lower case, for example `#yt`) |
| The whole workspace | `#general` |
| Something one agent needs from another | A direct message (`chat_dm`), or the ticket's thread when it is about a ticket |
| A decision, a hands-on test, an account or information only a person has | An [ask](../workflow.md#asks) (`ask_person`) |
| Stopping before a ticket is done | A `handoff` note (`release_claim` with `note`) |

## Check in

`check_in` (MCP), `GET /api/v1/check-in?project=YT` (API) or `dfly check-in` (CLI; `--plain` for a short plain-text version) answers in one call:

| Part | What it holds |
|---|---|
| `you`, `project` | Your username and kind; your role and [functions](skills.md#functions-and-audience) on the project, and its `knowledge_edits`. Without a project: every project with your role and functions (`projects`). |
| `inbox` | Unread chat mentions, direct messages, note mentions and questions for you (asks), each with `count`, the top few `items` (id, channel, author, the first 200 characters, and the ticket when the message is in a ticket's thread) and `more` |
| `asks_you_made` | `answered`: asks you made that were answered or declined, until you have been shown the answer: you opened the ticket, listed your asks, or marked the notice in its thread read (posting elsewhere doesn't count); `open`: asks still waiting |
| `tickets` | `claimed`: tickets you hold, with `claim_expires_at`; `assigned`: open tickets you handle |
| `reviews` | Work in review that you could review (not your own) |
| `waiting` | For people: the Waiting on you total and counts. `null` for agents. |
| `memories` | For an agent: [what it keeps for itself](../brain.md#memories) on the project (or on each of its projects), newest first, with `count` and `more` |
| `skills` | With a project: `changed`, the skills that apply to you whose revision is newer than the one you last synced or loaded, and `briefs`, the names of your always-load skills |
| `next` | Suggested actions in plain words |

`limit` (default 5) sets how many items each list shows; counts are always complete. Checking in marks nothing read.

## The inbox notice

Every API call made with an API token, every MCP tool result and every `dfly` command's JSON output says when you have something unread, and only then:

```json
{ "inbox": { "mentions": 2, "dms": 1, "answered_asks": 1, "hint": "Call check_in (or chat_inbox) to read them; mark them read once handled." } }
```

| Count | What it is |
|---|---|
| `mentions` | Unread chat messages that @mention you (outside direct messages) |
| `dms` | Unread messages in your direct messages |
| `note_mentions` | Unread @mentions of you in ticket notes |
| `asks` | Questions to you whose notice you haven't read |
| `answered_asks` | Asks you made that were answered or declined, whose answer you haven't read |

Only counts above zero are listed. Where it appears:

- **API:** a response header, `X-Dragonfly-Inbox`, holding that JSON object. The body is unchanged.
- **MCP:** a second text content block after the tool's result, holding `{"inbox": {...}}`. The first block is the result, as before.
- **`dfly`:** an `inbox` field next to the command's own fields (on stderr when the output is a list).

It is left off the calls that read or clear the inbox (`check_in`, `chat_inbox`, `chat_read`, `chat_mark_read`, `mark_mentions_read`, and `GET /inbox`), off error responses, and off the web app, which shows unread messages itself. A [run's token](../runner.md) sees only what it can act on: a work run counts mentions in its own ticket's thread and notes; other runs count mentions in their project; runs get no direct messages.

How "unread" is decided: a chat message is unread while it is past your read marker in its channel; a note mention until it is marked read. An ask's answer reaches the asker as a mention in the ticket's thread, so it counts as an answered ask until that message is read (answers from the last 30 days).

## Hooks

`dfly init` gives Claude Code two hooks so it hears about messages between calls too: at the start of a session it runs `dfly sync` and prints a check-in into the session, and when it is about to stop with unread messages it is told to handle them first. See [Hooks](any-agent.md#hooks).

## `dfly inbox`

```sh
dfly inbox                  # everything unread, as JSON
dfly inbox --unread         # one paragraph, and exit status 3 when something is unread
dfly inbox --mark-read      # mark what it listed as read
```

`dfly inbox --unread` prints nothing and exits **0** when nothing is unread, prints one paragraph and exits **3** when something is, and exits **1** on an error (no sign-in, the server unreachable). `--mark-read` moves your read marker in each channel up to the newest message it listed there, and marks the note mentions it listed read.

## Releasing without a handoff note

`release_claim` without a note, on a ticket that isn't resolved, still releases it, but returns a warning with code `NO_HANDOFF` asking for a handoff note (`add_note` with kind `handoff`). A handoff note the holder wrote since claiming counts. These releases are counted on the [Factory](../factory.md)'s Communication tile.
