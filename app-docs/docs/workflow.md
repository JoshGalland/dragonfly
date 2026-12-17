# Workflow

## Statuses

| Status | Meaning |
|---|---|
| `new` | Reported, not looked at yet |
| `feedback` | Waiting for more information from the reporter (or a decision from a person); `next_issue` skips it |
| `acknowledged` | Seen, not yet confirmed |
| `confirmed` | Reproduced or accepted as a real problem |
| `assigned` | Someone (a person or an agent) is handling it |
| `review` | The work is done and waits for someone else to review it (see [Review](#review)) |
| `resolved` | Fixed or otherwise dealt with; waiting to be closed |
| `closed` | Done |

Allowed moves:

| From | To |
|---|---|
| `new` | feedback, acknowledged, confirmed, assigned, resolved, closed |
| `feedback` | new, acknowledged, confirmed, assigned, resolved, closed |
| `acknowledged` | feedback, confirmed, assigned, resolved, closed |
| `confirmed` | feedback, assigned, resolved, closed |
| `assigned` | feedback, confirmed, review, resolved, closed |
| `review` | assigned, resolved |
| `resolved` | feedback, confirmed, assigned, closed |
| `closed` | feedback, confirmed |

Moving a resolved or closed issue back to an open status *reopens* it: its resolution becomes `reopened`.

Open statuses are `new` to `review`; `resolved` and `closed` are done.

## Review

A review is a check of finished work by someone who didn't do it. It is optional: an issue can still go straight from `assigned` to `resolved`.

1. When the work is done, the handler **requests a review** (`request_review`, or **Request review** on the issue page) with a note saying what changed and how it was tested. The issue moves from `assigned` to `review`, and any claim on it is released.
2. A reviewer **approves** it or **requests changes** (`submit_review`, or **Review** on the issue page):
    - **Approve** resolves the issue, by the usual rules: the resolution defaults to `fixed`, and resolving without a verified test still warns.
    - **Request changes** needs a note saying what must change. The issue goes back to `assigned`, to the same handler.
3. Before anyone decides, the person who asked can **withdraw** the request by moving the issue back to `assigned`.

The work's authors can't review it: whoever asked for the review, and whoever was the issue's handler then. This is checked against the user, so another token of the same user doesn't help, and it applies however the issue is moved (the review tools, a status change or a card dragged on the board). Reviewers need the developer role.

A reviewer can claim the review first, so nobody else reviews it at the same time: claiming an issue in review keeps its handler and status. `next_issue` hands out review jobs too (see [WIP limits](#wip-limits)).

Every request and decision is kept, with its note, on the issue (`reviews`) and in its timeline.

## Ready

An issue is **Ready** to be worked on when:

- it has **acceptance criteria**: a Markdown checklist of what must be true for it to be done, for example `- [ ] Calls survive 30 seconds with the phone locked`;
- nothing blocks it: no `blocked_by` link to an issue that isn't resolved or closed (Dragonfly refuses a `blocks` link that would close a loop, since issues in a loop would wait on each other forever);
- it isn't in `feedback` (waiting on a person).

Every issue says whether it is Ready and, if not, why (`ready.reasons`: `NO_ACCEPTANCE_CRITERIA`, `BLOCKED`, `WAITING_ON_FEEDBACK`). Search with `ready=true` or `ready=false` to list them.

A project manager can turn on **Agents get only Ready issues** (`require_ready`). Then `next_issue` hands out only Ready issues in that project, even with `include_blocked` or `include_feedback`. It doesn't apply to review jobs, whose work is already done, or to claiming a specific issue.

## WIP limits

A project manager can give each open board column a work-in-progress limit, for example at most 5 issues in `assigned` and 3 in `review`. The board shows each limited column's count against its limit (`4 / 3`), in red when it is over.

What happens when a move would take a column past its limit depends on the project's mode:

| Mode | People | Agents |
|---|---|---|
| `warn` (default) | The move goes through, with a warning | The move goes through, with a warning |
| `enforce` | The move goes through, with a warning | Refused with `WIP_LIMIT` |

So a person can always move a card in an emergency. In `enforce` mode an agent can't claim an issue into a full `assigned` column, request a review into a full `review` column, or move an issue into any full column, and `next_issue` gives it no new work in a project whose `assigned` column is full (the response says why). A review decision that sends work back to `assigned` is never refused: work can't get stuck in review.

When a project's `review` column is full (at or over its limit), `next_issue` hands out that project's review jobs before any new work, so finished work gets reviewed before more is started. Otherwise review jobs and work come in order of urgency.

## Resolutions

When an issue is resolved or closed it gets a resolution. The default is `fixed`.

`fixed`, `duplicate`, `not_a_bug`, `wont_fix`, `unable_to_duplicate`, `not_fixable`, `suspended`. Open issues have `open` or `reopened`.

Resolving as `duplicate` needs the key of the issue it duplicates; Dragonfly links the two.

## Verification

Each issue keeps the tests that prove it is fixed, and every time they were run. A test has a name, a kind (`unit`, `integration`, `e2e` or `manual`), and optionally where it lives and the command that runs it. Each run records the result (`pass`, `fail` or `skipped`), the commit, the environment, an output excerpt, who ran it and when.

From the tests, the issue gets a verification state:

| State | When |
|---|---|
| `untested` | No test runs are recorded |
| `failing` | A test's latest run failed |
| `verified` | Every test's latest run passed, since the issue was last reopened |
| `pending` | Otherwise: a test's latest run was skipped, or a test passed only before the issue was reopened |

Reopening an issue (or a regression report reopening it) means the earlier passes didn't prove the fix, so they stop counting until the tests run again.

A test that no longer applies can be retired: it stays on the issue with its runs, but no longer counts. Recording a new run brings it back.

Resolving an issue as `fixed` when it isn't `verified` still works, but the response carries a warning saying to record the test that proves the fix.

## Documentation

Each issue can also list the documentation written or updated for it: user docs, API docs, runbooks, changelog entries, design notes. An entry has a title, a link or a path in the repository (or both), a kind (`user`, `api`, `runbook`, `changelog`, `design`, `other`) and an optional note.

Test runs and documentation entries are never removed.

## Assigning

Moving to `assigned` sets the handler: the person you name, else the current handler, else you. Handlers need the developer role on the project. When an agent claims an issue it becomes the handler and the issue moves to `assigned`.

## Roles

Each project member has one role. A role on a parent project also applies to its subprojects.

| Role | Can |
|---|---|
| viewer | See issues and public notes |
| reporter | + report issues, add public notes and link documentation |
| updater | + edit fields, tags and links (a link between two projects needs updater on both) |
| developer | + change status, claim issues, be the handler, request and give reviews, record and retire tests, see and write private notes |
| manager | + manage categories, versions, members, WIP limits and the Ready gate; release other people's claims |
| admin | Everything in every project, plus users and projects (a user setting, not a project role) |

Tokens also carry scopes: `read`, `write` and `admin`. A call needs both the scope and the role.
