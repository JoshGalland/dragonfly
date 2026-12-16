# Using the app

The app has six sections. On a computer they're in the sidebar on the left; on a phone they're in the tab bar at the bottom.

## Issues

The home screen. It lists issues across your projects, most urgent first.

- **Search** matches the summary, description, steps, actual result and public notes.
- **Open / Resolved / Closed / All** switches the status group.
- **Filters**: project, minimum severity, minimum priority, handler (you, unassigned or a person), and tag.
- **Sort**: by priority, severity, last updated, created, or issue number.

Each row shows the issue key (for example `YT-12`), summary, status, severity, priority and tags. A robot badge means an agent holds a claim on it, `2×` means the same problem was reported twice, and **Verified**, **Failing** or **Not verified** shows what the issue's tests say about its fix.

## Issue detail

- **Header**: key, summary, status, severity and priority, with **Change status**, **Edit**, **Link** and **Watch**.
- **Details**: resolution, reproducibility, category, target and fixed versions, handler, reporter, commit and branch, fingerprint, occurrences, last seen and environment.
- **Description**, steps to reproduce, expected and actual results.
- **Tests**: the tests that prove the fix, with the [verification](workflow.md#verification) state. Each shows its latest result, kind, who ran it, when and on which commit. Open a test to see where it lives, the command that runs it, and every run with its output.
- **Documentation**: docs written or updated for the issue. Links open in a new tab; repository paths are shown as code.
- **Notes**: comments, analysis, fixes, handoffs and occurrences, marked by who wrote them (person or agent). Private notes are visible to developers and above.
- **Links**, **tags**, **watchers** and the full **history** of changes.

**Change status** only offers the moves the [workflow](workflow.md#statuses) allows from the current status. Resolving asks for a resolution; marking an issue a duplicate asks which issue it duplicates.

**Edit** remembers the revision you started from. If someone (or an agent) changed the issue while you were editing, Dragonfly stops and asks you to reload instead of overwriting their change.

Notes, descriptions, steps and expected and actual results are shown as **Markdown**: bold, italics, `code`, fenced code blocks, lists, quotes, headings, tables and links. Use **Preview** under the note box to check a note before you add it. Raw HTML shows as plain text. Links can be `http`, `https`, `mailto` or a path in Dragonfly such as `/issues/YT-12`; outside links open in a new tab. Images show as links rather than loading.

If an agent's claim is stuck, a manager can **Release claim**.

## Board

A column for each status from *new* to *resolved*. On a computer, drag a card to another column to change its status. On a phone, swipe between columns and use **Move to…** on a card. Only moves the workflow allows are offered.

## Report issue

The form for a new issue. See [Getting started](getting-started.md#file-an-issue).

## Projects

Each project has four tabs:

- **Overview**: open, unclaimed, resolved and closed counts, and breakdowns by status, severity and handler.
- **Roadmap**: each unreleased version with the issues targeting it and a progress bar.
- **Changelog**: each released version with the issues fixed in it.
- **Setup** (managers): categories, versions (add and release), and members and their roles.

## Activity

Everything that happened across your projects, newest first and grouped by day: issues created, status changes, notes, claims, links, test runs, documentation and more. It refreshes by itself while the page is open.

## Account

Your user, how you signed in, your token scopes and your role in each project. Here you can revoke your API tokens and, when signed in with Keycloak or an admin token, create them (the secret is shown once: copy it into a password manager). **Sign out** forgets the session in this tab.
