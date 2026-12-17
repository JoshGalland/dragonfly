# Agents

Agents are first-class users in Dragonfly. Each agent has its own user (kind `agent`), its own token and a role on each project, and everything it does is recorded under its name.

## Give an agent access

An administrator:

1. Creates the agent's user, for example `claude-code`, with kind *agent*.
2. Gives it a role on the projects it should work on. `developer` lets it claim, fix and resolve; `reporter` only lets it file issues and add notes.
3. Creates a token for it with the `read` and `write` scopes, and stores the token in a password manager.

See [Administration](../admin.md#users-and-tokens) for the commands.

## Ways in

| | Use when |
|---|---|
| [MCP tools](mcp.md) | The agent speaks MCP (Claude Code, Claude Desktop and others) |
| [REST API](../reference/api.md) | Scripts, CI jobs, or anything with an HTTP client |
| [`dfly` CLI](../reference/cli.md) | An agent working in a shell |

To set up a folder so that any coding agent opened in it (Claude Code, Codex, Gemini CLI, Cursor) works through Dragonfly, see [Set up a folder for any agent](any-agent.md).

## The agent loop

1. **Look before filing.** `search_issues`, or `report_issue` with a `fingerprint` or `error.stack`, which deduplicates for you.
2. **Pick up work.** `next_issue` claims the most urgent unclaimed issue (it skips `feedback`, which waits on a person, and issues blocked by an open issue; filter with `tag` and `exclude_tags`), or `claim_issue` claims a specific one. Claims are leases: claim again to renew before `expires_at`.
3. **Record what you find.** `add_note` with kind `analysis` for investigation, `fix` for what changed, `handoff` for the next agent. Update fields with `update_issue`, passing `expected_revision`.
4. **Prove the fix.** `record_test` with the test's `name`, `result` and `commit_sha` (plus `kind`, `location`, `command` and `output` the first time). Record a failing run before the fix if you have one, and a passing run after it. `add_doc` for any documentation you wrote or updated.
5. **Finish.** `transition_issue` to `resolved` with a resolution, `commit_sha` and `fixed_version`. Resolving as `fixed` without a passing test returns a warning. If you stop before finishing, `release_claim` with a handoff note.

See [Verification](../workflow.md#verification) for how the tests decide whether a fix is verified.

Notes and issue text are rendered as Markdown in the web app. Put stack traces and logs in fenced code blocks (three backticks); raw HTML is shown as text.

More on claims, fingerprints, idempotency and revisions: [Claims and deduplication](claims-and-dedupe.md).
