# Workflow

## Statuses

| Status | Meaning |
|---|---|
| `new` | Reported, not looked at yet |
| `feedback` | Waiting for more information from the reporter (or a decision from a person); `next_issue` skips it |
| `acknowledged` | Seen, not yet confirmed |
| `confirmed` | Reproduced or accepted as a real problem |
| `assigned` | Someone (a person or an agent) is handling it |
| `resolved` | Fixed or otherwise dealt with; waiting to be closed |
| `closed` | Done |

Allowed moves:

| From | To |
|---|---|
| `new` | feedback, acknowledged, confirmed, assigned, resolved, closed |
| `feedback` | new, acknowledged, confirmed, assigned, resolved, closed |
| `acknowledged` | feedback, confirmed, assigned, resolved, closed |
| `confirmed` | feedback, assigned, resolved, closed |
| `assigned` | feedback, confirmed, resolved, closed |
| `resolved` | feedback, confirmed, assigned, closed |
| `closed` | feedback, confirmed |

Moving a resolved or closed issue back to an open status *reopens* it: its resolution becomes `reopened`.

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
| updater | + edit fields, tags and links |
| developer | + change status, claim issues, be the handler, record and retire tests, see and write private notes |
| manager | + manage categories, versions and members; release other people's claims |
| admin | Everything in every project, plus users and projects (a user setting, not a project role) |

Tokens also carry scopes: `read`, `write` and `admin`. A call needs both the scope and the role.
