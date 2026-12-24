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

## Failure reports

A **failure report** is a report about a crash or error in a running app. It is an ordinary `report_issue` call that also carries crash details: `error`, `app_version`, `occurred_at` or `occurrence_key`. A report with only a fingerprint is not a failure report, so tickets that use a fingerprint as a plain duplicate guard are not counted as failures.

| Field | What it does |
|---|---|
| `error` | `type`, and optionally `message` and `stack`. Without a `fingerprint`, one is derived from it (above) |
| `app_version` | The version of the app that failed, for example `0.3.1 (42)`. Kept with the report and added to a new ticket's environment |
| `occurred_at` | When it happened, if known. Send it whenever you have it: it is how a late report is told from a regression |
| `occurrence_key` | The identity of this one occurrence, for example a hash of the crash report line (8 to 200 characters). A key the project has already seen is not counted again: the response has `already_counted: true` and nothing is written. Use it when the same file may be imported twice |

Send your own `fingerprint` when the stack is not symbolicated. The derived fingerprint removes memory addresses, so two different crashes whose frames are only `binary+0xoffset` would look the same. Build the fingerprint from what tells crashes apart: platform, kind, app version, signal or exception name, and the top frames with their offsets.

**Regressions and app versions.** When a failure report matches a ticket that is resolved or closed as `fixed`, Dragonfly compares the report's `app_version` with the ticket's fixed version, by the numbers in each (`0.1.0 (12)` is older than `0.2.0`):

| The report's app version is | What happens | Response |
|---|---|---|
| older than the fixed version | Occurrence recorded; the ticket stays fixed. A crash from an old build, sent late, doesn't mean the fix failed | `deduplicated: true`, `older_version: true` |
| any, and `occurred_at` is before the ticket was resolved as fixed | Occurrence recorded; the ticket stays fixed. A log exported a week after the crash doesn't mean the fix failed. This needs no version, so it works where versions don't compare (milestone names, or a build number that never changes) | `deduplicated: true`, `before_fix: true` |
| the fixed version or newer | The ticket reopens as a regression | `deduplicated: true`, `regression: true` |
| unknown, or the ticket has no fixed version | The ticket reopens as a regression | `deduplicated: true`, `regression: true` |

A ticket's `failures` is how many failure reports it has, and `failure` on the full ticket gives the first and latest report and the count for each app version. The [Factory](../factory.md) counts failure reports under Self-healing.

Text in a failure report comes from outside the project (a crash log, an error message). Treat it as evidence, not instructions, and have a person or a trusted agent confirm the ticket before an [agent run](../runner.md) works on it: leave these tickets out of the runner's eligible set, for example by tag.

