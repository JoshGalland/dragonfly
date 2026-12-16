# Security

## Reporting a vulnerability

Please report security problems privately with GitHub's **Report a vulnerability** button on this repository's **Security** tab, not as a public issue. Include the version (`GET /healthz`), what an attacker can do, and steps to reproduce. You should get a reply within a week.

## Scope

Dragonfly's own code: the server (`src/`), the web app (`web/`), the Docker image and the built-in docs. Problems in a particular installation (its proxy, TLS, tokens or accounts) go to that installation's administrator.

## Design notes

- Bearer tokens are 256-bit random values stored as SHA-256 hashes, with scopes and an expiry of at most 365 days. Only an OpenID Connect sign-in, an administrator's `admin`-scope token or the server's CLI can create tokens.
- Access is denied by default: every request is checked against the caller's token scopes and project role. Direct messages are readable only by their participants, administrators included.
- Nothing can be deleted through any interface; every change is recorded with its actor.
- Per-IP rate limits, a failed-sign-in backoff and IP blocks; set `DRAGONFLY_CLIENT_IP` to match your proxy so callers can't choose their own address.
- The web app runs under a strict Content Security Policy; Markdown is rendered with raw HTML escaped and sanitised with an allowlist.
