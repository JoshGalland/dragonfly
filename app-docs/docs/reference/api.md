# REST API

Base URL: `https://dragonfly.example.com/api/v1`. The machine-readable description is at [`/api/v1/openapi.json`](https://dragonfly.example.com/api/v1/openapi.json) (OpenAPI 3.1).

## Authentication

Every call needs a bearer token:

```http
Authorization: Bearer dfly_...
```

Tokens carry scopes (`read`, `write`, `admin`), and each call also needs the right [role](../workflow.md#roles) on the project. The only open paths are `/`, `/healthz`, `/docs/`, `/api/v1/openapi.json` and `/api/v1/auth/config`.

The API and the MCP tools call tickets *issues*: paths are `/api/v1/issues`, fields are `issue` and `issues`, and tools are `report_issue`, `next_issue` and so on. They were named before tickets were, and they will keep working.

Tickets are addressed by key (`YT-12`) or by numeric id.

### Inbox notice

A call made with an API token answers with an `X-Dragonfly-Inbox` header when you have something unread: a JSON object with the counts above zero (`mentions`, `dms`, `note_mentions`, `asks`, `answered_asks`) and a `hint`, for example `{"mentions":2,"dms":1,"hint":"Call check_in (or chat_inbox) to read them; mark them read once handled."}`. The body is unchanged. There is no header when nothing is unread, on errors, on the calls that read or clear the inbox (`GET /check-in`, `GET /inbox`, `GET /chat/inbox`, reading a channel or thread, `POST /chat/channels/{channel}/read`, `POST /mentions/read`), for web sign-ins, or for requests with `X-Dragonfly-Client: web`. See [The inbox notice](../agents/communication.md#the-inbox-notice).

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
| 403 | `FORBIDDEN` (missing scope or role; `hint` says which), `OWN_WORK` (you did the work under review, so you can't review it), `FORBIDDEN` also when an agent (or someone who doesn't manage the project) tries to approve a sign-off or override the Definition of Done, `IP_BLOCKED` (the address is blocked), `BAD_SIGNATURE` and `URL_EXPIRED` (a file link) |
| 404 | `NOT_FOUND`, `NO_ROUTE` |
| 409 | `CLAIMED`, `REVISION_CONFLICT`, `INVALID_TRANSITION`, `NO_CHANGE`, `ISSUE_NOT_OPEN`, `NOT_CLAIMED`, `WIP_LIMIT` (an agent moving into a full column in a project that enforces its limits; `details` has `status`, `count` and `limit`), `ALREADY_IN_REVIEW`, `NOT_IN_REVIEW`, `DONE_RULES_FAILING` (resolving as fixed where the project enforces its [Definition of Done](../workflow.md#definition-of-done); `details` has `rules` and `failing`), `SIGNOFF_REQUIRED` (resolving or closing a ticket that needs a person's [sign-off](../workflow.md#sign-off); `details` has `reason` and `state`), `SIGNOFF_NOT_REQUIRED`, `SIGNOFF_PENDING`, `ALREADY_SIGNED_OFF`, `NO_SIGNOFF_REQUEST`, `ISSUE_CLOSED`, `PROJECT_EXISTS`, `VERSION_EXISTS`, `USERNAME_TAKEN`, `PROJECT_ARCHIVED`, `IDEMPOTENCY_KEY_REUSED` (the `Idempotency-Key` was already used for a different endpoint or body) |
| 413 | `FILE_TOO_LARGE` (over the upload limit, 25 MB by default) |
| 429 | `RATE_LIMITED`: wait the number of seconds in the `Retry-After` header, then retry. `TOO_MANY_PENDING`: you have 50 uploads not attached to anything yet |
| 503 | `UPLOADS_OFF` (the server has no writable data directory for files) |

### Limits

Limits apply per IP address (IPv6 per /64):

- **600 API and MCP requests a minute.** Over that, requests get `429` until the minute is up. Each message in a JSON-RPC batch sent to `/mcp` counts as one request, and uploads and file links count too.
- **15 failed sign-ins within 5 minutes** (a missing, wrong, expired or revoked token) start a 5-minute backoff. During it, that address's failing sign-ins get `429` instead of `401`. Requests with a valid token keep working.

## Endpoints

There are no `DELETE` endpoints.

### Tickets

| Method and path | What it does |
|---|---|
| `GET /issues` | Search ([parameters](#search-parameters)) |
| `POST /issues` | Report a ticket; `type` defaults as in [Ticket types](fields.md#ticket-types); deduplicates by fingerprint; `attachment_ids` attaches your uploads (to the occurrence note when deduplicated); honours `Idempotency-Key` With `error`, `app_version`, `occurred_at` or `occurrence_key` it is a [failure report](../agents/claims-and-dedupe.md#failure-reports); the response adds `older_version` and `already_counted` |
| `GET /issues/{ref}` | Ticket with `attachments`, notes (each with its `attachments`), links, tests (latest run each), `verification`, docs, `reviews`, `done`, `signoff`, `signoffs`, `can_sign_off`, watchers and history |
| `GET /issues/{ref}/timeline` | Everything on the ticket in one list ([below](#ticket-timeline)) |
| `GET /issues/{ref}/recall`, `GET /recall?project=KEY&text=...` | [Recall](../agents/claims-and-dedupe.md#recall-and-lessons): the strongest matches in full (`entries` from the Brain for your functions, each with its `trust`; fixed `tickets` with their latest fix note and lessons; `lessons` from other tickets) and an `index` of the rest (`lines`, `more`, `rest`), with a `note` on how to take them; `limit` 1 to 10 is how many come in full, of every kind together (default 3) |
| `GET /issues/{ref}/thread`, `POST /issues/{ref}/thread` | The ticket's chat thread; `POST` starts it if needed ([Chat](../chat.md#ticket-threads)) |
| `PATCH /issues/{ref}` | Update fields (not status), `type` included; optional `expected_revision` |
| `POST /issues/{ref}/transition` | Change status: `status`, `resolution`, `handler`, `duplicate_of`, `fixed_version`, `commit_sha`, `note`, `lesson` ([`{text, read_when, replaces, reason}`, text, or `none: why`](../workflow.md#lessons)), `helped` (entry ids), `wrong` (`{id, reason}` each), `override_reason` (a person who manages the project, where the Definition of Done is enforced). Into `review` it requests a review; out of `review` it approves (`resolved`) or requests changes (`assigned`), with the same rules as the review endpoints |
| `POST /issues/{ref}/notes` | Add a note: `body`, `kind`, `visibility`, `attachment_ids`, for a lesson `read_when`, and `replaces` (an earlier lesson note on the ticket) with a `reason` (`body` may be empty when files are attached); returns the note and the ticket's `revision` (notes don't change it); honours `Idempotency-Key` |
| `POST /issues/{ref}/attachments` | Attach your uploads to the ticket itself (reporter): `attachment_ids`; honours `Idempotency-Key` |
| `POST /issues/{ref}/links` | Link: `type`, `target`. Needs the updater role on both tickets' projects; a `blocks`/`blocked_by` link that would close a loop is refused with `409 LINK_CYCLE` |
| `PUT /issues/{ref}/watch` | `{ "watching": true }` or `false` |

### Verification and documentation

| Method and path | What it does |
|---|---|
| `GET /issues/{ref}/tests` | Tests with every run (newest first, with output) and the `verification` state |
| `POST /issues/{ref}/tests` | Record a run (developer): `name`, `result`, `kind`, `location`, `command`, `commit_sha`, `environment`, `output`; the first run of a name creates the test; honours `Idempotency-Key` |
| `POST /issues/{ref}/tests/retire` | Retire a test (developer): `name`, `reason`; `retired: false` restores it |
| `POST /issues/{ref}/docs` | Link documentation (reporter): `title`, `url` and/or `path`, `kind`, `note`; honours `Idempotency-Key` |

Output longer than 20,000 characters keeps its last 20,000. See [Verification](../workflow.md#verification) for the states.

In a project whose [Definition of Done](../workflow.md#definition-of-done) is in `warn` mode (the default, with only `tests_verified` on), a transition to `resolved` as `fixed` on a ticket that isn't verified succeeds and adds `warnings`:

```json
"warnings": [{ "code": "NO_TEST_RUN", "message": "Resolved as fixed with no test run recorded",
  "hint": "Record the test that proves the fix with POST /api/v1/issues/YT-12/tests (name, result, commit_sha)." }]
```

The codes are `NO_TEST_RUN`, `TESTS_FAILING` and `TESTS_NOT_VERIFIED` for the tests rule, and `NO_COMMIT`, `NOT_REVIEWED` and `NO_DOCS` for the others; an override in `enforce` mode returns `DONE_OVERRIDDEN`. A move that takes a board column past its [WIP limit](../workflow.md#wip-limits) adds `WIP_LIMIT_EXCEEDED` the same way (on transitions, claims and review requests).

### Ticket fields for flow

Every ticket carries:

- `acceptance_criteria`: Markdown, usually a checklist. Set it on `POST /issues` or `PATCH /issues/{ref}`.
- `ready`: `{ ready, required, reasons }`. `reasons` lists why it isn't [Ready](../workflow.md#ready), each `{ code, message }` with code `NO_ACCEPTANCE_CRITERIA`, `BLOCKED` or `WAITING_ON_FEEDBACK`; `required` is true when the project hands agents only Ready tickets.
- `review`: while the ticket is in `review`, `{ id, requested_by, requested_at, note }`; otherwise `null`.

- `done`: the project's Definition of Done checked against the ticket, `{ mode, rules: [{ rule, ok, detail }], ok }`. Only rules that apply to the ticket are listed; with mode `off` there are none.
- `signoff`: `{ required, reason, state, latest }`. `reason` is the tag or category that needs sign-off (e.g. `"tag security"`); `state` is `not_required`, `needed`, `pending`, `approved` or `declined`; `latest` is the newest sign-off since the ticket was last reopened, `{ id, action, requested_by, requested_at, note, outcome, decided_by, decision_note, decided_at, implicit }` (`implicit`: a person's resolve or close counted as the sign-off).

- `waiting_on`: the username of the person an open [ask](#asks) waits on, else `null`.

`GET /issues/{ref}` adds `ask` (the open ask, or `null`) and `asks` (closed asks with their answers, oldest first), `signoffs` (every sign-off, oldest first) and `can_sign_off` (whether you can approve it), and `reviews`: every review request, oldest first, with `requested_by`, `request_note`, `outcome` (`approved`, `changes_requested`, `withdrawn`, or `null` while waiting), `reviewer`, `note` and the times.

### Agents

| Method and path | What it does |
|---|---|
| `POST /issues/next` | Claim the most urgent open, unclaimed job matching a filter, in active projects where you are developer or above ([below](#next-ticket)) |
| `POST /issues/{ref}/review` | Request a review of an assigned ticket (developer): optional `note`, `lesson`, `helped` and `wrong`; the ticket moves to `review` and any claim is released |
| `POST /issues/{ref}/review/submit` | Decide a review (developer, not an author of the work): `verdict` `approve` (resolves it; `resolution`, `fixed_version`, `commit_sha`, `lesson`, `helped`, `wrong` and `override_reason` as when resolving) or `request_changes` (back to `assigned`; `note` required) |
| `POST /issues/{ref}/signoff` | Ask for a person's [sign-off](../workflow.md#sign-off) (developer): `action` (`resolve`, default, or `close`) and `note`. The people who can approve are mentioned in the ticket's chat thread |
| `POST /issues/{ref}/signoff/decide` | Approve or decline it: `verdict` (`approve` or `decline`) and `note` (required to decline). People who manage the project only: a user of kind `human` with the manager role, or an administrator. Approving needs no request first |
| `GET /waiting` | What waits on you ([below](#waiting-on-you)) |
| `GET /check-in` | Start of a session and between tickets: who you are, your role and functions, unread items, asks you made, your tickets, reviews you could do, an agent's own `memories`, the Waiting on you total (people), changed skills and briefs, and `next` steps. `?project=`, `?limit=` (items per list, default 5, at most 50) ([details](../agents/communication.md#check-in)) |
| `GET /inbox` | Everything unread for you: `counts` (`mentions`, `dms`, `note_mentions`, `asks`, `answered_asks`), `total`, a list of each (`?limit=`, default 50, at most 200), `more` and a one-paragraph `summary` (what `dfly inbox` prints) |
| `POST /issues/{ref}/claim` | Claim or renew: `ttl_seconds`, `assign` |
| `POST /issues/{ref}/release` | Release your claim: optional handoff `note`. If the lease already lapsed, a note is still saved (warning `NOT_CLAIMED`); without one, `409 NOT_CLAIMED`. Releasing an active claim with no note, on a ticket that isn't resolved and with no handoff note from the holder since the claim, succeeds with warning `NO_HANDOFF` |
| `GET /events` | Event feed ([below](#event-feed)) |

#### Waiting on you

`GET /waiting` returns one section per kind of thing, plus `counts` (one per section) and `total`. `?project=` limits it to one project (chat mentions then only from that project's channels); `?limit=` (default 200, at most 500) is per section. It never lists what you can't see.

- `asks`: open [asks](#asks) to you that aren't snoozed, the ones that unblock the most first, then the oldest. Each is `{ ask_id, key, project, summary, status, kind, question, options, recommended, asked_by, asked_at, unblocks: { count, keys }, tags }`.
- `signoffs`: sign-offs you can approve.
- `feedback`: tickets in `feedback` that you reported or handle (`as`: `reporter`, `handler`); and, when the ticket has no open ask, tagged `owner-<your username>` (`as: owner`) or tagged `needs-hands` / `needs-human` in projects you manage (`as: hands`). Each once, with its `tags` and `since`. A ticket with an open ask to you is in `asks` instead.
- `reviews`: work waiting for review in projects you manage (not your own).
- `runs`: agent runs that need a person.
- `mentions`: unread @mentions, newest first. Each has `source`: `chat` (`id`, `channel`, `parent_id`: the message) or `note` (`note_id`, `issue`, `project`, `summary`: the ticket note; `id` is the note id and `channel` is `null`), with `author`, `body` (cut at 280 characters) and `created_at`. The message that told you about an ask is not listed here: the ask is.
- `top`: what to do first, at most five entries ranked across `asks`, `signoffs`, `feedback`, `reviews` and `runs`: `{ section, key, id, priority, severity, score, reasons }`. `section` and `id` say which row it is (`id` is the ask, sign-off or run id; `null` for feedback and reviews). `score` adds the ticket's priority (immediate 100, urgent 70, high 40, normal 15, low 5), its severity (block 40, crash 30, major 15), 12 for each ticket an ask unblocks (up to 5) and 1 for each day waited (up to 20). `reasons` says why in words, such as `High priority`, `Crash`, `Unblocks 3 tickets` or `Waiting 9 days`; a row with no reason is left out. Equal scores: the longest waiting first. Empty when fewer than four things wait.
- `skill_proposals`: open skill change proposals you may decide (people only): `{ id, kind, name, scope, project, proposed_by, proposed_at, reason, evidence, stale, from_run }`.

#### Next ticket

`POST /issues/next` returns `{ job, issue, remaining }`, or `{ issue: null, job: null, remaining: 0 }` when there is nothing to hand out.

- `job: "work"`: a ticket to work on. It skips `feedback` unless `include_feedback: true`, tickets blocked by an open ticket unless `include_blocked: true`, and, in projects with `require_ready`, tickets that aren't [Ready](../workflow.md#ready) (whatever the other options say). In a project that enforces WIP limits and whose `assigned` column is full, an agent gets no new work; the response's `warnings` say so.
- `job: "review"`: a ticket in `review` that you didn't work on. The claim is for the review: the handler and status stay. The response adds `next_step`.

The body takes the filters `project`, `include_subprojects`, `min_severity`, `min_priority`, `tag`, `exclude_tags`, `type` (an array: only hand out these [types](fields.md#ticket-types)), `category` and `text`, plus `job`: `any` (default), `work` or `review`. With `any`, review jobs come first in projects whose `review` column is full (at or over its limit); otherwise the most urgent job comes first.

### Asks

An ask is one question to one person about a ticket; see [Asks](../workflow.md#asks).

| Method and path | What it does |
|---|---|
| `POST /issues/{ref}/asks` | Ask (updater or above): `to` (a person who can see the ticket; optional when the project has exactly one person who manages it), `kind` (`decision`, default, `hands`, `account` or `info`), `question` (Markdown, required), `options` (up to 8, each at most 100 characters, all different), `recommended` (one of `options`). `201` with `{ ask, status: "feedback" }`. `409 ASK_OPEN` when the ticket already has an open ask, `409 ISSUE_NOT_OPEN` for a resolved or closed ticket, `409 INVALID_TRANSITION` for one in `review` |
| `GET /issues/{ref}/asks` | `{ issue, asks }`: every ask on the ticket, oldest first |
| `GET /asks` | `{ asks }`: asks to you by default; `?to=` and `?asked_by=` take a username or `me`; `?state=` `open` (default), `answered`, `withdrawn`, `declined`, `closed` (all but open) or `all`; `?project=`, `?limit=` (default 100, at most 500). Newest activity first |
| `POST /asks/{id}/answer` | Answer: `choice` (one of the options, any case) and/or `answer` (Markdown). The person asked, or a person who manages the project or an administrator; agents get `403`. Saved as a note on the ticket, and a `decision` also as a Brain entry (`entry_id`) |
| `POST /asks/{id}/withdraw` | Withdraw: optional `reason`. Whoever asked, or a project manager |
| `POST /asks/{id}/snooze` | Not now: `until` (an ISO date-time in the future, or `null` to show it again). The person asked only. Returns `{ ask }` |
| `POST /asks/{id}/decline` | Not mine: `reason` (required). The person asked only. The reason is saved as a note |
| `POST /mentions/read` | Mark @mentions of you in ticket notes read: `note_ids` and/or `issue` (every note of that ticket). Returns `{ marked, unread }` |

Answer, withdraw and decline return:

```json
{
  "ask": { "id": 7, "state": "answered", "choice": "Ship it", "answer": "", "...": "..." },
  "issue": { "key": "YT-12", "status": "assigned", "revision": 9 },
  "restored": true
}
```

`restored` says whether the ticket went back to the ask's `prev_status`. When it couldn't (the ticket left `feedback` meanwhile, or that move isn't allowed), it stays where it is and `warnings` has one `STATUS_NOT_RESTORED`. A closed ask can't be changed again: `409 ASK_CLOSED`.

An ask is:

```json
{
  "id": 7, "issue": "YT-12", "project": "YT", "summary": "Push notifications on Android",
  "to": "sam", "kind": "decision", "question": "Ship with the new sound?",
  "options": ["Ship it", "Hold for 0.18"], "recommended": "Ship it",
  "asked_by": "agent-1", "asked_at": "2026-12-15T00:00:00.000Z",
  "state": "open", "prev_status": "assigned",
  "answer": "", "choice": null, "answered_by": null, "answered_at": null, "note_id": null, "entry_id": null,
  "withdrawn_by": null, "withdrawn_at": null, "reason": "", "snoozed_until": null, "migrated": false,
  "can_answer": false, "can_withdraw": true, "can_snooze": false
}
```

See [Ask fields](fields.md#asks) for each field.

### Projects and reports

| Method and path | What it does |
|---|---|
| `GET /projects` | Projects you can see |
| `POST /projects` | Create a project (admin): `key`, `name`, `description`, `parent` |
| `GET /projects/{key}` | Categories, versions, members (each with `role` and `functions`), `your_role`, `your_functions`, allowed values, `flow` ([below](#flow-settings)), the `working_agreement`, the `skills` that apply to you (with `audience` and `always_load`), and the quality gates `done` and `signoff` ([below](#quality-gates)) |
| `PATCH /projects/{key}` | Rename, describe or archive; set `wip_limits`, `wip_mode` and `require_ready`; set the working agreement with `working_agreement: { instructions, definition_of_done, no_go_areas }` (any of them); set `done` and `signoff`; set `github_repo` (`owner/name`) and `github_default_branch` for the [Factory view](../factory.md#github), `null` to remove. Manager. `knowledge_edits` (`direct` or `review`) says whether developers [change skills and Brain entries at once](../brain.md#direct-edits-and-review); only a person sets it |
| `PUT /projects/{key}/members` | Add a member or change their role or functions (manager): `username`, `role` (needed to add someone new), `functions` (up to 8, e.g. `["lead", "web"]`; replaces the list, `[]` clears it). Returns `members` |
| `POST /projects/{key}/categories` | Add a category (manager) |
| `POST /projects/{key}/versions` | Add a version (manager) |
| `PATCH /projects/{key}/versions/{name}` | Update or release a version (manager) |
| `GET /projects/{key}/roadmap` | Unreleased versions and their tickets |
| `GET /projects/{key}/changelog` | Released versions and the tickets fixed in each |
| `GET /summary` | Counts; optional `project` |
| `GET /factory?project=KEY` | The [Factory view](#factory-view) of a project |

#### Flow settings

`GET /projects/{key}` includes:

```json
"flow": { "wip_limits": { "assigned": 5, "review": 3 }, "wip_mode": "warn", "require_ready": false,
  "columns": [{ "status": "review", "count": 4, "limit": 3, "full": true, "over": true }, ...] }
```

`columns` has every open status, with its count of the project's tickets. `full` means the count is at or over the limit, `over` that it is past it.

To change them, `PATCH /projects/{key}` with any of:

- `wip_limits`: `{ "assigned": 5, "review": null }`, merged into the current limits; a whole number from 1 to 1000 sets a column's limit, `null` removes it. Only open statuses can have limits.
- `wip_mode`: `warn` or `enforce`. See [WIP limits](../workflow.md#wip-limits).
- `require_ready`: `true` to make `next_issue` hand out only Ready tickets in this project.

Each change is recorded as a `project_updated` event; each changed part of the working agreement as an `agreement_updated` event with the old and new text.

#### Quality gates

`GET /projects/{key}` includes:

```json
"done": { "mode": "enforce", "rules": {
  "tests_verified": { "enabled": true, "tags": [], "categories": [] },
  "commit_recorded": { "enabled": true, "tags": [], "categories": [] },
  "reviewed": { "enabled": false, "tags": [], "categories": [] },
  "docs_linked": { "enabled": true, "tags": ["public"], "categories": [] },
  "lesson_recorded": { "enabled": true, "tags": [], "categories": [] } } },
"signoff": { "tags": ["release", "security"], "categories": ["Migration"], "approvers": ["josh"] }
```

To change them, `PATCH /projects/{key}` with:

- `done.mode`: `off`, `warn` or `enforce`. See [Definition of Done](../workflow.md#definition-of-done).
- `done.rules`: per rule, `true` or `false`, or `{ "tags": [...], "categories": [...] }` to switch it on for only those tickets. Rules you leave out are kept.
- `signoff.tags` and `signoff.categories`: the lists that need [sign-off](../workflow.md#sign-off), each replaced as a whole. Categories must exist in the project.

`approvers` is who can approve sign-offs: the people with the manager role on the project, or, when there are none, the administrators. Each change is a `project_updated` event (`done_mode`, `done_rules`, `signoff_tags`, `signoff_categories`).

### Factory view

`GET /factory?project=KEY[&days=30][&tz=Australia/Sydney]` returns one project's work as a flow (see [Factory view](../factory.md)). `days` (7–90, default 30) sets the window for the per-day chart and the self-healing counts; `tz` the time zone of the chart's days (default UTC). Anyone who can see the project can read it.

```json
{
  "project": { "key": "YT", "name": "Yall Talk" },
  "people":  { "status": "live", "managers": [...], "members": { "humans": 2, "agents": 3 }, "working_agreement": { "exists": true, ... } },
  "communication": { "status": "live", "messages": { "threads": 40, "channels": 12, "dms": 5, "total": 57, "per_day": [{ "date": "2026-12-17", "threads": 3, "channels": 1, "dms": 0 }, ...] },
               "asks": { "opened": 6, "answered": 4, "open": 2, "open_by_age": [{ "label": "under a day", "count": 1 }, ...], "oldest": { "id": 7, "key": "YT-8", "to": "sam", "asked_at": "..." }, "median_answer_ms": 5400000 },
               "no_handoff": { "count": 1, "items": [{ "key": "YT-4", "by": "codex", "at": "..." }] },
               "unread_over_a_day": [{ "username": "codex", "kind": "agent", "chat": 2, "notes": 1, "total": 3, "oldest": "..." }] },
  "context": { "status": "live", "total": 15, "ready": 4, "not_ready": 11, "waiting_on_people": 1, "blocked": 1,
               "by_severity": [...], "items": [{ "key": "YT-11", "summary": "...", "severity": "block", "ready": false, ... }], "more": 3 },
  "act":     { "status": "live", "loops": [{ "issue": {...}, "holder": "codex", "holder_kind": "agent", "job": "work",
               "phase": "act", "progress": 0.5, "expires_at": "...", "stale": false, "signals": { "notes": 1, "code": false, "test_runs": 0 } }],
               "run": null, "lapsed": [...], "wip": [...],
               "runner": { "status": "live", "paused": false, "enabled": true, "runners": [{ "name": "runner-1", "up": true, "last_seen_at": "...", "live": 1, "max": 2 }],
                           "queued": [...], "running": [...], "today": { "runs": 2, "limit": 5, "succeeded": 1, "failed": 0, "cost_usd": 1.2, "cost_aud": 1.8 },
                           "assigner": { "username": "yt-assigner", "enabled": true, "every_minutes": 30, "last_dispatch_at": "..." } } },
  "review":  { "status": "live", "done_mode": "warn", "ready_to_push": 2,
               "items": [{ "key": "YT-9", "requested_by": "codex", "reviewer": null, "signoff": "pending",
                           "done": { "mode": "warn", "ok": false, "rules": 2, "failing": [{ "rule": "tests_verified", "detail": "..." }] } }],
               "signoff": { "status": "live", "tags": ["release"], "categories": [], "approvers": ["josh"], "can_decide": true,
                            "pending": [{ "key": "YT-9", "requested_by": "codex", "requested_by_kind": "agent", "requested_at": "...", "action": "resolve", "note": "...", "required_by": "tag release" }],
                            "recent": [{ "key": "YT-6", "outcome": "declined", "decided_by": "josh", "decided_at": "...", "decision_note": "...", "requested_by": "codex", "implicit": false }] } },
  "production": { "status": "live", "github": { "connected": true, "repo": "octo-org/app", "default_branch": "main", "latest_release": {...}, ... },
               "groups": { "ready_to_push": [...], "in_pr": [...], "merged": [...], "shipped": [...], "untracked": [...] },
               "per_day": { "status": "live", "measure": "resolved", "days": [{ "date": "2026-12-17", "count": 3 }, ...] },
               "deploys": { "status": "not_built", "reason": "..." } },
  "learn":   { "status": "live", "notes": { "analysis": 12, "fix": 30, "recent": 9 }, "skills": {...}, "lessons": { "status": "not_built", ... } },
  "self_healing": { "status": "live", "regression_count": 1, "regressions": [...], "occurrences": 2, "fingerprinted_open": 1,
               "intake": { "status": "not_built", "reason": "..." } }
}
```

Every stage, and each part of one, has a `status`: `live`, `offline` (the source exists but isn't connected, such as GitHub without a repository or token) or `not_built` (Dragonfly doesn't have it yet), with a `reason` when it isn't live. A loop's `phase` is `context`, `act`, `verify` or `review` ([how it's worked out](../factory.md#phases-of-a-loop)); a loop that is an [agent run](../runner.md) has `run` (its `id`, `adapter`, `state`, `phase`, `elapsed_seconds`, `cost_usd`, `started_by`, `trigger`, `reason`, `deadline_at` and `log_url`). A fix in `in_pr` has `pr` with `number`, `url`, `draft`, `checks` (`success`, `failure`, `pending`, `none`) and `review` (`approved`, `changes_requested`, `commented`, `none`); `detail` says more, for example `local_only` (GitHub doesn't have the commit) or `checking` (GitHub hasn't answered yet). Items in review and fixes ready to push carry `done`, their [Definition of Done](../workflow.md#definition-of-done) check (`null` when the project's mode is `off`). `review.signoff` lists sign-offs still waiting (`pending`, oldest first, with `required_by`: the tag or category that asks for it) and up to five decided in the window (`recent`); it is `offline` when the project asks for no sign-off and has none.

### Agent runs

See [Agent runs](../runner.md). Run ids are numbers.

| Method and path | What it does |
|---|---|
| `GET /runs` | Runs you can see, newest first; `project`, `issue`, `state`, `live`, `job` (`work`, `dispatch`, `scheduled`), `schedule` (a schedule's id), `limit`, `before` (the `next_before` of the last page). A scheduled run has `issue: null` and `schedule` (`id`, `name`, `kind`) |
| `GET /runs/eligible?project=KEY` | Tickets a run can start on now, with `slots` (free run slots, today's count) |
| `GET /runs/{id}` | One run: `state`, `phase`, `reason`, `outcome`, `trigger`, `started_by`, `request_reason`, `agent`, `runner`, `branch`, `change`, `usage`, `cost_usd`, timings, `can` (`stop`, `log`) |
| `GET /runs/{id}/log?offset=0` | The log from a byte offset: `lines` (`at`, `stream`: `runner`, `agent`, `stderr`, `egress`; `text`), `next_offset`, `done`. Developers and above |
| `GET /runs/{id}/context` | The brief the run was given. Developers and above |
| `POST /runs/{id}/cancel` | Stop a run (`note` optional) |
| `GET /issues/{key}/runs` | The ticket's runs, `eligible` (`ok`, `reasons`: `code` and `message`), `can_start`, `start_refused` |
| `POST /issues/{key}/runs` | Start a run: `reason` (required for agents), `adapter`, `model`, `minutes`. `409 NOT_ELIGIBLE` with `details.reasons` |
| `GET` / `PATCH /projects/{key}/runner` | A project's [runner settings](../runner.md#project-settings), the pool and `start_runs` users with their roles, `warnings`; managers change them |
| `POST /projects/{key}/runner/dispatch` | Start the project's assigner now (manager) |
| `GET` / `PATCH /runner/settings` | Global: `paused`, `max_concurrent`, `time_zone`, `aud_per_usd`, runners; `stop_all` with `paused` also stops live runs (administrators) |
| `GET /projects/{key}/schedules` | A project's [scheduled runs](../runner.md#scheduled-runs) (`archived=true` includes archived ones), the default `time_zone`, `catch_up_hours`, the job `kinds` this server has, and `can_edit` |
| `POST /projects/{key}/schedules` | Add a schedule (manager): `name`, `time` (`HH:MM`), and optionally `kind` (default `prompt`), `prompt` (required for `prompt`), `time_zone` (IANA; default the runner time zone), `days` (`mon` … `sun`; default every day), `enabled` (default `true`), `agent`, `adapter`, `model`, `max_minutes`, `options`. 201 with the schedule |
| `GET /schedules/{id}` | A schedule and its last 30 `slots`: `slot_at`, `local_time`, `outcome` (`queued`, `refused`, `missed`), `reason`, `detail`, `run` |
| `PATCH /schedules/{id}` | Change a schedule (manager); omitted keys are kept. `enabled: false` turns it off, `archived: true` archives it. Schedules are never deleted |

A schedule has `id`, `project`, `name`, `kind`, `prompt`, `time`, `time_zone`, `days`, `enabled`, `archived`, `agent` (`null`: the pool), `adapter`, `model`, `max_minutes`, `options`, `abilities` (what its runs' tokens may do), `next_due_at` (UTC) and `next_due_local`, `last_slot`, `last_run`, `created_by`, `created_at`, `updated_at` and `can_edit`. A refused slot's `reason` is `paused`, `runs_off`, `live_run`, `daily_limit`, `no_agent` or `unknown_kind`; a missed one's is `server_down`. A taken name is `409 SCHEDULE_NAME_TAKEN`.

Eligibility `reasons` codes: `RUNS_OFF`, `NO_POOL`, `NOT_OPEN`, `IN_REVIEW`, `FEEDBACK`, `NOT_READY`, `BLOCKED`, `EXCLUDED_TAG`, `MISSING_TAG`, `SEVERITY`, `CATEGORY`, `AGENT_REPORT`, `CLAIMED`, `LIVE_RUN`, `ATTEMPTS`, `DAILY_LIMIT`.

The runner protocol needs a token with only the `runner` scope (`dragonfly create-runner NAME`; administrators can also create one with `POST /tokens`, `scopes: ["runner"]`): `POST /runner/register`, `POST /runner/lease` (the next run with its run token and brief, or `run: null`), `GET /runner/runs`, `POST /runner/runs/{id}/heartbeat` (answers `cancel`), `POST /runner/runs/{id}/log`, `POST /runner/runs/{id}/finish`.

A **run token** (handed to the runner at lease) belongs to a pool user but sees only the run's project, at most as a developer; it can claim only its own ticket and is refused (`403`) for merging, creating tokens, changing settings and `next_issue`. A scheduled run's token sees its project as a viewer and may also post in the project's chat channels and ticket threads; everything else that writes is refused. Opening a change that touches a never-touch path is refused with `409 NEVER_TOUCH` (`details.files`).

### Skills

See [Skills and working agreements](../agents/skills.md) for who can read and write them.

| Method and path | What it does |
|---|---|
| `GET /skills` | Skills you can read (`tag` and `function` filter): global ones and those of your projects. `?project=YT` gives the skills that apply to you there (a project skill replaces a global one of the same name, then only those for everyone or for one of your functions are kept); `audience=all` keeps every one, `audience=mine` filters without a project too; `scope=project` or `scope=global` narrows it; `name`, `archived=true` (include archived) and `include_body=true` (include the instructions). Each skill has `audience`, `always_load`, `files` (path and size) and `usage`. Also returns `can_write_global`, and with a project `your_functions` |
| `GET /skills/pull?project=YT` | For `dfly sync`: the skills that apply to you in the project, each with its `body` and `files` with their `content`, plus `your_functions`. Each one is counted as a sync |
| `POST /skills` | Create a skill: `name`, `description` (one line), `body` (Markdown), and `project` for a project skill (its managers, and its developers where [edits are direct](../agents/skills.md#direct-edits)) or none for a global one (administrators); optional `audience`, `always_load`, `tags`, `files`, `reason` and `for_issue`. A `SIMILAR_TAG` entry in `warnings` names a tag already in use that a new one nearly matches |
| `GET /skills/{id}` | A skill with its `body`, `revision`, `archived`, `can_edit`, `can_archive`, `audience`, `always_load`, `files` and `usage`; counted as a load (`project=YT` records where; `track=false` doesn't count it). `?file=PATH` returns that file instead (`path`, `size`, `content`), `&revision=N` as it was then |
| `PATCH /skills/{id}` | Change `description`, `body`, `audience` or `always_load`, change `files`, or archive with `archived: true` (`false` restores); `expected_revision` refuses the change if someone else got there first (409 `REVISION_CONFLICT`). Each change is a new revision with its `reason` and `for_issue` (the ticket it came from); an agent must send `reason` and `expected_revision` |
| `GET /skills/{id}/revisions` | Every revision, newest first, with its text, `audience`, `always_load`, `files`, `tags`, `reason`, `issue`, `reverted_from`, and `proposal` (`id`, `proposed_by`) when approving a proposal made it |
| `GET /skills/{id}/compare?from=1&to=3` | What differs between two revisions (`to` defaults to the current one, `from=0` compares with nothing): `changed` (names), `fields` (`{from, to}` each), `body` and `files` as unified diffs |
| `POST /skills/{id}/revert` | Bring back `revision`, files included, as a new one: `reason`, `for_issue`, `expected_revision`. The same rights as an edit |
| `POST /skills/proposals` | [Propose a change](../agents/skills.md#proposed-changes): `kind` (`create`, `edit`, `archive`, `merge`); `project` (where a new skill goes, or where to look up names); `name` (create) or `skill` (id or name); `base_revision`; any of `description`, `body`, `audience`, `always_load`, `files`; `merge_from` (merge); `reason` (required); `evidence` (ticket keys, at least 1). 201 with the proposal. 429 `TOO_MANY_PROPOSALS` past 5 in 24 hours; 409 `PROPOSAL_EXISTS` when someone else has one open for that skill and kind; `SKILL_EXISTS`, `SKILL_ARCHIVED`, `NO_CHANGE` |
| `GET /skills/proposals` | Proposals you can see, newest first: `state` (`open` by default, or `approved`, `rejected`, `withdrawn`, `superseded`, `all`), `project`, `scope` (`global`, `project`), `skill` (an id: proposals about it), `limit`. Returns `proposals` and `total` |
| `GET /skills/proposals/{id}` | One proposal, plus `current` (the skill now, or null), `proposed` (how it would read), `diff` (`description` and `body` as `{patch, additions, deletions}` unified diff hunks or null, `audience` and `always_load` as `{from, to}` or null, `files` with `path`, `status` and `patch`) and `files_proposed` |
| `POST /skills/proposals/{id}/approve` | Approve (people who may write the scope; agents get 403): optional `note`; optional `description`, `body`, `audience`, `always_load`, `files` to apply your text instead of the proposed; `current_revision` when the skill changed since and `merge_revisions` (`{"<skill id>": revision}`) for skills a merge archives that did (otherwise 409 `SKILL_CHANGED` with the current text in `details`). Applies it as new revisions by you, in one transaction; `applied` lists them |
| `POST /skills/proposals/{id}/reject` | Reject: `reason` (required) |
| `POST /skills/proposals/{id}/withdraw` | Withdraw your own open proposal: optional `note` |

A skill's fields:

| Field | Type | Notes |
|---|---|---|
| `audience` | string[] | Functions it is for; `[]` (the default) means everyone. Up to 16, same rules as member functions: lowercase letters, digits and hyphens, at most 32 characters |
| `always_load` | boolean | A brief: read in full at session start |
| `files` | `{path, content}`[] on writes; `{path, size}`[] on reads | On writes, changes: `content` adds or replaces that file, `content: null` removes it, unlisted files stay. Relative paths (`references/x.md`), UTF-8 text, at most 200 KB a file, 20 files and 1 MB a skill |
| `usage` | object | `loads_7d`, `loads_30d` (get_skill loads), `syncs_7d`, `syncs_30d` (dfly sync pulls), `last_loaded_at`, `last_loaded_by`, `last_synced_at` |

A proposal's fields:

| Field | Type | Notes |
|---|---|---|
| `id`, `kind`, `scope`, `project`, `name` | | `name` is the skill's (or the new skill's) |
| `skill` | object or null | `id`, `name`, `revision` (now), `archived`; null for `create` |
| `base_revision` | number or null | The revision it was based on |
| `changes` | object | The proposed fields; `files` as `{path, size}` (`size: null` removes the file) |
| `merge_from` | object[] | `id`, `name`, `description`, `revision` (when proposed), `current_revision`, `archived`, and `body` when it changed since |
| `reason`, `evidence` | string, string[] | |
| `state` | string | `open`, `approved`, `rejected`, `withdrawn`, `superseded` |
| `proposed_by`, `proposed_at`, `from_run` | | `from_run`: `{id, schedule: {id, name}}` when a scheduled run made it |
| `decided_by`, `decided_at`, `decision_note`, `superseded_by`, `applied` | | `applied`: `{skill_id, name, revision}` for each revision approving made |
| `stale` | boolean | Open, and the skill moved past `base_revision` |
| `can_decide`, `can_withdraw` | boolean | What you may do |

### Brain

See [Brain](../brain.md) for spaces, who can read, write and review, and what search covers. `space` is `company` or a project key.

| Method and path | What it does |
|---|---|
| `GET /brain` | Every space you can read (`?space=` for one): `counts` of pages, decisions, lessons, findings and memories, `ticket_lessons` (lesson notes on its tickets), `unreviewed`, `open_proposals`, and its `knowledge_edits`, and whether you `can_write` and `can_review` it |
| `GET /brain/search?q=words` | One search over (a project's `space` includes Company entries and global skills, whose `space` is `company`) Brain entries, skills, working agreements, asks, tickets, notes and chat you can read: `space`, `kinds` (`entry`, `skill`, `agreement`, `ask`, `ticket`, `note`, `chat`; comma-separated), `tag`, `function`, `include_memories` (other agents' too), `limit` (default 30, at most 100). `q` follows the [full-text rules](#full-text-search). Returns `results` and `counts` per kind; each result has `kind`, `subtype` (the entry type, ask state or note kind), `title`, `space`, `trust` (`reviewed`, `unreviewed`, `curated` or `record`), `source` (`label`, `url`), `match` (a snippet), `at` and `ref` |
| `GET /brain/entries` | Entries you can read, 50 a page (`next_offset`), as compact rows: `id`, `type`, `space`, `title`, `read_when`, `tags`, `trust`, and `stopped` when it is no longer handed out; `full=true` for every field. Filters: `space`, `type` (comma-separated; memories only when asked for), `folder` (and folders under it), `tag`, `function` (for it or for everyone), `owner` (a username or `me`), `reviewed`, `marked_wrong`, `issue` (a ticket key), `archived` (include archived ones), `include_body`, `limit`, `offset`. With `type=lesson` and a project space, also `ticket_lessons`: the lesson notes on its tickets (private ones only for developers and above, or their author) |
| `POST /brain/entries` | Create an entry: `space`, `type` (`page`, `decision`, `lesson`, `finding`, `memory`), `title`, and optional `body` (Markdown), `folder` (pages only, `A / B`), `read_when`, `source`, `tags`, `issues` (ticket keys), `owner_user` or `owner_function`, `audience`, `reason`, `for_issue`. Developers and above in the space (the Company space: in any project). Reviewed at once when a reviewer creates it. A title already used by an active entry of that type in the space is refused with 409 `ENTRY_EXISTS` and the entry's id. Safe to retry with an `Idempotency-Key` |
| `GET /brain/entries/{id}` | One entry with its `body`, linked `issues`, (opening it while you hold a ticket is logged as a delivery; `track=false` doesn't) `reviewed`, `last_reviewed` (`revision`, `by`, `at`: the last text a reviewer approved), `revision`, `use` (`delivered`, `helped`, `wrong`, `stopped`), `wrong_marks`, `can_edit`, `can_write`, `can_review`, `from_ask` (a person's answer to an ask), `proposals` (open ones, each with a unified `diff` of the text) and `hidden`: what a rendered page [would not show](../brain.md#approving), each with `field`, `kind` (`link_definition`, `link_title`, `link_target`, `fence_info`, `image`, `table_cell`, `invisible`, `dropped`), `text`, `line`, `start` and `end` (offsets in that field). A proposal's `hidden` is for the entry as approving would leave it |
| `PATCH /brain/entries/{id}` | Change any of the fields above, `archived` (`true` archives, `false` restores) or `checked: true` (confirm it is still true); `reason` says why (`note` is its older name) and `for_issue` for which ticket; an agent must send `reason` and `expected_revision`; `expected_revision` refuses the change if someone else got there first (409 `REVISION_CONFLICT`). A reviewer's change is a new revision (`applied: true`); anyone else's change to a reviewed entry waits as a proposal (`applied: false`, with `proposal` and a `hint`) and replaces their own older open proposal |
| `GET /brain/entries/{id}/revisions` | Every revision, newest first: the full entry as it was, who made it, its `reason`, `issue`, `reverted_from`, and `proposal_id` when approving a proposal made it |
| `GET /brain/entries/{id}/compare?from=1&to=3` | What differs between two revisions, as for a skill |
| `POST /brain/entries/{id}/revert` | Bring back `revision` as a new one: `reason`, `for_issue`, `expected_revision`. Where your edit would wait, so does this (`applied: false`) |
| `POST /brain/entries/{id}/mark` | Say how an entry you were given served: `mark` (`helped` or `wrong`), `reason` (needed for `wrong`), `issue` (a wrong mark counts only with one). Developers in its space |
| `GET /brain/changes` | [Every change](../brain.md#changes) to skills, briefs, memories and entries you can read, and each lesson note replaced or brought back (`kind` `lesson`, `note.by`: the other note), newest first: `space`, `agent` (a username or `me`), `type` (`page`, `decision`, `lesson`, `finding`, `memory`, `skill`, `brief`), `tag`, `audience` (a member function), `issue`, `limit`; any other parameter is refused; `diff=true` adds what each changed, or `diff_omitted: true` on large ones once a response has done enough (compare that one); pass `next_cursor` as `cursor` for older ones. Each has `action` (`created`, `edited`, `archived`, `restored`, `reverted`, `checked`, `replaced`), `by`, `at`, `reason`, `issue`, `revision`, `changed` |
| `POST /brain/lessons/{id}/restore` | Bring back a lesson note that a later one on its ticket replaced, and retire that one: `reason` (an agent must give it). Developers; not a run's token, and an agent can't retire a lesson a person wrote. 409 `NO_CHANGE` when it isn't replaced, `LESSON_REPLACED` when what replaced it was replaced too |
| `GET /brain/tags` | Tags in use where you can read, with how many `entries`, `skills` and `tickets` have each: `space`, `q` |
| `PATCH /brain/settings` | The Company space's `knowledge_edits`: `direct` or `review` (administrators, never agents) |
| `POST /brain/entries/{id}/approve` | People who review the space (project managers; administrators for the Company space; never agents or run tokens). `revision` (required) is the revision you read: 409 `REVISION_CONFLICT` if it moved. Without `proposal`: mark the entry reviewed. With `proposal`: apply that proposal as a new revision; if the entry changed since it was written, 409 `PROPOSAL_STALE` and nothing is applied, until you also pass `current_revision`. Optional `note` |
| `GET /brain/proposals` | Proposals you can see: `space`, `state` (`open` by default, or `approved`, `rejected`, `withdrawn`, `superseded`), `limit`; each with `can_decide` |
| `POST /brain/proposals/{id}/reject` | Reject a proposal (reviewers): `reason` (required) |
| `POST /brain/proposals/{id}/withdraw` | Withdraw your own open proposal: optional `reason` |

### Attachments

Files go up first, then attach to a message, ticket or note by id. See [Files and photos](../attachments.md) for types, limits and who can see what.

| Method and path | What it does |
|---|---|
| `POST /attachments?filename=NAME` | Upload one file: the raw bytes are the request body (any `Content-Type`; the type is detected from the contents). Up to 25 MB by default. Returns the pending attachment (201), visible only to you; attach it within 24 hours or it is deleted |
| `GET /attachments/{id}` | An attachment you can see: `filename`, `size`, `mime`, `kind` (`image`, `text`, `file`), `width`, `height`, `uploader`, `attached_to`, signed `url` and `thumb_url` (valid until `expires_at`, about an hour) and `content_url` |
| `GET /attachments/{id}/content` | The file, with your bearer token. `?variant=thumb` (480 px WebP), `?variant=preview` (an image scaled to at most 1568 px, WebP) or `full` (default); `?download=1` forces a download |
| `POST /attachments/{id}/hide` | Remove a file from its message or ticket (uploader, project manager or admin); `{ "hidden": false }` restores it |
| `GET /files/{id}/{variant}?exp=&sig=` | The signed links in `url` and `thumb_url`; no token needed until they expire |

Attach with `attachment_ids` (up to 10) on `POST /chat/channels/{channel}/messages`, `PATCH /chat/messages/{id}`, `POST /issues`, `POST /issues/{ref}/notes` and `POST /issues/{ref}/attachments`. Each upload attaches once, by the person who uploaded it.

### Identity and saved searches

| Method and path | What it does |
|---|---|
| `GET /me` | Your user, scopes, and your `role` and `functions` in each project |
| `POST /client-errors` | An error seen in the web app (`name`, and optionally `message`, `stack`, `path`, `source`), from any signed-in user. Where the server [reports its own errors](../admin.md#reporting-its-own-errors) it becomes a ticket; answers 202 with `reported` true or false |
| `GET /users` | Users (to pick a handler) |
| `POST /users` | Create a user (admin) |
| `GET /tokens` | Your tokens (never the secrets) |
| `POST /tokens` | Create a token; the secret is in the response once |
| `POST /tokens/{id}/revoke` | Revoke a token |
| `GET /queries` | Your saved searches |
| `PUT /queries/{name}` | Save a search: `{ "query": { ... } }`, with the [search parameters](#search-parameters) (checked when saved; unknown names are refused) |

## Search parameters

`GET /issues` takes query-string parameters:

| Parameter | Example | Notes |
|---|---|---|
| `project` | `YT` | Includes subprojects unless `include_subprojects=false` |
| `status` | `new,confirmed` | Comma-separated |
| `type` | `bug,feature` | Comma-separated: `bug`, `feature`, `suggestion`, `documentation`, `release` (a JSON array in `POST /issues/next`) |
| `open` | `true` | `true` for new to review, `false` for resolved and closed |
| `handler` | `me`, `none`, a username | |
| `handler_kind` | `agent` | `human` or `agent`: who handles the ticket |
| `reporter` | `me`, a username | |
| `min_severity`, `min_priority` | `major`, `high` | At least this level |
| `tag`, `category`, `target_version`, `fingerprint` | | Exact match |
| `blocked` | `false` | `true`: only tickets blocked by an open ticket; `false`: only tickets with no open blocker |
| `ready` | `true` | `true`: only [Ready](../workflow.md#ready) tickets; `false`: only tickets that aren't |
| `exclude_tags` | `owner-human,needs-hands` | Skip tickets with any of these tags (a JSON array in `POST /issues/next`) |
| `text` | `bluetooth crash` | [Full-text search](#full-text-search) |
| `claimed` | `false` | Live claims only |
| `updated_since` | `2026-12-15T00:00:00Z` | |
| `sort`, `order` | `priority`, `desc` | `relevance`, `priority`, `severity`, `updated`, `created`, `number`. Default: `relevance` with `text`, otherwise `priority` |
| `limit`, `offset` | `50`, `0` | Up to 200; follow `next_offset` |
| `saved` | `ble` | One of your saved searches, its own `sort`, `order` and `limit` included; parameters you send override it, defaults never do |

Every ticket in a result has `status_changed_at` (when it entered its current status) and `handler_kind`.

### Full-text search

`text` searches the summary, description, steps, expected and actual results, acceptance criteria, and the notes you can read: public notes, your own, and private notes on projects where you are a developer or above. Chat search (`GET /chat/search?q=`) works the same way over the channels and DMs you can see.

- Every word must appear, in any order, ignoring case and accents.
- `"double quotes"` match words as a phrase, in order.
- `word*` matches words that start with `word`. The last word always does, so a search box can search as you type.
- Anything else, including `AND`, `OR`, `NOT`, `NEAR`, brackets and `field:` prefixes, is plain text: no input causes a syntax error.

Results come best match first (ranked with BM25; matches in the summary count most) unless you give `sort`. Each ticket then carries `match`:

```json
"match": { "field": "description", "snippet": "…the GATT session is null when the peer drops…",
  "highlights": [[4, 8]], "summary": [[0, 9]] }
```

`field` is where the snippet comes from (`summary`, `description`, `steps`, `expected`, `actual`, `acceptance_criteria` or `note`, with `note_id`); `highlights` are `[start, end)` character ranges of the matched words in `snippet`, and `summary` the same for the ticket's summary. Snippets are plain text: mark the ranges yourself rather than rendering them as HTML.

## Ticket timeline

`GET /issues/{ref}/timeline` returns `{ issue, items, total, next_cursor }`. Each item is `{ type, at }` plus one of `note`, `event`, `test_run`, `doc` or `message`, in time order:

| `type` | What |
|---|---|
| `note` | A note you can read (private notes need the developer role, unless you wrote them) |
| `event` | A field or status change, claim, link, tag, occurrence, file change, review (`review_requested`, `review_submitted`, `review_withdrawn`, with the note in `data.note`), sign-off (`signoff_requested`, `signoff_decided`, with the note in `data.note`) or Definition of Done override (`done_overridden`, with `data.reason`), as in the [event feed](#event-feed) |
| `test_run` | A run of one of the ticket's tests: `test`, `kind`, `result`, `commit_sha`, `run_by`, `run_at` |
| `doc` | Documentation linked to the ticket |
| `message` | A message in the ticket's [chat thread](../chat.md#ticket-threads), if you can see its channel |

`?order=desc` lists newest first. `?limit=` is 1 to 200 (default 100); pass `?cursor=<next_cursor>` for the next page, until `next_cursor` is `null`.

## Event feed

`GET /events` returns `{ events, next_after }`. Poll with `?after=<next_after>` to get only new events, oldest first. To read history newest first, use `?order=desc` and page back with `?before=<id>`. Filter with `project` or `issue`; `limit` up to 500.

To keep up, poll with `?after=` oldest first and repeat with the new `next_after` while a page comes back full: polling newest first with `after` and a `limit` skips events whenever more than `limit` arrived since the last poll.

A `linked` event names the other ticket (`new` is `"<link type> <KEY>"`, and `data.issue` its key) only to readers who can see that ticket's project; anyone else gets `"<link type> a ticket you can't see"` and `data.issue: null`.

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
