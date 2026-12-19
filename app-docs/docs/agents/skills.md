# Skills and working agreements

Two things in Dragonfly tell every agent on a project how to work, whichever tool it runs in:

- A **working agreement** per project: instructions, a definition of done, and no-go areas. Every agent reads the same rules.
- **Skills**: instructions an agent loads only when a task matches, such as a release checklist or how to triage a crash report. A skill is either global (every project) or belongs to one project.

Agents read both over MCP. In a folder set up with [`dfly init`](any-agent.md), `dfly sync` also copies them into the files each tool reads on its own: skills into its skill folder, and the working agreement into `AGENTS.md`.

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

Who can do what:

| | Global skills | A project's skills |
|---|---|---|
| Read | Every signed-in user | Anyone who can see the project |
| Create, edit, archive | Administrators | That project's managers, and administrators |

Nothing is deleted. Archiving a skill stops agents getting it (the next `dfly sync` removes it from agent folders); restoring it brings it back. Every edit makes a new revision and the earlier text is kept: open the skill and choose **Show revisions**. Edits take `expected_revision`, so two people can't overwrite each other unknowingly.

**Overrides.** In a project, a project skill replaces a global skill with the same name. Archive the project skill and the global one applies again.

Manage skills on the **Skills** page (on phones, from **Projects**), or on a project's **Agents** tab.

## How agents get them

**Over MCP**, in any agent:

| Tool | What it does |
|---|---|
| `get_project` | The project, with its `working_agreement` and the `skills` that apply (name and description) |
| `list_skills` | Skills you can read; with `project`, the ones that apply there |
| `get_skill` | One skill's instructions, by `name` (and `project`) or `id` |
| `save_skill` | Create or edit a skill by name; `archived: true` archives it. Refused unless you may write that scope. |

Each skill is also an **MCP prompt**, so agents that show prompts as commands can run one directly. In Claude Code they appear as `/mcp__dragonfly__<name>`. With `dfly mcp` in a folder set up by `dfly init`, the folder's project skills use their own names; elsewhere a project skill is named `<project>-<name>` (for example `yt-triage`). Connecting to `/mcp?project=YT` gives the bare names too.

**As files**, with `dfly sync` (below), so each tool finds them the way it finds any skill, even before it calls Dragonfly.

## dfly sync

Run it in a folder set up by `dfly init`; `dfly init` runs it once at the end (skip that with `--no-sync`).

```sh
dfly sync              # or --dry-run to see the changes first
```

It reads the folder's `.dragonfly.json` (server, project, and the profile or `token_env`), fetches the project's working agreement and the skills that apply, then:

1. Writes each skill as `<skill folder>/<name>/SKILL.md`: YAML frontmatter with `name` and `description`, a comment saying Dragonfly wrote it, then the instructions.
2. Removes the skills that were archived or no longer apply.
3. Rewrites the Dragonfly section of `AGENTS.md` (between the `dragonfly:begin` and `dragonfly:end` markers) with the working agreement. Your own text in `AGENTS.md` is kept.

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
- If someone edited a `SKILL.md` that Dragonfly wrote, `dfly sync` leaves it and says so, rather than lose the edit. Make the change in Dragonfly instead, or run `dfly sync --force` to replace it.
- If the list is lost, folders whose `SKILL.md` carries Dragonfly's comment are taken back over.

Running it again with nothing changed changes nothing. Commit the skill folders and `.dragonfly-skills.json` with the rest of the folder if you like; they hold no token.

The output is JSON like every `dfly` command: the skills, each file with `create`, `update`, `delete` or `unchanged`, and anything `skipped` with the reason.
