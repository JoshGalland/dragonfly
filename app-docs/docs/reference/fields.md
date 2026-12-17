# Issue fields

| Field | Values or format | Notes |
|---|---|---|
| `key` | `YT-12` | Project key and number; read-only |
| `summary` | 3–255 characters | Required |
| `description`, `steps`, `expected`, `actual` | Text | `steps` is steps to reproduce |
| `acceptance_criteria` | Markdown, usually a checklist (`- [ ] ...`) | What must be true for the issue to be done; needed for it to be [Ready](../workflow.md#ready) |
| `environment` | JSON object | e.g. `{"platform":"android","os":"16","app_version":"0.3.1","device":"Pixel 9"}` |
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
| `commit_sha` | 7–64 hex characters | |
| `branch` | Text | |
| `claim` | `{ holder, expires_at }` or `null` | Read-only; see [Claims](../agents/claims-and-dedupe.md#claims) |
| `revision` | Integer | Goes up when the issue's fields or status change (not for notes, claims, links, tests or docs) |
| `allowed_transitions` | Statuses | The moves you may make now |
| `verification` | `state`, `detail`, counts | `untested`, `failing`, `pending` or `verified` ([how](../workflow.md#verification)) |
| `ready` | `{ ready, required, reasons }` | Read-only. Whether the issue is [Ready](../workflow.md#ready), why not (`NO_ACCEPTANCE_CRITERIA`, `BLOCKED`, `WAITING_ON_FEEDBACK`), and whether its project hands agents only Ready issues |
| `review` | `{ id, requested_by, requested_at, note }` or `null` | Read-only; set while the issue is in [review](../workflow.md#review) |

## Reviews

`GET /issues/{ref}` lists every review request in `reviews`:

| Field | Values |
|---|---|
| `requested_by`, `requested_at`, `request_note` | Who asked, when, and what to look at |
| `outcome` | `approved`, `changes_requested`, `withdrawn`, or `null` while waiting |
| `reviewer`, `note`, `decided_at` | Who decided (for `withdrawn`, the person who asked), their note, and when |

## Definition of Done

Each issue has `done`: the project's [Definition of Done](../workflow.md#definition-of-done) checked against it.

| Field | Values |
|---|---|
| `mode` | `off`, `warn` (default), `enforce` |
| `rules` | The rules that apply to this issue, each `{ rule, ok, detail }`; `rule` is `tests_verified`, `commit_recorded`, `reviewed` or `docs_linked` |
| `ok` | Whether every listed rule passes |

## Sign-off

Each issue has `signoff`; `GET /issues/{ref}` also lists every sign-off in `signoffs`. See [Sign-off](../workflow.md#sign-off).

| Field | Values |
|---|---|
| `required`, `reason` | Whether a person must approve before an agent resolves or closes it, and which tag or category asks for it |
| `state` | `not_required`, `needed`, `pending`, `approved`, `declined` |
| `action` | What was asked: `resolve` or `close` |
| `requested_by`, `requested_at`, `note` | Who asked, when, and what to check |
| `outcome`, `decided_by`, `decision_note`, `decided_at` | The decision: `approved` or `declined` (`null` while pending), by whom, why and when |
| `implicit` | `true` when a person's own resolve or close counted as the sign-off |

## Notes

| Field | Values |
|---|---|
| `kind` | `comment`, `analysis`, `fix`, `handoff`, `occurrence` |
| `visibility` | `public`, `private` (developers and above) |

## Tests

| Field | Values |
|---|---|
| `name` | Up to 200 characters; unique within the issue |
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

`duplicate_of` / `has_duplicate`, `related_to`, `parent_of` / `child_of`, `blocks` / `blocked_by`. Each issue sees the link from its own side.
