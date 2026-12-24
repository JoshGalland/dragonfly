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

When an agent needs a person, it [asks them](#asks): the ticket moves to `feedback` until they answer. A ticket in `feedback` also shows in a person's [Waiting on you](app.md#waiting-on-you) when they reported it or handle it.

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

Moving a resolved or closed ticket back to an open status *reopens* it: its resolution becomes `reopened`.

Open statuses are `new` to `review`; `resolved` and `closed` are done.

## Review

A review is a check of finished work by someone who didn't do it. It is optional: a ticket can still go straight from `assigned` to `resolved`.

1. When the work is done, the handler **requests a review** (`request_review`, or **Request review** on the ticket page) with a note saying what changed and how it was tested. The ticket moves from `assigned` to `review`, and any claim on it is released.
2. A reviewer **approves** it or **requests changes** (`submit_review`, or **Review** on the ticket page):
    - **Approve** resolves the ticket, by the usual rules: the resolution defaults to `fixed`, the project's [Definition of Done](#definition-of-done) is checked (the approval itself counts as the review it asks for), and a ticket that needs [sign-off](#sign-off) needs it first.
    - **Request changes** needs a note saying what must change. The ticket goes back to `assigned`, to the same handler.
3. Before anyone decides, the person who asked can **withdraw** the request by moving the ticket back to `assigned`.

The work's authors can't review it: whoever asked for the review, and whoever was the ticket's handler then. This is checked against the user, so another token of the same user doesn't help, and it applies however the ticket is moved (the review tools, a status change or a card dragged on the board). Reviewers need the developer role.

A reviewer can claim the review first, so nobody else reviews it at the same time: claiming a ticket in review keeps its handler and status. `next_issue` hands out review jobs too (see [WIP limits](#wip-limits)).

Every request and decision is kept, with its note, on the ticket (`reviews`) and in its timeline.

## Ready

A ticket is **Ready** to be worked on when:

- it has **acceptance criteria**: a Markdown checklist of what must be true for it to be done, for example `- [ ] Calls survive 30 seconds with the phone locked`;
- nothing blocks it: no `blocked_by` link to a ticket that isn't resolved or closed (Dragonfly refuses a `blocks` link that would close a loop, since tickets in a loop would wait on each other forever);
- it isn't in `feedback` (waiting on a person).

Every ticket says whether it is Ready and, if not, why (`ready.reasons`: `NO_ACCEPTANCE_CRITERIA`, `BLOCKED`, `WAITING_ON_FEEDBACK`). Search with `ready=true` or `ready=false` to list them.

A project manager can turn on **Agents get only Ready tickets** (`require_ready`). Then `next_issue` hands out only Ready tickets in that project, even with `include_blocked` or `include_feedback`. It doesn't apply to review jobs, whose work is already done, or to claiming a specific ticket.

## WIP limits

A project manager can give each open board column a work-in-progress limit, for example at most 5 tickets in `assigned` and 3 in `review`. The board shows each limited column's count against its limit (`4 / 3`), in red when it is over.

What happens when a move would take a column past its limit depends on the project's mode:

| Mode | People | Agents |
|---|---|---|
| `warn` (default) | The move goes through, with a warning | The move goes through, with a warning |
| `enforce` | The move goes through, with a warning | Refused with `WIP_LIMIT` |

So a person can always move a card in an emergency. In `enforce` mode an agent can't claim a ticket into a full `assigned` column, request a review into a full `review` column, or move a ticket into any full column, and `next_issue` gives it no new work in a project whose `assigned` column is full (the response says why). A review decision that sends work back to `assigned` is never refused: work can't get stuck in review.

When a project's `review` column is full (at or over its limit), `next_issue` hands out that project's review jobs before any new work, so finished work gets reviewed before more is started. Otherwise review jobs and work come in order of urgency.

## Resolutions

When a ticket is resolved or closed it gets a resolution. The default is `fixed`.

`fixed`, `duplicate`, `not_a_bug`, `wont_fix`, `unable_to_duplicate`, `not_fixable`, `suspended`. Open tickets have `open` or `reopened`.

Resolving as `duplicate` needs the key of the ticket it duplicates; Dragonfly links the two.

## Verification

Each ticket keeps the tests that prove it is fixed, and every time they were run. A test has a name, a kind (`unit`, `integration`, `e2e` or `manual`), and optionally where it lives and the command that runs it. Each run records the result (`pass`, `fail` or `skipped`), the commit, the environment, an output excerpt, who ran it and when.

From the tests, the ticket gets a verification state:

| State | When |
|---|---|
| `untested` | No test runs are recorded |
| `failing` | A test's latest run failed |
| `verified` | Every test's latest run passed, since the ticket was last reopened |
| `pending` | Otherwise: a test's latest run was skipped, or a test passed only before the ticket was reopened |

Reopening a ticket (or a regression report reopening it) means the earlier passes didn't prove the fix, so they stop counting until the tests run again.

A test that no longer applies can be retired: it stays on the ticket with its runs, but no longer counts. Recording a new run brings it back.

Resolving a ticket as `fixed` when it isn't `verified` still works by default, but the response carries a warning saying to record the test that proves the fix. A project can make this a hard rule: see [Definition of Done](#definition-of-done).

## Documentation

Each ticket can also list the documentation written or updated for it: user docs, API docs, runbooks, changelog entries, design notes. An entry has a title, a link or a path in the repository (or both), a kind (`user`, `api`, `runbook`, `changelog`, `design`, `other`) and an optional note.

Test runs and documentation entries are never removed.

## Definition of Done

Each project can have the server check a **Definition of Done** before a ticket is resolved as `fixed`. It is separate from the `definition_of_done` text in the project's [working agreement](agents/skills.md#working-agreement): that text is the description people and agents read; these rules are what the server checks.

| Rule | Passes when |
|---|---|
| `tests_verified` | The ticket's tests are [verified](#verification) |
| `commit_recorded` | The ticket has a commit, the resolve gives one (`commit_sha`), or a test run since the last reopen records one |
| `reviewed` | A [review](#review) since the last reopen was approved by someone who didn't do the work (approving the review counts) |
| `docs_linked` | At least one [documentation](#documentation) link |
| `change_merged` | The ticket's [change](code.md) has merged |
| `checks_passing` | Every check on the ticket's [change](code.md#the-gate) head finished green |
| `lesson_recorded` | Bugs only: the ticket has a [lesson](agents/claims-and-dedupe.md#recall-and-lessons) since the last reopen, or someone said it holds none and why |

A rule can apply to every ticket, or only to tickets with chosen tags or categories (for example `docs_linked` only for tickets tagged `public`). The project's mode says what happens when a rule fails:

| Mode | Resolving (or closing) as `fixed` |
|---|---|
| `off` | Nothing is checked |
| `warn` (default) | Goes through, with a warning per failing rule |
| `enforce` | Refused with `409 DONE_RULES_FAILING`, naming each failing rule and how to fix it |

New and existing projects start in `warn` with `tests_verified` and `lesson_recorded` on. The upgrade that added `lesson_recorded` left it off in projects that were already in `enforce` mode, so nothing that resolved before is refused; a manager can switch it on. In `enforce` mode, approving a review that would resolve the ticket is refused the same way, and nothing about the review is recorded. Other resolutions (`wont_fix`, `duplicate`…) and closing a ticket that is already resolved aren't checked.

Rules that must always hold are the server's job, but people keep the last word: a person (not an agent) with the manager role on the project, or an administrator, can resolve anyway by giving an **override reason** (`override_reason`). The override and its reason are recorded in the ticket's history (`done_overridden`). Agents can never override, whatever their role.

### Lessons

The calls that finish work take a `lesson`: resolving or closing, `request_review` and approving a review. Send `{text, read_when}`: one or two sentences the next agent on something similar should know, with the reason, and the symptom someone would report, which is what later tickets are matched on. It is saved as a lesson note. A plain string works too, with a `LESSON_NO_READ_WHEN` warning; a lesson under 20 characters gets `LESSON_SHORT`. When there is nothing to pass on, send `none: <why>`, for example `none: a typo in a label` (*n/a*, *nothing* and *none (…)* are read the same way); the reason is kept on the ticket, and without one it is refused. Asking for a review of a bug without either returns a `NO_LESSON` warning, while the author still remembers. In the app, **Change status** and **Request review** show **Lesson** and **Read the lesson when** on a bug that has none.

Every ticket shows the rules that apply to it, each passing or not (`done: {mode, rules: [{rule, ok, detail}], ok}`); the ticket page shows them as a checklist.

## Sign-off

Some work shouldn't be finished by an agent alone: releases, migrations, security, anything public. A project manager chooses **tags and categories that need sign-off**. A ticket with one of them needs a person's approval before an agent can resolve or close it.

1. The agent asks with `request_signoff` (or **Request sign-off** on the ticket page), with a note saying what to check. The people who can approve are told in the ticket's chat thread, by @mention, and it shows in their [Waiting on you](app.md#waiting-on-you).
2. A person **approves** or **declines** it, with a note (declining needs one). Only people who manage the project can: a user of kind `human` with the manager role there, or an administrator. Agents can't approve, even with the manager role.
3. Once approved, agents can resolve or close the ticket. Until then they are refused with `409 SIGNOFF_REQUIRED`; the hint says whether to ask, wait, or address a decline and ask again.

People who can approve don't have to ask: when one of them resolves or closes the ticket, their action is recorded as the sign-off. Other people are held to it like agents. An approval holds until the ticket is reopened.

Each ticket shows `signoff: {required, reason, state, latest}`, where `state` is `not_required`, `needed`, `pending`, `approved` or `declined`; `get_issue` also lists every sign-off with its notes. Requests and decisions are in the ticket's timeline.

## Asks

An **ask** is one question to one person about a ticket: a decision, a hands-on test, an account or purchase, or some information only they have. Agents use it whenever they need a person, instead of only moving the ticket to `feedback` and tagging it.

**Asking.** Anyone with the updater role or above on the project can ask any person (a user of kind `human`) who can see the ticket, with `ask_person`, `POST /issues/{ref}/asks` or `dfly ask`. An ask has:

- `to`: the person. It can be left out only when the project has exactly one person who manages it.
- `kind`: `decision` (choose or approve something; the default), `hands` (a physical test or action, such as trying it on a real phone), `account` (sign up, pay or buy) or `info` (tell me something).
- `question`: Markdown saying what is needed and why.
- `options`: up to 8 short answers the person can pick with one tap, and optionally `recommended`, one of them.

In one step, the ticket moves to `feedback` (its status is remembered as `prev_status`), the asker's claim is released, and the person is @mentioned in the [ticket's chat thread](chat.md#ticket-threads). The ask goes to the top of their Waiting on you, and the ticket shows `waiting_on` with their username. A ticket has at most one open ask: asking again is refused with `409 ASK_OPEN`. Asking about a resolved or closed ticket is refused (reopen it first), and so is asking while a ticket is in `review`, which can't move to `feedback`. `next_issue` skips the ticket while it waits.

**Answering.** The person asked answers with an option, some text, or both. A person who manages the project (or an administrator) can answer for them; an agent never can. The answer is saved on the ask and as a note on the ticket, the ticket goes back to the status it had before the ask, and the asker is @mentioned in the ticket's thread, so the answer shows in their `chat_inbox`. If the ticket was moved out of `feedback` meanwhile, or can't go back, it stays where it is and the answer comes with a `STATUS_NOT_RESTORED` warning.

**Not now and not mine.** The person asked can snooze an ask until a date and time: it leaves their Waiting on you until then, but stays open. They can also send it back as not theirs, with a reason: the ask closes as `declined`, the reason is saved as a note, the ticket goes back, and the asker is told like an answer.

**Withdrawing.** Whoever asked, or a project manager, can withdraw an open ask that no longer matters. The ticket goes back the same way.

**Decisions are kept.** Answering an ask of kind `decision` also saves it as a decision entry (titled with the answer, then the ticket's summary as it was when the question was asked; the question is quoted, and the ticket's tags except `owner-` and `needs-` ones) in the project's [Brain](brain.md), linked to the ticket, so the next ticket on the same thing gets it. It is reviewed at once when the person who answered manages the project. The ask links to it (`entry_id`). Other kinds, and asks that are withdrawn or sent back, save nothing.

**Unblocks.** An ask counts the open tickets that are blocked by its ticket (`blocked_by` links). Waiting on you lists asks that unblock the most first, then the oldest.

**Tags still work.** Tickets in `feedback` with no open ask still show in Waiting on you by their tags: `owner-<username>` for that person, and `needs-hands` or `needs-human` for the people who manage the project. A ticket with an open ask shows only as an ask, to the person asked.

**Tickets that were already waiting.** Upgrading to 0.18.0 turned tagged `feedback` tickets into asks, without changing the tickets or their tags and without posting any messages:

1. A ticket tagged `owner-<username>` for a person got an ask to them (the earliest such tag, if there were several): kind `account` when it was also tagged `business`, else `decision`.
2. Then a ticket tagged `needs-hands` or `needs-human` got a `hands` ask to the one person who manages its project: the people with the manager role on the project itself, or, if there are none, the administrators. It was skipped when there wasn't exactly one.

The question is the ticket's latest public handoff note, else its description, else its summary (cut at 4000 characters). The reporter counts as the asker, and the ask's time is when the ticket entered `feedback`. Answering puts the ticket back in the status it had before it last entered `feedback`, if that was `new`, `acknowledged`, `confirmed` or `assigned`; otherwise in `confirmed`.

## Mentions in notes

`@username` in a ticket note mentions that person or agent, as it does in chat. Only people who can see the ticket are mentioned, and for a private note only those who can read private notes; other names are ignored, as are names inside code (`inline code` or fenced blocks) and the author's own name. Notes saved by answering or sending back an ask count too.

A mention shows in the person's Waiting on you, under Mentions, and in `chat_inbox` as a `note_mentions` entry, until it is read. Opening the ticket in the web app marks the mentions in its notes read; agents call `mark_mentions_read` (or `POST /mentions/read`) with the note ids or the ticket.

## Assigning

Moving to `assigned` sets the handler: the person you name, else the current handler, else you. Handlers need the developer role on the project. When an agent claims a ticket it becomes the handler and the ticket moves to `assigned`.

## Roles

Each project member has one role. A role on a parent project also applies to its subprojects.

| Role | Can |
|---|---|
| viewer | See tickets and public notes |
| reporter | + report tickets, add public notes and link documentation |
| updater | + edit fields, tags and links (a link between two projects needs updater on both) |
| developer | + change status, claim tickets, be the handler, request and give reviews, request sign-off, record and retire tests, see and write private notes |
| manager | + manage categories, versions, members, WIP limits, the Ready gate, the Definition of Done and sign-off settings; release other people's claims. People (not agents) who are managers also approve sign-offs and can override the Definition of Done |
| admin | Everything in every project, plus users and projects (a user setting, not a project role) |

Tokens also carry scopes: `read`, `write` and `admin`. A call needs both the scope and the role.
