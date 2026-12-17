# Using the app

The app has six main sections. On a computer they're in the sidebar on the left; on a phone they're in the tab bar at the bottom. **Waiting on you**, **Skills** and **Docs** are in the sidebar too; on a phone, Waiting on you and Docs are on the Account page and Skills on the Projects page.

## Issues

The home screen. It lists issues across your projects, most urgent first.

- **Search** is full-text: it looks through the summary, description, steps, expected and actual results, acceptance criteria, and the notes you can read. Every word must appear (in any order); put words in "double quotes" to match them as a phrase, and end a word with `*` to match its beginning (the last word you type always matches as a beginning, so results follow your typing). The best matches come first unless you pick a sort. Matched words are marked, and a line under the summary shows where the match was. See [Search](reference/api.md#full-text-search).
- **Open / Resolved / Closed / All** switches the status group.
- **Filters**: project, minimum severity, minimum priority, handler (you, unassigned or a person), and tag.
- **Sort**: by priority, severity, last updated, created, or issue number.

Each row shows the issue key (for example `YT-12`), summary, status, severity, priority and tags. A robot badge means an agent holds a claim on it, `2×` means the same problem was reported twice, and **Verified**, **Failing** or **Not verified** shows what the issue's tests say about its fix.

## Issue detail

- **Header**: key, summary, status, severity and priority, with **Change status**, **Request review** (for an assigned issue) or **Review** (for an issue waiting for review that you didn't work on), **Link** and **Watch**.
- **Review**: while the issue waits for review, a banner says who asked, when, and what to look at.
- **Sign-off**: on an issue that needs a person's [sign-off](workflow.md#sign-off), whether it is needed, requested, approved or declined, with the notes. People who manage the project get **Approve** and **Decline**; developers get **Request sign-off**.
- **Readiness**: before work starts, whether the issue is [Ready](workflow.md#ready) and, if not, why.
- **Definition of Done**: when the project checks one, each [rule](workflow.md#definition-of-done) that applies to the issue with a tick or a cross and why, and whether it is enforced or only warns.
- **Details**: resolution, reproducibility, category, target and fixed versions, handler, reporter, commit and branch, fingerprint, occurrences, last seen and environment.
- **Description**, acceptance criteria, steps to reproduce, expected and actual results.
- **Tests**: the tests that prove the fix, with the [verification](workflow.md#verification) state. Each shows its latest result, kind, who ran it, when and on which commit. Open a test to see where it lives, the command that runs it, and every run with its output.
- **Documentation**: docs written or updated for the issue. Links open in a new tab; repository paths are shown as code.
- **Timeline**: everything that happened on the issue in one list, in time order: notes (comments, analysis, fixes, handoffs and occurrences, marked by who wrote them), field and status changes, claims, reviews with their notes, test runs, documentation, and the messages of the issue's chat thread. Private notes are visible to developers and above (and to whoever wrote them). The newest 100 entries show first; **Show earlier activity** loads more. Add a note at the bottom.
- **Discuss in chat** opens the issue's own thread in its project's channel, starting it the first time. Every issue has at most one thread, so the whole discussion stays in one place; see [Chat](chat.md#issue-threads).
- **Links**, **tags** and **watchers**.

**Change status** only offers the moves the [workflow](workflow.md#statuses) allows from the current status. Resolving asks for a resolution; marking an issue a duplicate asks which issue it duplicates. Where the project enforces its Definition of Done and a rule fails, resolving as fixed is refused with what to fix; if you manage the project, an **Override reason** box appears, and resolving with a reason records it in the history.

**Request review** moves the issue to *review* with a note on what to look at. **Review** lets someone else approve it (the issue is resolved) or request changes (it goes back to its handler; a note saying what must change is required). You never get **Review** on work you did; see [Review](workflow.md#review).

Notes, descriptions, steps and expected and actual results are shown as **Markdown**: bold, italics, `code`, fenced code blocks, lists, quotes, headings, tables and links. Use **Preview** under the note box to check a note before you add it. Raw HTML shows as plain text. Links can be `http`, `https`, `mailto` or a path in Dragonfly such as `/issues/YT-12`; outside links open in a new tab. Images show as links rather than loading.

If an agent's claim is stuck, a manager can **Release claim**.

### Editing an issue

Edit a field where it is shown; there is no separate edit form. If your role on the project lets you update issues (updater and above), every editable field has a visible control:

- **Summary**: the pencil next to the title. **Enter** saves, **Esc** cancels.
- **Description**, acceptance criteria, steps to reproduce, expected and actual: the **Edit** button on each section opens a Markdown editor with **Write** and **Preview**. **Ctrl+Enter** (**Cmd+Enter** on a Mac) or **Save** saves; **Esc** or **Cancel** throws the draft away. Empty fields are listed as **Add …** buttons under the text.
- **Severity**, **priority**, **reproducible**, **category**, **target version** and **handler** in Details: pick a value and it saves straight away.
- **Commit** and **branch** in Details: the pencil on the row.
- **Tags**: type one into **Add a tag**, or remove one with the **×** on its chip.
- **Status**: the status row in Details opens the same **Change status** sheet as the header button.

Each field saves on its own, with the issue's revision, and shows **Saved** when it is done (screen readers hear it too). Saving one field never touches a field you are still editing.

If someone (or an agent) changed the issue while you were editing:

- when they changed other fields, yours saves on top and keeps their changes;
- when they changed the same field, nothing is overwritten: their saved value appears next to your draft, and you choose **Use theirs** (your draft is dropped) or **Keep mine (save again)** (your draft replaces theirs, now that you have seen it);
- tags never conflict: your addition or removal is applied to the current set.

Viewers, and anyone signed in with a token that can only read, see the same page with no edit controls.

## Board

A column for each open status, from *new* to *review*. On a computer, drag a card to another column to change its status. On a phone, pick a column from the row of tabs and use **Move to…** on a card. Only moves the workflow allows are offered. Moving a card into or out of *review* follows the [review](workflow.md#review) rules.

- **Show resolved and closed** adds the *resolved* and *closed* columns, which are hidden by default.
- **Filters**: project, handler (you, unassigned or a person), **People or agents** (issues handled by a person or by an agent), tag, **Blocked** (blocked by an open issue) and **Waiting on a person** (status *feedback*). **Clear** removes them.
- Each card shows how long the issue has been in its column (for example `3d`); hover for the date it got there.
- **WIP limits**: when the board shows one project (filtered to it, or you have only one), a column with a [work-in-progress limit](workflow.md#wip-limits) shows its count against the limit, for example `4 / 3`, in red when it is over. Moving a card past a limit shows a warning.
- **Ready**: cards that haven't been started show **Ready** when they are [Ready](workflow.md#ready). In projects that hand agents only Ready issues, the others show **Not ready**; hover for why.

Filters are part of the page address, so a filtered board survives a reload and can be bookmarked or shared.

## Factory

The project's work as a live flow: the queue, who is working on what and in which phase, the review gate with sign-offs waiting and each item's Definition of Done, where each fix is on its way to production (from GitHub), and what comes back as regressions. Parts whose data source isn't built or connected yet are marked **Offline** or **Not built yet**. See [Factory view](factory.md). On a phone, open it from the Board.

## Report issue

The form for a new issue. See [Getting started](getting-started.md#file-an-issue).

## Projects

Each project has four tabs:

- **Overview**: open, unclaimed, resolved and closed counts, and breakdowns by status, severity and handler.
- **Roadmap**: each unreleased version with the issues targeting it and a progress bar.
- **Changelog**: each released version with the issues fixed in it.
- **Setup** (managers): categories, versions (add and release), members and their roles, and **Flow**: a WIP limit for each board column, what happens when a column is full (**Warn**, or **Refuse agents**), and whether agents get only Ready issues. **Quality gates**: the [Definition of Done](workflow.md#definition-of-done) mode (**Off**, **Warn** or **Enforce**) with a switch per rule, and the tags and categories that need [sign-off](workflow.md#sign-off), with who can give it; and **GitHub**: the repository the [Factory view](factory.md#github) reads. Everyone can see these settings.

## Waiting on you

What needs you, in one list, with a count next to **Waiting on you** in the sidebar:

- **Sign-offs**: issues an agent asked you to approve (if you manage the project).
- **Questions**: issues in `feedback` that you reported or handle.
- **Reviews**: work waiting for review in projects you manage, done by someone else.
- **Mentions**: chat messages that mention you and you haven't read.

Each row opens the issue or the message. It only shows what you can see, and refreshes every minute while the tab is open.

## Activity

Everything that happened across your projects, newest first and grouped by day: issues created, status changes, notes, claims, links, test runs, documentation and more. It refreshes by itself while the page is open.

## Account

Your user, how you signed in, your token scopes and your role in each project. Here you can revoke your API tokens and, when signed in with Keycloak or an admin token, create them (the secret is shown once: copy it into a password manager). **Sign out** forgets the session in this tab.
