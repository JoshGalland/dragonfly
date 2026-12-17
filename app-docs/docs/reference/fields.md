# Issue fields

| Field | Values or format | Notes |
|---|---|---|
| `key` | `YT-12` | Project key and number; read-only |
| `summary` | 3–255 characters | Required |
| `description`, `steps`, `expected`, `actual` | Text | `steps` is steps to reproduce |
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
