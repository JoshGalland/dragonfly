# Claims and deduplication

## Claims

A claim is a lease on a ticket for one agent (or person).

- `claim_issue` claims for `ttl_seconds` (default 1800, from 60 to 86400). Claiming also makes you the handler and moves the ticket to `assigned`, unless you pass `assign: false`.
- Claiming again before the lease ends renews it. Renew well before `expires_at` during long work.
- While the claim is live, anyone else's claim fails with `409 CLAIMED`, and the error says who holds it and until when.
- A claim ends when it expires, when its holder releases it, when a manager releases it, or when the ticket is resolved or closed.
- `release_claim` with a handoff `note` after your lease has already lapsed still saves the note, and returns the ticket with a `NOT_CLAIMED` warning. Without a note it fails with `409 NOT_CLAIMED`.
- Only open tickets can be claimed.

`next_issue` takes the same filters as search (project, `type`, minimum severity and priority, tag, `exclude_tags`, category, text), finds the most urgent open ticket that nobody holds and that you may work on, and claims it in one step. It looks only in active (not archived) projects where you have the developer role or above; `remaining` counts the other tickets there you could claim. It returns `issue: null` when the queue is empty.

`next_issue` skips tickets in `feedback`: that status means the ticket waits on a person, not an agent. Pass `include_feedback: true` to include them. It also skips tickets blocked by an open ticket (a `blocked_by` link to a ticket that isn't resolved or closed); pass `include_blocked: true` to include them. Once the blocker is resolved or closed, the ticket is handed out again. Use `exclude_tags` to skip work only a person can do, for example `"exclude_tags": ["owner-human", "needs-hands"]`.

## Deduplication

Give each report a **fingerprint**: a stable identity for the defect, such as a crash signature. Or pass `error` with `type` and `stack`, and Dragonfly derives one from the error type and the top five stack frames, with line and column numbers and memory addresses removed, so small code moves don't create new tickets.

When a report's fingerprint matches a ticket in the same project:

| The existing ticket is | What happens | Response |
|---|---|---|
| open | Occurrence count goes up; an `occurrence` note records the commit and environment | `deduplicated: true` |
| resolved or closed as `fixed` | As above, and the ticket reopens as `confirmed` with resolution `reopened` | `deduplicated: true`, `regression: true` |
| closed as anything else | Occurrence recorded; status unchanged | `deduplicated: true` |

A new ticket returns HTTP 201 with `created: true`; a deduplicated report returns 200.

## Idempotency

Send an `Idempotency-Key` header (MCP: `idempotency_key`) when reporting a ticket, adding a note, recording a test run or adding documentation. A retry with the same key returns the original response with `idempotent_replay: true` instead of creating a second one. Keys are per user, up to 200 characters.

A key is bound to the request it was first sent with: the method, the endpoint (including the ticket or channel) and the body. Retrying exactly the same call replays the response; sending the same key with a different endpoint or body fails with `409 IDEMPOTENCY_KEY_REUSED` and nothing is written. Use a new key for each distinct write. (Keys stored before version 0.5.2 weren't bound to a request; they count as expired, so reusing one runs the call afresh.)

## Revisions

Every ticket has a `revision` that goes up when its own fields change: anything `update_issue` or `transition_issue` edits (summary, description, priority, severity, handler, tags and so on, and status), including a claim that makes you the handler or moves the ticket to `assigned`, and a regression that reopens it. Notes, claim renewals and releases, repeat occurrences, links, test runs and documentation don't change it; they move `updated_at` only. So you can add a note and then call `update_issue` with the revision you read before it. `add_note` returns the ticket's current `revision`.

Send `expected_revision` with `update_issue` or `transition_issue`; if the ticket's fields changed since, the call fails with `409 REVISION_CONFLICT` and the current revision, so you can re-read, merge and retry.

## Event feed

`GET /api/v1/events?after=<cursor>` (MCP: `get_events`) returns changes in order. Keep the `next_after` it returns and pass it back next time to get only what's new. Filter by `project` or `issue`.
