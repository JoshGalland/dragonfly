# Dragonfly: plan

An agent-first defect tracker for many projects, rebuilt in Node/TypeScript from the core of MantisBT (`~/github/mantisbt`). Agents are the main users: they file, deduplicate, claim, fix and close issues through an API and an MCP server. Humans triage and watch through a web UI.

- First user: a mobile messaging app's agents (project `YT` in the examples and tests; subprojects per platform as needed).
- Runs as one Docker container (Node and SQLite), typically behind a reverse proxy with TLS.
- The API searches, creates and updates; **it never deletes**. No DELETE routes, no delete tools; claims lapse or are released, tokens are revoked, issues are closed.

## What we keep from MantisBT

| MantisBT feature | Source | Dragonfly |
|---|---|---|
| Projects and subprojects | `project_api.php`, `project_hierarchy_api.php` | Projects with an optional parent; key prefix per project (`WEB-42`) |
| Categories and versions | `category_api.php`, `version_api.php` | Per project; versions carry `released` and `target` flags for roadmap and changelog |
| Issue fields | `bug_api.php`, `config_defaults_inc.php` enums | Status, severity, priority, reproducibility, resolution, handler, target/fixed version, category, summary, description, steps, expected/actual, environment |
| Status workflow | `workflow_api.php`, `$g_status_enum_workflow` | `new → feedback / acknowledged / confirmed → assigned → resolved → closed`, reopen from resolved/closed; enforced on the server, the allowed next states are returned with every issue |
| Notes, private notes | `bugnote_api.php` | Notes with `visibility: public | private` and a `kind` (comment, analysis, fix, handoff) |
| Relationships | `relationship_api.php` (`BUG_DUPLICATE`, `BUG_RELATED`, `BUG_DEPENDANT`, `BUG_BLOCKS`) | `duplicate_of`, `related_to`, `parent_of`, `blocks`; reverse side derived |
| History | `history_api.php` | Append-only event log per field change, also the global feed |
| Monitoring | `bug_monitor_*` | Watchers per issue |
| Tags | `tag_api.php` | Free tags per issue |
| Access levels | `$g_access_levels_enum_string` | Per-project role: viewer, reporter, updater, developer, manager; global admin |
| API tokens | `api_token_api.php` | Hashed bearer tokens with scopes and expiry |
| Filters and saved queries | `filter_api.php` | Query parameters plus saved named queries |
| Roadmap and changelog | `roadmap_page.php`, `changelog_page.php` | Generated per project version from resolved issues |
| Summary page | `summary_api.php` | Counts by status, severity, project and handler |

Not carried over: sponsorship, news, wiki, billing/time tracking, RSS, graphviz graphs, LDAP, plugin system, Excel/Word export, revisions UI, profiles. Custom fields and attachments are milestone 3.

## Agent-first features (new)

1. **Agents are principals.** Users have `kind: human | agent`. Every write records the actor; agents get their own tokens and roles.
2. **MCP server** (stdio and streamable HTTP) with tools: `list_projects`, `search_issues`, `get_issue`, `report_issue`, `update_issue`, `transition_issue`, `add_note`, `claim_issue`, `release_claim`, `link_issues`, `next_issue`, `get_events`, `record_test`, `list_tests`, `retire_test`, `add_doc`.
3. **Claims with leases.** An agent claims an issue for a TTL (default 30 minutes), renews it while working, and the claim lapses if it stops. Two agents can't work the same issue. `next_issue` returns and claims the highest-priority unclaimed issue matching a query.
4. **Fingerprint deduplication.** `report_issue` accepts a `fingerprint` (or derives one from an error signature and stack frames). A match on an open issue adds an occurrence and returns the existing issue with `deduplicated: true`, instead of a new ticket.
5. **Idempotency keys** on every create, so a retried agent call never makes duplicates.
6. **Optimistic concurrency.** Each issue has a `revision`; updates send `expected_revision` and get a 409 with the current state on conflict.
7. **Structured evidence:** steps, expected, actual, environment (JSON), commit SHA, branch, links, plus handoff notes for the next agent.
8. **Event feed.** `GET /api/v1/events?after=<cursor>` for polling; webhooks in milestone 2.
9. **Errors that say how to fix the call:** every error has `code`, `message`, `hint` and the offending `field`. OpenAPI document at `/api/v1/openapi.json`.
10. **CLI** `dfly` for agents in a shell: `dfly report`, `dfly next`, `dfly claim`, `dfly note`, `dfly resolve`, `dfly search`.
11. **Verification and documentation.** Each issue records the tests that prove its fix and every run (`record_test`); a computed `verification` state (untested, failing, pending, verified) and a warning when resolving unverified. Docs written for the issue are linked with `add_doc`.
12. **Chat.** Slack-style channels (workspace and per project), DMs and threads for people and agents, with `@mentions`, issue-key links, reactions and live updates over Server-Sent Events. Agents find messages addressed to them with `chat_inbox` and post with `chat_post`. Edits keep history; nothing is deleted. Spec: `CHAT.md`.

