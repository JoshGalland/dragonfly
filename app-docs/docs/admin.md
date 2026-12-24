# Administration

Administrators manage users, projects and sign-in. Day-to-day project setup (categories, versions, members) can also be done by project managers in the app under **Projects → Setup**.

## Admin commands

Admin commands run inside the container, where the database lives:

```sh
docker exec dragonfly dragonfly <command>
```

| Command | What it does |
|---|---|
| `bootstrap <username>` | First admin user and an admin token (empty database only) |
| `create-user <username> [--agent] [--admin] [--display-name NAME]` | Create a person or agent |
| `token <username> --name NAME [--scopes read,write] [--days N]` | Create a token; printed once. It expires after N days, at most and by default 365 |
| `grant-admin <username>` | Make a user an administrator |
| `set-role <username> <PROJECT> <role>` | Set a project role: viewer, reporter, updater, developer, manager |
| `backup <dir>/` | The database (`dragonfly.db`) and every attachment file (`files.tar`) into a directory |
| `backup <file> [--files <file.tar>]` | Consistent copy of the database, and the attachment files when `--files` is given |
| `block-ip <ip-or-range> [--days N] [--reason TEXT]` | Refuse the whole site to an address or range (e.g. `203.0.113.0/24`) for N days, or until lifted; takes effect within 10 seconds |
| `unblock-ip <ip-or-range>` | Lift a block (it stays on record) |
| `blocks` | List the blocks in force |
| `create-runner <name> [--days N]` | An agent user for an [agent runner](runner.md#set-up-a-runner) and a token with only the `runner` scope; printed once |

## Users and tokens

```sh
docker exec dragonfly dragonfly create-user triage-bot --agent --display-name "Triage bot"
docker exec dragonfly dragonfly set-role triage-bot YT developer
docker exec dragonfly dragonfly token triage-bot --name triage --scopes read,write
```

The token is printed once. Store it in a password manager straight away; Dragonfly keeps only a hash. Administrators can also create users and tokens through the API with an admin token. Anyone signed in with Keycloak can create tokens for themselves under **Account** in the app, with at most the scopes they hold. Other API tokens can't create tokens, so a leaked token can't make copies of itself; they can still list and revoke their own.

To take access away, revoke the token (Account, or `POST /api/v1/tokens/{id}/revoke`). Revoked tokens stay listed and stop working at once.

## Projects

Create a project through the API as an administrator:

```sh
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  https://dragonfly.example.com/api/v1/projects \
  -d '{"key":"YTA","name":"Mobile app (Android)","parent":"YT"}'
```

Keys are 2–10 capital letters or digits and start with a letter. A subproject inherits its parent's members.

## Keycloak sign-in

The web app can sign people in with Keycloak. It needs a **public** OpenID Connect client in your realm:

| Setting | Value |
|---|---|
| Client ID | `dragonfly` |
| Client authentication | Off |
| Standard flow | On (implicit, direct access grants and service accounts off) |
| PKCE method | S256 |
| Valid redirect URIs | `https://dragonfly.example.com/auth/callback` |
| Valid post logout redirect URIs | `https://dragonfly.example.com/` |
| Web origins | `https://dragonfly.example.com` |

Then set these on the container and redeploy:

```yaml
environment:
  DRAGONFLY_OIDC_ISSUER: https://auth.example.com/realms/myrealm
  DRAGONFLY_OIDC_CLIENT_ID: dragonfly
```

A person's first Keycloak sign-in creates their Dragonfly user with no project roles. Give them roles with `set-role`, or `grant-admin` for an administrator. Usernames come from Keycloak's `preferred_username`; if the name is taken, a number is added (`josh-2`).

## Backups

Everything Dragonfly keeps is in the data volume: the database and, under `files/`, the attachment files. Back up both:

```sh
docker exec dragonfly dragonfly backup /data/backup-$(date +%F)/
```

This writes `dragonfly.db` (a consistent copy of the live database) and `files.tar` (every stored file) into that directory in the data volume. The database is copied first, so the archive holds every file it refers to. Copy backups off the host as well. `dragonfly backup <file>` still copies just the database, and warns when files exist that it didn't copy.

To restore, stop the container, put the copy in place as `dragonfly.db` and unpack the archive into the data directory (`tar -xf files.tar -C /data`).

## File storage

Attachments are stored in `files/` beside the database (set `DRAGONFLY_FILES` to use another directory), named by the SHA-256 of their contents, so a file uploaded many times is stored once. Photos are stored after their metadata (EXIF, GPS) is removed; the original upload is not kept. Files are never served from the database; the server streams them from disk.

Attached files are never deleted: removing one in the app hides it, and administrators can still fetch and restore it. Uploads never attached to anything are deleted 24 hours after upload, by a check that runs when the server starts and every hour; this is the only deletion in Dragonfly. Users can have at most 50 such uploads waiting at once.

The container needs the data volume writable by its user (the image's `/data` is). With a read-only root filesystem, nothing else needs to be writable apart from `/tmp`.

## Reporting its own errors

Set `DRAGONFLY_SELF_REPORT` to a project key and Dragonfly files its own failures as tickets in that project, as [failure reports](agents/claims-and-dedupe.md#failure-reports):

| What failed | The ticket |
|---|---|
| A request ends in an unexpected error (HTTP 500) | *Server error: …*, tagged `self-report` and `server-error`, with the error's stack and the route |
| The server process dies on an uncaught error | The error is written to `crash.json` beside the database before the process exits. The next start files *Server crashed: …* (severity crash, tagged `server-crash`) and removes the file |
| An error in the web app, in a signed-in person's browser | *Web app error: …*, tagged `web-error`, with the page path and who saw it. Failed API calls are not sent |

The same error is one ticket: repeats add occurrences, and an error that comes back after the ticket was fixed reopens it as a regression, unless it comes from a version older than the fix or happened before the fix was resolved. The reports carry the server's version.

Limits keep a failing server from flooding the project: the same error is filed at most once in ten minutes, the server files at most 20 reports an hour, and each person's browser sends at most five in ten minutes.

The reports are filed by the user `dragonfly-self`, which Dragonfly creates on first use with the reporter role on that project. Error messages can contain details of the request that failed, so pick a project whose members may see them. If the project doesn't exist or is archived, nothing is filed and a crash file is kept for a later start.

## Deploying

The app is one container. It serves the API, MCP, the web app and these docs. Build and start it from the repository:

```sh
docker compose up -d --build
```

`GET /healthz` returns the running version. The example `compose.yaml` publishes port 8080 on localhost only; put a reverse proxy with HTTPS (Caddy, nginx, Traefik) in front before exposing it.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `DRAGONFLY_CLIENT_IP` | `direct` | Where the caller's IP (for rate limits and IP blocks) comes from. `direct`: the connection's address; headers are ignored. `x-forwarded-for`: the last `X-Forwarded-For` entry, the one your reverse proxy added; use it only when every request comes through that proxy. `cf-connecting-ip`: Cloudflare's `CF-Connecting-IP`, falling back to the last `X-Forwarded-For` entry; use it only when Dragonfly is reachable solely through Cloudflare. |
| `DRAGONFLY_RATE_LIMIT` | `600` | API and MCP requests per IP per minute; `0` turns it off |
| `DRAGONFLY_AUTH_FAIL_LIMIT` | `15` | Failed sign-ins per IP within the lockout window that start a backoff; `0` turns it off |
| `DRAGONFLY_LOCKOUT_MINUTES` | `5` | That window, and how long the backoff lasts |
| `DRAGONFLY_OIDC_ISSUER`, `DRAGONFLY_OIDC_CLIENT_ID` | unset | OpenID Connect sign-in for the web app (see above) |
| `DRAGONFLY_DB` | `/data/dragonfly.db` in the image | The SQLite database file |
| `DRAGONFLY_FILES` | `files/` beside the database | Where attachment files are stored |
| `DRAGONFLY_MAX_UPLOAD_MB` | `25` | Largest file that can be uploaded, in megabytes. Your reverse proxy must allow request bodies this big |
| `DRAGONFLY_GITHUB_TOKEN` | unset | The server's one read-only GitHub token for the [Factory view](factory.md#github): a fine-grained token that selects every repository your projects use (the exact permissions are listed there); projects only set their repository on their Setup tab. Never stored in the database, logged or returned. Unset: public repositories only, with GitHub's low anonymous rate limit |
| `DRAGONFLY_GITHUB_API` | `https://api.github.com` | GitHub API root, for GitHub Enterprise Server (`https://<host>/api/v3`) |
| `DRAGONFLY_SELF_REPORT` | unset | A project key. The server files its own errors and crashes as tickets there ([below](#reporting-its-own-errors)) |
| `DRAGONFLY_PUBLIC_URL` | unset | Dragonfly's public address. Needed for [code and GitHub](code.md): webhooks, check links and the Connect GitHub flow |
| `DRAGONFLY_GITHUB_APP_*`, `DRAGONFLY_GITHUB_WEBHOOK_SECRET_FILE` | unset | A GitHub App you created yourself, instead of **Git → Admin → Connect GitHub** ([details](code.md#settings)) |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Where the server listens |
