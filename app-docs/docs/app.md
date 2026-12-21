# Using the app

The app has six main sections. On a computer they're in the sidebar on the left; on a phone they're in the tab bar at the bottom. **Waiting on you**, **Skills** and **Docs** are in the sidebar too; on a phone, Waiting on you and Docs are on the Account page and Skills on the Projects page.

## Tickets

The home screen. It lists tickets across your projects, most urgent first. A ticket's address is `/issues/YT-12`; `/tickets/YT-12` goes to the same page.

- **Search** is full-text: it looks through the summary, description, steps, expected and actual results, acceptance criteria, and the notes you can read. Every word must appear (in any order); put words in "double quotes" to match them as a phrase, and end a word with `*` to match its beginning (the last word you type always matches as a beginning, so results follow your typing). The best matches come first unless you pick a sort. Matched words are marked, and a line under the summary shows where the match was. See [Search](reference/api.md#full-text-search).
- **Open / Resolved / Closed / All** switches the status group.
- **Filters**: project, [type](#ticket-types), minimum severity, minimum priority, handler (you, unassigned or a person), and tag.
- **Sort**: by priority, severity, last updated, created, or ticket number.

Each row shows the ticket key (for example `YT-12`), its type, summary, status, severity, priority and tags. A robot badge means an agent holds a claim on it, `2×` means the same problem was reported twice, and **Verified**, **Failing** or **Not verified** shows what the ticket's tests say about its fix.

### Ticket types

Every ticket has a type, shown as a small badge on ticket rows, board cards and the ticket page:

| Type | For |
|---|---|
| **bug** | Something that is broken |
| **feature** | New behaviour |
| **suggestion** | An idea to consider, not yet agreed |
| **documentation** | Docs to write or fix |
| **release** | Work to ship a version |

Pick the type on the **New ticket** form. If you don't, it comes from a `type:<value>` tag on the ticket if there is one (for example `type:release`), else it is **feature** when the severity is *feature*, and **bug** otherwise. Change it on the ticket page like any other field. Type and severity are separate: severity says how bad a problem is, type says what kind of work the ticket is.

## Ticket page

- **Header**: key, summary, type, status, severity and priority, with **Change status**, **Request review** (for an assigned ticket) or **Review** (for a ticket waiting for review that you didn't work on), **Link** and **Watch**.
- **Review**: while the ticket waits for review, a banner says who asked, when, and what to look at.
- **Question for a person**: while the ticket has an open [ask](workflow.md#asks), it shows at the top: the question, who asked whom and when, and the options. The person asked (and people who manage the project) can answer right there, and the person asked gets **Not now** and **Not mine**; whoever asked can withdraw it. Earlier asks and their answers are in the timeline.
- **Sign-off**: on a ticket that needs a person's [sign-off](workflow.md#sign-off), whether it is needed, requested, approved or declined, with the notes. People who manage the project get **Approve** and **Decline**; developers get **Request sign-off**.
- **Readiness**: before work starts, whether the ticket is [Ready](workflow.md#ready) and, if not, why.
- **Definition of Done**: when the project checks one, each [rule](workflow.md#definition-of-done) that applies to the ticket with a tick or a cross and why, and whether it is enforced or only warns.
- **Details**: resolution, reproducibility, category, target and fixed versions, handler, reporter, commit and branch, fingerprint, occurrences, last seen and environment.
- **Description**, acceptance criteria, steps to reproduce, expected and actual results.
- **Tests**: the tests that prove the fix, with the [verification](workflow.md#verification) state. Each shows its latest result, kind, who ran it, when and on which commit. Open a test to see where it lives, the command that runs it, and every run with its output.
- **Documentation**: docs written or updated for the ticket. Links open in a new tab; repository paths are shown as code.
- **Timeline**: everything that happened on the ticket in one list, in time order: notes (comments, analysis, fixes, handoffs, lessons and occurrences, marked by who wrote them), field and status changes, claims, reviews with their notes, test runs, documentation, and the messages of the ticket's chat thread. Private notes are visible to developers and above (and to whoever wrote them). The newest 100 entries show first; **Show earlier activity** loads more. Add a note at the bottom.
- **Discuss in chat** opens the ticket's own thread in its project's channel, starting it the first time. Every ticket has at most one thread, so the whole discussion stays in one place; see [Chat](chat.md#ticket-threads).
- **Links**, **tags** and **watchers**.

**Change status** only offers the moves the [workflow](workflow.md#statuses) allows from the current status. Resolving asks for a resolution; marking a ticket a duplicate asks which ticket it duplicates. Where the project enforces its Definition of Done and a rule fails, resolving as fixed is refused with what to fix; if you manage the project, an **Override reason** box appears, and resolving with a reason records it in the history.

**Request review** moves the ticket to *review* with a note on what to look at. **Review** lets someone else approve it (the ticket is resolved) or request changes (it goes back to its handler; a note saying what must change is required). You never get **Review** on work you did; see [Review](workflow.md#review).

In the note box, type `@` to pick a person or agent to mention; mentions show as chips. See [Mentions in notes](workflow.md#mentions-in-notes). Opening a ticket marks the mentions of you in its notes read.

Notes, descriptions, steps and expected and actual results are shown as **Markdown**: bold, italics, `code`, fenced code blocks, lists, quotes, headings, tables and links. Use **Preview** under the note box to check a note before you add it. Raw HTML shows as plain text. Links can be `http`, `https`, `mailto` or a path in Dragonfly such as `/issues/YT-12`; outside links open in a new tab. Images show as links rather than loading.

If an agent's claim is stuck, a manager can **Release claim**.

### Editing a ticket

Edit a field where it is shown; there is no separate edit form. If your role on the project lets you update tickets (updater and above), every editable field has a visible control:

- **Summary**: the pencil next to the title. **Enter** saves, **Esc** cancels.
- **Description**, acceptance criteria, steps to reproduce, expected and actual: the **Edit** button on each section opens a Markdown editor with **Write** and **Preview**. **Ctrl+Enter** (**Cmd+Enter** on a Mac) or **Save** saves; **Esc** or **Cancel** throws the draft away. Empty fields are listed as **Add …** buttons under the text.
- **Type**, **severity**, **priority**, **reproducible**, **category**, **target version** and **handler** in Details: pick a value and it saves straight away.
- **Commit** and **branch** in Details: the pencil on the row.
- **Tags**: type one into **Add a tag**, or remove one with the **×** on its chip.
- **Status**: the status row in Details opens the same **Change status** sheet as the header button.

Each field saves on its own, with the ticket's revision, and shows **Saved** when it is done (screen readers hear it too). Saving one field never touches a field you are still editing.

If someone (or an agent) changed the ticket while you were editing:

- when they changed other fields, yours saves on top and keeps their changes;
- when they changed the same field, nothing is overwritten: their saved value appears next to your draft, and you choose **Use theirs** (your draft is dropped) or **Keep mine (save again)** (your draft replaces theirs, now that you have seen it);
- tags never conflict: your addition or removal is applied to the current set.

Viewers, and anyone signed in with a token that can only read, see the same page with no edit controls.

## Board

A column for each open status, from *new* to *review*. On a computer, drag a card to another column to change its status. On a phone, pick a column from the row of tabs and use **Move to…** on a card. Only moves the workflow allows are offered. Moving a card into or out of *review* follows the [review](workflow.md#review) rules.

- **Show resolved and closed** adds the *resolved* and *closed* columns, which are hidden by default.
- **Filters**: project, [type](#ticket-types), handler (you, unassigned or a person), **People or agents** (tickets handled by a person or by an agent), tag, **Blocked** (blocked by an open ticket) and **Waiting on a person** (status *feedback*). **Clear** removes them.
- Each card shows the ticket's type and how long it has been in its column (for example `3d`); hover for the date it got there.
- **WIP limits**: when the board shows one project (filtered to it, or you have only one), a column with a [work-in-progress limit](workflow.md#wip-limits) shows its count against the limit, for example `4 / 3`, in red when it is over. Moving a card past a limit shows a warning.
- **Ready**: cards that haven't been started show **Ready** when they are [Ready](workflow.md#ready). In projects that hand agents only Ready tickets, the others show **Not ready**; hover for why.

Filters are part of the page address, so a filtered board survives a reload and can be bookmarked or shared.

## Factory

The project's work as a live flow: the queue, who is working on what and in which phase, the review gate with sign-offs waiting and each item's Definition of Done, where each fix is on its way to production (from GitHub), and what comes back as regressions. Parts whose data source isn't built or connected yet are marked **Offline** or **Not built yet**. See [Factory view](factory.md). On a phone, open it from the Board.

## New ticket

The form for a new ticket. See [Getting started](getting-started.md#file-a-ticket).

## Projects

Each project has four tabs:

- **Overview**: open, unclaimed, resolved and closed counts, and breakdowns by status, type, severity and handler.
- **Roadmap**: each unreleased version with the tickets targeting it (each with its type icon) and a progress bar.
- **Changelog**: each released version with the tickets fixed in it.
- **Setup** (managers): categories, versions (add and release), members and their roles, and **Flow**: a WIP limit for each board column, what happens when a column is full (**Warn**, or **Refuse agents**), and whether agents get only Ready tickets. **Quality gates**: the [Definition of Done](workflow.md#definition-of-done) mode (**Off**, **Warn** or **Enforce**) with a switch per rule, and the tags and categories that need [sign-off](workflow.md#sign-off), with who can give it; and **GitHub**: the repository the [Factory view](factory.md#github) reads. Everyone can see these settings.

## Waiting on you

What needs you, in one list, with a count next to **Waiting on you** in the sidebar.

When you are in more than one project, **Project** at the top shows one project's items only, with each project's count in the list. The choice is part of the address (`/waiting?project=YT`), so it survives a reload and can be bookmarked; the count in the sidebar always covers every project.

**Most important** is at the top when four or more things wait: up to five to start with, picked across asks, sign-offs, tagged tickets, reviews and failed runs. They are ranked by the ticket's priority and severity, how many tickets an ask unblocks and how long it has waited, and each one says why it is there (**High priority**, **Crash**, **Unblocks 3 tickets**, **Waiting 9 days**). An ask can be answered right there. Each one is also in its group below, and something with none of those reasons isn't listed. To move a ticket up, raise its priority.

Then come the questions people and agents have [asked you](workflow.md#asks), by kind:

- **Decisions**: a choice or approval.
- **Accounts and purchases**: something to sign up for, pay for or buy.
- **Hands-on tests**: something to try for real. When there are more than a handful, they are grouped by the ticket's `lane-` tags (such as `lane-ios` or `lane-android`), so one sitting with the devices clears a batch.
- **Information**: something only you know.

Each ask shows the ticket, the question (tap to expand a long one), who asked and when, and **Unblocks N tickets** when other open tickets wait on it. Tap an option (the recommended one is marked) or write an answer, and the row goes as soon as it's saved. **Not now** hides it until tomorrow, next week or a date you choose; **Not mine** sends it back with a reason. Asks that unblock the most come first, then the oldest. Groups can be collapsed, and show their counts. The list updates itself every minute without disturbing what you are doing: a row that hasn't changed stays as it is, and a half-typed answer is kept, on this page and on the ticket, until you send it, even if you leave the page or reload the tab.

Then the rest:

- **Decisions and accounts** and **Hands-on tests** (tagged): tickets in `feedback` with no open ask, tagged `owner-<your username>`, or tagged `needs-hands` or `needs-human` in projects you manage.
- **Questions**: tickets in `feedback` that you reported or handle.
- **Reviews**: work waiting for review in projects you manage, done by someone else.
- **Sign-offs**: tickets an agent asked you to approve (if you manage the project).
- **Runs that need you**: agent runs that failed on an open ticket.
- **Skill changes**: proposed changes to skills you may write (a project's skills if you manage it, global skills if you are an administrator), from people, agents or the nightly skills curator. Each row shows the kind, the skill, its scope, who proposed it, the reason and the evidence tickets. Open one to see the diff, then **Approve**, **Edit then approve**, or **Reject** with a reason. See [Proposed changes](agents/skills.md#proposed-changes).
- **Mentions**: chat messages and ticket notes that mention you and you haven't read.

A ticket shows once, in the first of these groups that fits; a ticket with an open ask shows only as that ask. Each row opens the ticket, the message or the proposal. It only shows what you can see, and refreshes every minute while the tab is open.

## Activity

Everything that happened across your projects, newest first and grouped by day: tickets created, status changes, notes, claims, links, test runs, documentation and more. It refreshes by itself while the page is open.

## Account

Your user, how you signed in, your token scopes and your role in each project. Here you can revoke your API tokens and, when signed in with Keycloak or an admin token, create them (the secret is shown once: copy it into a password manager). **Sign out** forgets the session in this tab.
