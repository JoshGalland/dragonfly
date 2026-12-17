# Using the app

The app has six sections. On a computer they're in the sidebar on the left; on a phone they're in the tab bar at the bottom.

## Issues

The home screen. It lists issues across your projects, most urgent first.

- **Search** is full-text: it looks through the summary, description, steps, expected and actual results, and the notes you can read. Every word must appear (in any order); put words in "double quotes" to match them as a phrase, and end a word with `*` to match its beginning (the last word you type always matches as a beginning, so results follow your typing). The best matches come first unless you pick a sort. Matched words are marked, and a line under the summary shows where the match was. See [Search](reference/api.md#full-text-search).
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
- **Timeline**: everything that happened on the issue in one list, in time order: notes (comments, analysis, fixes, handoffs and occurrences, marked by who wrote them), field and status changes, claims, test runs, documentation, and the messages of the issue's chat thread. Private notes are visible to developers and above (and to whoever wrote them). The newest 100 entries show first; **Show earlier activity** loads more. Add a note at the bottom.
- **Discuss in chat** opens the issue's own thread in its project's channel, starting it the first time. Every issue has at most one thread, so the whole discussion stays in one place; see [Chat](chat.md#issue-threads).
- **Links**, **tags** and **watchers**.

**Change status** only offers the moves the [workflow](workflow.md#statuses) allows from the current status. Resolving asks for a resolution; marking an issue a duplicate asks which issue it duplicates.

**Edit** remembers the revision you started from. If someone (or an agent) changed the issue while you were editing, Dragonfly stops and asks you to reload instead of overwriting their change.

Notes, descriptions, steps and expected and actual results are shown as **Markdown**: bold, italics, `code`, fenced code blocks, lists, quotes, headings, tables and links. Use **Preview** under the note box to check a note before you add it. Raw HTML shows as plain text. Links can be `http`, `https`, `mailto` or a path in Dragonfly such as `/issues/YT-12`; outside links open in a new tab. Images show as links rather than loading.

If an agent's claim is stuck, a manager can **Release claim**.

## Board

A column for each open status, from *new* to *assigned*. On a computer, drag a card to another column to change its status. On a phone, pick a column from the row of tabs and use **Move to…** on a card. Only moves the workflow allows are offered.

- **Show resolved and closed** adds the *resolved* and *closed* columns, which are hidden by default.
- **Filters**: project, handler (you, unassigned or a person), **People or agents** (issues handled by a person or by an agent), tag, **Blocked** (blocked by an open issue) and **Waiting on a person** (status *feedback*). **Clear** removes them.
- Each card shows how long the issue has been in its column (for example `3d`); hover for the date it got there.

Filters are part of the page address, so a filtered board survives a reload and can be bookmarked or shared.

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
