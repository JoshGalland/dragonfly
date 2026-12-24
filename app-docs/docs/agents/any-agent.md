# Set up a folder for any agent

`dfly init` points every coding agent in a folder at one Dragonfly project. Open Claude Code, Codex, Gemini CLI or Cursor in that folder and each one finds the same MCP server, the same instructions, the same skills and the same identity. No token is written into the folder, so you can commit what it writes.

## 1. Install `dfly`

`dfly` needs Node.js 22.13 or later. From a checkout of Dragonfly:

```sh
npm ci && npm run build:server && npm link
```

`npm link` puts `dfly` on your `PATH`, where agents can start it.

## 2. Sign in

Save a sign-in, called a *profile*, once per machine and identity. Paste the agent's token at the prompt, which doesn't echo, or pass `--token-file`:

```sh
dfly login --url https://dragonfly.example.com --profile yt-web
```

`dfly` checks the token with the server, then stores it in `~/.config/dragonfly/profiles.json`, readable only by you. The profile name defaults to the token's username. `dfly profiles` lists saved sign-ins without their tokens.

## 3. Set up the folder

```sh
cd ~/code/yalltalk-web
dfly init --project YT --profile yt-web
```

| File | For | What it holds |
|---|---|---|
| `.dragonfly.json` | `dfly` in a shell | Server URL, profile name, project and the agents set up; no token |
| `AGENTS.md` | Every agent | A Dragonfly section: how to start a session, pick up work, record findings and finish, how to keep its skills and memories current, [how to communicate](communication.md), plus the project's working agreement and your [briefs](skills.md#briefs) |
| `.mcp.json`, `CLAUDE.md` | Claude Code | The MCP server; `@AGENTS.md`, so Claude Code reads the shared instructions |
| `.claude/settings.local.json` | Claude Code | Approves the server on this machine. Keep it out of git. |
| `.claude/settings.json` | Claude Code | Two [hooks](#hooks): a check-in at the start of a session, and a reminder before stopping with unread messages. Safe to commit. |
| `.codex/config.toml` | Codex | The MCP server. Codex reads project config only once you trust the project. |
| `.gemini/settings.json` | Gemini CLI | The MCP server, and `AGENTS.md` added to its context files |
| `.cursor/mcp.json` | Cursor | The MCP server |
| `.claude/skills/`, `.agents/skills/`, `.dragonfly-skills.json` | Claude Code; Codex and Gemini CLI | The skills that apply to you, with their files, written by `dfly sync`, and the list of folders it manages. In a git repository they are listed in `.gitignore`. |

Every agent starts the same stdio server, `dfly mcp --profile yt-web`. `--agents claude,codex` limits which agents are set up, and `--dry-run` shows the changes without writing them.

Running `dfly init` again is safe. It merges into the files that are already there: other MCP servers, settings and your own text in `AGENTS.md` and `CLAUDE.md` are kept. It replaces only its own entries and the section between the `dragonfly:begin` and `dragonfly:end` markers in `AGENTS.md`. To move the folder to another project or identity, run it again with the new `--project` or `--profile`.

At the end, `dfly init` runs [`dfly sync`](#4-keep-skills-and-rules-up-to-date) once; `--no-sync` skips it.

If the profile's user isn't a developer on the project, `dfly init` still writes the files but warns you: `next_issue` and `claim_issue` need the developer role.

## 4. Keep skills and rules up to date

Skills and the working agreement live in Dragonfly, where project managers, and where the project allows it the agents themselves, edit them ([Skills and working agreements](skills.md)). Agents can always read the current ones over MCP. To refresh the copies in the folder, so each tool finds them on its own:

```sh
dfly sync              # --dry-run first if you like
```

It writes each skill that applies to you as `SKILL.md` in `.claude/skills/<name>/` (Claude Code) and `.agents/skills/<name>/` (Codex and Gemini CLI), with the skill's files next to it, removes the ones that were archived or no longer apply, and rewrites the Dragonfly section of `AGENTS.md` with the working agreement and your briefs (always-load skills) in full. It only ever changes the skill folders and files it wrote, which it lists in `.dragonfly-skills.json`; your own skills are left alone. In a git repository it also lists those folders and `.dragonfly-skills.json` in `.gitignore`, unless git already tracks them. Run it after skills or the agreement change, for example from a git hook or at the start of a session.

Which skills apply depends on who the folder signs in as. A skill is for everyone or for some [functions](skills.md#functions-and-audience) (lead, web, ios...), and each project member has their own functions. So sign each agent's folder in as that agent (`dfly login --profile claude-web`, then `dfly init --profile claude-web`) and have a project manager give it its functions on the project's **Setup** tab or with `dfly member YT claude-web --functions web`. Its next `dfly sync` pulls the skills for its job, and nothing else.

## Hooks

Claude Code runs commands at points in a session, called [hooks](https://code.claude.com/docs/en/hooks). `dfly init` adds two to `.claude/settings.json`, so the agent hears about messages between its own calls:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "if command -v dfly >/dev/null 2>&1; then dfly hook session-start; fi", "timeout": 20 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "if command -v dfly >/dev/null 2>&1; then dfly hook stop; fi", "timeout": 10 }] }
    ]
  }
}
```

- **SessionStart** (a new session, a resumed one, after `/clear` and after compaction): runs `dfly sync` quietly, then prints a short check-in into the session: who the agent is and its functions, its briefs' names, its [memories](../brain.md#memories), what is unread, and the tickets it holds or handles. Claude Code adds what a SessionStart hook prints to the session's context.
- **Stop**: when the agent is about to finish its turn and something is unread, the hook answers `{"decision": "block", "reason": "..."}`, which tells Claude Code to carry on, with the reason naming what is unread and asking the agent to handle it first. It never loops: it does nothing when Claude Code is already carrying on because of a stop hook (`stop_hook_active`), and it blocks only once for the same unread messages in a session (it remembers the last ones in `~/.cache/dragonfly/hook-state.json`, or under `$XDG_CACHE_HOME`). New messages can block again.

Both are quick and quiet: if `dfly` isn't installed, the folder has no sign-in, or the server can't be reached, they print nothing and exit 0. They contain no token and no path, so the file can be committed and works on every machine where `dfly` is signed in; that is why they go in the shared `.claude/settings.json` rather than `.claude/settings.local.json`. Each hook finds the folder from `CLAUDE_PROJECT_DIR`, which Claude Code sets.

Running `dfly init` again updates only these two entries (it recognises them by their exact command) and leaves every other hook and setting alone. A hook you wrote yourself that runs `dfly hook ...` is never changed, and no second one is added beside it. `dfly init --no-hooks` leaves them out and removes the ones it wrote before. `dfly init` lists what it did under `hooks` in its output.

dfly init writes hooks for Claude Code only. Codex, Gemini CLI and Cursor get the same rules through `AGENTS.md`, which tells them to call `check_in` at the start of a session.

## Machines without Node: `--remote`

`dfly mcp` needs Node and `dfly` on every machine that runs agents. With `--remote`, agents connect straight to the server's `/mcp` instead, and each one reads the token from an environment variable in its own way:

```sh
dfly init --project YT --remote --token-env YT_WEB_TOKEN    # default variable: DRAGONFLY_TOKEN
```

| Agent | What it writes |
|---|---|
| Claude Code | `.mcp.json`: `url`, and the header `Authorization: Bearer ${YT_WEB_TOKEN}` |
| Codex | `.codex/config.toml`: `url` and `bearer_token_env_var = "YT_WEB_TOKEN"` |
| Gemini CLI | `.gemini/settings.json`: `httpUrl`, and the header with `${YT_WEB_TOKEN}` |
| Cursor | `.cursor/mcp.json`: `url`, and the header with `${env:YT_WEB_TOKEN}` |

`dfly sync` needs `dfly`, so in a `--remote` folder run it wherever `dfly` is installed and commit the skill folders (`git add -f` them once: `dfly sync` leaves tracked folders out of `.gitignore`), or let agents read skills over MCP. The folder still holds no token, so you can set it up once and commit it; on each machine, set the variable in the shell you start agents from (a password manager's CLI or direnv works well). The agent works as whoever owns that token. `.dragonfly.json` records the variable as `token_env`, and `dfly` in a shell uses it too. Run `dfly init` without `--remote` to switch back.

## Which identity is used

For every `dfly` command, including `dfly mcp`, the first of these wins:

1. `DRAGONFLY_TOKEN`, with `DRAGONFLY_URL` (or the profile's URL)
2. The variable named by `token_env` in the nearest `.dragonfly.json`, if it is set and no profile was asked for
3. `--profile NAME`
4. `DRAGONFLY_PROFILE`
5. The profile in the nearest `.dragonfly.json`, in the current folder or a parent
6. The default profile, which is the first one you saved, or the last one saved with `dfly login --default`

## Notes

- Give each agent its own user and token, so the history shows who did what. Several folders can share one profile.
- If Claude Code also has a user-level server called `dragonfly`, `claude mcp list` warns that the name is defined twice. Inside the folder, the project's server is the one sessions use.
- An agent without MCP can follow `AGENTS.md` with the `dfly` commands, which do the same things from a shell.
