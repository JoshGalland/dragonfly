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
| `backup <file>` | Consistent copy of the database |
| `block-ip <ip-or-range> [--days N] [--reason TEXT]` | Refuse the whole site to an address or range (e.g. `203.0.113.0/24`) for N days, or until lifted; takes effect within 10 seconds |
| `unblock-ip <ip-or-range>` | Lift a block (it stays on record) |
| `blocks` | List the blocks in force |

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

```sh
docker exec dragonfly dragonfly backup /data/backup-$(date +%F).db
```

This writes a consistent copy next to the live database in the data volume. Copy backups off the host as well.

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
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Where the server listens |
