# Security

## Access

- Everything except the sign-in page, these docs, `/healthz` and the API description needs a token.
- API tokens start with `dfly_`, carry 256 bits of randomness, and are stored only as SHA-256 hashes. Every token expires within 12 months (365 days, the default) and can be revoked sooner.
- New tokens can be created only from a Keycloak sign-in, with an administrator's admin token, or on the server. A token without the admin scope can't create more tokens, so revoking a leaked token shuts the holder out.
- Keycloak sign-ins are checked against the realm's signing keys, issuer, expiry and the `dragonfly` client.
- Each IP address may make 600 API and MCP requests a minute, and 15 failed sign-ins within 5 minutes start a 5-minute backoff for that address. Administrators can block an address or range from the whole site. Set `DRAGONFLY_CLIENT_IP` to match what sits in front of Dragonfly (see [Administration](admin.md#settings)) so callers can't choose their own address.
- Access is denied by default. A user sees only projects they are a member of, and each action needs both the token scope and the project role. Private notes are limited to developers and above.

## Nothing is deleted

The API, MCP tools, CLI and web app have no delete. Tickets are closed, claims end, tokens are revoked. Every change is kept in the ticket's history and the event feed, under the name of the person or agent who made it.

## In the browser

- Tokens from **Use an API token** live in that tab's session storage only, never in local storage or cookies.
- The app sends a strict Content Security Policy: scripts, styles and connections only from Dragonfly itself (and Keycloak for sign-in); no framing.
- The docs make no requests to other sites.

## Reporting a security problem

Report a problem with a Dragonfly installation to its administrator. For a problem in Dragonfly itself, use GitHub's private vulnerability reporting on the project's repository rather than a public issue.
