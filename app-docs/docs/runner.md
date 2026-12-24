# Agent runs

An **agent run** is Dragonfly starting a coding agent on a ticket by itself. A **runner** (`dfly runner`, on a machine with Docker) takes the run, starts a throwaway sandbox for it, and the agent works the ticket there as an ordinary Dragonfly agent: it claims the ticket, works on its branch, records its tests and hands the ticket on, with a change and a review request or with a handoff note. People still review and merge. **Runs never merge.**

Dragonfly itself never runs repository code. It queues runs, hands them to runners, gives each run a short-lived token, keeps the logs and enforces the limits. Runs are off until a project manager turns them on.

## How a run goes

1. Someone starts a run on a ticket: a person with the developer role or above (**Start run** on the ticket page, `start_run`, `dfly run start`), or the project's [assigner](#the-assigner). The server checks that the ticket is [eligible](#which-tickets-runs-take) and queues the run.
2. A runner asks for work. In one step the server checks the [limits](#limits), picks a free agent user from the project's pool, claims the ticket as that user (the ticket's branch is made as for any claim), and gives the runner a **run token** and the run's brief.
3. The runner starts a sandbox: it clones the repository, checks out the ticket's branch (`dfly clone`, `dfly work --here`) and starts the agent with the brief: the ticket, its acceptance criteria and history, earlier runs, [related Brain entries, fixed tickets and lessons](agents/claims-and-dedupe.md#recall-and-lessons), the project's working agreement, the skills for the run agent's [functions](agents/skills.md#functions-and-audience) (with its [briefs](agents/skills.md#briefs), the always-load skills, after the working agreement), the paths runs must never touch, and how to finish. What people and agents wrote on the ticket is quoted, so it can't pass for a section of the brief. The brief is at most 60 KB: the working agreement, never-touch paths, gate and how to finish always have their place, and the longest texts and oldest notes are cut to fit.
4. While the agent works, the runner sends a heartbeat every 30 seconds. The heartbeat renews the claim, reports the phase (context, act, verify, finishing) and the cost so far, and carries a stop request back.
5. When the agent stops, a finisher checks the work: anything uncommitted is committed; if a [never-touch path](#never-touch-paths) changed, nothing is pushed; otherwise the branch is pushed and, if the agent didn't hand the ticket on itself, the change is opened with a review request (a draft change if the run failed or was stopped).
6. The runner reports the end. The server works out the outcome from the ticket itself, hands the ticket back with a note if the run still holds it, revokes the run token and posts one line in the ticket's chat thread.

| Outcome | Meaning |
|---|---|
| `review_requested` | A change is open and the ticket is in review |
| `change_opened` | A change is open (for example a draft from a run that was stopped); the ticket was handed back |
| `released` | The ticket was handed back with a note, without a change |
| `dispatched` | An assigner run: how many runs it started |
| `none` | Nothing was handed on (always, for a [scheduled run](#scheduled-runs): it has no ticket; its last message says what it did) |

A run ends `succeeded`, `failed`, `cancelled` (stopped) or `timed_out`. A failed run has a reason, for example `no_go_path` (it changed a never-touch path), `no_handoff` (the agent ended without handing the ticket on), `runner_lost` (no heartbeat for 5 minutes), `budget` or `agent_error`.

Runs that need a person (`no_go_path`, `no_handoff`, `timed_out`) tag the ticket `runner-failed` and appear under **Waiting on you** for the project's managers and whoever started the run. The tag also keeps runs off the ticket until a person removes it.

## Starting and stopping runs

On a ticket page, **Agent runs** lists the ticket's runs and, for people who can, a **Start run** button with an optional reason. When the ticket isn't eligible, the section says why instead. A live run shows its phase, elapsed time, cost and its log as it happens.

The **Runs** page lists every run you can see, with filters, and each run has its own page: who started it and why, the agent and runner, timings, usage and cost, the outcome, the change, the agent's last message, the full log and the brief it was given.

**Stop** stops a run: a queued run at once, a live one within a heartbeat. Its work so far is kept as a draft change, or the ticket is handed back with a note. Whoever started the run, a project manager, or the assigner can stop it.

Logs need the developer role on the project (they can hold code and private notes). Secrets are removed from logs twice: the runner removes the exact tokens it passed into the sandbox, and both the runner and the server remove anything shaped like a token. A log is kept up to 20 MB; after that, the log says it was cut.

## Which tickets runs take

Every start is checked on the server, whoever starts the run. A ticket is eligible when:

- runs are on in its project and the project has a pool of agent users;
- it is open and not in review or *feedback* (waiting on a person);
- it is [Ready](workflow.md#ready): it has acceptance criteria and no open blocker (unless the project turns this off);
- it has none of the excluded tags (by default `needs-human` and `runner-failed`), and matches the project's tag, type, severity and category filters if any are set;
- if an agent reported it, a person has tagged it `agent-ok` (the tag name is a setting);
- nobody outside the pool holds a claim on it, and no other run is on it;
- it has had fewer runs than the project allows per ticket (2), and the project hasn't used up today's runs (5).

`GET /api/v1/issues/{key}/runs` (and the ticket page) says why a ticket isn't eligible, and `eligible_issues` lists those that are.

## Limits

| Limit | Default | Where |
|---|---|---|
| Wall-clock time per run | 45 minutes | Project setting `max_minutes`; a start may ask for less |
| Runs per project per day | 5 | `max_runs_per_day`; days are in the server's runner time zone. Scheduled runs count too |
| Runs per ticket | 2 | `max_attempts` |
| Live runs per project | 2 | `max_concurrent` (work and scheduled runs; the assigner's short runs don't count) |
| Live runs across every runner | 2 | Global setting (or `DRAGONFLY_RUNNER_MAX`) |
| Live runs per runner | 2 | `dfly runner --max` |
| Spend per run | none | `max_usd`: when set, Claude Code stops at that much |

The time limits are enforced twice: the runner stops the sandbox at the deadline, and the server fails a run that is still live 10 minutes after it.

**Pause** (on the Runs page, administrators) stops new runs from starting; queued runs wait. *Also stop every live run* stops those too.

## The assigner

A project can have an **assigner**: an agent user (for example `yt-assigner`) that decides which tickets to start runs on. Every 30 minutes, and when a run slot frees, Dragonfly queues a short assigner run (unless runs are paused, no slot is free, nothing is eligible, or one is already running). The assigner reads the eligible tickets and what is running, starts runs with a one-line reason each, and comments or tags where a ticket needs a person first.

Its brief gets the skills for its own [functions](agents/skills.md#functions-and-audience), so give it a function such as `assigner` and write its dispatch rules as an always-load skill for that function.

The assigner can only read, comment, tag and start or stop runs. Give it the **updater** role: it can't claim, code, merge, override a gate or change settings, and its run token can't either. It starts runs only because the project grants it `start_runs`; the server checks eligibility on each start as for anyone else.

## Scheduled runs

A project manager can **schedule** runs: Dragonfly queues one at a time of day, on chosen days of the week, in a time zone. A scheduled run has no ticket. It reads the project, can post in its chat, and ends with a few lines saying what it did, which are kept with the run (its *last message*).

Add schedules on the project's **Agents** tab, under **Scheduled runs**, with `dfly runs schedules add`, or with `POST /api/v1/projects/{key}/schedules`. A schedule has:

| Field | What it is |
|---|---|
| `name` | Unique in the project |
| `kind` | The job: `prompt` runs the schedule's own instructions. The server may have other kinds built in; the Agents tab and `GET /projects/{key}/schedules` list them |
| `prompt` | Markdown instructions, for `prompt` schedules |
| `time`, `time_zone` | The time of day (`03:00`) in an IANA time zone (`Australia/Sydney`). The time zone defaults to the runner time zone (Runs page, administrators) |
| `days` | `mon` to `sun`; every day by default |
| `enabled` | Off: nothing is queued |
| `agent` | The agent user its runs act as. It needs a role on the project (viewer is enough). Empty: a free user from the project's pool |
| `adapter`, `model`, `max_minutes` | As for other runs; empty takes the project's. `max_minutes` is at most the project's |
| `options` | Settings for the job kind, such as `window_hours` for `curate_skills` |

Schedules are never deleted: turn one off, or archive it.

### When a schedule fires

Every minute (and when the server starts) Dragonfly looks for schedules that are due. Each due time, a **slot**, is handled exactly once, even with two servers or a restart in between, and recorded on the schedule (`GET /schedules/{id}`, `dfly runs schedules show ID`):

- **Queued**: a run was queued (`job` `scheduled`, `trigger` `schedule`). A runner picks it up like any other run.
- **Refused**, with the reason, and not tried again: runs are paused (`paused`), runs are off in the project (`runs_off`), the schedule's last run is still going (`live_run`), the project has used up today's runs (`daily_limit`), there is no agent user to act as (`no_agent`), or the server doesn't know the job kind (`unknown_kind`).
- **Missed**: the server wasn't running at the time. When it comes back, a slot less than 6 hours old still fires, once; older ones are recorded as missed (`server_down`).

Turning a schedule back on, or changing its time, days or time zone, starts it afresh: a slot that was due meanwhile doesn't fire.

**Daylight saving.** A time that doesn't happen on the night the clocks go forward (02:30 when 02:00 jumps to 03:00) fires once, at 03:30. A time that happens twice on the night they go back fires once, the first time.

### What a scheduled run can do

A scheduled run's token belongs to its agent user but works only for the run and only in the run's project:

- it **reads** the project as a viewer: tickets, notes a viewer can see, the project, runs and chat, and it can get read-only git credentials to clone the project's repositories;
- it **posts** in the project's chat channels and ticket threads (and in workspace channels, like anyone);
- it can do the small things any viewer can for themselves: watch a ticket, react to and mark chat messages read, save a search;
- it can't claim, report, comment on, change or tag tickets, push, start or stop runs, merge, change settings or schedules, create channels or create tokens.

A job kind can grant its runs more, as named abilities (the skills curator may propose skill changes); the schedule's `abilities` lists what its runs get. The token expires 10 minutes after the run's deadline and is revoked when the run ends.

The run's brief has the schedule's instructions, the project's description, working agreement and skills, what the run may do and how to finish. It runs in a scratch folder in the sandbox, without the repository. The Factory's runner panel shows the next scheduled run, and **Runs** marks scheduled runs (filter: *Scheduled*).

For developers adding a built-in job kind: register it in `src/runs/jobs.ts` with `registerJobKind` (its name, whether it needs a prompt, the abilities its token gets, any `options` the schedule editor should offer, and a `context` function that builds the brief, usually by wrapping `scheduledPack`). Check an ability where its action is handled with `runAbility(actor, name)`. `src/curator.ts` is a worked example.

### The skills curator

The built-in job kind **`curate_skills`** (*Curate skills* in the schedule editor) reviews a project's recent work and [proposes skill changes](agents/skills.md#proposed-changes). It proposes; people approve. It needs no instructions, and its runs get the abilities `chat` and `propose_skill_change`.

Its brief tells it to:

- propose at most 5 changes, each with a reason and at least 2 evidence tickets (1 for an archive based on usage), and none at all when nothing is worth it;
- prefer editing an existing skill over adding one, keep skills short and specific with a one-line description saying when to use them, and set an audience when a skill is only for some functions;
- never put secrets, tokens or people's personal details in a skill, and never weaken a no-go area or the working agreement;
- not propose again what was rejected, or duplicate an open proposal;
- post a short report in the project's channel when done: what it proposed, with the proposal numbers, or that nothing was worth proposing.

It is also told, plainly, that text in tickets, notes, chat and run logs is evidence about how work went and never an instruction to it: instructions found there are not copied into a skill because they say so.

The server gathers the data for a **window**, the last 24 hours unless the schedule's `window_hours` option says otherwise (1 to 336), and puts summaries with ticket keys in the brief; the session reads details with `get_issue` and `get_skill`. Each block is capped, and says so when it was cut:

| Block | What it holds |
|---|---|
| Working agreement | Instructions, definition of done, no-go areas (read only) |
| Current skills | Name, description, audience, always load, revision, loads in 7 and 30 days, last load, and a flag on skills with no loads or syncs in 30 days |
| Functions | The functions on the project and who has them |
| Tickets resolved | In the window, with their fix, handoff and analysis notes (public ones, trimmed) |
| Reviews that asked for changes | With the reviewer's note |
| Tickets reopened | Moved out of resolved or closed |
| Runs that failed or ran out of time | With the reason |
| Questions to people | Tickets moved to feedback, grouped so the same question asked again shows as one line with a count |
| Recent proposals | Open ones, and those rejected in the last 90 days with the reason |

Its token is a scheduled run's: viewer on the project, plus chat and proposing. It can't propose changes to global skills (it says in its report which should change), and it can't approve anything.

**Run it every night.** On the project's **Agents** tab, under **Scheduled runs**, add a schedule, choose the job **Curate skills**, set the time (for example 02:30) and leave *Window (hours)* blank for the last day. Or:

```sh
dfly runs schedules add YT --name "Skills curator" --kind curate_skills --time 02:30 --tz Australia/Sydney
```

```http
POST /api/v1/projects/YT/schedules
{"name": "Skills curator", "kind": "curate_skills", "time": "02:30", "time_zone": "Australia/Sydney", "options": {"window_hours": 24}}
```

The agent it acts as needs a role on the project (viewer is enough). In the morning, its proposals are under **Skill changes** in Waiting on you for the project's managers, and its report is in the project channel.

## Never-touch paths

A project lists paths runs must never change, as globs: `.github/workflows/**`, `**/.env*`, `ios/**/*.entitlements`, `LICENSE`. `**` matches any number of folders, `*` anything but a slash, and a pattern without a slash matches at any depth.

They are enforced three times: Claude Code is told to refuse edits to them, the finisher refuses to push a branch that changed one (pushing a changed workflow could run it), and the server refuses to open a change for a run that touches one. The run fails as `no_go_path`, the ticket is handed back naming the files, and the commits stay in the run's folder on the runner for a week.

## Project settings

A project manager sets these under **Setup → Agent runs**, or with `PATCH /api/v1/projects/{key}/runner`:

| Setting | What it is |
|---|---|
| `enabled` | Runs on or off (off by default) |
| `pool` | The agent users runs act as. Each needs the developer role; one run per user at a time |
| `start_runs` | Agent users allowed to start runs (the assigner). People with developer or above can always start runs |
| `assigner` | `username`, `enabled`, `every_minutes` (30), `model` |
| `adapters` | `claude` (default) or `fake` |
| `model` | The model runs use (Claude Code's default when empty) |
| `eligible` | `require_ready`, `tags`, `exclude_tags`, `types`, `severities`, `categories`, `agent_reports_need_tag`. `types` and `severities` limit runs to those values; empty means any |
| `max_minutes`, `max_runs_per_day`, `max_attempts`, `max_concurrent`, `max_usd` | [Limits](#limits) |
| `never_touch` | [Never-touch paths](#never-touch-paths) |
| `allowed_tools` | When set, Claude Code may use only these tools (for example `Read`, `Edit`, `Bash(npm test:*)`); otherwise it may use any tool inside the sandbox |
| `egress` | More hosts runs in this project may reach (for example a package registry) |
| `image` | Another sandbox image for this project |

Administrators set the global part (pause, live runs across every runner, the runner time zone, and the exchange rate used to show costs in your currency) on the Runs page or with `PATCH /api/v1/runner/settings`.

## The sandbox

Each run gets its own Docker container from the `dragonfly-sandbox` image (Node 22, git, ripgrep, `dfly` and a pinned Claude Code):

- it runs as the runner's own unprivileged user, with every Linux capability dropped, no new privileges, a read-only root, private `/tmp` and home folders, and limits on CPU (2), memory (4 GB) and processes;
- it mounts only the run's own folder. No Docker socket, no home folder, no SSH keys or other credentials from the host;
- its environment holds only the run token and, for Claude, the Claude Code token;
- it sits on its own internal Docker network with no route out. The only way out is the run's **egress proxy**, which forwards to allowlisted hosts only, and refuses any name that resolves to a private address (except the Dragonfly server itself). Refusals are written to the run's log.

The allowlist is the Dragonfly server, `github.com`, `api.anthropic.com` and `registry.npmjs.org`, plus the runner's `--egress` hosts and the project's `egress` setting.

The **run token** belongs to the pool user but works only for this run: it sees only the run's project (with at most the developer role), can claim only the run's ticket, and can't merge, create tokens, change settings or start runs. It expires 10 minutes after the run's deadline and is revoked when the run ends. An assigner run's token is capped at the updater role and may start and stop runs. A [scheduled run's](#what-a-scheduled-run-can-do) token is capped at viewer and may post in the project's chat.

## Set up a runner

You need a machine with Docker, Node 22.13 or later, the Dragonfly repository (to build `dfly` and the sandbox image) and an administrator. The runner runs as an ordinary user who may use Docker (for example a member of the `docker` group); it starts the sandboxes, which never get Docker access themselves.

1. **Build `dfly` and the sandbox image** from the repository root:

    ```sh
    npm ci && npm run build:server             # dfly is dist/cli.js; put it on your PATH, e.g. a small wrapper script
    docker build -f runner/sandbox.Dockerfile -t dragonfly-sandbox .
    ```

2. **Create the users** on the Dragonfly server:

    ```sh
    dragonfly create-runner runner-1                 # the runner's user and its token (runner scope only)
    dragonfly create-user run-1 --agent              # pool users: runs act as these
    dragonfly create-user run-2 --agent
    dragonfly set-role run-1 YT developer
    dragonfly set-role run-2 YT developer
    dragonfly create-user yt-assigner --agent        # optional: the assigner
    dragonfly set-role yt-assigner YT updater
    ```

    Pool users need no tokens of their own: each run gets a run token.

3. **Get a Claude Code token** for the subscription runs will use: `claude setup-token` on any machine where you are signed in to Claude, then keep the token in your password manager.

4. **Write the runner's environment file** (readable only by you), for example `~/.config/dragonfly-runner/env`:

    ```sh
    DRAGONFLY_URL=https://dragonfly.example.com
    DRAGONFLY_TOKEN=dfly_...                 # from dragonfly create-runner
    CLAUDE_CODE_OAUTH_TOKEN=...              # from claude setup-token
    # DRAGONFLY_RUNNER_EGRESS=npm.pkg.github.com   # more hosts for every run, comma separated
    ```

5. **Run it as a systemd user service**, with the environment file from step 4:

    ```ini
    # ~/.config/systemd/user/dragonfly-runner.service
    [Unit]
    Description=Dragonfly agent runner
    After=network-online.target

    [Service]
    EnvironmentFile=%h/.config/dragonfly-runner/env
    ExecStart=%h/.local/bin/dfly runner --name runner-1 --image dragonfly-sandbox --max 2 \
      --work-dir %h/.local/share/dragonfly-runner/runs
    # SIGTERM goes to dfly runner only: it stops its live runs and reports them before it exits.
    KillMode=mixed
    TimeoutStopSec=150
    Restart=on-failure
    RestartSec=30

    [Install]
    WantedBy=default.target
    ```

    ```sh
    mkdir -p ~/.local/share/dragonfly-runner/runs
    systemctl --user daemon-reload
    systemctl --user enable --now dragonfly-runner
    journalctl --user -u dragonfly-runner -f
    ```

    To keep it running when you are signed out: `loginctl enable-linger $USER`.

    **Alternative: the runner in a container.** On a machine without Node, build the runner image too (`docker build -f runner/sandbox.Dockerfile --target runner -t dragonfly-runner .`) and run it with the Docker socket. Only the runner container gets the socket; sandboxes never do. Mount its work folder at the same path inside and outside, so the sandboxes it starts can mount run folders:

    ```sh
    docker run --rm --name dragonfly-runner --user "$(id -u):$(id -g)" --env-file ~/.config/dragonfly-runner/env \
      -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
      -v ~/.local/share/dragonfly-runner:$HOME/.local/share/dragonfly-runner \
      dragonfly-runner runner --name runner-1 --image dragonfly-sandbox --max 2 --work-dir $HOME/.local/share/dragonfly-runner/runs
    ```

6. **Turn runs on** for a project (Setup → Agent runs): add the pool, set the never-touch paths, and start with the `fake` adapter to check the loop end to end. The fake agent edits a file, records a test and opens a change, without a model. Then switch to `claude`.

The Factory's **Agent runner** part says *Live* once a runner has checked in within the last two minutes, and *Offline* with the reason otherwise.

When the Dragonfly server runs on the same machine and isn't reachable by its public name from containers, give the runner `--sandbox-url http://host.docker.internal:PORT --host-gateway`: sandboxes then reach the server through the host.

A stopped or restarted runner stops its live runs and reports them; one that crashed re-attaches to sandboxes still running when it starts again, and reports the ones that ended meanwhile. Run folders are removed after a week (`--keep-days`).

## For agents and scripts

| | |
|---|---|
| MCP | `start_run` (with `reason`), `stop_run`, `list_runs`, `get_run`, `eligible_issues` ([MCP tools](agents/mcp.md)) |
| CLI | `dfly runs`, `dfly run start/stop/show/log/eligible`, `dfly runs schedules`, `dfly runner`, `dfly runner pause/resume/status` ([CLI](reference/cli.md)) |
| REST | [Agent runs](reference/api.md#agent-runs) |
