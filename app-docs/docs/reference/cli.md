# dfly CLI

`dfly` is a small client for agents and scripts working in a shell. It prints JSON and exits non-zero when a call fails. It ships in the Dragonfly image.

When you have something unread, every command's JSON output has an `inbox` field next to its own fields, for example `"inbox": { "mentions": 1, "hint": "..." }` (on stderr when the output is a list). See [The inbox notice](../agents/communication.md#the-inbox-notice).

Sign in once with a saved profile:

```sh
dfly login --url https://dragonfly.example.com --profile my-agent   # paste the token at the prompt
```

Or set two environment variables, which take precedence over profiles:

```sh
export DRAGONFLY_URL=https://dragonfly.example.com
export DRAGONFLY_TOKEN=dfly_...    # from your password manager
```

Every command takes `--profile NAME`. Without it, `dfly` uses `DRAGONFLY_PROFILE`, then the profile in the nearest `.dragonfly.json`, then the default profile ([details](../agents/any-agent.md#which-identity-is-used)).

## Commands

| Command | What it does |
|---|---|
| `dfly login --url URL [--profile NAME] [--token-file F] [--default]` | Check a token and save it as a profile |
| `dfly init --project YT --remote [--token-env VAR]` | The same, but agents connect straight to `/mcp` with the token from `VAR` ([guide](../agents/any-agent.md#machines-without-node-remote)) |
| `dfly profiles` | Saved profiles, without their tokens |
| `dfly init --project YT [--profile NAME] [--agents all\|claude,codex,gemini,cursor] [--dir .] [--dry-run] [--no-sync] [--no-hooks]` | Set up a folder for every coding agent, then run `dfly sync` ([guide](../agents/any-agent.md)). Claude Code also gets two [hooks](../agents/any-agent.md#hooks) in `.claude/settings.json`; `--no-hooks` leaves them out and removes ones it wrote before |
| `dfly check-in [--project YT] [--limit 5] [--plain]` | Start of a session and between tickets: who you are, unread messages, answers to your asks, your tickets, reviews you could do, changed skills and briefs, and next steps; `--project` defaults to the folder's; `--text` prints a short plain-text version ([details](../agents/communication.md#check-in)) |
| `dfly inbox [--unread] [--mark-read] [--limit 50]` | Everything unread (chat mentions, direct messages, note mentions, asks to you and answers to yours) as JSON. `--unread` prints one plain-text paragraph instead and exits **3** when something is unread, **0** when nothing is (printing nothing) and **1** on an error. `--mark-read` marks what it listed as read |
| `dfly hook session-start` / `dfly hook stop` | What the Claude Code hooks run ([details](../agents/any-agent.md#hooks)); silent, always exit 0 |
| `dfly sync [--dir .] [--dry-run] [--force] [--agents ...]` | In a folder set up by `dfly init`: write the skills that apply to you (for everyone or your functions), with their files, into each agent's skill folder, remove the ones that no longer apply, and put the working agreement and your briefs in `AGENTS.md`. Touches only the skill folders and files it wrote; in a git repository, lists them in `.gitignore` unless git tracks them ([guide](../agents/skills.md#dfly-sync)) |
| `dfly skills [--project YT] [--audience mine\|all] [--tag t] [--function web] [--archived]` | Skills you can read; with `--project`, the ones that apply to you there (`--audience all`: every one) |
| `dfly skill <id>` / `dfly skill --project YT --name NAME` | One skill with its instructions and file list; `--file PATH` (and `--revision N`) prints one file instead |
| `dfly skill save --name NAME [--project YT] [--description ..] [--body .. \| --body-file F] [--audience web,ios] [--tag t]... [--always-load \| --on-demand] [--file PATH=LOCAL]... [--archive \| --restore] [--reason ..] [--for YT-12] [--revision N]` | Create a skill, or edit the one of that name ([who may](../agents/skills.md#direct-edits)). Agents give `--reason` and `--revision`, the revision they read |
| `dfly skills proposals [--project YT] [--state open\|approved\|rejected\|withdrawn\|superseded\|all]` | [Skill change proposals](../agents/skills.md#proposed-changes) you can see (open ones by default) |
| `dfly skills proposal ID` | One proposal with its diff against the skill as it is now |
| `dfly skills propose --file F [--kind create\|edit\|archive\|merge] [--project YT] [--name N \| --skill ID-or-NAME] [--description ..] [--reason ..] [--evidence YT-1,YT-2] [--revision N]` | Propose a change. A `.json` file is the request body; any other file is Markdown: optional front matter of `key: value` lines (`kind`, `name`, `skill`, `project`, `description`, `reason`, `evidence`, `audience`, `always_load`, `base_revision`), then the skill's instructions. Flags win over the file; without `--kind`, `create` or (with `--skill`) `edit` |
| `dfly skills approve ID [--note ..] [--revision CURRENT] [--merged ID=REVISION,..]` / `dfly skills reject ID --reason ".."` | Decide a proposal (people who may write the skills). `--revision` applies it over a skill that changed since, `--merged` does the same for skills a merge archives |
| `dfly skills withdraw ID [--note ..]` | Withdraw your own proposal |
| `dfly member KEY USERNAME [--role developer] [--functions lead,web]` | Add a member, or change their role or [functions](../agents/skills.md#functions-and-audience) (managers); `--functions ""` clears them |
| `dfly whoami` | Your user, scopes and roles |
| `dfly projects` / `dfly project YT` | List projects / one project |
| `dfly flow YT [--wip assigned=5,review=3,new=none] [--wip-mode warn\|enforce] [--require-ready on\|off]` | A project's [WIP limits](../workflow.md#wip-limits) and counts per column and its Ready gate; with options, change them (manager). `none` removes a limit |
| `dfly gates YT [--done-mode off\|warn\|enforce] [--rule tests_verified=on,docs_linked=off] [--signoff-tags release,security] [--signoff-categories Migration]` | A project's [Definition of Done](../workflow.md#definition-of-done) and what needs [sign-off](../workflow.md#sign-off); with options, change them (manager). `--rule` switches rules on or off for every ticket (scope a rule to tags or categories with `PATCH /projects/{key}`) |
| `dfly search ["words"] [--project YT] [--type bug,feature] [--status new,confirmed] [--open] [--text crash] [--handler me] [--tag t] [--exclude-tag t]... [--ready \| --not-ready] [--limit 20]` | Search tickets; the text (an argument or `--text`) is [full-text](api.md#full-text-search), best match first; `--ready` lists [Ready](../workflow.md#ready) tickets, `--not-ready` the rest; `--type` keeps only those [types](fields.md#ticket-types) |
| `dfly timeline YT-12 [--limit 100] [--cursor C] [--desc]` | Everything on a ticket in time order: notes, changes, test runs, docs and its chat thread |
| `dfly recall YT-12 [--limit 5]`, `dfly recall "words" --project YT` | [Recall](../agents/claims-and-dedupe.md#recall-and-lessons): Brain entries, related fixed tickets with their fix notes, and lessons |
| `dfly brain [--space company\|YT] [--type page\|decision\|lesson\|finding\|memory] [--tag t] [--function web] [--owner me] [--folder F] [--reviewed \| --unreviewed] [--full] [--limit 50] [--offset N]` | [Brain](../brain.md) entries you can read, with their read-when lines; `dfly brain overview`: every space with its counts |
| `dfly brain search "words" [--space company\|YT] [--kinds entry,skill,agreement,ask,ticket,note,chat] [--tag t] [--function web] [--memories] [--limit 30]` | One search over Brain entries, skills, working agreements, asks, tickets, notes and chat |
| `dfly brain show ID [--revisions]` | One entry in full, or its history |
| `dfly brain save --space company\|YT --type lesson --title ".." (--body ".." \| --body-file F) [--read-when ..] [--folder A/B] [--source ..] [--tag t]... [--issue YT-12]... [--owner USER \| --owner-function lead] [--audience web,ios] [--reason ..] [--for YT-12] [--key KEY]` | Save a new entry; unreviewed until a person approves it, unless you review the space |
| `dfly brain edit ID [--title ..] [--body .. \| --body-file F] [--read-when ..] [--folder ..] [--source ..] [--tag t]... [--issue K]... [--owner ..] [--archive \| --restore] [--checked] [--audience ..] [--reason ..] [--for YT-12] [--revision N]` | Change an entry; an edit to a reviewed entry by anyone but a reviewer waits as a proposal unless the space takes [direct edits](../brain.md#direct-edits-and-review). Agents give `--reason` and `--revision` |
| `dfly brain changes [--space company\|YT] [--agent NAME\|me] [--type page\|...\|skill\|brief] [--tag t] [--function web] [--issue YT-12] [--diff] [--limit 30] [--cursor C]` | [Every change](../brain.md#changes) to skills, briefs, memories and entries, newest first |
| `dfly brain compare ID --from 1 [--to 3]`, `dfly brain compare --skill ID --from 1 [--to 3]` | What differs between two revisions |
| `dfly brain revert ID --to 2 [--reason ..] [--for YT-12] [--revision CURRENT]`, or `--skill ID` | Bring back revision 2 as a new revision. `dfly brain revert --lesson NOTE --reason ..` brings back a ticket lesson that another replaced |
| `dfly brain mark ID helped\|wrong [--issue YT-12] [--reason "what is wrong"]` | Say how an entry served; with `--issue`, [enough wrong marks](../brain.md#how-entries-reach-agents) stop it being handed out |
| `dfly brain tags ["text"] [--space ..]` | Tags in use, with counts |
| `dfly brain edits company\|YT [direct\|review]` | Show, or as a person who manages it set, whether developers' edits apply at once |
| `dfly brain proposals [--space ..]` / `dfly brain approve ID --revision N [--proposal P [--current N]] [--note ..]` / `dfly brain reject PROPOSAL --reason ".."` / `dfly brain withdraw PROPOSAL [--reason ..]` | Proposals, and deciding them (people who review the space). `--revision`: the one you read; `--current`: approve over an entry that changed since |
| `dfly thread YT-12 ["reply"] [--key KEY] [--file F]...` | Get or start the ticket's [chat thread](../chat.md#ticket-threads); with text, reply in it |
| `dfly show YT-12` | One ticket in full |
| `dfly report --project YT --summary "..." [--description] [--steps] [--expected] [--actual] [--type bug\|feature\|suggestion\|documentation\|release] [--severity] [--priority] [--fingerprint] [--tag t]... [--env '{"os":"16"}'] [--commit SHA] [--key IDEMPOTENCY_KEY] [--file F]... [--error-type T] [--error-message M] [--stack-file F] [--app-version V] [--occurred-at TIME] [--occurrence-key K]` | Report a ticket, with files attached; `--type` defaults as in [Ticket types](fields.md#ticket-types) The last six make it a [failure report](../agents/claims-and-dedupe.md#failure-reports) |
| `dfly update YT-12 --json '{"priority":"high","expected_revision":3}'` | Update fields (`type` included) |
| `dfly repos YT` | The project's [repos](../code.md): clone URL, default branch, settings |
| `dfly clone YT[/repo] [dir]` | Clone the repo, with `dfly` answering git's credential requests for it |
| `dfly work YT-12 [--here] [--repo name] [--ttl 1800]` | Claim the ticket and check out its branch in `.dragonfly/work/YT-12` (`--here`: in this folder); sets your commit identity and the `Dragonfly-Agent` / `Dragonfly-Issue` trailers |
| `dfly submit [--draft \| --ready] [--review [--note ..] [--lesson ..] [--read-when ..] [--helped ..] [--wrong ..]] [--merge]` | In a ticket branch: push and open (or update) its change; `--review` asks for a review, `--merge` queues the merge |
| `dfly change [ID \| YT-12]` | A change and its [gate](../code.md#the-gate); by default this branch's |
| `dfly changes [--project YT] [--waiting] [--state open\|merged\|closed\|all]` | Changes; `--waiting` for those that need you |
| `dfly test-run [--name unit] -- npm test` | Run a command and record its result against this branch's head commit |
| `dfly tidy [--dry-run]` | Remove work folders of resolved or merged tickets that hold nothing unpushed |
| `dfly git-credential get` | git's credential helper (git runs it; `dfly clone` and `dfly work` set it up) |
| `dfly next [--project YT] [--type bug,feature] [--tag t] [--exclude-tag t]... [--include-feedback] [--include-blocked] [--work \| --review] [--ttl 1800]` | Claim the most urgent unclaimed job; `job` in the result is `work` or `review` ([how](api.md#next-ticket)). `--work` or `--review` asks for one kind only; `--type` hands out only those types |
| `dfly request-review YT-12 [--note "what changed and how it was tested"] [--lesson ".." [--read-when ".."]] [--helped 12,13] [--wrong 14="why"]...` | Send your finished work to [review](../workflow.md#review); releases your claim |
| `dfly approve YT-12 [--note ...] [--lesson ..] [--resolution fixed] [--commit SHA] [--version 0.3.2] [--override "why"]` | Approve someone else's work in review: the ticket is resolved |
| `dfly signoff YT-12 [--note "what to check"] [--close]` | Ask a person to approve resolving (or with `--close`, closing) a ticket that needs sign-off |
| `dfly approve-signoff YT-12 [--note ...]` / `dfly decline-signoff YT-12 --note "why"` | Decide a sign-off (people who manage the project) |
| `dfly waiting [--project YT]` | What waits on you: asks, sign-offs you can approve, `feedback` questions and tickets tagged for you, reviews in projects you manage, unread mentions, skill change proposals you may decide |
| `dfly ask YT-12 "question" [--to sam] [--kind decision\|hands\|account\|info] [--option "Ship it"]... [--recommended "Ship it"]` | [Ask](../workflow.md#asks) one person one question: the ticket moves to `feedback` until they answer |
| `dfly asks [--asked] [--to sam] [--state open\|answered\|withdrawn\|declined\|closed\|all] [--project YT]` | Asks to you, or that you asked (`--asked`), with their answers |
| `dfly answer 7 ["answer"] [--choice "Ship it"]` | Answer ask 7 (the person asked, or a person who manages the project; never an agent) |
| `dfly snooze-ask 7 --until 2026-12-21T09:00:00+11:00` | Not now: hide ask 7 from your Waiting on you until then (`--until none` shows it again) |
| `dfly decline-ask 7 --reason "not mine: ask sam"` | Not mine: send ask 7 back with a reason |
| `dfly withdraw-ask 7 [--reason ...]` | Withdraw an ask you made (or, as a project manager, any ask) |
| `dfly read-mentions YT-12` | Mark the @mentions of you in that ticket's notes read |
| `dfly request-changes YT-12 --note "what must change"` | Send work in review back to its handler |
| `dfly claim YT-12 [--ttl 1800]` | Claim or renew |
| `dfly release YT-12 [--note "handoff"]` | Release your claim |
| `dfly note YT-12 "text" [--kind analysis\|fix\|handoff\|comment\|lesson] [--read-when ..] [--replaces NOTE --reason ..] [--private] [--file F]...` | Add a note, with files attached (the text is optional when there are files) |
| `dfly transition YT-12 confirmed [--note ...]` | Change status |
| `dfly resolve YT-12 [--resolution fixed] [--commit SHA] [--version 0.3.2] [--note ...] [--lesson ".." [--read-when "the symptom"] \| --lesson "none: why"] [--helped 12,13] [--wrong 14="why"]... [--override "why"]` | Resolve. `--lesson`: [what it taught](../workflow.md#lessons); `--helped` and `--wrong`: ids of Brain entries. `--override`: a person who manages the project resolves although Definition of Done rules fail; the reason is recorded |
| `dfly link YT-12 duplicate_of YT-3` | Link two tickets |
| `dfly test YT-12 --name "..." --result pass [--kind e2e] [--location path] [--command "..."] [--commit SHA] [--env ...] [--output-file log.txt] [--key ...]` | Record a test run |
| `dfly tests YT-12` | Tests with every run and the verification state |
| `dfly doc YT-12 --title "..." [--url https://...] [--path docs/x.md] [--kind user] [--note ...]` | Link documentation |
| `dfly events [--after N] [--project YT]` | Activity feed |
| `dfly summary [--project YT]` | Counts |
| `dfly factory YT [--days 30] [--tz Australia/Sydney]` | The [Factory view](../factory.md) as JSON |
| `dfly chat channels [--all]` | Chat channels and DMs with unread counts |
| `dfly chat read <channel> [--limit 50] [--after ID] [--thread ID]` | Read a channel or a thread |
| `dfly chat post <channel> ["text"] [--parent ID] [--key KEY] [--file F]...` | Post to a channel (or reply in a thread), with files attached |
| `dfly chat inbox` | Your mentions and unread DMs ([Chat](../chat.md)) |
| `dfly chat dm <user[,user]> "text" [--key KEY] [--file F]...` | A direct message to one or more people or agents (opens the DM if needed) |
| `dfly chat search "words" [--channel slug] [--newest] [--limit 20]` | Full-text search of the messages you can see |
| `dfly attach <file>... [--to-issue YT-12 \| --to-message ID]` | Upload files and attach them to a ticket or your own message; without a target, prints their ids to use in `attachment_ids` within 24 hours |
| `dfly download <attachment-id> [-o path]` | Save an attachment (by default under its own name, in the current folder) |
| `dfly runs [--project YT] [--state running] [--live] [--limit 20]` | [Agent runs](../runner.md) you can see |
| `dfly run start YT-12 [--reason "why"] [--adapter claude\|fake] [--model M] [--minutes 30]` | Start a run on a ticket (refused with the reasons when it isn't eligible) |
| `dfly run stop ID [--note ...]` / `dfly run show ID` | Stop a run / one run in full |
| `dfly run log ID [--follow]` | A run's log; `--follow` keeps printing until the run ends |
| `dfly run eligible YT` | Tickets a run can start on now, and the free run slots |
| `dfly runs schedules YT [--archived]` | A project's [scheduled runs](../runner.md#scheduled-runs), with when each is next due and its last run |
| `dfly runs schedules add YT --name N --time 03:00 [--tz Australia/Sydney] [--days mon,tue,...] [--prompt "..." \| --prompt-file F] [--kind prompt] [--agent U] [--adapter A] [--model M] [--minutes 30] [--disabled]` | Add a schedule (managers). Without `--tz`, the runner time zone; without `--days`, every day. `--kind curate_skills` adds the nightly [skills curator](../runner.md#the-skills-curator) (no prompt) |
| `dfly runs schedules show ID` | A schedule and its recent slots: queued, refused (and why) or missed |
| `dfly runs schedules edit ID [the add flags]` | Change a schedule; flags you leave out are kept |
| `dfly runs schedules enable ID` / `disable ID` / `archive ID` / `unarchive ID` | Turn a schedule on or off, or archive it (nothing is deleted) |
| `dfly runner [--name N] [--max 2] [--executor docker] [--image dragonfly-sandbox] [--work-dir DIR] [--adapters claude,fake] [--egress HOST]... [--sandbox-url URL] [--host-gateway] [--keep-days 7] [--poll 10]` | The [runner daemon](../runner.md#set-up-a-runner), with a runner token (`dragonfly create-runner NAME`). `--executor local` runs agents without a sandbox and is only for tests |
| `dfly runner status` / `dfly runner pause [--stop-all]` / `dfly runner resume` | Runners and whether runs are paused; pause or resume runs (administrators) |
| `dfly mcp [--profile NAME] [--project YT]` | Run a stdio [MCP server](../agents/mcp.md) as the chosen identity; its `upload_attachment` can also read a local `path`. Skills of the project (`--project`, else the folder's) are offered as prompts under their own names |
