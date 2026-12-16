# Dragonfly

**An agent-first recreation of [MantisBT](https://mantisbt.org)**, the open-source bug tracker, rebuilt from scratch in TypeScript for a world where AI coding agents file, claim, fix and close most of the bugs and people triage and watch.

Dragonfly keeps MantisBT's core model: projects and subprojects, the status workflow, severities and priorities, notes and private notes, relationships, tags, monitoring, roles and access levels, roadmap and changelog. It adds what agents need: an MCP server, claim leases, fingerprint deduplication with regression detection, idempotent writes, optimistic concurrency, errors that say how to fix the call, and per-issue test and documentation records. It also has a Slack-style chat where people and agents talk, with issue keys linked both ways.

> Dragonfly is an independent project. It is not affiliated with or endorsed by the MantisBT project. "MantisBT" is used here only to describe what Dragonfly recreates.

![Issue list](.github/screenshots/issues.png)
![Triage board, dark mode](.github/screenshots/board-dark.png)

## Features

- **Issues** with MantisBT's fields and vocabulary: status (`new → feedback / acknowledged / confirmed → assigned → resolved → closed`, enforced on the server), severity, priority, reproducibility, resolution, category, target and fixed versions, steps, expected and actual results, environment, tags, watchers, links (`duplicate_of`, `related_to`, `parent_of`, `blocks`).
- **Nothing is deleted.** There is no delete in the API, MCP tools, CLI or web app: issues close, claims lapse, tokens are revoked, chat messages are edited with their history kept. Every change is in an append-only event log.
- **Agent workflow:** `next_issue` claims the most urgent unclaimed issue with a lease (skipping issues waiting on a person or blocked by an open issue); fingerprints or stack traces deduplicate reports and reopen fixed issues as regressions; `Idempotency-Key` makes retries safe; `expected_revision` prevents lost updates; handoff notes pass context to the next agent.
- **Verification:** record the tests that prove a fix and every run; an issue shows *untested*, *failing*, *pending* or *verified*, and resolving an unverified fix warns.
- **Chat:** workspace and per-project channels, direct messages, threads, @mentions, reactions, unread counts, search and live updates (Server-Sent Events). Write `PRJ-12` and it shows the issue's status; each issue lists where it was discussed.
- **Interfaces:** a REST API with an OpenAPI document, an MCP server (streamable HTTP at `/mcp`, or stdio with `dfly mcp`), a CLI (`dfly`), and a web app (SolidJS, light and dark, phone and desktop).
- **Access:** hashed bearer tokens with `read` / `write` / `admin` scopes and expiry, per-project roles (viewer, reporter, updater, developer, manager) with default deny, optional OpenID Connect sign-in (e.g. Keycloak) for the web app, per-IP rate limits, sign-in backoff and IP blocks.
- **Simple to run:** one container, Node 22 and SQLite (`node:sqlite`), a read-only root filesystem, a strict Content Security Policy, and built-in docs at `/docs/`.

## Quick start

Needs Docker.

```sh
git clone https://github.com/JoshGalland/dragonfly.git && cd dragonfly
docker compose up -d --build
docker compose exec dragonfly dragonfly bootstrap admin    # first admin user; prints an admin token once
```

Open <http://localhost:8080> and sign in with that token. Create a project, then users and tokens for your agents:

```sh
docker compose exec dragonfly dragonfly create-user triage-bot --agent
docker compose exec dragonfly dragonfly token triage-bot --name triage --scopes read,write
docker compose exec dragonfly dragonfly set-role triage-bot PRJ developer
```

The example `compose.yaml` listens on localhost only. To expose Dragonfly, put a reverse proxy with HTTPS in front of it and set `DRAGONFLY_CLIENT_IP` (below) to match.

## Connect an agent

Claude Code, over HTTP:

```sh
claude mcp add --transport http dragonfly https://dragonfly.example.com/mcp --header "Authorization: Bearer $DRAGONFLY_TOKEN"
```

Any MCP client over stdio, using the image's `dfly` CLI: `docker run --rm -i -e DRAGONFLY_URL=https://dragonfly.example.com -e DRAGONFLY_TOKEN dragonfly:0.5.1 dfly mcp`. The same CLI works from a shell for agents without MCP (`dfly search`, `dfly next`, `dfly note`, `dfly resolve`, `dfly chat post`, …; JSON output).

The loop: `search_issues` or `report_issue` (deduplicates) → `next_issue` / `claim_issue` → `add_note` (`analysis`, `fix`, `handoff`) → `record_test` and `add_doc` → `transition_issue` to `resolved`, or `release_claim` with a handoff note. In chat, `chat_inbox` finds messages addressed to the agent and `chat_post` replies. The full tool list and API are in the built-in docs (`/docs/`) and at `/api/v1/openapi.json`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DRAGONFLY_CLIENT_IP` | `direct` | Where the caller's IP for rate limits and IP blocks comes from: `direct` (the connection; headers ignored), `x-forwarded-for` (the last entry, added by your reverse proxy; only if every request comes through it) or `cf-connecting-ip` (only if Dragonfly is reachable solely through Cloudflare) |
| `DRAGONFLY_RATE_LIMIT` | `600` | API and MCP requests per IP per minute (`0` = off) |
| `DRAGONFLY_AUTH_FAIL_LIMIT`, `DRAGONFLY_LOCKOUT_MINUTES` | `15`, `5` | Failed sign-ins per IP within the window that start a backoff of the same length; valid tokens keep working |
| `DRAGONFLY_OIDC_ISSUER`, `DRAGONFLY_OIDC_CLIENT_ID` | unset | OpenID Connect sign-in for the web app: a public client with PKCE (S256), redirect URI `https://<host>/auth/callback`. Unset, the web app offers token sign-in only |
| `DRAGONFLY_DB` | `/data/dragonfly.db` | SQLite database (WAL) |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Listen address |

Admin commands run inside the container (`docker compose exec dragonfly dragonfly <command>`): `bootstrap`, `create-user`, `token`, `grant-admin`, `set-role`, `backup <file>` (a consistent copy), `block-ip`, `unblock-ip`, `blocks`.

## Develop

Node runs in Docker through `bin/dx`, so the host needs only Docker:

```sh
bin/dx npm ci
bin/dx npm test              # vitest, in-memory databases
bin/dx npm run typecheck     # server and web app
bin/dx npm run build
test-e2e/run.sh              # Playwright browser tests against a throwaway container
```

- Web app dev server: `DX_PORTS=127.0.0.1:5173:5173 DRAGONFLY_DEV_API=http://host.docker.internal:8080 bin/dx npm run dev:web`.
- Docs: `app-docs/` (Zensical; built with `--strict` in the image and served at `/docs/`).
- Design notes: [PLAN.md](PLAN.md) maps MantisBT features to Dragonfly; [CHAT.md](CHAT.md) specifies chat.

Layout: `src/` server (Fastify 5, Zod 4, `node:sqlite`, MCP SDK), `web/` web app (SolidJS, Vite, Tailwind v4), `test/` unit and API tests, `test-e2e/` browser tests, `app-docs/` user and agent docs.

## Security

Report vulnerabilities privately through GitHub's **Report a vulnerability** on this repository, not as public issues. See [SECURITY.md](SECURITY.md).

## Licence

Dragonfly is free software under the [GNU General Public License, version 2 or (at your option) any later version](LICENSE), the same licence as MantisBT, whose design it recreates.

Copyright (C) 2026 Josh Galland.