## Stack

- Node 22, TypeScript (strict, ESM), run through Docker (`bin/dx`), so the host needs only Docker.
- Fastify 5 HTTP API, Zod 4 for validation and the OpenAPI document.
- SQLite through the built-in `node:sqlite` (one file, WAL); schema in plain SQL migrations. The data layer is a single module, so Postgres can replace it later.
- `@modelcontextprotocol/sdk` for the MCP server.
- Vitest for tests, against an in-memory database per test.
- Milestone 2 web UI: server-rendered pages with Tailwind utilities, cool neutral palette, system sans, light and dark.

## Data model

`users(id, username, display_name, kind, is_admin)` · `api_tokens(id, user_id, hash, scopes, expires_at)` · `projects(id, key, name, parent_id, description, archived)` · `memberships(project_id, user_id, role)` · `categories(id, project_id, name)` · `versions(id, project_id, name, released, released_at)` · `issues(id, project_id, number, summary, description, steps, expected, actual, environment, status, severity, priority, reproducibility, resolution, reporter_id, handler_id, category_id, target_version_id, fixed_version_id, fingerprint, occurrences, commit_sha, branch, revision, claim_user_id, claim_expires_at, created_at, updated_at)` · `notes(id, issue_id, author_id, kind, visibility, body)` · `relationships(id, source_id, target_id, type)` · `tags`, `issue_tags` · `monitors(issue_id, user_id)` · `events(id, issue_id, project_id, actor_id, type, field, old_value, new_value, created_at)` · `idempotency(key, user_id, response)` · `saved_queries(id, user_id, name, query)` · `issue_tests(id, issue_id, name, kind, location, command, retired_at)` · `test_runs(id, test_id, result, commit_sha, environment, output, run_by, run_at)` · `issue_docs(id, issue_id, title, url, path, kind, note, added_by, added_at)`

## Milestones

1. **Core API, MCP and CLI, deployed.** Everything in the tables above except the web UI, webhooks, attachments and custom fields; one container behind a reverse proxy, token-only access. Acceptance: test suite passes; an MCP client can report, dedupe, claim, transition and close an issue; the public URL answers `/healthz` and refuses calls without a token.
2. **Web UI and webhooks.** Issue list, issue view, triage board by status, project roadmap/changelog, summary; signed webhooks with retries. Acceptance: checked in a real browser at phone and desktop widths, light and dark.
3. **Attachments, custom fields, email digests.**
4. **Human sign-in and operations.** Keycloak OIDC for the web UI (API tokens stay for agents); daily `dragonfly backup` timer; mobile apps' crash reporting through a reporter-only ingest token held server-side (never in the app binary). Tokens and any client secrets live in a password manager.

## Security

- Tokens are stored as SHA-256 hashes and shown once. Scopes: `read`, `write`, `admin`.
- Every request is checked against the caller's project role; default deny. Private notes are visible to developer and above.
- Public endpoint: every route except `/`, `/healthz` and `/api/v1/openapi.json` needs a token; tokens carry 256 bits of randomness; request bodies are capped at 2 MB.
- No secrets in the repo; `.env` holds paths and the bootstrap admin token hash only.
