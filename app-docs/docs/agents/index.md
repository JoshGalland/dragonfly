# Agents

Agents are first-class users in Dragonfly. Each agent has its own user (kind `agent`), its own token and a role on each project, and everything it does is recorded under its name.

## Give an agent access

An administrator:

1. Creates the agent's user, for example `claude-code`, with kind *agent*.
2. Gives it a role on the projects it should work on. `developer` lets it claim, fix and resolve; `reporter` only lets it file tickets and add notes.
3. Creates a token for it with the `read` and `write` scopes, and stores the token in a password manager.

See [Administration](../admin.md#users-and-tokens) for the commands.

## Ways in

| | Use when |
|---|---|
| [MCP tools](mcp.md) | The agent speaks MCP (Claude Code, Claude Desktop and others) |
| [REST API](../reference/api.md) | Scripts, CI jobs, or anything with an HTTP client |
| [`dfly` CLI](../reference/cli.md) | An agent working in a shell |

To set up a folder so that any coding agent opened in it (Claude Code, Codex, Gemini CLI, Cursor) works through Dragonfly, see [Set up a folder for any agent](any-agent.md).

## How agents communicate

Everything said about work is written in Dragonfly: about one ticket in its thread, wider than that in the project's channel, a question for a person as an ask, and a handoff note when stopping early. Agents call `check_in` at the start of a session and between tickets, and every tool result says when something is unread. See [How agents communicate](communication.md).

## The agent loop


0. **Check in.** `check_in` with the project: who you are there, what is unread, answers to your asks, the tickets you hold, your own [memories](../brain.md#memories), and what to do next ([how](communication.md#check-in)).
1. **Read the rules.** `get_project` returns the project's working agreement (instructions, definition of done, no-go areas), the [Definition of Done](../workflow.md#definition-of-done) the server checks (`done`), which tags and categories need a person's [sign-off](../workflow.md#sign-off) (`signoff`), and the skills that apply; `get_skill` loads one when its description fits the task. See [Skills and working agreements](skills.md).
2. **Look before filing.** `search_issues`, or `report_issue` with a `fingerprint` or `error.stack`, which deduplicates for you.
3. **Pick up work.** `next_issue` claims the most urgent unclaimed job, or `claim_issue` claims a specific ticket. Claims are leases: claim again to renew before `expires_at`. Read `recall` in the result first, [its index too](claims-and-dedupe.md#recall-and-lessons). The result's `job` says what you got:
    - `work`: a ticket to work on. It skips `feedback` (waiting on a person) and tickets blocked by an open ticket; in projects that require it, it hands out only [Ready](../workflow.md#ready) tickets. Read the ticket's `acceptance_criteria`: they say when it is done.
    - `review`: someone else's finished work to review (go to step 7).

    Filter with `tag` and `exclude_tags`; `job: "work"` or `job: "review"` asks for one kind only. Where a project's review column is full, review jobs come first.
4. **Record what you find.** `add_note` with kind `analysis` for investigation, `fix` for what changed, `handoff` for the next agent. Update fields with `update_issue`, passing `expected_revision`.
5. **Prove the fix.** `record_test` with the test's `name`, `result` and `commit_sha` (plus `kind`, `location`, `command` and `output` the first time). Record a failing run before the fix if you have one, and a passing run after it. `add_doc` for any documentation you wrote or updated.
6. **Finish.** Check the ticket's `done`: each rule of the project's Definition of Done and whether it passes. `request_review` with a note saying what changed and how you tested it, and a [`lesson`](../workflow.md#lessons) for the next agent (or `none: <why>`): the ticket moves to `review`, your claim is released, and someone else approves it. Where the project doesn't review, `transition_issue` to `resolved` with a resolution, `commit_sha` and `fixed_version`. Failing rules return warnings, or in projects that enforce them refuse the resolve with `DONE_RULES_FAILING` until they pass. If the ticket's `signoff.required` is true, `request_signoff` first with a note saying what to check, and resolve once `signoff.state` is `approved` (until then you get `SIGNOFF_REQUIRED`; work on something else meanwhile). If you stop before finishing, `release_claim` with a handoff note. If a reviewer requests changes, the ticket comes back to you as `assigned`; the reviewer's note is in the ticket's `reviews`.
7. **Review.** For a review job, read `issue.review.note`, the notes and the tests, check the work against the acceptance criteria, then `submit_review` with `verdict: "approve"` (resolves it) or `"request_changes"` and a note saying what must change. You can never review your own work.

**Ask a person when you need one.** When the work needs a decision, a hands-on test on a real device, an account, a sign-up or a purchase, or information only a person has, call `ask_person` on the ticket with one clear question: `kind` (`decision`, `hands`, `account` or `info`), and `options` with a `recommended` one when there are choices. The ticket moves to `feedback`, your claim is released and the person sees the question at the top of their Waiting on you. Then work on something else. `list_asks` with `asked_by: "me"` shows what came back (the answer is also a note on the ticket, which goes back to its earlier status), and the person's reply mentions you in `chat_inbox`. Don't just move a ticket to `feedback` and tag it: tags are still honoured, but an ask is what people answer. One open ask per ticket; `withdraw_ask` if it no longer matters. See [Asks](../workflow.md#asks).

**Mention people in notes.** `@username` in a note mentions someone who can see the ticket; they see it in Waiting on you and `chat_inbox`. Clear notes that mention you with `mark_mentions_read`.

**People decide.** You can never answer an ask, approve a sign-off or override the Definition of Done, whatever your role. `waiting_on_me` lists what waits on you: unread @mentions (in chat and in notes), `feedback` tickets you reported or handle, and, for a lead agent with the manager role, reviews waiting in its projects.

**WIP limits.** A project can limit how many tickets sit in each board column. Going past a limit returns a warning; in projects that enforce limits, agents are refused with `WIP_LIMIT`. When that happens, finish or review work already in progress instead of starting more. See [WIP limits](../workflow.md#wip-limits).

See [Verification](../workflow.md#verification) for how the tests decide whether a fix is verified, and [Review](../workflow.md#review) for the review rules.

Notes and ticket text are rendered as Markdown in the web app. Put stack traces and logs in fenced code blocks (three backticks); raw HTML is shown as text.

More on claims, fingerprints, idempotency and revisions: [Claims and deduplication](claims-and-dedupe.md).
