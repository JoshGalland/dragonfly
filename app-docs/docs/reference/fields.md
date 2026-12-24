# Ticket fields

| Field | Values or format | Notes |
|---|---|---|
| `key` | `YT-12` | Project key and number; read-only |
| `summary` | 3–255 characters | Required |
| `description`, `steps`, `expected`, `actual` | Text | `steps` is steps to reproduce |
| `acceptance_criteria` | Markdown, usually a checklist (`- [ ] ...`) | What must be true for the ticket to be done; needed for it to be [Ready](../workflow.md#ready) |
| `environment` | JSON object | e.g. `{"platform":"android","os":"16","app_version":"0.3.1","device":"Pixel 9"}` |
| `type` | `bug`, `feature`, `suggestion`, `documentation`, `release` | What kind of work it is; see [Ticket types](#ticket-types) |
| `status` | see [Workflow](../workflow.md#statuses) | Change it with a transition, not an edit |
| `resolution` | see [Workflow](../workflow.md#resolutions) | |
| `severity` | `feature`, `trivial`, `text`, `tweak`, `minor`, `major`, `crash`, `block` | Default `minor` |
| `priority` | `none`, `low`, `normal`, `high`, `urgent`, `immediate` | Default `normal` |
| `reproducibility` | `always`, `sometimes`, `random`, `have_not_tried`, `unable_to_duplicate`, `not_applicable` | Default `have_not_tried` |
| `category` | A project category | Listed by `GET /projects/{key}` |
| `target_version`, `fixed_version` | A project version | |
| `handler` | Username | Needs the developer role |
| `reporter` | Username | Read-only |
| `tags` | Lowercase words | An edit replaces the whole set |
| `fingerprint` | Up to 200 characters | Deduplication identity |
| `occurrences`, `last_seen_at` | | Read-only; go up with duplicate reports |
| `failures` | | Read-only; how many [failure reports](../agents/claims-and-dedupe.md#failure-reports) the ticket has (0 for ordinary tickets) |
| `commit_sha` | 7–64 hex characters | |
| `branch` | Text | |
| `claim` | `{ holder, expires_at }` or `null` | Read-only; see [Claims](../agents/claims-and-dedupe.md#claims) |
| `revision` | Integer | Goes up when the ticket's fields or status change (not for notes, claims, links, tests or docs) |
| `allowed_transitions` | Statuses | The moves you may make now |
| `verification` | `state`, `detail`, counts | `untested`, `failing`, `pending` or `verified` ([how](../workflow.md#verification)) |
| `ready` | `{ ready, required, reasons }` | Read-only. Whether the ticket is [Ready](../workflow.md#ready), why not (`NO_ACCEPTANCE_CRITERIA`, `BLOCKED`, `WAITING_ON_FEEDBACK`), and whether its project hands agents only Ready tickets |
| `review` | `{ id, requested_by, requested_at, note }` or `null` | Read-only; set while the ticket is in [review](../workflow.md#review) |

## Ticket types

`type` says what kind of work a ticket is: `bug`, `feature`, `suggestion`, `documentation` or `release`. It is separate from `severity`.

- Set it when reporting (`POST /api/v1/issues`, MCP `report_issue`, `dfly report --type`). Left out, it is the value of a `type:<value>` tag on the report if that value is valid, else `feature` when `severity` is `feature`, else `bug`.
- Change it like any other field (`PATCH /api/v1/issues/{ref}`, MCP `update_issue`). The change is recorded in the history and `revision` goes up.
- Filter by it: `type=bug,feature` in a [search](api.md#search-parameters) (an array in MCP `search_issues`), and `type` in `next_issue` to be handed only those types. A project's [agent run](../runner.md#project-settings) eligibility can be limited to some types too.

Tickets from before version 0.16.0 were given a type on upgrade: from a `type:<value>` tag if they had one (the tag is kept), else `feature` where the severity was `feature`, else `bug`.

## Reviews

`GET /issues/{ref}` lists every review request in `reviews`:

| Field | Values |
|---|---|
| `requested_by`, `requested_at`, `request_note` | Who asked, when, and what to look at |
| `outcome` | `approved`, `changes_requested`, `withdrawn`, or `null` while waiting |
| `reviewer`, `note`, `decided_at` | Who decided (for `withdrawn`, the person who asked), their note, and when |

## Definition of Done

Each ticket has `done`: the project's [Definition of Done](../workflow.md#definition-of-done) checked against it.

| Field | Values |
|---|---|
| `mode` | `off`, `warn` (default), `enforce` |
| `rules` | The rules that apply to this ticket, each `{ rule, ok, detail }`; `rule` is `tests_verified`, `commit_recorded`, `reviewed`, `docs_linked`, `change_merged`, `checks_passing` or `lesson_recorded` |
| `ok` | Whether every listed rule passes |

## Sign-off

Each ticket has `signoff`; `GET /issues/{ref}` also lists every sign-off in `signoffs`. See [Sign-off](../workflow.md#sign-off).

| Field | Values |
|---|---|
| `required`, `reason` | Whether a person must approve before an agent resolves or closes it, and which tag or category asks for it |
| `state` | `not_required`, `needed`, `pending`, `approved`, `declined` |
| `action` | What was asked: `resolve` or `close` |
| `requested_by`, `requested_at`, `note` | Who asked, when, and what to check |
| `outcome`, `decided_by`, `decision_note`, `decided_at` | The decision: `approved` or `declined` (`null` while pending), by whom, why and when |
| `implicit` | `true` when a person's own resolve or close counted as the sign-off |

## Asks

A ticket's open ask is `ask` on `GET /issues/{ref}`, and earlier ones are in `asks`; every ticket also has `waiting_on`, the username of the person an open ask waits on (else `null`). See [Asks](../workflow.md#asks).

| Field | Values |
|---|---|
| `kind` | `decision` (choose or approve), `hands` (a physical test or action), `account` (sign up, pay or buy), `info` (some information) |
| `state` | `open`, `answered`, `withdrawn` (by whoever asked, or a manager), `declined` (the person asked said it isn't theirs) |
| `to`, `asked_by`, `asked_at` | Who was asked, who asked, and when |
| `question`, `options`, `recommended` | The question (Markdown), up to 8 short answers, and the one the asker recommends |
| `prev_status` | Where the ticket goes back to when the ask closes |
| `answer`, `choice`, `answered_by`, `answered_at` | The answer text, the option picked, by whom and when (for `declined`: who sent it back, and when) |
| `note_id` | The note the answer, or the reason for declining, was saved as |
| `entry_id` | The [Brain](../brain.md) decision entry the answer was saved as (kind `decision`), else `null` |
| `withdrawn_by`, `withdrawn_at` | Who withdrew it, and when |
| `reason` | Why it was withdrawn or declined |
| `snoozed_until` | Hidden from the person's Waiting on you until then (still open) |
| `migrated` | Made from a tagged `feedback` ticket when upgrading to 0.18.0 |
| `can_answer`, `can_withdraw`, `can_snooze` | What you may do with it |

## Notes

| Field | Values |
|---|---|
| `kind` | `comment`, `analysis`, `fix`, `handoff`, `occurrence`, `lesson` ([lessons](../agents/claims-and-dedupe.md#recall-and-lessons)) |
| `visibility` | `public`, `private` (developers and above) |
| `read_when`, `superseded_by` | Lessons only: the symptom it is about, and the later lesson note that replaced it |

## Tests

| Field | Values |
|---|---|
| `name` | Up to 200 characters; unique within the ticket |
| `kind` | `unit` (default), `integration`, `e2e`, `manual` |
| `location`, `command` | Optional: file path or test id, and the command that runs it |
| `latest` | `result` (`pass`, `fail`, `skipped`), `commit_sha`, `run_by`, `run_at` |
| `run_count`, `retired` | Number of runs; when and why it was retired, or `null` |

## Documentation

| Field | Values |
|---|---|
| `title` | Up to 200 characters |
| `url`, `path` | An http(s) link, a repository path, or both |
| `kind` | `user`, `api`, `runbook`, `changelog`, `design`, `other` (default) |
| `note` | Optional: what was written or changed |

## Links

`duplicate_of` / `has_duplicate`, `related_to`, `parent_of` / `child_of`, `blocks` / `blocked_by`. Each ticket sees the link from its own side.
