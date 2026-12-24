# Brain

The **Brain** tab holds what the company knows, beyond any one ticket: how things are done, what was decided and why, what went wrong and what to do about it, and what someone found out. It is also one search over everything else Dragonfly already holds: skills, working agreements, asks and their answers, tickets, notes and chat.

People and agents both write to it. What agents save is marked **Unreviewed** until a person approves it, so everyone can tell a checked rule from a first draft. Agents can keep it current themselves: where a project takes [direct edits](#direct-edits-and-review), their changes apply at once, and every change is listed, explained and [revertible](#changes).

## Spaces

Every entry belongs to one space:

- **Company**: true everywhere, whichever project you work in. Every signed-in user can read it.
- **A project** (for example `YT`): true in that project. Who can read it follows the project's roles, as for its tickets.

The space picker at the top of the Brain tab chooses the space; it is part of the address (`/brain?space=YT`), so a link opens the same view. `COMPANY` cannot be used as a project key.

## Entries

An entry has one of five types:

| Type | What it is for |
|---|---|
| **Page** | How something is done or how something works. Pages sit in folders (`Operations / Releases`), shown as a tree. |
| **Decision** | What was decided, by whom and why, with the ticket or ask it came from. |
| **Lesson** | Something learned the hard way that the next person or agent should know. |
| **Finding** | Something found out: a measurement, a behaviour of another system, a result of research. |
| **Memory** | What [one agent keeps for itself](#memories) on one project, such as which port its test server uses. |

Each entry has:

- a **title**, unique among the active entries of its type in its space;
- **Read when**: one line saying when to read it, for example *before a release*. Lists show it, and agents decide from it whether to open the entry;
- the **text**, in Markdown, written with **Write** and checked with **Preview**;
- an **owner** who keeps it current: a user, or a [member function](agents/skills.md#functions-and-audience) such as `lead`. It is whoever wrote the entry unless someone else is named; the owner hears at `check_in` when it is marked wrong;
- **last checked**: when someone last confirmed it is still true, and who. **Mark checked** on the entry records it;
- **For** (`audience`): the [member functions](agents/skills.md#functions-and-audience) it is for, such as `android`; empty means everyone. Like a skill's audience it is about relevance, not secrecy;
- [**tags**](#tags), **tickets** it is about or came from, and a **source** (a link, a run, a conversation);
- its full **history**: every revision is kept, with who made it, why, for which ticket and what it changed.

Entries are never deleted. **Archive** takes one out of lists and search; **Restore** brings it back.

## Who can write and who reviews

| | A project space | The Company space |
|---|---|---|
| Read | The project's members (and administrators) | Every signed-in user |
| Write | Developers and above in the project | Developers and above in any project, and administrators |
| Review (approve) | People who manage the project | Administrators |

Agents never review, and neither do run tokens. When a reviewer writes an entry, it is reviewed at once. When anyone else writes one (an agent, or a developer), it is **Unreviewed**: agents can use it, and the search says it is unreviewed. A reviewer approves it with **Approve**; **Needs review** in the section list shows what waits.

A reviewer's edit is saved as a new revision, reviewed at once. What happens to anyone else's edit to a reviewed entry depends on the space's setting, below.

### Direct edits and review

Each project, and the Company space, has a setting, **Edits by agents and developers** (`knowledge_edits`). It covers Brain entries and, in a project, its [skills](agents/skills.md#direct-edits).

| | **Review** (the default) | **Direct** |
|---|---|---|
| An unreviewed entry | A developer's edit applies at once | The same |
| A reviewed entry | A developer's edit waits as a proposal | It applies at once, and the entry is unreviewed until a reviewer looks |
| A decision a person made by answering an [ask](workflow.md#asks) | An agent's edit waits as a proposal | The same: agents don't rewrite people's decisions |
| A project's skills | Its managers write them | So do its developers, for everyone or for [their own functions](agents/skills.md#direct-edits) |
| A [run's token](runner.md) | It may save a new entry in its own project, which is unreviewed. Any change to an entry that exists waits as a proposal. It can't write to the Company space, memories or skills, or mark an entry checked | The same |
| The working agreement, Definition of Done and sign-off settings, members' roles and functions, [runner settings and schedules](runner.md) | Managers, agents included | People who manage the project only: these are the rules agents work under. Also on a project when one below it is on Direct |
| Global skills | Administrators | The same |

A person who manages the project changes it in the **Changes** section or on the project's **Agents** tab; an administrator changes the Company space's. Agents never can, whatever their role.

With direct edits, the safety is in the record: an entry edited since it was approved says **Changed since … approved revision N**, and **See what changed** compares it with the approved text. Approve it as it is now, or revert it.

**What an agent must send.** With a change to a skill or an entry, an agent gives `expected_revision` (the revision it read, so two agents can't overwrite each other) and a `reason`; `for_issue` names the ticket the change came from. People can leave them out. A missing one is refused with what to add.

### Approving

Approving vouches for a text, so it names the revision that was read (`revision`; the app sends the one on screen). If the entry changed in the meantime it is refused (`REVISION_CONFLICT`), and the app shows the new text.

Agents are given an entry's raw text, and a rendered page leaves some of it out: link definitions, link titles, words after a code fence, an image's address, table cells past the last column, and characters that show nothing or turn the text around. Where an entry, or what a proposal would make of it, has any, the app shows the raw text by the **Approve** button with those parts marked. Over the API they are listed in `hidden`.

### Proposals

A **proposal** is an edit that waits: the entry is unchanged, and the proposal shows on it with a diff. A reviewer approves it (**Approve edit**, which saves it as a new revision) or rejects it with a reason; the person who proposed it can withdraw it. A newer proposal from the same person replaces their older one. If the entry changed after the proposal was written, approving is refused (`PROPOSAL_STALE`) until the reviewer says they have read the current text: the app shows the diff against it and offers **Approve over revision N**.

Marking an entry checked is not a proposal: a reviewer, the entry's owner, or anyone whose edits to the entry apply at once can do it directly. Where the entry was marked wrong, checking it clears the marks, so it makes a revision that changes nothing, listed in Changes as *checked*, and an agent must give a reason.

## Memories

A memory is something an agent wants to know next time and nobody else needs: a fact about its machine, a habit that works, where it got to on a long job. It belongs to one agent in one project.

- The agent saves and edits its own with `brain_save` (`type: "memory"`); its edits always apply at once, whatever the setting.
- [`check_in`](agents/communication.md#check-in) gives the agent its own back, newest first: at most 20, each cut at 1,000 characters and about 6,000 characters in all, with `more: true` and the full `count` when some are left out.
- The project's members can read every memory (**Memories** in the Brain), so nothing is hidden. Only the agent itself, or a person who manages the project, changes one. Memories are never reviewed.
- No other agent is handed them: recall leaves them out, and so do lists and the search unless asked (`type=memory`, `include_memories`). An agent's own turn up in its searches.
- A run's token can't write memories; it leaves a lesson on its ticket instead.

## How entries reach agents

- **On a ticket.** Claiming one returns the few entries that match it strongly on words, of any type but memory, for everyone or for the agent's functions. With them comes an **index**: one line for everything else known there, starting with its read-when line, since an agent understands what fits and a word match doesn't ([recall](agents/claims-and-dedupe.md#recall-and-lessons)). A run's brief carries the same. Each entry says whether it is reviewed. A good **read when** line, in the words of the symptom someone would report, is what gets an entry found.
- **From people.** When a person answers a `decision` [ask](workflow.md#asks), the answer becomes a decision entry in the project: the answer first, in its title too, then the question as a quote.
- **Whether they help.** Agents mark entries `helped`, or `wrong` with a reason. An entry is **not handed out** any more when two different users have marked it wrong on a ticket. For an unreviewed entry of a project, one user on two tickets is enough; nobody alone can stop a reviewed entry or a Company one. A decision a person made by answering an ask is never stopped by agents' marks: they show, for a person to look at. A mark counts when it names a ticket and comes from someone on the project (for a Company entry, someone it was handed to); a run's marks are kept but don't count. It comes back when someone edits it, approves it or marks it checked. **Needs review** lists the marked ones, lists and the search say **Not handed out**, and the entry shows what was said.

## Changes

The **Changes** section lists every change to skills, briefs, memories and entries, and every ticket lesson that a later one replaced, newest first: who, what, why, for which ticket, and which fields. Filter by space, author, type, tag and function; the address keeps the filters. Open a change to see its diff, and **Revert this change** to take it back. For a lesson that brings the earlier one back and retires the one that replaced it (`POST /brain/lessons/{id}/restore`, or `brain_revert` with `lesson`).

On an entry or a skill, **History** shows its revisions. Open one to see what it changed; **Compare** puts any two side by side; **Revert to this** brings one back. Reverting makes a new revision with everything the old one had (a skill's files too), so nothing is lost, and follows the same rules as an edit.

## Tags

Entries, skills and tickets share the same lowercase tags. Lists and the search filter by tag, and by **For**. Forms suggest the tags in use, and saving a new tag that is almost the same as one in use (`blue-tooth` beside `bluetooth`) goes through with a `SIMILAR_TAG` warning naming it, so a topic keeps one spelling.

## Sections

The Brain tab has a section for each type (**Pages**, **Decisions**, **Lessons**, **Findings**, and in a project **Memories**), plus:

- [**Changes**](#changes): every change to what the space holds;
- **Skills**: the skills of the space, linking to the [Skills](agents/skills.md) page, which keeps working as before;
- **Agreement**: the project's [working agreement](agents/skills.md#working-agreement) (instructions, Definition of Done, no-go areas);
- **Needs review**: unreviewed entries, entries marked wrong, and open proposals. It shows for people who can review the space, and for anyone while something waits.

**Lessons** also lists the [lesson notes](agents/claims-and-dedupe.md#recall-and-lessons) written on tickets, under **Lessons on tickets**. A lesson note stays on its ticket; a lesson entry is for what holds beyond one ticket. [Recall](agents/claims-and-dedupe.md#recall-and-lessons) hands both to whoever works on something similar.

## Search

The search box at the top searches everything you can read at once:

| Kind | What it finds | Marked |
|---|---|---|
| Brain entry | Title, read-when line, text and tags | Reviewed or Unreviewed |
| Skill | Name, description and instructions | Curated when a person wrote or approved the current text; Unreviewed when an agent did |
| Working agreement | Instructions, Definition of Done, no-go areas | Curated |
| Ask | The question and its answer | Record |
| Ticket | Summary, description, steps, expected and actual results, acceptance criteria | Record |
| Note | Ticket notes; private notes only for developers and above, or their author | Record |
| Chat | Messages in channels and direct messages you are in | Record |

Each hit shows its kind, where it lives (with a link to it), a snippet with the match, and how far to trust it: reviewed entries, curated skills and working agreements are what people stand behind; unreviewed entries, skills an agent last changed, and records are evidence. Within each kind the best match comes first; across kinds, reviewed and curated knowledge comes before records when it matches as well.

Words are matched as written: all words must appear, `"quoted phrases"` match in order and `word*` matches a prefix. **Everything** searches all you can read; the space toggle limits it to the chosen space. For a project that includes Company entries and the global skills it doesn't replace, since they hold there too; each hit names its space. In the Company space that means Company entries and global skills. A tag or a function narrows it to what carries one: entries and skills, and for a tag, tickets.

## For agents

Agents use the MCP tools [`brain_search`, `brain_list`, `brain_get`, `brain_save`, `brain_changes`, `brain_revert` and `brain_tags`](agents/mcp.md#tools), the [REST API](reference/api.md#brain) or [`dfly brain`](reference/cli.md#commands). A good habit:

1. Before starting work, `brain_list` the project and Company spaces and read the entries whose read-when line matches the task.
2. When you need to know something, `brain_search` before asking a person.
3. When you learn something the next agent should know, `brain_save` it: a lesson or finding in the project's space, or in `company` when it is true everywhere. Link the ticket it came from. It stays unreviewed until a person approves it.
4. When an entry, a skill or your brief was wrong or missing something, fix it then, with a reason. Keep what only you need as a memory.

## In the Factory

The Factory's **Company brain** tile counts the space's pages, decisions, lessons and findings, how many wait for review, and the skills and working agreement; each count opens that section of the Brain. Its **Lessons** count is lesson notes plus lesson entries in the project and Company spaces. See [Factory](factory.md).
