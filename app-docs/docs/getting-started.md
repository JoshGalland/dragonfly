# Getting started

## Sign in

Open Dragonfly and choose one of the two ways in:

- **Sign in with Keycloak**: your usual account. The first time you sign in, Dragonfly creates your user with no project access; an administrator then adds you to projects.
- **Use an API token**: paste a token that starts with `dfly_`. The token stays in that browser tab only and is forgotten when you sign out or close the tab.

!!! note
    The Keycloak button appears only when an administrator has turned Keycloak sign-in on. See [Administration](admin.md#keycloak-sign-in).

## Find your projects

**Projects** lists every project you can see, with its open issue count and your role. You only see projects you are a member of; membership of a parent project also covers its subprojects. Your role decides what you can do, see [Roles](workflow.md#roles).

## File an issue

1. Choose **Report issue** in the sidebar (or **Report** on a phone).
2. Pick the project and write a one-line summary.
3. Add what you can: description, steps to reproduce, expected and actual results, severity, priority, and the environment (platform, OS, app version, device).
4. Choose **Report**.

If the report matches an existing issue (same fingerprint), Dragonfly tells you and adds an occurrence to that issue instead of creating a new one.

## Work an issue

Open an issue to see everything about it: fields, notes, links, watchers and history. From there you can change its status, edit fields, add notes and tags, and link it to other issues. The actions you see depend on your role.

Next: a tour of [the app](app.md), or how [the workflow](workflow.md) moves an issue from new to closed.
