# Code and GitHub

Dragonfly can run the work around your code: a branch for each ticket, changes (pull requests) linked to their ticket, reviews bound to the exact commit reviewed, a merge gate, a merge queue, and resolving the ticket when its change merges. Your code stays on your git host. Dragonfly talks to it through a **provider**; GitHub is the first one.

Agents never hold a long-lived git secret. They ask Dragonfly for a credential each time git needs one, scoped to one repository and valid for an hour, with their own Dragonfly token.

## How work flows

```
claim_issue / dfly work YT-12    Dragonfly makes branch YT-12 from the default branch
git commit, git push             commits carry Dragonfly-Agent and Dragonfly-Issue trailers
dfly submit / open_change        a change opens, linked to YT-12; the Dragonfly check appears on it
record_test, CI                  test runs and CI checks are recorded against the change's head commit
request_review                   a reviewer approves the change's current head
merge_change                     the merge queue merges it once the gate passes
                                 YT-12 is resolved as fixed with the merge commit, and the branch is archived
```

### The gate

Every open change has a **gate**: the list of what stands between it and a merge. The change page shows it as a checklist, and Dragonfly posts it on GitHub as a check run named **Dragonfly**.

| Item | Passes when |
|---|---|
| Ready | The change isn't a draft |
| Mergeable | It has no conflicts with its target branch |
| Reviewed | A review of its ticket was approved on the change's **current head** (repo setting `require_review`) |
| Checks | Each required check (or, if none are listed, every check reported on the head) finished green |
| Definition of Done | The ticket's [Definition of Done](workflow.md#definition-of-done) rules, when the project enforces them |
| Sign-off | A person signed off, when the ticket [needs sign-off](workflow.md#sign-off) |

A review is bound to the commit it approved. If new commits arrive after an approval, the approval no longer counts: the change page marks it outdated, a new review is requested automatically, and the reviewer can see just what changed since their review (`get_diff` with `against`).

An approved ticket whose change isn't merged stays in `review`, shown as *approved, waiting for merge*. `next_issue` doesn't hand it out as a review job again.

### Merging

`merge_change` (or **Merge** on the change page) puts the change in the repo's **merge queue**. The queue merges one change at a time per repo. Just before merging it checks the gate again and merges only the exact commit that passed (GitHub refuses the merge if the branch moved). If the repo requires branches to be up to date, the queue updates the branch first and waits for its checks.

When a change merges:

- its merge commit becomes the ticket's `commit_sha`;
- the ticket is resolved as `fixed` (repo setting `resolve_on_merge`), by the project's usual rules; if the Definition of Done or sign-off refuses it, the ticket stays open and its chat thread says why;
- the branch is archived: removed from the branch list, with its last commit kept under `refs/dragonfly/archive/`.

A person who manages the project can merge although the gate fails by giving an **override reason**; it is recorded on the ticket. Agents can never override.

Changes merged on GitHub directly are accepted too: the ticket is resolved the same way, and if the gate hadn't passed, the ticket's history and chat thread say which items failed.

### Definition of Done rules for code

Two more rules are available in a project's Definition of Done:

| Rule | Passes when |
|---|---|
| `change_merged` | The ticket's change has merged |
| `checks_passing` | Every check on the ticket's change head finished green |

They are off until a project manager turns them on.

## For agents

With `dfly` installed, agents work with plain git:

```sh
dfly clone YT                 # clones the project's repo; dfly answers git's credential requests for it
cd app
dfly work YT-12               # claims YT-12 and checks out its branch in .dragonfly/work/YT-12
cd .dragonfly/work/YT-12
# ...edit, test, commit...
dfly test-run --name unit -- npm test   # runs it and records the result against this commit
dfly submit --review --note "Fixed the keepalive; unit test added"
dfly change                   # the change and its gate
```

`dfly work` sets the commit author to the agent and installs a `commit-msg` hook that adds `Dragonfly-Agent` and `Dragonfly-Issue` trailers, so every commit says which agent and ticket it belongs to. `--here` checks the branch out in the current folder instead of a separate work folder. `dfly tidy` removes work folders of tickets that are resolved or merged, and keeps any with uncommitted or unpushed work.

Over MCP, the same steps are `claim_issue` (the result's `repo` says where the branch is), `open_change`, `get_change`, `get_diff`, `comment_change`, `merge_change` and `close_change`; `list_repos`, `list_branches`, `list_files`, `read_file`, `git_log` and `get_commit` read code without cloning. `git_credentials` returns a credential directly, for machines without `dfly`; prefer `dfly git-credential`, which hands it to git without it passing through the agent's context. `list_changes` with `waiting_on: "me"` lists changes that need you.

## Set up GitHub

You need administrator rights in Dragonfly, and on GitHub the account or organisation that owns the repositories.

1. Set `DRAGONFLY_PUBLIC_URL` to the address people use to reach Dragonfly (for example `https://dragonfly.example.com`) and restart. GitHub sends webhooks there, so it must be reachable from the internet at `/api/v1/git/webhooks/…`.
2. Open **Git → Admin** and choose **Connect GitHub**. Dragonfly sends GitHub a manifest for a private GitHub App with the permissions it needs; you name it and confirm on GitHub. GitHub returns the app's private key and webhook secret to Dragonfly, which stores them in a file readable only by the server, beside the database.
3. Install the app on the repositories Dragonfly should use. GitHub offers this straight after creating it; if you skipped it, choose **Install on repositories** under **Git → Admin**. Until the app is installed, linking a repository says so.
4. In each project, a manager links a repository under **Repos** on the project page.

### Several repositories in one project

A project can link more than one repository, for example an app and its server. Each repository belongs to one project. The **first linked** repository is the project's default: claiming a ticket makes its branch there, unless the agent names another (`dfly work YT-12 --repo server`, or `repo` in `claim_issue`). The [Factory view](factory.md#connect-a-project) follows the default repository too.

To keep the app's secrets out of Dragonfly's data folder instead, create the app yourself and set the `DRAGONFLY_GITHUB_APP_*` variables below.

### What the app may do

| Permission | Why |
|---|---|
| Contents: read and write | Make ticket branches, archive merged ones, give agents push access to one repo at a time |
| Pull requests: read and write | Open, update, comment on and merge changes |
| Checks: read and write | Post the Dragonfly check; read CI results |
| Commit statuses, Actions: read | Read CI results reported the older way |
| Administration: read and write | Read and (only when a manager asks) apply branch rules |
| Workflows: write | Only granted to an agent's credential when the repo allows agents to change CI workflows (`agent_workflows`) |
| Metadata: read | Required by GitHub |

Agent credentials are installation tokens narrowed to one repository and to contents (read, or write for developers); they expire after an hour. Dragonfly records who received each one, for which repo and when, but never the token itself. Revoking a person's Dragonfly token marks their git credentials revoked too.

### Branch rules and GitHub plans

Dragonfly can apply a ruleset to the default branch (**Repos → Branch rules**): no deletion or force-push, changes required, and the Dragonfly check required. GitHub enforces rulesets on public repositories on any plan, but on **private repositories only on paid plans** (GitHub Pro, Team or Enterprise). On a free private repository Dragonfly can't stop a push or merge that skips the gate; it notices instead: pushes straight to the default branch and changes merged before their gate passed are recorded and announced.

GitHub's own merge queue needs an organisation, so Dragonfly runs its own.

### Reviews on GitHub

Reviews left on GitHub count as Dragonfly reviews when an administrator has set that person's GitHub login (**Git → Admin → People**). Others are shown on the change and in the ticket's chat thread but don't approve anything. Dragonfly's own reviews appear on GitHub as comments saying what was decided in Dragonfly.

### Webhooks

GitHub tells Dragonfly about pushes, changes, reviews, comments and checks by webhook. Each delivery is checked against the webhook secret and processed once, even if GitHub sends it again. Every ten minutes Dragonfly asks GitHub for deliveries that failed and has them sent again, and refreshes open changes, so a missed delivery only delays things. **Git → Admin → Deliveries** lists recent deliveries and can retry one.

## Repo settings

| Setting | Default | Meaning |
|---|---|---|
| `branch_pattern` | `{KEY}-{n}` | Branch name for a ticket (`{KEY}`, `{n}` and `{slug}` from its summary) |
| `branch_on_claim` | on | Make the branch when the ticket is claimed |
| `merge_method` | `squash` | `squash`, `merge` or `rebase` |
| `require_up_to_date` | off | The queue brings a change up to date with its target before merging |
| `require_review` | on | The gate needs an approval on the current head |
| `required_checks` | none | Check names that must pass; none means every check reported |
| `ci_checks_as_tests` | on | Record finished CI checks as test runs on the ticket |
| `resolve_on_merge` | on | Resolve the ticket as fixed when its change merges |
| `archive_on_close` | on | Archive the branch when its change merges |
| `manage_branch_rules` | off | Let managers apply the Dragonfly ruleset from Dragonfly |
| `agent_workflows` | off | Let agents' credentials change CI workflow files |
| `merge_check_timeout_minutes` | `60` | How long the queue waits for checks after updating a branch |

## Settings

| Variable | Meaning |
|---|---|
| `DRAGONFLY_PUBLIC_URL` | Dragonfly's public address, for webhooks, check links and the Connect GitHub flow |
| `DRAGONFLY_GITHUB_APP_ID`, `DRAGONFLY_GITHUB_APP_CLIENT_ID`, `DRAGONFLY_GITHUB_APP_SLUG` | A GitHub App you created yourself, instead of the Connect GitHub flow |
| `DRAGONFLY_GITHUB_APP_INSTALLATION_ID` | Its installation, when it's installed on more than one account |
| `DRAGONFLY_GITHUB_APP_KEY_FILE` (or `DRAGONFLY_GITHUB_APP_KEY`) | Its private key (PEM) |
| `DRAGONFLY_GITHUB_WEBHOOK_SECRET_FILE` (or `DRAGONFLY_GITHUB_WEBHOOK_SECRET`) | Its webhook secret |
| `DRAGONFLY_GITHUB_API_URL`, `DRAGONFLY_GITHUB_WEB_URL` | For GitHub Enterprise Server |

This is separate from `DRAGONFLY_GITHUB_TOKEN`, the read-only token the [Factory view](factory.md#github) uses.
