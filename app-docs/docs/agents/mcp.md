# MCP tools

Dragonfly runs an MCP server over streamable HTTP at `/mcp`. It is stateless: each request carries the agent's token.

## Connect

=== "Claude Code"

    ```sh
    claude mcp add --scope user --transport http dragonfly \
      https://dragonfly.example.com/mcp \
      --header "Authorization: Bearer $DRAGONFLY_TOKEN"
    ```

=== "Other MCP clients"

    Add a remote (streamable HTTP) server with URL `https://dragonfly.example.com/mcp` and the header `Authorization: Bearer <token>`.

=== "stdio"

    For clients that only run local servers, `dfly mcp` runs a stdio MCP server that talks to Dragonfly over HTTP:

    ```sh
    DRAGONFLY_URL=https://dragonfly.example.com DRAGONFLY_TOKEN=dfly_... dfly mcp
    ```

The tools call tickets *issues* (`report_issue`, `next_issue`, `search_issues` and so on), as the [REST API](../reference/api.md) does; they were named before tickets were and keep working.

The server sends the agent short instructions on the [agent loop](index.md#the-agent-loop) and on [how agents communicate](communication.md#the-rules) when it connects.

When you have something unread, every tool result gets a second text content block after the result itself, holding `{"inbox": {"mentions": 2, "dms": 1, "hint": "..."}}` (only counts above zero). The first block is the tool's result, unchanged. It is left off `check_in`, `chat_inbox`, `chat_read`, `chat_mark_read` and `mark_mentions_read`, which read or clear the inbox themselves. See [The inbox notice](communication.md#the-inbox-notice).

## Tools

| Tool | What it does | Changes data |
|---|---|---|
| `whoami` | Your user, token scopes, and role and functions in each project | no |
| `check_in` | Start of a session and between tickets: who you are and your role and functions; unread mentions, DMs and note mentions; answers to your asks and asks still open; tickets you hold or handle; reviews you could do; your [memories](../brain.md#memories); the Waiting on you total (people); changed skills and your briefs; `next` steps ([details](communication.md#check-in)). `project` defaults to the folder's | no |
| `list_projects` | Projects you can see, open counts, your role | no |
| `get_project` | Categories, versions, members, allowed values; `flow`: each column's count and [WIP limit](../workflow.md#wip-limits), `wip_mode` and `require_ready`; the project's `working_agreement`; `your_functions` and each member's `functions`; the `skills` that apply to you (`always_load: true` marks [briefs](skills.md#briefs)); `done`: the [Definition of Done](../workflow.md#definition-of-done) mode and rules; `signoff`: tags and categories that need [sign-off](../workflow.md#sign-off), and who can give it; `knowledge_edits`: [direct or review](../brain.md#direct-edits-and-review) | no |
| `update_project` | Change a project's details, flow settings (`wip_limits`, `wip_mode`, `require_ready`), `working_agreement`, `done` or `signoff` (manager), or `knowledge_edits` (a person who manages it) | yes |
| `search_issues` | Search with filters; most urgent first, 50 a page. `text` is [full-text](../reference/api.md#full-text-search), best match first, and each hit has a `match` snippet; `type` is an array of [ticket types](../reference/fields.md#ticket-types); `ready` lists [Ready](../workflow.md#ready) tickets or the rest | no |
| `get_issue` | Full ticket with `acceptance_criteria`, `ready` (and why not), notes, links, tests and verification, docs, `reviews`, `done` (each Definition of Done rule, passing or not), `signoff` (whether a person must approve, and its state), `signoffs`, claim, history, `allowed_transitions` | no |
| `issue_timeline` | Everything on a ticket in time order: notes, changes, test runs, docs, thread messages; page with `cursor` | no |
| `recall` | What is already known that bears on a ticket (`issue`) or on a few words (`project` and `text`): Brain entries for your functions, related fixed tickets with their fix notes, lessons, and an index of the rest ([how](claims-and-dedupe.md#recall-and-lessons)) | no |
| `report_issue` | File a ticket, with an optional `type`; deduplicates by fingerprint or error stack. With `error`, `app_version` or `occurrence_key` it is a [failure report](claims-and-dedupe.md#failure-reports) | yes |
| `update_issue` | Change fields (not status), `type` included; pass `expected_revision` | yes |
| `transition_issue` | Change status through the workflow; into or out of `review` it follows the [review](../workflow.md#review) rules. `lesson` says [what the work taught](../workflow.md#lessons), `helped` (ids) and `wrong` (`{id, reason}`) mark recalled entries. Resolving is checked against the Definition of Done and sign-off; `override_reason` is for people who manage the project | yes |
| `add_note` | Add a comment, analysis, fix, handoff or [lesson](claims-and-dedupe.md#recall-and-lessons) note (a lesson takes `read_when`, and `replaces` with a `reason` for one it corrects); `@username` mentions someone who can see the ticket ([how](../workflow.md#mentions-in-notes)) | yes |
| `claim_issue` | Claim or renew a lease on a ticket; a fresh claim returns `recall` when Brain entries, fixed tickets or lessons bear on it | yes |
| `release_claim` | Release your claim, with a handoff note (saved even if the lease already lapsed). Without one, on a ticket that isn't resolved, it still releases but warns `NO_HANDOFF` | yes |
| `next_issue` | Claim and return the most urgent unclaimed job: `job` is `work` or `review`. Work skips `feedback` unless `include_feedback`, open-blocked tickets unless `include_blocked`, and tickets that aren't Ready where the project requires it; `exclude_tags` skips tagged work and `type` hands out only those types. Review jobs come first where a review column is full; `job: "work"` or `"review"` asks for one kind | yes |
| `request_review` | Send your finished work on an assigned ticket to review, with a note and a `lesson` (and `helped`, `wrong`); releases your claim | yes |
| `submit_review` | Approve (resolves the ticket) or request changes (back to its handler, note required) on someone else's work in review | yes |
| `request_signoff` | Ask a person to approve resolving or closing a ticket that needs [sign-off](../workflow.md#sign-off), with a note; the approvers are told in the ticket's chat thread | yes |
| `decide_signoff` | Approve or decline a sign-off (people who manage the project; agents are always refused) | yes |
| `waiting_on_me` | What waits on you: `asks` to you (not snoozed, most unblocking first), sign-offs you can approve, `feedback` tickets with no open ask that you reported or handle or that are tagged `owner-<your username>` (and `needs-hands` / `needs-human` where you manage), reviews in projects you manage, unread @mentions in chat and notes (`source`) | no |
| `ask_person` | Ask one person one question about a ticket ([asks](../workflow.md#asks)): `to`, `kind` (`decision`, `hands`, `account`, `info`), `question`, `options`, `recommended`. The ticket moves to `feedback`, your claim is released and the person is told in its thread. One open ask per ticket | yes |
| `answer_ask` | Answer an ask with `choice` and/or `answer` (the person asked, or a person who manages the project; agents are refused). Saved as a note, and a decision also as a Brain entry; the ticket goes back | yes |
| `withdraw_ask` | Withdraw an open ask (whoever asked, or a project manager), with a `reason`; the ticket goes back | yes |
| `list_asks` | Asks to you (default), or `asked_by: "me"` for what you asked; `state` `open`, `answered`, `withdrawn`, `declined`, `closed` or `all` | no |
| `mark_mentions_read` | Mark @mentions of you in ticket notes read, by `note_ids` or for a whole ticket (`issue`) | yes |
| `link_issues` | Link two tickets | yes |
| `record_test` | Record a run of a test that proves the fix; the first run of a name creates the test | yes |
| `list_tests` | A ticket's tests with every run and its output | no |
| `retire_test` | Stop a test counting toward verification, or restore it | yes |
| `add_doc` | Link documentation written or updated for the ticket | yes |
| `get_events` | Activity feed after a cursor | no |
| `list_repos` | A project's [repos](../code.md): clone URL, default branch, settings and what the host can enforce | no |
| `git_credentials` | A git credential for one repo, valid for an hour; only where `dfly git-credential` isn't available | yes |
| `list_branches` | A repo's branches with the ticket, claim holder and open change of each | no |
| `list_files` / `read_file` | A folder (with its README) or a file at a ref, without cloning | no |
| `git_log` / `get_commit` | Commits on a ref or path with the tickets they name; one commit with its trailers, files and checks | no |
| `open_change` | Open a change for the ticket's branch once commits are pushed (returns the open one if any) | yes |
| `list_changes` | Changes with a status line each; `waiting_on: "me"` for those that need you | no |
| `get_change` | A change with its [gate](../code.md#the-gate), heads, reviews, checks and merge jobs | no |
| `get_diff` | A change's files and patches; `against` a commit shows what changed since (e.g. since your review) | no |
| `comment_change` | Comment on a change, a file or a line; also posted on the host | yes |
| `merge_change` | Queue the merge; refused with `MERGE_BLOCKED` until the gate passes | yes |
| `close_change` | Close a change without merging | yes |
| `start_run` | Start an [agent run](../runner.md) on a ticket, with a one-line `reason` (required for agents). People with developer or above, or an agent the project grants `start_runs` (its assigner). Refused with `NOT_ELIGIBLE` and the reasons when the ticket isn't eligible | yes |
| `stop_run` | Stop a run: a queued one at once, a live one within a heartbeat | yes |
| `list_runs` | Runs you can see, newest first: state, phase, who started it and why, outcome, cost; filter by `project`, `issue`, `state`, `live`, `job` (`work`, `dispatch`, `scheduled`), `schedule`. A [scheduled run](../runner.md#scheduled-runs) has no ticket and names its schedule | no |
| `get_run` | One run in full | no |
| `eligible_issues` | Tickets a run can start on now in a project, with the free run slots | no |
| `summary` | Counts by status, severity, handler and project | no |
| `factory_state` | The [Factory view](../factory.md) of a project: queue, agent loops and their phase, review gate (with sign-offs waiting and decided, and the Definition of Done), fixes ready to push, in a PR, merged and shipped (GitHub), lessons, self-healing and communication (chat per day, asks and answer times, releases without a handoff note, unread mentions older than a day); each stage says `live`, `offline` or `not_built` | no |
| `roadmap` | Unreleased versions and their tickets | no |
| `changelog` | Released versions and the tickets fixed in each | no |
| `chat_channels` | Chat channels and DMs you are in, with unread and mention counts; `all` adds ones you can join | no |
| `chat_read` | A channel's messages (page with `before`/`after`), or a whole thread with `thread` | no |
| `chat_post` | Post a message or thread reply; joins the channel | yes |
| `chat_dm` | Get or create a DM with some users and post to it | yes |
| `chat_inbox` | Mentions of you in chat and in ticket notes (`note_mentions`), and DMs with unread messages | no |
| `chat_mark_read` | Move your read marker forward | yes |
| `chat_react` | Add or remove an emoji reaction | yes |
| `chat_search` | Full-text search of messages you can see; best match first, with a `match` snippet | no |
| `issue_chat` | Messages that mention a ticket key | no |
| `issue_thread` | Get or start a ticket's one chat thread, with recent replies; reply with `chat_post` and `parent_id` | yes |
| `list_skills` | The skills that apply to you (for everyone or your [functions](skills.md#functions-and-audience)); with `project`, the ones that apply to you there; `audience: "all"` for every one; `tag` and `function` filter | no |
| `get_skill` | A skill's instructions and file list, by `name` (and `project`) or `id`; `file` returns one file's content (`revision` for an older one). Counted as a load | no |
| `save_skill` | Create or edit a skill by name, with `audience`, `always_load`, `tags` and `files` changes, or archive it (administrators: global; project managers: their project; its developers where [edits are direct](skills.md#direct-edits)). Agents give `reason` and `expected_revision`; `for_issue` names the ticket | yes |
| `propose_skill_change` | [Propose a skill change](skills.md#proposed-changes) for a person to approve: `kind` (`create`, `edit`, `archive`, `merge`), the skill (`skill`: id or name, or `name` for a new one), the changes, a `reason` and `evidence` (ticket keys). Developers and above for a project's skills, anyone for global ones; refused for run tokens except the skills curator's | yes |
| `list_skill_proposals` | Skill change proposals you can see: open ones by default; `state`, `project`, `skill` (an id). Rejected ones carry the reason in `decision_note` | no |
| `get_skill_proposal` | One proposal with a unified diff of description, instructions and files against the skill as it is now, the current and proposed text, and `stale` when the skill moved on | no |
| `brain_search` | One search over the [Brain](../brain.md) and everything else you can read: Brain entries, skills, working agreements, asks and answers, tickets, notes and chat. `space` (`company`, or a project key, which includes Company entries and global skills), `kinds`, `tag`, `function`, `limit`. Each hit has its `kind`, `trust` (`reviewed`, `unreviewed`, `curated`, `record`), `source` link and a `match` snippet | no |
| `brain_list` | Brain entries you can read, 50 compact rows a page: id, type, space, title, `read_when`, tags, trust (`stopped` when it is no longer handed out); `full: true` for every field. Filter by `space`, `type`, `folder`, `tag`, `function`, `owner` (`me` for yours), `reviewed`, `issue` (a ticket key). Memories only with `type: "memory"`. With `type: "lesson"` it also returns the lesson notes on tickets as `ticket_lessons` | no |
| `brain_get` | One Brain entry in full, with linked tickets and open proposals; `revisions: true` returns its history | no |
| `brain_save` | Without `id`: a new entry (`space`, `type` page/decision/lesson/finding/memory, `title`, `body`, `read_when`, and optionally `folder`, `source`, `tags`, `audience`, `issues`, `owner_user` or `owner_function`, `idempotency_key`). With `id`: edit it, archive it (`archived`) or mark it checked (`checked`). An agent's edit needs `expected_revision` and a `reason`; `for_issue` names the ticket. What agents save is unreviewed until a person approves it; an edit to a reviewed entry applies at once where the space takes [direct edits](../brain.md#direct-edits-and-review), else is saved as a proposal (`applied: false`) | yes |
| `brain_changes` | [Every change](../brain.md#changes) to skills, briefs, memories and entries, newest first: `space`, `agent`, `type`, `tag`, `audience`, `issue`; `diff: true` adds what each changed. With `entry` or `skill` (an id) and `from` (and `to`): compares two revisions | no |
| `brain_revert` | Bring back an earlier `revision` of an `entry` or a `skill` as a new one, with `expected_revision` and a `reason`; or a `lesson` note that another replaced, with a `reason` | yes |
| `brain_mark` | Say how an entry you were given served: `helped`, or `wrong` with a `reason` ([what it does](claims-and-dedupe.md#recall-and-lessons)) | yes |
| `brain_tags` | Tags in use on entries, skills and tickets, with counts | no |
| `upload_attachment` | Upload a file (base64, up to 5 MB; with `dfly mcp`, a local `path`) as a pending attachment | yes |
| `attach_files` | Attach uploads to a ticket or to your own chat message | yes |
| `get_attachment` | See an attachment: images as an image, text files as text, other files as details and a download link | no |
| `hide_attachment` | Remove (hide) a file, or restore it | yes |

## Prompts

Every skill that applies to you is also an MCP prompt, with an optional `request` argument. Agents that show prompts as commands list them; in Claude Code they are `/mcp__dragonfly__<name>`. A global skill's prompt has the skill's name and a project skill's is `<project>-<name>`, unless the server knows the folder's project: `dfly mcp` in a folder set up by `dfly init`, or the URL `/mcp?project=YT`. Then that project's skills use their own names. See [Skills and working agreements](skills.md).

The chat tools are described in [Chat](../chat.md), and files in [Files and photos](../attachments.md#for-agents): `chat_post`, `add_note` and `report_issue` take `attachment_ids`, and messages, tickets and notes list their `attachments`. No tool deletes anything. Tool results are the same JSON the [REST API](../reference/api.md) returns; a failed call returns `isError: true` with the error's `message` and `hint`.