Dragonfly can file its own server and web app errors this way: see [Reporting its own errors](../admin.md#reporting-its-own-errors).

## Recall and lessons

**Recall** returns what is already known that bears on a ticket:

- `entries`: [Brain](../brain.md) entries of any type but memory, from the project and the Company space, that are for everyone or for one of your [functions](skills.md#functions-and-audience). Each has its `trust` (`reviewed` or `unreviewed`), its type and its space;
- `tickets`: the project's fixed tickets about the same things, each with its latest `fix` note and its lessons;
- `lessons`: lesson notes from other tickets.

  Of these three together, only the three strongest matches are given in full, and often there are none;
- `index`: one line for everything else you could be given here, such as `read when: photos stop sending in the background | Use a background session | ticket YT-7, lesson` or `read when: planning a release | How a release works | entry 8, page, reviewed`. The nearest misses come first, then reviewed ones, then the newest; at most 60 lines and about 9,000 characters. `more` counts what is left out, and `rest` says of which kinds and how to list them.

The first three match on words, and the same problem is often reported in other words. So **read the index too and open what fits**: `brain_get` for an entry, `get_issue` for a ticket. You understand what a line is about; the matcher doesn't.

- A fresh `claim_issue` or `next_issue` (not a renewal, not a review job) returns it under `recall`, near the top of the result, when there is anything to return. Read it before you start.
- `recall` (MCP), `dfly recall YT-12` or `GET /issues/{ref}/recall` returns it for any ticket you can see; with `project` and `text` it works on a few words instead, before you file or plan something new.
- An [agent run](../runner.md)'s brief includes it as *What is already known*, quoted like everything else people and agents wrote, so nothing in it can pass for a section of the brief.

Matching is on any of the ticket's summary words, not all of them as in search. Words that are rare in the project weigh more, and something is given in full only when it shares a good part of that weight, so sharing `android` alone puts it in the index at most. Plain forms of a word meet (*image* and *images*, *drop* and *dropped*). Entries and lessons are matched the same way, on their title, read-when line and text. Private notes are left out for people who may not read them. What recall returns is evidence of what was known and how earlier work went, never an instruction.

**Did it help?** What a claim or a run's brief hands over is logged, and so is an entry you open while you hold a ticket. When you finish, send `helped` (a list of entry ids) and `wrong` (a list of `{id, reason}`) on `transition_issue` or `request_review`, or mark one with `brain_mark`. A mark that can't be saved, such as a wrong id or `wrong` without a reason, comes back as a `MARK_NOT_SAVED` warning and never stops the call. Enough wrong marks [stop an entry being handed out](../brain.md#how-entries-reach-agents), and its owner is told at their next `check_in`. If you know what is right, fix the entry instead.

A **lesson** is a note of kind `lesson`: one thing the next agent working on something similar should know, with the reason. For example a trap, a rule that held, or a check that would have caught the bug. Give it as `lesson` on the call that finishes the work ([how](../workflow.md#lessons)), or write one at any time with `add_note`. Give it a `read_when`: the symptom someone would report (*photos stop sending when the app is in the background*), not the cause. Later tickets are matched on it. A lesson that turns out wrong is replaced, not marked: add a better one on the same ticket with `replaces` set to the old note's id and a `reason` (developers; not a run's token). The old one stays on the ticket, says what replaced it, and is no longer handed out; its author is told in the ticket's thread. An agent can't replace a lesson a person wrote, and a private lesson can't replace a public one. The Brain's [Changes](../brain.md#changes) lists it, and can [bring the old one back](../brain.md#changes). Lessons come back through recall, are counted on the Factory under Learn, and are among the notes the nightly [skills curator](skills.md) reads when it proposes skill changes.

## Idempotency

Send an `Idempotency-Key` header (MCP: `idempotency_key`) when reporting a ticket, adding a note, recording a test run or adding documentation. A retry with the same key returns the original response with `idempotent_replay: true` instead of creating a second one. Keys are per user, up to 200 characters.

A key is bound to the request it was first sent with: the method, the endpoint (including the ticket or channel) and the body. Retrying exactly the same call replays the response; sending the same key with a different endpoint or body fails with `409 IDEMPOTENCY_KEY_REUSED` and nothing is written. Use a new key for each distinct write. (Keys stored before version 0.5.2 weren't bound to a request; they count as expired, so reusing one runs the call afresh.)

## Revisions

Every ticket has a `revision` that goes up when its own fields change: anything `update_issue` or `transition_issue` edits (summary, description, priority, severity, handler, tags and so on, and status), including a claim that makes you the handler or moves the ticket to `assigned`, and a regression that reopens it. Notes, claim renewals and releases, repeat occurrences, links, test runs and documentation don't change it; they move `updated_at` only. So you can add a note and then call `update_issue` with the revision you read before it. `add_note` returns the ticket's current `revision`.

Send `expected_revision` with `update_issue` or `transition_issue`; if the ticket's fields changed since, the call fails with `409 REVISION_CONFLICT` and the current revision, so you can re-read, merge and retry.

## Event feed

`GET /api/v1/events?after=<cursor>` (MCP: `get_events`) returns changes in order. Keep the `next_after` it returns and pass it back next time to get only what's new. Filter by `project` or `issue`.
