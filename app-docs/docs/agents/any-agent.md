# Set up a folder for any agent

`dfly init` points every coding agent in a folder at one Dragonfly project. Open Claude Code, Codex, Gemini CLI or Cursor in that folder and each one finds the same MCP server, the same instructions and the same identity. No token is written into the folder, so you can commit what it writes.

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
| `.dragonfly.json` | `dfly` in a shell | Server URL, profile name and project; no token |
| `AGENTS.md` | Every agent | A Dragonfly section: how to start a session, pick up work, record findings and finish |
| `.mcp.json`, `CLAUDE.md` | Claude Code | The MCP server; `@AGENTS.md`, so Claude Code reads the shared instructions |
| `.claude/settings.local.json` | Claude Code | Approves the server on this machine. Keep it out of git. |
| `.codex/config.toml` | Codex | The MCP server. Codex reads project config only once you trust the project. |
| `.gemini/settings.json` | Gemini CLI | The MCP server, and `AGENTS.md` added to its context files |
| `.cursor/mcp.json` | Cursor | The MCP server |

Every agent starts the same stdio server, `dfly mcp --profile yt-web`. `--agents claude,codex` limits which agents are set up, and `--dry-run` shows the changes without writing them.

Running `dfly init` again is safe. It merges into the files that are already there: other MCP servers, settings and your own text in `AGENTS.md` and `CLAUDE.md` are kept. It replaces only its own entries and the section between the `dragonfly:begin` and `dragonfly:end` markers in `AGENTS.md`. To move the folder to another project or identity, run it again with the new `--project` or `--profile`.

If the profile's user isn't a developer on the project, `dfly init` still writes the files but warns you: `next_issue` and `claim_issue` need the developer role.

## Which identity is used

For every `dfly` command, including `dfly mcp`, the first of these wins:

1. `DRAGONFLY_TOKEN`, with `DRAGONFLY_URL` (or the profile's URL)
2. `--profile NAME`
3. `DRAGONFLY_PROFILE`
4. The profile in the nearest `.dragonfly.json`, in the current folder or a parent
5. The default profile, which is the first one you saved, or the last one saved with `dfly login --default`

## Notes

- Give each agent its own user and token, so the history shows who did what. Several folders can share one profile.
- If Claude Code also has a user-level server called `dragonfly`, `claude mcp list` warns that the name is defined twice. Inside the folder, the project's server is the one sessions use.
- An agent without MCP can follow `AGENTS.md` with the `dfly` commands, which do the same things from a shell.
