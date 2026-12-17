# REST API

Base URL: `https://dragonfly.example.com/api/v1`. The machine-readable description is at [`/api/v1/openapi.json`](https://dragonfly.example.com/api/v1/openapi.json) (OpenAPI 3.1).

## Authentication

Every call needs a bearer token:

```http
Authorization: Bearer dfly_...
```

Tokens carry scopes (`read`, `write`, `admin`), and each call also needs the right [role](../workflow.md#roles) on the project. The only open paths are `/`, `/healthz`, `/docs/`, `/api/v1/openapi.json` and `/api/v1/auth/config`.

Issues are addressed by key (`YT-12`) or by numeric id.

## Errors

Errors have one shape:

```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Can't move from closed to assigned",
    "hint": "Allowed from closed: feedback, confirmed.",
    "field": "status",
    "details": { "allowed": ["feedback", "confirmed"] }
  }
}
```

| Status | Codes |
|---|---|
| 400 | `INVALID_INPUT` (with `field`, and allowed values in `hint`), `EMPTY_FILE`, `UPLOAD_FAILED` |
| 401 | `UNAUTHENTICATED` |
| 403 | `FORBIDDEN` (missing scope or role; `hint` says which), `IP_BLOCKED` (the address is blocked), `BAD_SIGNATURE` and `URL_EXPIRED` (a file link) |
| 404 | `NOT_FOUND`, `NO_ROUTE` |
| 409 | `CLAIMED`, `REVISION_CONFLICT`, `INVALID_TRANSITION`, `NO_CHANGE`, `ISSUE_NOT_OPEN`, `NOT_CLAIMED`, `PROJECT_EXISTS`, `VERSION_EXISTS`, `USERNAME_TAKEN`, `PROJECT_ARCHIVED`, `IDEMPOTENCY_KEY_REUSED` (the `Idempotency-Key` was already used for a different endpoint or body) |
| 413 | `FILE_TOO_LARGE` (over the upload limit, 25 MB by default) |
| 429 | `RATE_LIMITED`: wait the number of seconds in the `Retry-After` header, then retry. `TOO_MANY_PENDING`: you have 50 uploads not attached to anything yet |
| 503 | `UPLOADS_OFF` (the server has no writable data directory for files) |

### Limits

Limits apply per IP address (IPv6 per /64):

- **600 API and MCP requests a minute.** Over that, requests get `429` until the minute is up. Each message in a JSON-RPC batch sent to `/mcp` counts as one request, and uploads and file links count too.
- **15 failed sign-ins within 5 minutes** (a missing, wrong, expired or revoked token) start a 5-minute backoff. During it, that address's failing sign-ins get `429` instead of `401`. Requests with a valid token keep working.

## Endpoints

There are no `DELETE` endpoints.

### Issues

| Method and path | What it does |
|---|---|
| `GET /issues` | Search ([parameters](#search-parameters)) |
| `POST /issues` | Report an issue; deduplicates by fingerprint; `attachment_ids` attaches your uploads (to the occurrence note when deduplicated); honours `Idempotency-Key` |
| `GET /issues/{ref}` | Issue with `attachments`, notes (each with its `attachments`), links, tests (latest run each), `verification`, docs, watchers and history |
| `GET /issues/{ref}/timeline` | Everything on the issue in one list ([below](#issue-timeline)) |
| `GET /issues/{ref}/thread`, `POST /issues/{ref}/thread` | The issue's chat thread; `POST` starts it if needed ([Chat](../chat.md#issue-threads)) |
| `PATCH /issues/{ref}` | Update fields (not status); optional `expected_revision` |
| `POST /issues/{ref}/transition` | Change status: `status`, `resolution`, `handler`, `duplicate_of`, `fixed_version`, `commit_sha`, `note` |
| `POST /issues/{ref}/notes` | Add a note: `body`, `kind`, `visibility`, `attachment_ids` (`body` may be empty when files are attached); returns the note and the issue's `revision` (notes don't change it); honours `Idempotency-Key` |
| `POST /issues/{ref}/attachments` | Attach your uploads to the issue itself (reporter): `attachment_ids`; honours `Idempotency-Key` |
| `POST /issues/{ref}/links` | Link: `type`, `target` |
| `PUT /issues/{ref}/watch` | `{ "watching": true }` or `false` |

### Verification and documentation

| Method and path | What it does |
|---|---|
| `GET /issues/{ref}/tests` | Tests with every run (newest first, with output) and the `verification` state |
| `POST /issues/{ref}/tests` | Record a run (developer): `name`, `result`, `kind`, `location`, `command`, `commit_sha`, `environment`, `output`; the first run of a name creates the test; honours `Idempotency-Key` |
| `POST /issues/{ref}/tests/retire` | Retire a test (developer): `name`, `reason`; `retired: false` restores it |
| `POST /issues/{ref}/docs` | Link documentation (reporter): `title`, `url` and/or `path`, `kind`, `note`; honours `Idempotency-Key` |

Output longer than 20,000 characters keeps its last 20,000. See [Verification](../workflow.md#verification) for the states.

A transition to `resolved` as `fixed` on an issue that isn't verified succeeds and adds `warnings`:

```json
"warnings": [{ "code": "NO_TEST_RUN", "message": "Resolved as fixed with no test run recorded",
  "hint": "Record the test that proves the fix with POST /api/v1/issues/YT-12/tests (name, result, commit_sha)." }]
```

The codes are `NO_TEST_RUN`, `TESTS_FAILING` and `TESTS_NOT_VERIFIED`.

### Agents

| Method and path | What it does |
|---|---|
| `POST /issues/next` | Claim the most urgent open, unclaimed issue matching a filter, in active projects where you are developer or above; skips `feedback` unless `include_feedback: true`, and issues blocked by an open issue unless `include_blocked: true` |
| `POST /issues/{ref}/claim` | Claim or renew: `ttl_seconds`, `assign` |
| `POST /issues/{ref}/release` | Release your claim: optional handoff `note`. If the lease already lapsed, a note is still saved (warning `NOT_CLAIMED`); without one, `409 NOT_CLAIMED` |
| `GET /events` | Event feed ([below](#event-feed)) |

### Projects and reports

| Method and path | What it does |
|---|---|
| `GET /projects` | Projects you can see |
| `POST /projects` | Create a project (admin): `key`, `name`, `description`, `parent` |
| `GET /projects/{key}` | Categories, versions, members and allowed values |
| `PATCH /projects/{key}` | Rename, describe or archive (manager) |
| `PUT /projects/{key}/members` | Add a member or change their role (manager) |
| `POST /projects/{key}/categories` | Add a category (manager) |
| `POST /projects/{key}/versions` | Add a version (manager) |
| `PATCH /projects/{key}/versions/{name}` | Update or release a version (manager) |
| `GET /projects/{key}/roadmap` | Unreleased versions and their issues |
| `GET /projects/{key}/changelog` | Released versions and the issues fixed in each |
| `GET /summary` | Counts; optional `project` |

### Attachments

Files go up first, then attach to a message, issue or note by id. See [Files and photos](../attachments.md) for types, limits and who can see what.

| Method and path | What it does |
|---|---|
| `POST /attachments?filename=NAME` | Upload one file: the raw bytes are the request body (any `Content-Type`; the type is detected from the contents). Up to 25 MB by default. Returns the pending attachment (201), visible only to you; attach it within 24 hours or it is deleted |
| `GET /attachments/{id}` | An attachment you can see: `filename`, `size`, `mime`, `kind` (`image`, `text`, `file`), `width`, `height`, `uploader`, `attached_to`, signed `url` and `thumb_url` (valid until `expires_at`, about an hour) and `content_url` |
| `GET /attachments/{id}/content` | The file, with your bearer token. `?variant=thumb` (480 px WebP), `?variant=preview` (an image scaled to at most 1568 px, WebP) or `full` (default); `?download=1` forces a download |
| `POST /attachments/{id}/hide` | Remove a file from its message or issue (uploader, project manager or admin); `{ "hidden": false }` restores it |
| `GET /files/{id}/{variant}?exp=&sig=` | The signed links in `url` and `thumb_url`; no token needed until they expire |

Attach with `attachment_ids` (up to 10) on `POST /chat/channels/{channel}/messages`, `PATCH /chat/messages/{id}`, `POST /issues`, `POST /issues/{ref}/notes` and `POST /issues/{ref}/attachments`. Each upload attaches once, by the person who uploaded it.

### Identity and saved searches

| Method and path | What it does |
|---|---|
| `GET /me` | Your user, scopes and project roles |
| `GET /users` | Users (to pick a handler) |
| `POST /users` | Create a user (admin) |
| `GET /tokens` | Your tokens (never the secrets) |
| `POST /tokens` | Create a token; the secret is in the response once |
| `POST /tokens/{id}/revoke` | Revoke a token |
| `GET /queries` | Your saved searches |
| `PUT /queries/{name}` | Save a search: `{ "query": { ... } }` |

## Search parameters

`GET /issues` takes query-string parameters:

| Parameter | Example | Notes |
|---|---|---|
| `project` | `YT` | Includes subprojects unless `include_subprojects=false` |
| `status` | `new,confirmed` | Comma-separated |
| `open` | `true` | `true` for new to assigned, `false` for resolved and closed |
| `handler` | `me`, `none`, a username | |
| `handler_kind` | `agent` | `human` or `agent`: who handles the issue |
| `reporter` | `me`, a username | |
| `min_severity`, `min_priority` | `major`, `high` | At least this level |
| `tag`, `category`, `target_version`, `fingerprint` | | Exact match |
| `blocked` | `false` | `true`: only issues blocked by an open issue; `false`: only issues with no open blocker |
| `exclude_tags` | `owner-human,needs-hands` | Skip issues with any of these tags (a JSON array in `POST /issues/next`) |
| `text` | `bluetooth crash` | [Full-text search](#full-text-search) |
| `claimed` | `false` | Live claims only |
| `updated_since` | `2026-12-15T00:00:00Z` | |
| `sort`, `order` | `priority`, `desc` | `relevance`, `priority`, `severity`, `updated`, `created`, `number`. Default: `relevance` with `text`, otherwise `priority` |
| `limit`, `offset` | `50`, `0` | Up to 200; follow `next_offset` |
| `saved` | `ble` | One of your saved searches; other parameters override it |

Every issue in a result has `status_changed_at` (when it entered its current status) and `handler_kind`.

### Full-text search

`text` searches the summary, description, steps, expected and actual results, and the notes you can read: public notes, your own, and private notes on projects where you are a developer or above. Chat search (`GET /chat/search?q=`) works the same way over the channels and DMs you can see.

- Every word must appear, in any order, ignoring case and accents.
- `"double quotes"` match words as a phrase, in order.
- `word*` matches words that start with `word`. The last word always does, so a search box can search as you type.
- Anything else, including `AND`, `OR`, `NOT`, `NEAR`, brackets and `field:` prefixes, is plain text: no input causes a syntax error.

Results come best match first (ranked with BM25; matches in the summary count most) unless you give `sort`. Each issue then carries `match`:

```json
"match": { "field": "description", "snippet": "…the GATT session is null when the peer drops…",
  "highlights": [[4, 8]], "summary": [[0, 9]] }
```

`field` is where the snippet comes from (`summary`, `description`, `steps`, `expected`, `actual` or `note`, with `note_id`); `highlights` are `[start, end)` character ranges of the matched words in `snippet`, and `summary` the same for the issue's summary. Snippets are plain text: mark the ranges yourself rather than rendering them as HTML.

## Issue timeline

`GET /issues/{ref}/timeline` returns `{ issue, items, total, next_cursor }`. Each item is `{ type, at }` plus one of `note`, `event`, `test_run`, `doc` or `message`, in time order:

| `type` | What |
|---|---|
| `note` | A note you can read (private notes need the developer role, unless you wrote them) |
| `event` | A field or status change, claim, link, tag, occurrence or file change, as in the [event feed](#event-feed) |
| `test_run` | A run of one of the issue's tests: `test`, `kind`, `result`, `commit_sha`, `run_by`, `run_at` |
| `doc` | Documentation linked to the issue |
| `message` | A message in the issue's [chat thread](../chat.md#issue-threads), if you can see its channel |

`?order=desc` lists newest first. `?limit=` is 1 to 200 (default 100); pass `?cursor=<next_cursor>` for the next page, until `next_cursor` is `null`.

## Event feed

`GET /events` returns `{ events, next_after }`. Poll with `?after=<next_after>` to get only new events, oldest first. To read history newest first, use `?order=desc` and page back with `?before=<id>`. Filter with `project` or `issue`; `limit` up to 500.

## Examples

```sh
# Open, unassigned YT bugs, most urgent first
curl -H "Authorization: Bearer $DRAGONFLY_TOKEN" \
  "https://dragonfly.example.com/api/v1/issues?project=YT&open=true&handler=none"

# Report a crash (safe to retry with the same key and body; a different body with that key gets 409)
curl -X POST -H "Authorization: Bearer $DRAGONFLY_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: crash-2026-12-15-01" \
  https://dragonfly.example.com/api/v1/issues -d '{
    "project": "YT",
    "summary": "Android: crash when a peer disconnects mid-send",
    "severity": "crash",
    "error": { "type": "IllegalStateException", "stack": "..." },
    "environment": { "platform": "android", "os": "16", "app_version": "0.3.1" }
  }'
```
