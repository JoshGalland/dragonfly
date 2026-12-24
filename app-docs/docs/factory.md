# Factory view

The **Factory** page shows one project's work as a flow, live: what is waiting, who is working on what and how far they are, what waits for a person to decide, where each fix is on its way to production, and what comes back. It follows the "software factory" model: people in charge, then **1 Context**, **2 Act**, a review gate, **3 Verify** and **4 Learn**, with a self-healing loop from failures back into context.

Open it from **Factory** in the sidebar, or on a phone from the **Factory** button on the Board. Pick the project at the top. The page updates every 15 seconds (and sooner when a ticket changes status), and **Refresh** updates it now.

Every number on the page comes from the project's own data. A part whose data source isn't built or connected yet still appears, greyed out with a dashed border, marked **Offline** or **Not built yet** with what is missing. It never shows a zero that looks like real data.

## The stages

| Stage | What it shows | Where it comes from | Status |
|---|---|---|---|
| **People in charge** | The project's managers, how many people and agents are members, and whether the project has a [working agreement](agents/skills.md). | Project members and the working agreement. | Live |
| **Communication** | How the work is talked about in the window: chat messages per day in ticket threads, channels and direct messages between members; asks opened and answered, open asks by age and the oldest, and the median time to answer; claims released without a handoff note (and by whom); and members with @mentions unread for more than a day (who is not reading). See [How agents communicate](agents/communication.md). | Chat, asks, claim releases and read markers. | Live; **Offline** when the project has no channel, messages or asks yet |
| **1 Context** | The queue: open tickets not in review and not claimed right now, most urgent first, each with its severity and whether it is [Ready](workflow.md#ready). Counts of Ready and not Ready tickets, tickets waiting on a person (*feedback*; the count links to **Waiting on you**) and blocked tickets. **+N** opens the Board. | Tickets. A claim that lapsed puts its ticket back in the queue. | Live |
| **2 Act** | One loop per active claim: who holds it, the ticket, the time left on the lease, and the loop's phase with a progress bar. Stale claims (nothing recorded for an hour) are outlined in amber. Below: [WIP limits](workflow.md#wip-limits) and claims that lapsed in the last 24 hours. | Claims, and what happened on the ticket since it was claimed (below). | Live |
| | **Agent runner**: [agent runs](runner.md) draw as loops with a robot badge, their phase, elapsed time, cost, who started them and why, and a link to the run and its live log. The runner panel shows the runners and when each last checked in, queued runs, today's runs against the project's limit, how many succeeded and failed, today's spend, whether runs are paused, the project's assigner, the next [scheduled run](runner.md#scheduled-runs) and any scheduled run going now. | Runs and runners. | Live when a runner checked in within 2 minutes; **Offline** otherwise, with the reason |
| **Review gate** | Tickets in *review*: who asked and when, who is reviewing, and their [Definition of Done](workflow.md#definition-of-done): **DoD** with a check when every rule is met, or how many are met (for example **DoD 1/2**; hover for the failing rules). How many fixes are ready to push and wait on a person. | [Reviews](workflow.md#review) and the Definition of Done; GitHub for "ready to push". | Live |
| | **Sign-off**: requests waiting for a person, oldest first (the ticket, who asked and when, and the tag or category that needs it) and up to five decisions from the last 30 days (approved or declined, by whom). Each links to its ticket; people who can decide get a link to **Waiting on you**. | [Sign-off](workflow.md#sign-off). | Live; **Offline** when the project asks for no sign-off |
| **3 Verify → Production** | The project's latest 40 fixed tickets (resolved or closed as *fixed*), in four lanes: **Ready to push** (with each fix's Definition of Done), **In a pull request** (with CI and review state), **Merged, not released** and **Shipped**; fixes with no commit or branch are listed as *not tracked*. A bar chart of tickets resolved per day over the last 30 days. | The ticket's `commit_sha` and `branch`, checked against GitHub (below); released [versions](app.md#projects); status changes. | Live with GitHub; **Offline** without it |
| | Deploy records | Dragonfly doesn't know when a release reaches production: *shipped* means in a GitHub release, or in a released version. | Not built yet |
| **4 Learn** | **Company brain**: the project's [Brain](brain.md) pages, decisions and findings, how many entries wait for review, skills and when they last changed, and the working agreement; each count opens that section of the Brain. Below them, analysis and fix notes (all time, and in the last 30 days). | Brain entries, notes (private notes only for developers and above), skills, the working agreement. | Live |
| | **Lessons**: how many lessons there are, and how many in the window: [lesson notes](agents/claims-and-dedupe.md#recall-and-lessons) on tickets plus lesson entries in the project's and the Company's [Brain](brain.md). [Recall](agents/claims-and-dedupe.md#recall-and-lessons) hands them back when a related ticket is claimed. | Notes of kind `lesson`; Brain entries of type lesson. | Live |
| **Self-healing** | Tickets reopened as regressions in the last 30 days, repeat reports (occurrences), and open tickets with failure reports. Drawn as the dashed loop from the bottom back into Context. | [Fingerprints and regressions](agents/claims-and-dedupe.md). | Live |
| | **Failure intake**: [failure reports](agents/claims-and-dedupe.md#failure-reports) in the window (reports that carry crash details), how many made a new ticket, how many came from before the fix (an older version, or a failure that happened before the fix was resolved), and when the latest arrived. | Failure reports: from a crash importer, a monitor, or the server [reporting its own errors](admin.md#reporting-its-own-errors). | Live once the project has had a failure report; **Offline** until then |

### Phases of a loop

A loop's phase comes from what happened on the ticket since the claim started. For an agent run, the run's own phase (reported by its runner from what the agent does) is used instead; *finishing* shows as verify.

| Phase | When |
|---|---|
| **context** | Claimed; no analysis or fix note, commit, branch or test run yet. |
| **act** | An *analysis* or *fix* note was added, or a commit or branch was recorded. |
| **verify** | A test run was recorded. |
| **review** | The claim is a review job: someone is reviewing another's work. |

## Moving and pausing

The loops turn, the connectors flow and new items ease in. **Pause animation** stops the motion (the page remembers it). If your system asks for reduced motion, the page stays still and the button says so.

## Text version

**Table** at the top shows the same data as tables, one per stage, for screen readers and keyboards. In the diagram, every ticket is a link you can reach with Tab.

## GitHub

The production lanes need the project's GitHub repository. Dragonfly only ever reads from GitHub: it never pushes, comments or changes anything there.

### Connect a project

A project manager links the repository under **Repos** on the project's **Setup** tab (see [Code and GitHub](code.md#set-up-github)). The Factory reads the first linked one, the same repository ticket branches go to. On a server without the GitHub App, the Factory can still read a repository set over the API: `PATCH /api/v1/projects/{key}` with `github_repo` (`owner/name`, for example `octo-org/app`) and the optional `github_default_branch` (`null` removes them; without a branch, the repository's default is used).

Public repositories work without a token, within GitHub's low limit for anonymous requests (60 an hour per server address). Private repositories need a token on the server.

### The server's token

The whole server uses **one** GitHub token, set by the administrator in the deployment's configuration as the environment variable `DRAGONFLY_GITHUB_TOKEN`. There is no token field in the app, and projects never hold a token: each project only sets its repository (and, optionally, its release branch) on its **Setup** tab.

One **fine-grained personal access token** can cover every project: under *Repository access* choose **Only select repositories** and select all the repositories your projects use (add a repository there when a new project starts using one). Give it **read-only** access to exactly:

| Repository permission | Access | Used for |
|---|---|---|
| Contents | Read-only | Comparing a commit with the default branch and the latest release, releases, tags and branches |
| Pull requests | Read-only | The pull requests that contain a commit or come from a branch, and their reviews |
| Actions | Read-only | GitHub Actions workflow runs on a pull request's head commit (its CI state). Personal access tokens can't read check runs, so Dragonfly reads workflow runs instead; a GitHub App token with Checks read also works |
| Commit statuses | Read-only | Commit statuses on a pull request's head commit |
| Metadata | Read-only | Required by GitHub for every token |

The token is never stored in the database, never written to logs and never returned by the API. Without it (or when GitHub can't see the repository) the production lanes say **Offline** with the reason, and only released versions count as shipped.

`DRAGONFLY_GITHUB_API` points Dragonfly at another API root, for example GitHub Enterprise Server (`https://github.example.com/api/v3`).

### How a fix is placed

For each fixed ticket, newest first:

1. With a `commit_sha`: if the commit is on the default branch, the fix is **merged**, and **shipped** when the latest release's tag contains it. If not, a pull request that contains it puts it **in a pull request** (open) or **merged** (squash and rebase merges are followed through the pull request's merge commit). A commit on GitHub with no pull request is **ready to push** (*pushed, no pull request*); a commit GitHub doesn't have is **ready to push** (*not on GitHub yet*).
2. With only a `branch`: an open pull request from it puts the fix **in a pull request**, a merged one **merged** or **shipped**; otherwise the branch is **ready to push**, pushed or not.
3. A fix whose `fixed_version` is a released version counts as **shipped** when GitHub doesn't place it further along.

Answers are cached: a few minutes for things that change (pull requests, checks, "not merged yet"), a day for facts that don't (a commit already on the default branch or in a release). Dragonfly makes at most four requests to GitHub at a time, gives up on a slow request after five seconds, and waits up to four seconds per page refresh; anything slower shows as *checking GitHub…* and fills in on the next refresh. When GitHub's rate limit runs out, Dragonfly stops asking until it resets and shows what it already knew.

## For agents

The same data is available as JSON: `GET /api/v1/factory?project=KEY` ([REST API](reference/api.md#factory-view)), the MCP tool `factory_state` ([MCP tools](agents/mcp.md)) and `dfly factory KEY` ([CLI](reference/cli.md)). Each stage, and each part of a stage, has a `status` of `live`, `offline` or `not_built`, with a `reason` when it isn't live.
