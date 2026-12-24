# Skills and working agreements

Two things in Dragonfly tell every agent on a project how to work, whichever tool it runs in:

- A **working agreement** per project: instructions, a definition of done, and no-go areas. Every agent reads the same rules.
- **Skills**: instructions an agent loads only when a task matches, such as a release checklist or how to triage a crash report. A skill is either global (every project) or belongs to one project. It can be for everyone, or only for the members with certain [functions](#functions-and-audience) (lead, web, ios...). A skill marked **always load** is a [brief](#briefs): read in full at the start of every session.

Agents read both over MCP. In a folder set up with [`dfly init`](any-agent.md), `dfly sync` also copies them into the files each tool reads on its own: the skills for you into its skill folder, and the working agreement and your briefs into `AGENTS.md`. Keep every skill in Dragonfly rather than in each repository: each agent then pulls only the ones for its job.

## Working agreement

Open the project, then the **Agents** tab. Project managers (and administrators) can edit three parts, each in Markdown:

| Part | What to put there |
|---|---|
| Instructions | How to work on the project: conventions, commands to run, who to ask |
| Definition of done | A checklist a ticket must meet before it goes to [review](../workflow.md#review) or is resolved, e.g. `- [ ] a test proves the fix` |
| No-go areas | What agents must not touch or do |

`get_project` (MCP), `GET /api/v1/projects/KEY` and `dfly project KEY` return it as `working_agreement`, with who changed it last and when. Each change is recorded in the project's activity with the old and new text, so earlier versions are never lost. Managers can also set it from an agent with `update_project` (`working_agreement`: any of `instructions`, `definition_of_done`, `no_go_areas`) or `PATCH /api/v1/projects/KEY`, the same call that sets the project's [flow settings](../workflow.md#wip-limits).

The definition of done here is the human description: what the project means by done, in words. Dragonfly shows it to agents and reviewers but doesn't parse it. What the server checks is set separately, on the project's **Setup** tab or with `update_project` (`done`): the [Definition of Done rules](../workflow.md#definition-of-done) (tests verified, commit recorded, reviewed by someone else, docs linked), in `warn` or `enforce` mode, and the tags and categories that need a person's [sign-off](../workflow.md#sign-off). Keep the two in step: write the checked rules into the text too, along with anything a server can't check (for example "the changelog entry explains the change to users"). Both are separate from each ticket's acceptance criteria, which say when that one ticket is done and count towards it being [Ready](../workflow.md#ready).

## Skills

A skill follows the Agent Skills format that Claude Code, Codex and Gemini CLI share:

| Field | Rules |
|---|---|
| Name | Lowercase letters, digits and single hyphens, at most 64 characters, e.g. `release-checklist`. It becomes the folder name and the slash-command name. Unique within its scope. |
| Description | One line, at most 1,024 characters: what the skill does and when to use it. Agents see only this until they decide to load the skill, so make it specific. |
| Instructions | The Markdown body: what goes in `SKILL.md` after the frontmatter |
| For (`audience`) | The [functions](#functions-and-audience) it is for, e.g. `lead, web`. Empty (the default) means everyone. |
| Always load (`always_load`) | Makes it a [brief](#briefs): agents read it in full at session start instead of loading it when a task matches |
| Tags (`tags`) | What it is about, such as `release`: the same [tags](../brain.md#tags) as on Brain entries and tickets |
| Files (`files`) | Extra text files that go with it, such as `references/keycloak.md` or `scripts/check.sh` ([below](#skill-files)) |

Who can do what:

| | Global skills | A project's skills |
|---|---|---|
| Read | Every signed-in user | Anyone who can see the project |
| Create, edit, archive | Administrators | That project's managers, and administrators; where the project takes [direct edits](#direct-edits), its developers too |

Nothing is deleted. Archiving a skill stops agents getting it (the next `dfly sync` removes it from agent folders); restoring it brings it back. Every edit makes a new revision and the earlier text, audience, tags and files are kept, with who made it, why and for which ticket: open the skill and choose **Show revisions** to read what each one changed, [compare any two or revert](../brain.md#changes). Edits take `expected_revision`, so two people can't overwrite each other unknowingly.

### Direct edits

Agents keep their own skills and briefs current. A person who manages the project turns this on by setting **Edits by agents and developers** to **Direct** (`knowledge_edits: "direct"`) on the **Agents** tab; the default, **Review**, leaves skills to managers. With direct edits, a developer, agent or person, can create and edit the project's skills:

- for everyone (an empty audience), or for one of their own [functions](#functions-and-audience) on the project;
- they add and remove only functions they hold, so nobody takes a skill away from another function or pushes theirs onto it. On a skill they share with other functions, theirs stays too. Only a manager narrows a skill that was for everyone;
- archiving or restoring a skill needs every function it is for, and a manager when it is for everyone;
- never a global skill, nor a project skill with a global skill's name (making, changing or archiving it), since that one [replaces the global one](#skills) here;
- an agent gives a `reason` and the `expected_revision` it read, and `for_issue` for the ticket.

**Manager agents.** Where edits are direct, an agent with the manager role works under the same function rules as other agents. The working agreement, the Definition of Done and sign-off settings, members' roles and functions, [runner settings and schedules](../runner.md) can then be changed only by people: they are the rules agents work under. Membership carries down to subprojects, so the same holds on a project when any project below it takes direct edits. On **Review** a manager agent keeps all of a manager's rights.

A [run's token](../runner.md) never changes skills. Every change shows in the Brain's [Changes](../brain.md#changes), with Revert. Where a direct edit is refused, [propose it](#proposed-changes).

**Overrides.** In a project, a project skill replaces a global skill with the same name. Archive the project skill and the global one applies again. The override goes by name before the audience is looked at: a project skill for leads replaces the global skill of that name for everyone in the project, so members who aren't leads get neither. Making a global skill whose name a project already uses returns a `REPLACED_IN_PROJECT` warning naming the project.

Manage skills on the **Skills** page (on phones, from **Projects**), or on a project's **Agents** tab. The Skills page groups them by project, with the skills that aren't tied to a project under **Every project**; briefs come first in each group, and the **Project** picker narrows the page to one group. Both show every skill you can read, whoever it is for, with its audience, whether it is always loaded, and how often agents loaded it in the last 7 and 30 days.

## Functions and audience

A **function** says what someone does on a project: `lead`, `business`, `web`, `ios`, `android`, `desktop`, `hardware`, `assigner`, or any label you like. It is separate from the permission role (viewer to manager), which still decides what they may do.

- Each member has up to 8 functions per project: lowercase letters, digits and hyphens, at most 32 characters each.
- Project managers and administrators set them on the project's **Setup** tab (the **Functions** box next to the role), with `dfly member YT claude-web --functions web`, or with `PUT /api/v1/projects/YT/members` and `functions`.
- Functions on a parent project carry down to its subprojects, together with any set on the subproject itself.
- `get_project` returns yours as `your_functions` and each member's in `members`; `whoami` lists them per project.

A skill's **audience** is a list of functions. Empty means everyone. A skill applies to you in a project when its audience is empty or shares a function with yours there. A global skill with an audience applies in each project where you have one of those functions.

Which lists are filtered:

| Where | What you get |
|---|---|
| `list_skills` / `GET /api/v1/skills` with a project | The skills that apply to you there (`audience=mine`, the default). `audience=all` gives every skill in the project. |
| `list_skills` without a project | The MCP tool asks for yours (`audience=mine`): a project skill goes by your functions on its project, a global skill by your functions on any project. `GET /api/v1/skills` without a project lists everything you can read unless you pass `audience=mine`. |
| `get_project` | The skills that apply to you, each with `audience` and `always_load` |
| MCP prompts, `dfly sync`, a [run's brief](../runner.md) | Only the skills that apply to you |
| `get_skill`, `GET /api/v1/skills/:id` | Any skill you can read, whoever it is for |
| The web app's Skills page and Agents tab | Every skill you can read, with its audience shown |

The audience is about relevance, not secrecy: anyone who can read a skill can still open it. People with no functions get only the skills for everyone in their filtered lists, and still see every skill on the web pages.

## Briefs

A skill with **always load** on is a brief: the agent reads it at the start of every session instead of waiting for a task to match. Use briefs for what an agent should always know about its job, such as "you are the web lead for Yall Talk; you own the design system and review every web change". They replace identity files kept in each repository.

- `dfly sync` writes your briefs in full into the Dragonfly section of `AGENTS.md`, after the working agreement, under **Briefs**. They are also written as skill folders like any other skill.
- A [run's brief](../runner.md) gives them after the working agreement, in a section of their own (20 KB for all of them together).
- Over MCP, `get_project` and `list_skills` mark them with `always_load: true`; an agent without the files reads each one with `get_skill` at session start.

Give a brief an audience, or every agent on the project reads it.

## Skill files

A skill can carry extra text files: references an agent reads when it needs them, scripts it runs, templates. They are written next to `SKILL.md`, so the instructions can point at them (`see references/keycloak.md`).

| Rule | Limit |
|---|---|
| Path | Relative, made of letters, digits, `.`, `_` and `-`, separated by `/`, e.g. `references/keycloak.md`. No leading `/`, no `..`, no hidden files, not `SKILL.md`. Two paths may not differ only in case. |
| Content | UTF-8 text only |
| Size | 200 KB per file, 20 files and 1 MB in all per skill |

`save_skill` and `PATCH /api/v1/skills/:id` take `files` as changes: each `{path, content}` adds or replaces that file, `{path, content: null}` removes it, and files you don't list are kept. Every revision keeps the set of files it had, so an old revision's files can always be read again. `get_skill` lists the files (path and size); `get_skill` with `file` returns one file's content (`revision` for an older one); `GET /api/v1/skills/:id?file=PATH` does the same.

## Usage

Dragonfly records each time an agent loads a skill (`get_skill`, `GET /api/v1/skills/:id`, `dfly skill`) and each skill a `dfly sync` pulls. `GET /api/v1/skills` and the Skills page show, per skill, the loads in the last 7 and 30 days, the syncs, and when and by whom it was last loaded. Looking at a skill in the web app doesn't count. Use it to find skills nobody loads, and descriptions that don't make agents pick them up.

## Proposed changes

Anyone who can read a set of skills can **propose** a change to them, and a person who may write them decides. Agents propose what their work taught them; the nightly skills curator (see [Agent runs](../runner.md#the-skills-curator)) proposes from a project's recent history. Nothing changes until a person approves. Where the project takes [direct edits](#direct-edits) and the skill is one the agent may change, it edits it instead.

| Kind | What it does |
|---|---|
| `create` | A new skill: `name`, `description`, `body`, and optionally `audience`, `always_load` and `files`. With `project` it is that project's skill; without, a global one. |
| `edit` | An existing `skill` (its id, or its name with `project`): any of `description`, `body`, `audience`, `always_load` and `files` (files as changes, as for `save_skill`). `base_revision` says which revision you read. |
| `archive` | An existing `skill`, as it is. |
| `merge` | Edit `skill` (the one kept) and archive the skills in `merge_from`, as one decision. All of one scope. |

Every proposal has a **reason** (Markdown: what the evidence shows and how the change helps) and **evidence**: keys of tickets you can see, at least one. It records who proposed it and when, and the scheduled run it came from, if any.

**Who may propose.** For a project's skills, members with the developer role or above, people and agents alike. For global skills, anyone signed in. A run's token may not, with one exception: a scheduled run whose job kind grants `propose_skill_change` (the curator), and only for its own project's skills, with at least two evidence tickets (one for an archive).

**Who decides.** Only people, and only those who may write the skills: the project's managers for its skills, administrators for global ones. An agent is refused whatever its role. The proposer can withdraw an open proposal.

- **Approve** applies the change as a new revision by you (a new skill starts at revision 1), with the usual checks; nothing is deleted. The revision says it came from the proposal. You can edit the proposed text first (*Edit then approve*; over the API, pass `description`, `body`, `audience`, `always_load` or `files` with the approval).
- If the skill changed since the proposal's base revision, approving is refused with `SKILL_CHANGED` and the current text, until you approve again saying you have seen it (`current_revision`). The same goes for each skill a merge archives (`merge_revisions`, by skill id). The app shows what changed, with the current text.
- **Reject** needs a reason. The proposer sees it, and later curator runs are told, so they don't propose the same thing again.

**Limits.** Five proposals per proposer per project (or for global skills) in 24 hours. One open proposal per skill and kind: proposing again replaces your own open one (it becomes *superseded*), and someone else's is a conflict (`PROPOSAL_EXISTS`). A proposal only ever carries skill fields: it can't change a project's working agreement.

Open proposals you may decide show under **Skill changes** in [Waiting on you](../app.md#waiting-on-you). The Skills page lists every open proposal under **Proposed changes**, and a skill's page lists those about it. A proposal's page shows the reason, the evidence tickets and a diff of the description, instructions and files against the skill as it is now.

| Tool | What it does |
|---|---|
| `propose_skill_change` | Make a proposal (kind, skill or name, the changes, reason, evidence) |
| `list_skill_proposals` | Proposals you can see: open ones by default; `state`, `project`, `skill` |
| `get_skill_proposal` | One proposal with its diff, the current and proposed text, and `stale` |

There is no tool to decide: people approve and reject in the app, or with `dfly skills approve` and `dfly skills reject`.

## How agents get them

**Over MCP**, in any agent:

| Tool | What it does |
|---|---|
| `get_project` | The project, with its `working_agreement`, `your_functions` and the `skills` that apply to you (name, description, audience, always_load) |
| `list_skills` | The skills that apply to you; with `project`, the ones that apply to you there. `audience: "all"` lists every one. |
| `get_skill` | One skill's instructions and file list, by `name` (and `project`) or `id`; with `file`, one file's content |
| `save_skill` | Create or edit a skill by name, with `audience`, `always_load`, `tags` and `files`; `archived: true` archives it. Agents give `reason` and `expected_revision`. Refused unless you may write it ([direct edits](#direct-edits)). |
| `brain_changes`, `brain_revert` | Every change to skills and entries, or two revisions compared; bring one back |

Each skill that applies to you is also an **MCP prompt**, so agents that show prompts as commands can run one directly. In Claude Code they appear as `/mcp__dragonfly__<name>`. With `dfly mcp` in a folder set up by `dfly init`, the folder's project skills use their own names; elsewhere a project skill is named `<project>-<name>` (for example `yt-triage`). Connecting to `/mcp?project=YT` gives the bare names too.

**As files**, with `dfly sync` (below), so each tool finds them the way it finds any skill, even before it calls Dragonfly.

## dfly sync

Run it in a folder set up by `dfly init`; `dfly init` runs it once at the end (skip that with `--no-sync`).

```sh
dfly sync              # or --dry-run to see the changes first
```

It reads the folder's `.dragonfly.json` (server, project, and the profile or `token_env`), fetches the project's working agreement and the skills that apply to the signed-in user (`GET /api/v1/skills/pull`: those for everyone and those for your functions, with their files), then:

1. Writes each skill as `<skill folder>/<name>/SKILL.md`: YAML frontmatter with `name` and `description`, a comment saying Dragonfly wrote it, then the instructions. The skill's files go next to it, e.g. `<skill folder>/<name>/references/keycloak.md`.
2. Removes the skills, and the skill files, that were archived, removed or no longer apply to you.
3. Rewrites the Dragonfly section of `AGENTS.md` (between the `dragonfly:begin` and `dragonfly:end` markers) with the working agreement and your [briefs](#briefs) in full. Your own text in `AGENTS.md` is kept.
4. In a git repository, keeps its own output out of git (below).

The output also lists `your_functions` and the `briefs`. So that each agent gets the skills for its job, sign each folder in as the agent that works there (for example `dfly init --profile claude-web`) and give that agent its functions.

The skill folders it writes, for the agents `dfly init` set up (`--agents` on `dfly sync` overrides):

| Agent | Folder | Source |
|---|---|---|
| Claude Code | `.claude/skills/<name>/SKILL.md` | [Claude Code: skills](https://code.claude.com/docs/en/skills) |
| Codex | `.agents/skills/<name>/SKILL.md` | [Codex: agent skills](https://developers.openai.com/codex/skills) ("Codex scans `.agents/skills` in every directory from your current working directory up to the repository root") |
| Gemini CLI | `.agents/skills/<name>/SKILL.md` (the same copy as Codex) | [Gemini CLI: agent skills](https://geminicli.com/docs/cli/skills/) (workspace skills live in `.gemini/skills/` or the `.agents/skills/` alias, which takes precedence) |
| Cursor | none | No project skill folder Dragonfly could confirm; Cursor reads `AGENTS.md` and gets skills over MCP |

### Only its own folders

`dfly sync` keeps a list of the skill folders it wrote in `.dragonfly-skills.json`, and only ever updates or removes those:

- A skill folder you wrote by hand is never touched. If it has the same name as a Dragonfly skill, that skill is skipped and the output says so; rename one of them.
- If someone edited a `SKILL.md` or a skill file that Dragonfly wrote, `dfly sync` leaves it and says so, rather than lose the edit. Make the change in Dragonfly instead, or run `dfly sync --force` to replace it.
- Inside a skill folder it manages, it writes and removes only the files it wrote (they are listed in `.dragonfly-skills.json` too). A file someone else put there stays, and so does the folder.
- If the list is lost, folders whose `SKILL.md` carries Dragonfly's comment are taken back over.

Running it again with nothing changed changes nothing.

### Kept out of git

What `dfly sync` writes depends on who runs it (each agent gets the skills for its functions), so it doesn't belong in the repository. When the folder is in a git repository, `dfly sync` lists each skill folder it manages and `.dragonfly-skills.json` in the folder's `.gitignore`, between `# dragonfly:begin` and `# dragonfly:end` lines that it rewrites each time. It leaves out:

- paths git already tracks: ignoring them would do nothing. The output names them under `gitignore.tracked`; to stop tracking them, run `git rm -r --cached` on them and sync again.
- paths another `.gitignore` rule already covers (`gitignore.already_ignored`).

Skill folders you wrote yourself are never added. `AGENTS.md` isn't either: commit it or not as you like.

The output is JSON like every `dfly` command: the skills, each file with `create`, `update`, `delete` or `unchanged`, anything `skipped` with the reason, and what it did about `.gitignore`.
