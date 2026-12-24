#!/usr/bin/env node
// dfly: a thin client for agents in a shell. Prints JSON. Sign-in: a saved profile (dfly login), or DRAGONFLY_URL + DRAGONFLY_TOKEN.
import { parseArgs } from 'node:util';
import { existsSync, openAsBlob, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, join, relative, resolve } from 'node:path';
import { AGENTS, applyInit, findFolderConfig, loadProfiles, parseAgents, planInit, planSync, resolveCredentials, saveProfile, type Agreement, type SyncSkill } from './agentinit.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer, httpCaller, type Caller, type CallResult } from './mcp.js';
import { HOOKS_FILE, cacheDir, checkInText, inboxCommand, planHooks, stopDecision, type HookReport } from './agenthooks.js';
import type { InboxNotice } from './comms.js';
import * as G from './gitcli.js';
import { runRunner } from './runner/daemon.js';
import { DockerExecutor, LocalExecutor } from './runner/executor.js';
import { startEgressProxy } from './runner/egress.js';
import { fakeAgent } from './runner/fake.js';
import { sandboxRun } from './runner/sandbox.js';
import { homedir } from 'node:os';
import { PROPOSALS_USAGE, proposalsCommand } from './cli-proposals.js';

const USAGE = `dfly: Dragonfly client
Sign-in, first match wins: DRAGONFLY_TOKEN (+ DRAGONFLY_URL); --profile NAME; DRAGONFLY_PROFILE; the nearest .dragonfly.json; the default profile.
  dfly login --url https://dragonfly.example.com [--profile NAME] [--token-file F] [--default]
              saves a sign-in (token read from --token-file, else stdin) after checking it; NAME defaults to the username
  dfly profiles                              saved sign-ins (tokens hidden)
  dfly init --project YT [--profile NAME] [--agents all|claude,codex,gemini,cursor] [--dir .] [--dry-run] [--no-sync]
              points every coding agent in a folder at Dragonfly: .dragonfly.json, AGENTS.md, and MCP config for each agent,
              then runs dfly sync (skip with --no-sync)
  dfly init --project YT --remote [--token-env DRAGONFLY_TOKEN]
              the same, but agents connect straight to the server's /mcp and read the token from that variable
              (for machines without Node; the folder still holds no token)
              Claude Code also gets two hooks in .claude/settings.json (SessionStart: dfly sync and a check-in; Stop: read
              unread messages before stopping); --no-hooks leaves them out (and removes ones it wrote before)
  dfly check-in [--project YT] [--limit 5] [--plain]
              start of a session and between tickets: who you are, unread messages, answers to your asks, your tickets,
              reviews you could do, changed skills and briefs, and next steps (--plain: a short plain-text version)
  dfly inbox [--unread] [--mark-read] [--limit 50]
              everything unread (chat mentions, direct messages, note mentions, asks and answers to yours) as JSON;
              --unread prints one plain-text paragraph and exits 3 when something is unread (0 when nothing is, 1 on
              an error); --mark-read marks what it showed as read
  dfly sync [--dir .] [--dry-run] [--force] [--agents ...]
              in a folder set up by dfly init: writes the skills that apply to you (for everyone or for your functions),
              with their files, into each agent's skill folder (.claude/skills, .agents/skills), and the working
              agreement and your briefs (always-load skills) into AGENTS.md; removes skills that no longer apply.
              Touches only skill folders and files it wrote (listed in .dragonfly-skills.json); in a git repository,
              lists them in .gitignore unless git already tracks them
  dfly skills [--project YT] [--audience mine|all] [--tag t] [--function web] [--archived]
              skills you can read (with --project: those that apply to you there; --audience all for every one)
  dfly skill <id> | dfly skill --project YT --name NAME [--file PATH [--revision N]]
              one skill with its body and file list (--file: that file's content)
  dfly skill save --name NAME [--project YT] [--description ..] [--body .. | --body-file F] [--audience web,ios] [--tag t]...
              [--always-load | --on-demand] [--file references/x.md=local.md]... [--archive | --restore]
              [--reason "why"] [--for YT-12] [--revision N]
              creates it, or edits the one of that name (agents give --reason and --revision, the revision you read)
${PROPOSALS_USAGE}
  dfly member KEY USERNAME [--role developer] [--functions lead,web]
              adds a member or changes their role or functions (manager); --functions "" clears them
  dfly whoami | projects | project KEY
  dfly flow KEY [--wip assigned=5,review=3,new=none] [--wip-mode warn|enforce] [--require-ready on|off]
              shows (and, as a manager, changes) a project's WIP limits per column and its Ready gate
  dfly search [--project YT] [--type bug,feature] [--status new,confirmed] [--open] [--text crash] [--handler me] [--tag t] [--exclude-tag t]... [--limit 20]
              --text is full-text: all words match, "quoted phrases" in order, word* a prefix; best match first
  dfly search "words to find" [--project YT] ...   the same, with the text as an argument
  dfly show YT-12
  dfly report --project YT --summary "..." [--type bug|feature|suggestion|documentation|release] [--description ..] [--steps ..] [--actual ..] [--severity major]
              [--priority high] [--fingerprint F] [--tag t]... [--env '{"os":"16"}'] [--commit SHA] [--key IDEMPOTENCY_KEY] [--file F]...
              a crash or error: [--error-type SIGSEGV] [--error-message ..] [--stack-file trace.txt] [--app-version "0.3.1 (42)"]
              [--occurred-at 2026-12-21T09:00:00Z] [--occurrence-key HASH]   (a key already seen is not counted again)
  dfly update YT-12 --json '{"priority":"high","expected_revision":3}' [--type feature]
  dfly next [--project YT] [--type bug,feature] [--tag lane-web] [--exclude-tag t]... [--include-feedback] [--include-blocked] [--work | --review] [--ttl 1800]
              job in the result is "work" or "review"; --work or --review asks for one kind only
  dfly search ... [--ready | --not-ready]    only Ready tickets (acceptance criteria, no open blockers, not feedback), or the rest
  dfly gates KEY [--done-mode off|warn|enforce] [--rule tests_verified=on,docs_linked=off,...] [--signoff-tags release,security] [--signoff-categories Billing]
              shows (and, as a manager, changes) the Definition of Done the server checks and the tags/categories needing sign-off
  dfly request-review YT-12 [--note "what changed and how it was tested"] [--lesson "what to know next time" --read-when "the symptom someone would report" | --lesson "none: why"]
              [--helped 12,13] [--wrong 14="why"]...   ids of Brain entries that helped you, or were wrong
  dfly approve YT-12 [--note ..] [--lesson ..] [--resolution fixed] [--commit SHA] [--version 0.3.2] [--override "why, if rules fail"]
  dfly request-changes YT-12 --note "what must change"
  dfly claim YT-12 [--ttl 1800] | dfly release YT-12 [--note "handoff"]
  dfly note YT-12 "text" [--kind analysis|fix|handoff|comment|lesson [--read-when ..] [--replaces NOTE --reason ..]] [--private] [--file F]...
  dfly transition YT-12 confirmed [--note ..]
  dfly resolve YT-12 [--resolution fixed] [--commit SHA] [--version 0.3.2] [--note ..] [--lesson ".." | --lesson "none: why"]
              [--helped 12,13] [--wrong 14="why"]... [--override "why"]
              --override: a person who manages the project resolves although Definition of Done rules fail (recorded)
  dfly signoff YT-12 [--note "what to check"] [--close]     ask a person to approve resolving (or closing) the ticket
  dfly approve-signoff YT-12 [--note ..] | dfly decline-signoff YT-12 --note "why"   (people who manage the project)
  dfly waiting [--project YT]   what waits on you: the most important first (top), then asks, sign-offs, feedback questions and tickets tagged for you, reviews, unread mentions
  dfly ask YT-12 "question" [--to sam] [--kind decision|hands|account|info] [--option "Ship it"]... [--recommended "Ship it"]
              ask one person one question: the ticket moves to feedback until they answer (one open ask per ticket)
  dfly asks [--asked] [--to sam] [--state open|answered|withdrawn|declined|closed|all] [--project YT]
              asks to you (default), or that you asked (--asked), with their answers
  dfly answer 7 ["answer"] [--choice "Ship it"]    answer ask 7 (the person asked; never an agent)
  dfly snooze-ask 7 --until 2026-12-21T09:00:00+11:00 | dfly decline-ask 7 --reason "not mine: ask sam" | dfly withdraw-ask 7 [--reason ..]
  dfly read-mentions YT-12      mark @mentions of you in that ticket's notes read
  dfly link YT-12 duplicate_of YT-3
  dfly test YT-12 --name "drops call after 30s keepalive" --result pass|fail|skipped [--kind unit|integration|e2e|manual]
              [--location path] [--command "npm test"] [--commit SHA] [--env ..] [--output-file log.txt] [--key ..]
  dfly tests YT-12            tests with every run and the verification state
  dfly timeline YT-12 [--limit 100] [--cursor C] [--desc]   notes, changes, test runs, docs and thread messages in order
  dfly recall YT-12 | dfly recall "words" --project YT [--limit 5]
              what the project already learned: related fixed tickets with their fix notes, and lessons
  dfly brain [--space company|YT] [--type page|decision|lesson|finding|memory] [--tag t] [--function web] [--owner me] [--folder F]
              [--reviewed|--unreviewed] [--full] [--limit 50] [--offset N]
              Brain entries you can read (titles and read_when lines); dfly brain overview: every space with its counts
  dfly brain search "words" [--space company|YT] [--kinds entry,skill,agreement,ask,ticket,note,chat] [--tag t] [--function web] [--memories] [--limit 30]
              one search over entries, skills, working agreements, asks, tickets, notes and chat
  dfly brain show ID [--revisions]
  dfly brain save --space company|YT --type lesson --title "..." (--body "..." | --body-file F) [--read-when ".."] [--folder A/B]
              [--source ..] [--tag t]... [--issue YT-12]... [--owner user | --owner-function lead] [--audience web,ios]
              [--reason ..] [--for YT-12] [--key IDEMPOTENCY_KEY]     (--type memory: your own, in one project)
  dfly brain edit ID [--title ..] [--body .. | --body-file F] [--read-when ..] [--folder ..] [--source ..] [--tag t]... [--issue K]...
              [--owner ..] [--audience ..] [--archive | --restore] [--checked] [--reason ..] [--for YT-12] [--revision N]
              agents give --reason and --revision (the revision you read); an edit to a reviewed entry by anyone but a
              reviewer waits as a proposal unless the space takes direct edits
  dfly brain changes [--space company|YT] [--agent NAME|me] [--type page|decision|lesson|finding|memory|skill|brief] [--tag t]
              [--function web] [--issue YT-12] [--diff] [--limit 30] [--cursor C]
              every change to skills, briefs, memories and entries, newest first (--diff: with what each changed)
  dfly brain compare ID --from 1 [--to 3] | dfly brain compare --skill ID --from 1 [--to 3]
  dfly brain revert ID --to 2 [--reason ..] [--revision CURRENT] | dfly brain revert --skill ID --to 2 ... | dfly brain revert --lesson NOTE --reason ..
              brings back revision 2 as a new revision
  dfly brain mark ID helped|wrong [--issue YT-12] [--reason "what is wrong"]
              with --issue, two agents saying wrong stop an entry being handed out until someone edits or checks it
  dfly brain tags ["text"] [--space ..]      tags in use, with counts
  dfly brain edits company|YT [direct|review]
              shows or (a person who manages it) sets whether developers' edits to skills and entries apply at once
  dfly brain proposals [--space ..] | dfly brain approve ID --revision N [--proposal P [--current N]] [--note ..] | dfly brain reject PROPOSAL --reason ".."
  dfly thread YT-12 ["reply text"] [--key IDEMPOTENCY_KEY] [--file F]...
              gets or starts the ticket's chat thread; with text, posts it as a reply there
  dfly doc YT-12 --title "..." [--url https://..] [--path docs/x.md] [--kind user|api|runbook|changelog|design|other] [--note ..]
  dfly events [--after N] [--project YT]
  dfly summary [--project YT]
  dfly factory YT [--days 30] [--tz Australia/Sydney]
              the Factory view as JSON: queue, agent loops and phases, review gate, ready to push / in PR / merged /
              shipped (GitHub), lessons and self-healing; each stage says live, offline or not_built
  dfly chat channels [--all]                 channels and DMs with unread and mention counts
  dfly chat read <channel> [--limit 50] [--after ID] [--thread ID]
  dfly chat post <channel> ["text"] [--parent ID] [--key IDEMPOTENCY_KEY] [--file F]...
  dfly chat inbox                            mentions of you and unread DMs
  dfly chat dm <user[,user]> "text" [--key IDEMPOTENCY_KEY] [--file F]...   a direct message (opens the DM if needed)
  dfly chat search "words" [--channel slug] [--newest] [--limit 20]
  dfly attach <file>... [--to-issue YT-12 | --to-message ID]
              uploads files (screenshots, logs); without a target they wait 24 h for an attachment_ids reference
  dfly download <attachment-id> [-o path]    saves an attachment (default: its file name, in this folder)
Code (projects with a linked repo; git runs on this machine, Dragonfly hands it short-lived credentials):
  dfly repos KEY                             the project's repos: clone URL, default branch, settings
  dfly clone KEY[/repo] [dir]                clones the repo, with dfly as git's credential helper for it
  dfly work YT-12 [--here] [--repo name] [--ttl 1800]
              claims the ticket, fetches its branch and checks it out in .dragonfly/work/YT-12 (--here: in this folder);
              sets your commit name and the Dragonfly-Agent / Dragonfly-Issue trailers
  dfly submit [--draft | --ready] [--review [--note ..] [--lesson ..] [--read-when ..] [--helped ..] [--wrong ..]] [--merge]
              in a ticket branch: pushes it and opens (or updates) its change; --review asks for a review, --merge queues the merge
  dfly change [ID | YT-12]                   a change and its gate (default: this branch's)
  dfly changes [--project YT] [--waiting] [--state open|merged|closed]
  dfly test-run [--name "unit"] -- npm test  runs the command and records the result against this branch's head commit
  dfly tidy [--dry-run]                      removes work folders of merged or resolved tickets that hold nothing unpushed
  dfly git-credential get                    (git calls this; you don't)

Agent runs (a runner works a ticket in a sandbox; see the runner guide):
  dfly runs [--project YT] [--state running] [--live] [--limit 20]
  dfly run start YT-12 [--reason "why"] [--adapter claude|fake] [--model M] [--minutes 30]
  dfly run stop ID [--note ..] | dfly run show ID | dfly run log ID [--follow]
  dfly run eligible YT                       tickets a run can start on now, and free run slots
  dfly runs schedules YT [--archived]        a project's scheduled runs, next due time and last run
  dfly runs schedules add YT --name N --time 03:00 [--tz Australia/Sydney] [--days mon,tue,...]
              [--prompt "…" | --prompt-file F] [--kind prompt] [--agent U] [--adapter A] [--model M] [--minutes 30] [--disabled]
  dfly runs schedules show ID | edit ID [the add flags] | enable ID | disable ID | archive ID | unarchive ID
  dfly runner [--name N] [--max 2] [--executor docker|local] [--image dragonfly-sandbox] [--work-dir DIR]
              [--adapters claude,fake] [--egress host]... [--sandbox-url URL] [--keep-days 7] [--poll 10]
                                             the runner daemon (a runner token: dragonfly create-runner NAME)
  dfly runner pause [--stop-all] | resume | status      (pause and resume: administrators)
  dfly mcp          run an MCP server on stdio that talks to DRAGONFLY_URL
  dfly hook session-start | stop             (Claude Code runs these; see dfly init)
Every command's JSON output has an "inbox" field when you have something unread.`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string' }, status: { type: 'string' }, open: { type: 'boolean' }, text: { type: 'string' }, plain: { type: 'boolean' },
    handler: { type: 'string' }, tag: { type: 'string', multiple: true }, limit: { type: 'string' }, offset: { type: 'string' },
    summary: { type: 'string' }, description: { type: 'string' }, steps: { type: 'string' }, expected: { type: 'string' },
    actual: { type: 'string' }, type: { type: 'string' }, severity: { type: 'string' }, priority: { type: 'string' }, fingerprint: { type: 'string' },
    'error-type': { type: 'string' }, 'error-message': { type: 'string' }, 'stack-file': { type: 'string' }, 'app-version': { type: 'string' },
    'occurred-at': { type: 'string' }, 'occurrence-key': { type: 'string' },
    env: { type: 'string' }, commit: { type: 'string' }, key: { type: 'string' }, json: { type: 'string' }, ttl: { type: 'string' },
    note: { type: 'string' }, kind: { type: 'string' }, private: { type: 'boolean' }, resolution: { type: 'string' },
    version: { type: 'string' }, after: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    name: { type: 'string' }, result: { type: 'string' }, location: { type: 'string' }, command: { type: 'string' },
    'exclude-tag': { type: 'string', multiple: true }, 'include-feedback': { type: 'boolean' }, 'include-blocked': { type: 'boolean' },
    'output-file': { type: 'string' }, title: { type: 'string' }, url: { type: 'string' }, path: { type: 'string' },
    all: { type: 'boolean' }, thread: { type: 'string' }, parent: { type: 'string' },
    profile: { type: 'string' }, 'token-file': { type: 'string' }, default: { type: 'boolean' }, agents: { type: 'string' },
    dir: { type: 'string' }, 'dry-run': { type: 'boolean' }, remote: { type: 'boolean' }, 'token-env': { type: 'string' },
    work: { type: 'boolean' }, review: { type: 'boolean' }, ready: { type: 'boolean' }, 'not-ready': { type: 'boolean' },
    wip: { type: 'string' }, 'done-mode': { type: 'string' }, rule: { type: 'string' }, 'signoff-tags': { type: 'string' }, 'signoff-categories': { type: 'string' },
    override: { type: 'string' }, close: { type: 'boolean' }, 'wip-mode': { type: 'string' }, 'require-ready': { type: 'string' }, 'no-sync': { type: 'boolean' }, force: { type: 'boolean' }, archived: { type: 'boolean' },
    days: { type: 'string' }, tz: { type: 'string' },
    here: { type: 'boolean' }, draft: { type: 'boolean' }, merge: { type: 'boolean' }, repo: { type: 'string' }, waiting: { type: 'boolean' }, state: { type: 'string' },
    'work-dir': { type: 'string' }, mode: { type: 'string' }, job: { type: 'string' }, allow: { type: 'string' }, 'private-ok': { type: 'string' },
    port: { type: 'string' }, max: { type: 'string' }, executor: { type: 'string' }, image: { type: 'string' }, adapters: { type: 'string' }, poll: { type: 'string' },
    'keep-days': { type: 'string' }, 'sandbox-url': { type: 'string' }, egress: { type: 'string', multiple: true }, reason: { type: 'string' }, adapter: { type: 'string' },
    model: { type: 'string' }, minutes: { type: 'string' }, follow: { type: 'boolean' }, prefix: { type: 'string' }, 'host-gateway': { type: 'boolean' }, live: { type: 'boolean' },
    time: { type: 'string' }, prompt: { type: 'string' }, 'prompt-file': { type: 'string' }, agent: { type: 'string' }, disabled: { type: 'boolean' },
    'stop-all': { type: 'boolean' }, heartbeat: { type: 'string' }, cpus: { type: 'string' }, memory: { type: 'string' }, 'max-runs': { type: 'string' },
    to: { type: 'string' }, option: { type: 'string', multiple: true }, recommended: { type: 'string' }, choice: { type: 'string' }, until: { type: 'string' }, asked: { type: 'boolean' },
    file: { type: 'string', multiple: true }, cursor: { type: 'string' }, desc: { type: 'boolean' }, channel: { type: 'string' }, newest: { type: 'boolean' }, 'to-issue': { type: 'string' }, 'to-message': { type: 'string' }, out: { type: 'string', short: 'o' },
    functions: { type: 'string' }, role: { type: 'string' }, audience: { type: 'string' }, revision: { type: 'string' },
    current: { type: 'string' }, merged: { type: 'string' }, lesson: { type: 'string' }, helped: { type: 'string' }, wrong: { type: 'string', multiple: true }, replaces: { type: 'string' }, full: { type: 'boolean' }, memories: { type: 'boolean' },
    from: { type: 'string' }, for: { type: 'string' }, function: { type: 'string' }, diff: { type: 'boolean' }, 'always-load': { type: 'boolean' }, 'on-demand': { type: 'boolean' },
    skill: { type: 'string' }, evidence: { type: 'string' },
    unread: { type: 'boolean' }, 'mark-read': { type: 'boolean' }, 'no-hooks': { type: 'boolean' },
    space: { type: 'string' }, 'read-when': { type: 'string' }, body: { type: 'string' }, 'body-file': { type: 'string' }, folder: { type: 'string' },
    issue: { type: 'string', multiple: true }, owner: { type: 'string' }, 'owner-function': { type: 'string' }, source: { type: 'string' },
    archive: { type: 'boolean' }, restore: { type: 'boolean' }, checked: { type: 'boolean' }, proposal: { type: 'string' }, kinds: { type: 'string' },
    reviewed: { type: 'boolean' }, unreviewed: { type: 'boolean' }, revisions: { type: 'boolean' },
  },
});
const [cmd, a1, a2, a3] = positionals;
const enc = encodeURIComponent;
const num = (v?: string) => (v === undefined ? undefined : Number(v));
const clean = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
const qs = (obj: Record<string, unknown>) => {
  const e = Object.entries(clean(obj));
  return e.length ? '?' + e.map(([k, v]) => `${k}=${enc(String(v))}`).join('&') : '';
};
function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing ${what}\n\n${USAGE}`);
  return v;
}

/** A token from --token-file, piped stdin, or typed at a prompt that doesn't echo. */
async function readToken(): Promise<string> {
  if (o['token-file']) return readFileSync(o['token-file'], 'utf8').trim();
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    return text.trim();
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  process.stderr.write('API token: ');
  (rl as any)._writeToOutput = () => {}; // hide what is typed
  const line: string = await new Promise((res) => rl.once('line', res));
  rl.close();
  process.stderr.write('\n');
  return line.trim();
}

async function login() {
  const folder = findFolderConfig(process.cwd())?.config;
  const url = need(o.url ?? folder?.url, '--url').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) throw new Error('--url must start with https:// (or http:// for a local server)');
  const token = await readToken();
  if (!token) throw new Error('no token given');
  const me = await httpCaller(url, token)('GET', '/api/v1/me');
  if (me.status !== 200) throw new Error(`the server refused that token (${me.status}): ${me.json?.error?.message ?? 'unknown error'}`);
  const username: string = me.json.username;
  const name = o.profile ?? username;
  const store = saveProfile(name, { url, token, username }, { makeDefault: o.default });
  console.log(JSON.stringify({ profile: name, username, url, default: store.default === name }, null, 2));
}

function profiles() {
  const store = loadProfiles();
  const list = Object.entries(store.profiles).map(([name, p]) => ({ name, url: p.url, username: p.username, default: store.default === name }));
  console.log(JSON.stringify(list, null, 2));
}

const csv = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

/** What the work taught, and the Brain entries that helped or were wrong: the same flags wherever work is finished. */
const lesson = () => (o.lesson === undefined ? undefined : o['read-when'] || o.replaces ? clean({ text: o.lesson, read_when: o['read-when'], replaces: num(o.replaces), reason: o.replaces ? o.reason : undefined }) : o.lesson);
const learned = () => ({ lesson: lesson(), helped: ids(o.helped, '--helped'), wrong: o.wrong?.map(wrongMark) });
/** --wrong 14="what is wrong" */
const wrongMark = (v: string) => {
  const m = /^(\d+)\s*(?:[=:]\s*([\s\S]*))?$/.exec(v.trim());
  if (!m) throw new Error('--wrong takes an entry id and what is wrong with it, e.g. --wrong 14="the port changed"');
  return { id: Number(m[1]), reason: m[2]?.trim() || undefined };
};
const ids = (v: string | undefined, flag: string) =>
  v === undefined ? undefined : csv(v).map((x) => (/^\d+$/.test(x) ? Number(x) : (() => { throw new Error(`${flag} takes entry ids, e.g. ${flag} 12,13`); })()));

/** dfly skill save: create a skill, or edit the one of that name in its scope (what save_skill does over MCP). */
async function saveSkill(call: Caller): Promise<CallResult> {
  const name = need(o.name, '--name');
  const found = await call('GET', `/api/v1/skills${qs({ project: o.project, scope: o.project ? 'project' : 'global', name, archived: true, audience: 'all' })}`);
  if (found.status >= 400) return found;
  const fields = clean({
    description: o.description, body: o['body-file'] ? readFileSync(o['body-file'], 'utf8') : o.body, audience: o.audience === undefined ? undefined : csv(o.audience), tags: o.tag,
    always_load: o['always-load'] ? true : o['on-demand'] ? false : undefined, reason: o.reason, for_issue: o.for,
    ...(o.file?.length ? { files: o.file.map((f) => { const at = f.indexOf('='); if (at < 1) throw new Error('--file takes PATH-IN-SKILL=LOCAL-FILE here'); return { path: f.slice(0, at), content: readFileSync(f.slice(at + 1), 'utf8') }; }) } : {}),
  });
  const cur = found.json.skills[0];
  if (cur) return call('PATCH', `/api/v1/skills/${cur.id}`, clean({ ...fields, archived: o.archive ? true : o.restore ? false : undefined, expected_revision: num(o.revision) }));
  return call('POST', '/api/v1/skills', { name, ...clean({ project: o.project }), ...fields });
}

/** dfly brain: the Brain (DF-55, DF-56). */
async function brainCommand(call: Caller): Promise<CallResult> {
  const sub = a1 ?? 'list';
  const text = () => (o['body-file'] ? readFileSync(o['body-file'], 'utf8') : o.body);
  const fields = () =>
    clean({
      title: o.title, body: text(), read_when: o['read-when'], folder: o.folder, source: o.source, tags: o.tag, issues: o.issue,
      owner_user: o.owner, owner_function: o['owner-function'], audience: o.audience === undefined ? undefined : csv(o.audience), reason: o.reason ?? o.note, for_issue: o.for,
    });
  // compare and revert take an entry id, or --skill ID for a skill
  const item = () => (o.skill ? `skills/${enc(o.skill)}` : `brain/entries/${enc(need(a2, 'entry id, or --skill ID'))}`);
  switch (sub) {
    case 'list':
      return call('GET', `/api/v1/brain/entries${qs({ space: o.space, type: o.type, tag: o.tag?.[0], function: o.function, owner: o.owner, folder: o.folder, reviewed: o.reviewed ? true : o.unreviewed ? false : undefined, archived: o.archived, full: o.full, limit: o.limit, offset: o.offset })}`);
    case 'overview':
      return call('GET', `/api/v1/brain${qs({ space: o.space })}`);
    case 'search':
      return call('GET', `/api/v1/brain/search${qs({ q: need(a2, 'words to search for'), space: o.space, kinds: o.kinds, tag: o.tag?.[0], function: o.function, include_memories: o.memories, limit: o.limit })}`);
    case 'changes':
      return call('GET', `/api/v1/brain/changes${qs({ space: o.space, agent: o.agent, type: o.type, tag: o.tag?.[0], audience: o.function, issue: o.issue?.[0], diff: o.diff, cursor: o.cursor, limit: o.limit })}`);
    case 'compare':
      return call('GET', `/api/v1/${item()}/compare${qs({ from: need(o.from, '--from (a revision)'), to: o.to })}`);
    case 'revert':
      if (o.lesson) return call('POST', `/api/v1/brain/lessons/${enc(o.lesson)}/restore`, clean({ reason: o.reason ?? o.note }));
      return call('POST', `/api/v1/${item()}/revert`, clean({ revision: Number(need(o.to, '--to (the revision to bring back)')), reason: o.reason ?? o.note, for_issue: o.for, expected_revision: num(o.revision) }));
    case 'mark':
      return call('POST', `/api/v1/brain/entries/${enc(need(a2, 'entry id'))}/mark`, clean({ mark: need(a3, 'helped or wrong'), issue: o.issue?.[0], reason: o.reason }));
    case 'tags':
      return call('GET', `/api/v1/brain/tags${qs({ space: o.space, q: a2, limit: o.limit })}`);
    case 'edits': {
      const where = need(a2, 'company or a project key');
      const set = a3 ? { knowledge_edits: a3 } : null;
      if (where.toLowerCase() === 'company') {
        if (set) return call('PATCH', '/api/v1/brain/settings', set);
        const r = await call('GET', '/api/v1/brain?space=company');
        return r.status >= 400 ? r : { status: 200, json: { space: 'company', knowledge_edits: r.json.spaces[0].knowledge_edits } };
      }
      const r = set ? await call('PATCH', `/api/v1/projects/${enc(where)}`, set) : await call('GET', `/api/v1/projects/${enc(where)}`);
      return r.status >= 400 ? r : { status: 200, json: { space: r.json.key, knowledge_edits: r.json.knowledge_edits } };
    }
    case 'show':
    case 'get':
      return call('GET', `/api/v1/brain/entries/${enc(need(a2, 'entry id'))}${o.revisions ? '/revisions' : ''}`);
    case 'save':
      return call('POST', '/api/v1/brain/entries', { space: need(o.space, '--space (company or a project key)'), type: need(o.type, '--type'), ...fields(), body: text() ?? '' }, o.key ? { 'idempotency-key': o.key } : undefined);
    case 'edit': {
      if (o.archive && o.restore) throw new Error('give --archive or --restore, not both');
      return call('PATCH', `/api/v1/brain/entries/${enc(need(a2, 'entry id'))}`,
        clean({ ...fields(), archived: o.archive ? true : o.restore ? false : undefined, checked: o.checked, expected_revision: num(o.revision) }));
    }
    case 'proposals':
      return call('GET', `/api/v1/brain/proposals${qs({ space: o.space, state: o.state, limit: o.limit })}`);
    case 'approve':
      return call('POST', `/api/v1/brain/entries/${enc(need(a2, 'entry id'))}/approve`, clean({ proposal: num(o.proposal), revision: Number(need(o.revision, '--revision (the revision you read)')), current_revision: num(o.current), note: o.note }));
    case 'reject':
      return call('POST', `/api/v1/brain/proposals/${enc(need(a2, 'proposal id'))}/reject`, { reason: need(o.reason, '--reason') });
    case 'withdraw':
      return call('POST', `/api/v1/brain/proposals/${enc(need(a2, 'proposal id'))}/withdraw`, clean({ reason: o.reason }));
    default:
      throw new Error(`unknown brain command "${sub}": use list, overview, search, show, save, edit, changes, compare, revert, mark, tags, edits, proposals, approve, reject or withdraw\n\n${USAGE}`);
  }
}

/** What dfly sync needs from the server: the working agreement and the skills that apply to you in the project. */
async function syncData(call: Caller, project: string, proj?: CallResult): Promise<{ agreement: Agreement; skills: SyncSkill[]; functions?: string[] }> {
  const [p, pulled] = await Promise.all([proj ?? call('GET', `/api/v1/projects/${enc(project)}`), call('GET', `/api/v1/skills/pull?project=${enc(project)}`)]);
  if (p.status !== 200) throw new Error(`project ${project}: ${p.json?.error?.message ?? p.status}`);
  // Servers before skill functions have no /skills/pull (GET /skills/pull reads as skill "pull": 404).
  const sk = pulled.status === 200 ? pulled : await call('GET', `/api/v1/skills?project=${enc(project)}&include_body=true`);
  if (sk.status !== 200) throw new Error(`skills for ${project}: ${sk.json?.error?.message ?? sk.status}${sk.status === 404 ? ' (is the server older than 0.10.0?)' : ''}`);
  return { agreement: p.json.working_agreement ?? {}, skills: sk.json.skills, functions: sk.json.your_functions };
}

const rel = (p: string) => relative(process.cwd(), p) || p;

/** The inbox notice from the latest API call (DF-41); every printed JSON object carries it as "inbox". */
let lastInbox: InboxNotice | undefined;
const tracked = (c: Caller): Caller => async (...a) => {
  const r = await c(...a);
  lastInbox = r.inbox;
  return r;
};
/** Print a command's JSON, with the inbox notice as a sibling "inbox" field (on stderr when the output isn't an object). */
function print(json: unknown) {
  const box = lastInbox;
  if (box && json && typeof json === 'object' && !Array.isArray(json) && !('inbox' in json)) json = { ...json, inbox: box };
  else if (box) console.error(JSON.stringify({ inbox: box }));
  console.log(JSON.stringify(json, null, 2));
}

async function sync() {
  const found = findFolderConfig(resolve(o.dir ?? '.'));
  if (!found?.config.project) throw new Error('no .dragonfly.json with a project here or above; run dfly init --project KEY first');
  const { dir, config } = found;
  const project = config.project!.toUpperCase();
  const agents = o.agents ? parseAgents(o.agents) : (config.agents ?? [...AGENTS]);
  const creds = resolveCredentials({ profile: o.profile, cwd: dir });
  const call = tracked(httpCaller(creds.url, creds.token));
  const { agreement, skills, functions } = await syncData(call, project);
  const plan = planSync({ dir, project, agents, skills, agreement, force: o.force });
  if (!o['dry-run']) applyInit(plan.changes);
  print({
    dry_run: !!o['dry-run'], project, dir: relative(process.cwd(), dir) || '.', agents, ...(functions ? { your_functions: functions } : {}),
    skills: skills.map((s) => s.name), briefs: skills.filter((s) => s.always_load).map((s) => s.name),
    files: plan.changes.map((c) => ({ path: rel(c.path), action: c.action, what: c.note })),
    ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
    ...(plan.gitignore ? { gitignore: gitignoreNote(plan.gitignore) } : {}),
  });
}

/** What dfly sync did about .gitignore, for the output. */
function gitignoreNote(g: NonNullable<ReturnType<typeof planSync>['gitignore']>) {
  return {
    ...g,
    ...(g.tracked.length ? { note: `git already tracks ${g.tracked.join(', ')}, so they were not added to .gitignore; to keep them out of git, run git rm -r --cached on them and sync again` } : {}),
  };
}

async function init() {
  const dir = resolve(o.dir ?? '.');
  const project = need(o.project, '--project').toUpperCase();
  const agents = parseAgents(o.agents);
  const remote = o.remote || o['token-env'] !== undefined;
  const tokenEnv = remote ? (o['token-env'] ?? 'DRAGONFLY_TOKEN') : undefined;
  const creds = resolveCredentials({ profile: o.profile, cwd: dir });
  if (!remote && !creds.profile)
    throw new Error('dfly init needs a saved sign-in (dfly login), so no token goes into the folder; or use --remote to have agents read the token from an environment variable.');
  const call = tracked(httpCaller(creds.url, creds.token));
  const [me, proj] = await Promise.all([call('GET', '/api/v1/me'), call('GET', `/api/v1/projects/${enc(project)}`)]);
  if (me.status !== 200) throw new Error(`sign-in "${creds.profile}" no longer works (${me.status}): ${me.json?.error?.message ?? ''}. Run dfly login again.`);
  if (proj.status !== 200) throw new Error(`project ${project}: ${proj.json?.error?.message ?? proj.status}`);
  const role: string | undefined = me.json.projects?.find((p: { key: string }) => p.key === project)?.role;
  const canWork = me.json.is_admin || ['developer', 'manager'].includes(role ?? '');
  const synced = o['no-sync'] ? null : await syncData(call, project, proj);
  const changes = planInit({ dir, url: creds.url, profile: creds.profile ?? '', project, agents, remoteTokenEnv: tokenEnv, agreement: synced?.agreement, briefs: synced?.skills.filter((s) => s.always_load) });
  const plan = synced ? planSync({ dir, project, agents, skills: synced.skills, agreement: synced.agreement, agentsMd: false, force: o.force }) : null;
  if (plan) changes.push(...plan.changes);
  // Claude Code hooks (DF-41): written, updated or (with --no-hooks) removed; only dfly's own entries are touched.
  let hooks: { claude?: HookReport[]; file?: string; others: string } = { others: 'Codex, Gemini CLI and Cursor: no hooks written (dfly init writes hooks for Claude Code only); AGENTS.md tells them to call check_in.' };
  if (agents.includes('claude')) {
    const h = planHooks(dir, !o['no-hooks']);
    if (h.change) changes.push(h.change);
    hooks = { claude: h.report, file: HOOKS_FILE, ...hooks };
  }
  if (!o['dry-run']) applyInit(changes);
  print({
    dry_run: !!o['dry-run'], project, mode: remote ? 'remote' : 'local', profile: remote ? undefined : creds.profile, token_env: tokenEnv, username: me.json.username, role: me.json.is_admin ? 'admin' : role ?? null, agents,
    ...(canWork ? {} : { warning: `${me.json.username} is ${role ?? 'not a member'} on ${project}, so next_issue and claim_issue will refuse; a manager can make them a developer.` }),
    files: changes.map((c) => ({ path: rel(c.path), action: c.action, what: c.note })),
    synced: synced ? { skills: synced.skills.map((s) => s.name), ...(plan!.skipped.length ? { skipped: plan!.skipped } : {}), ...(plan!.gitignore ? { gitignore: gitignoreNote(plan!.gitignore) } : {}) } : false,
    hooks,
    next: remote ? [
      `Agents connect to ${creds.url.replace(/\/+$/, '')}/mcp and send the token from $${tokenEnv}: set it in the shell you start them from (a password manager CLI or direnv works well). The identity is whoever that token belongs to.`,
      'Commit .dragonfly.json, AGENTS.md, CLAUDE.md and the agent config files if you like; they hold no token. Keep .claude/settings.local.json out of git.',
      'Codex loads .codex/config.toml only once you trust the project.',
      'Run dfly sync here whenever the project\'s skills or working agreement change in Dragonfly.',
    ] : [
      'Agents start the MCP server with `dfly mcp --profile ' + creds.profile + '`, so dfly must be on their PATH.',
      'Commit .dragonfly.json, AGENTS.md, CLAUDE.md and the agent config files if you like; they hold no token. Keep .claude/settings.local.json out of git.',
      'Codex loads .codex/config.toml only once you trust the project.',
      'Run dfly sync here whenever the project\'s skills or working agreement change in Dragonfly.',
    ],
  });
}

/** Upload local files (streamed from disk) and return their attachment ids; stops at the first refusal. */
async function uploadFiles(call: Caller, files: readonly string[]): Promise<{ ids: string[]; failed?: CallResult }> {
  const ids: string[] = [];
  for (const f of files) {
    if (!existsSync(f) || !statSync(f).isFile()) throw new Error(`no such file: ${f}`);
    const res = await call('POST', `/api/v1/attachments?filename=${enc(basename(f))}`, await openAsBlob(f));
    if (res.status >= 400) return { ids, failed: res };
    ids.push(res.json.id);
  }
  return { ids };
}

async function main() {
  if (!cmd || o.help) return console.log(USAGE);
  if (cmd === 'login') return login();
  if (cmd === 'profiles') return profiles();
  if (cmd === 'init') return init();
  if (cmd === 'sync') return sync();
  if (cmd === 'hook') return hook(a1);
  // Agent runs: the pieces that run inside a sandbox, and the egress proxy beside it.
  const self = [process.execPath, process.argv[1]!];
  const list = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (cmd === 'sandbox-run') {
    process.exitCode = await sandboxRun({ work: o.dir ?? '/work', dfly: self });
    return;
  }
  if (cmd === 'fake-agent') {
    process.exitCode = await fakeAgent({ mode: o.mode, job: need(o.job, '--job'), dfly: self });
    return;
  }
  if (cmd === 'egress-proxy') {
    startEgressProxy({ port: Number(o.port ?? 3128), allow: list(o.allow), privateOk: list(o['private-ok']) });
    await new Promise(() => {});
  }
  const { url, token } = resolveCredentials({ profile: o.profile });
  const call = tracked(httpCaller(url, token));

  if (cmd === 'git-credential') {
    process.exitCode = await G.credentialHelper(call, a1);
    return;
  }

  if (cmd === 'runner' && !['pause', 'resume', 'status'].includes(a1 ?? '')) {
    if (a1) throw new Error(`unknown runner subcommand "${a1}" (pause, resume, status, or none to run the daemon)`);
    const kind = o.executor ?? 'docker';
    if (kind !== 'docker' && kind !== 'local') throw new Error('--executor is docker or local');
    if (kind === 'local') console.error('[dfly runner] WARNING: --executor local runs agents with no sandbox at all. Use it only for tests.');
    const name = o.name ?? (await call('GET', '/api/v1/me')).json?.username ?? 'runner';
    const executor = kind === 'local'
      ? new LocalExecutor(self)
      : new DockerExecutor({
          image: o.image ?? process.env.DRAGONFLY_SANDBOX_IMAGE ?? 'dragonfly-sandbox', prefix: o.prefix ?? 'dfly-run', runner: name,
          cpus: o.cpus ?? '2', memory: o.memory ?? '4g', pids: 512, hostGateway: !!o['host-gateway'],
        });
    await runRunner({
      url, token, name, executor,
      sandboxUrl: o['sandbox-url'] ?? process.env.DRAGONFLY_SANDBOX_URL,
      max: Number(o.max ?? 2),
      adapters: list(o.adapters ?? 'claude'),
      workDir: resolve(o['work-dir'] ?? join(homedir(), '.local', 'share', 'dragonfly-runner', 'runs')),
      pollMs: Number(o.poll ?? 10) * 1000,
      keepDays: Number(o['keep-days'] ?? 7),
      egress: [...(o.egress ?? []).flatMap((e) => list(e)), ...list(process.env.DRAGONFLY_RUNNER_EGRESS)],
      claudeToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      maxRuns: o['max-runs'] ? Number(o['max-runs']) : undefined,
      heartbeatMs: o.heartbeat ? Number(o.heartbeat) * 1000 : undefined,
    });
    return;
  }

  if (cmd === 'inbox') {
    const r = await inboxCommand(call, { unread: o.unread, markRead: o['mark-read'], limit: num(o.limit) });
    if (r.error && o.unread) console.error(r.error);
    else if (r.stdout) console.log(r.stdout);
    process.exitCode = r.code;
    return;
  }
  if (cmd === 'check-in') {
    const project = o.project ?? findFolderConfig(process.cwd())?.config.project;
    const r = await call('GET', `/api/v1/check-in${qs({ project, limit: o.limit })}`);
    if (o.plain && r.status < 400) console.log(checkInText(r.json));
    else print(r.json);
    if (r.status >= 400) process.exitCode = 1;
    return;
  }

  if (cmd === 'mcp') {
    const project = o.project ?? findFolderConfig(process.cwd())?.config.project;
    await buildMcpServer(call, { localFiles: true, project }).connect(new StdioServerTransport());
    return;
  }

  /** Upload --file arguments first; their ids go in attachment_ids. */
  const withFiles = async (send: (ids: string[] | undefined) => Promise<CallResult>): Promise<CallResult> => {
    if (!o.file?.length) return send(undefined);
    const up = await uploadFiles(call, o.file);
    if (up.failed) return up.failed;
    return send(up.ids);
  };

  const ttl = num(o.ttl);
  const gitOpts = { profile: o.profile, here: o.here, ready: o.ready, draft: o.draft, review: o.review, merge: o.merge, note: o.note, learned: o.review ? learned() : undefined, name: o.name, repo: o.repo, dryRun: o['dry-run'], ttl };
  const req: Record<string, () => Promise<CallResult>> = {
    whoami: () => call('GET', '/api/v1/me'),
    projects: () => call('GET', '/api/v1/projects'),
    project: () => call('GET', `/api/v1/projects/${enc(need(a1, 'project key'))}`),
    search: () =>
      call('GET', `/api/v1/issues${qs({ project: o.project, type: o.type, status: o.status, open: o.open, text: o.text ?? a1, handler: o.handler, tag: o.tag?.[0], exclude_tags: o['exclude-tag']?.join(','), ready: o.ready ? true : o['not-ready'] ? false : undefined, limit: o.limit, offset: o.offset })}`),
    show: () => call('GET', `/api/v1/issues/${enc(need(a1, 'ticket key'))}`),
    report: () =>
      withFiles((ids) =>
        call(
          'POST',
          '/api/v1/issues',
          clean({
            project: need(o.project, '--project'), summary: need(o.summary, '--summary'), description: o.description, steps: o.steps,
            expected: o.expected, actual: o.actual, type: o.type, severity: o.severity, priority: o.priority, fingerprint: o.fingerprint, tags: o.tag,
            environment: o.env ? JSON.parse(o.env) : undefined, commit_sha: o.commit, attachment_ids: ids,
            error: o['error-type']
              ? clean({ type: o['error-type'], message: o['error-message'], stack: o['stack-file'] ? readFileSync(o['stack-file'], 'utf8').slice(0, 50000) : undefined })
              : undefined,
            app_version: o['app-version'], occurred_at: o['occurred-at'], occurrence_key: o['occurrence-key'],
          }),
          o.key ? { 'idempotency-key': o.key } : undefined,
        ),
      ),
    update: () => {
      const key = need(a1, 'ticket key');
      const body = o.json ? JSON.parse(o.json) : o.type ? {} : JSON.parse(need(o.json, '--json or --type'));
      if (o.type) body.type = o.type;
      return call('PATCH', `/api/v1/issues/${enc(key)}`, body);
    },
    next: () => {
      if (o.work && o.review) throw new Error('give --work or --review, not both');
      return call('POST', '/api/v1/issues/next', clean({
        project: o.project, type: o.type?.split(',').map((t) => t.trim()).filter(Boolean), tag: o.tag?.[0], exclude_tags: o['exclude-tag'], include_feedback: o['include-feedback'], include_blocked: o['include-blocked'],
        job: o.work ? 'work' : o.review ? 'review' : undefined, ttl_seconds: ttl,
      }));
    },
    flow: async () => {
      const key = need(a1, 'project key');
      const body: Record<string, unknown> = {};
      if (o.wip) {
        const limits: Record<string, number | null> = {};
        for (const part of o.wip.split(',').filter(Boolean)) {
          const [st, v] = part.split('=');
          if (!st || v === undefined) throw new Error(`--wip takes status=limit pairs, e.g. assigned=5,review=3 (none removes a limit); got "${part}"`);
          limits[st.trim()] = /^(none|off|null|)$/i.test(v.trim()) ? null : Number(v);
        }
        body.wip_limits = limits;
      }
      if (o['wip-mode']) body.wip_mode = o['wip-mode'];
      if (o['require-ready']) {
        const v = o['require-ready'].toLowerCase();
        if (!['on', 'off', 'true', 'false'].includes(v)) throw new Error('--require-ready takes on or off');
        body.require_ready = v === 'on' || v === 'true';
      }
      const res = Object.keys(body).length ? await call('PATCH', `/api/v1/projects/${enc(key)}`, body) : await call('GET', `/api/v1/projects/${enc(key)}`);
      return res.status >= 400 ? res : { status: res.status, json: { project: res.json.key, ...res.json.flow } };
    },
    gates: async () => {
      const key = need(a1, 'project key');
      const body: Record<string, any> = {};
      if (o['done-mode']) body.done = { mode: o['done-mode'] };
      if (o.rule) {
        const rules: Record<string, boolean> = {};
        for (const part of o.rule.split(',').filter(Boolean)) {
          const [r, v] = part.split('=');
          if (!r || !v || !/^(on|off|true|false)$/i.test(v.trim())) throw new Error(`--rule takes name=on|off pairs, e.g. tests_verified=on,docs_linked=off; got "${part}"`);
          rules[r.trim()] = /^(on|true)$/i.test(v.trim());
        }
        body.done = { ...body.done, rules };
      }
      const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
      if (o['signoff-tags'] !== undefined || o['signoff-categories'] !== undefined)
        body.signoff = clean({ tags: o['signoff-tags'] !== undefined ? list(o['signoff-tags']) : undefined, categories: o['signoff-categories'] !== undefined ? list(o['signoff-categories']) : undefined });
      const res = Object.keys(body).length ? await call('PATCH', `/api/v1/projects/${enc(key)}`, body) : await call('GET', `/api/v1/projects/${enc(key)}`);
      return res.status >= 400 ? res : { status: res.status, json: { project: res.json.key, done: res.json.done, signoff: res.json.signoff } };
    },
    signoff: () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/signoff`, clean({ note: o.note, action: o.close ? 'close' : undefined })),
    'approve-signoff': () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/signoff/decide`, clean({ verdict: 'approve', note: o.note })),
    'decline-signoff': () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/signoff/decide`, { verdict: 'decline', note: need(o.note, '--note (why it is declined)') }),
    waiting: () => call('GET', `/api/v1/waiting${qs({ project: o.project, limit: o.limit })}`),
    ask: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/asks`,
        clean({ question: need(a2, 'the question, in quotes'), to: o.to, kind: o.kind, options: o.option?.length ? o.option : undefined, recommended: o.recommended })),
    asks: () =>
      call('GET', `/api/v1/asks${qs({ asked_by: o.asked ? 'me' : undefined, to: o.to, state: o.state, project: o.project, limit: o.limit })}`),
    answer: () => call('POST', `/api/v1/asks/${enc(need(a1, 'ask id'))}/answer`, clean({ answer: a2, choice: o.choice })),
    'snooze-ask': () => call('POST', `/api/v1/asks/${enc(need(a1, 'ask id'))}/snooze`, { until: o.until === 'none' ? null : need(o.until, '--until (an ISO date-time, or none)') }),
    'decline-ask': () => call('POST', `/api/v1/asks/${enc(need(a1, 'ask id'))}/decline`, { reason: need(o.reason, '--reason (why it is not yours)') }),
    'withdraw-ask': () => call('POST', `/api/v1/asks/${enc(need(a1, 'ask id'))}/withdraw`, clean({ reason: o.reason })),
    'read-mentions': () => call('POST', '/api/v1/mentions/read', { issue: need(a1, 'ticket key') }),
    'request-review': () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/review`, clean({ note: o.note, ...learned() })),
    approve: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/review/submit`,
        clean({ verdict: 'approve', note: o.note, ...learned(), resolution: o.resolution, commit_sha: o.commit, fixed_version: o.version, override_reason: o.override })),
    'request-changes': () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/review/submit`, { verdict: 'request_changes', note: need(o.note, '--note (what must change)') }),
    claim: () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/claim`, clean({ ttl_seconds: ttl })),
    release: () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/release`, clean({ note: o.note })),
    note: () =>
      withFiles((ids) =>
        call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/notes`,
          clean({ body: ids?.length ? (a2 ?? '') : need(a2, 'note text'), kind: o.kind, read_when: o['read-when'], replaces: num(o.replaces), reason: o.replaces ? o.reason : undefined, visibility: o.private ? 'private' : undefined, attachment_ids: ids }),
          o.key ? { 'idempotency-key': o.key } : undefined),
      ),
    attach: async () => {
      const files = positionals.slice(1);
      if (!files.length) need(undefined, 'file to attach');
      if (o['to-issue'] && o['to-message']) throw new Error('give --to-issue or --to-message, not both');
      const up = await uploadFiles(call, files);
      if (up.failed) return up.failed;
      if (o['to-issue']) return call('POST', `/api/v1/issues/${enc(o['to-issue'])}/attachments`, { attachment_ids: up.ids }, o.key ? { 'idempotency-key': o.key } : undefined);
      if (o['to-message']) return call('PATCH', `/api/v1/chat/messages/${enc(o['to-message'])}`, { attachment_ids: up.ids });
      return { status: 201, json: { pending: up.ids, hint: 'Attach within 24 hours: attachment_ids on a message, note or report, or dfly attach --to-issue.' } };
    },
    download: async () => {
      const id = need(a1, 'attachment id');
      const meta = await call('GET', `/api/v1/attachments/${enc(id)}`);
      if (meta.status >= 400) return meta;
      const res = await call('GET', `/api/v1/attachments/${enc(id)}/content`, undefined, undefined, { binary: true });
      if (res.status >= 400 || !res.bytes) return res;
      let out = o.out ?? meta.json.filename;
      if (existsSync(out) && statSync(out).isDirectory()) out = join(out, meta.json.filename);
      writeFileSync(out, res.bytes, { flag: o.out ? 'w' : 'wx' });
      return { status: 200, json: { saved: out, bytes: res.bytes.length, mime: meta.json.mime } };
    },
    transition: () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/transition`, clean({ status: need(a2, 'status'), resolution: o.resolution, note: o.note, commit_sha: o.commit, ...learned() })),
    resolve: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/transition`,
        clean({ status: 'resolved', resolution: o.resolution ?? 'fixed', commit_sha: o.commit, fixed_version: o.version, note: o.note, override_reason: o.override, ...learned() })),
    link: () => call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/links`, { type: need(a2, 'link type'), target: need(a3, 'target ticket') }),
    test: () =>
      call(
        'POST',
        `/api/v1/issues/${enc(need(a1, 'ticket key'))}/tests`,
        clean({
          name: need(o.name, '--name'), result: need(o.result, '--result'), kind: o.kind, location: o.location, command: o.command,
          commit_sha: o.commit, environment: o.env ? (/^\s*\{/.test(o.env) ? JSON.parse(o.env) : o.env) : undefined,
          output: o['output-file'] ? readFileSync(o['output-file'], 'utf8') : undefined,
        }),
        o.key ? { 'idempotency-key': o.key } : undefined,
      ),
    tests: () => call('GET', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/tests`),
    recall: () =>
      /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(a1 ?? '')
        ? call('GET', `/api/v1/issues/${enc(a1!)}/recall${qs({ limit: o.limit })}`)
        : call('GET', `/api/v1/recall${qs({ project: need(o.project, '--project'), text: need(a1, 'a ticket key or some words'), limit: o.limit })}`),
    brain: () => brainCommand(call),
    timeline: () => call('GET', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/timeline${qs({ limit: o.limit, cursor: o.cursor, order: o.desc ? 'desc' : undefined })}`),
    thread: async () => {
      const t = await call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/thread${qs({ limit: o.limit })}`);
      if (t.status >= 400 || (a2 === undefined && !o.file?.length)) return t;
      const th = t.json.thread;
      const msg = await withFiles((ids) =>
        call('POST', `/api/v1/chat/channels/${enc(th.channel.slug)}/messages`, clean({ body: a2 ?? '', parent_id: th.root.id, attachment_ids: ids }),
          o.key ? { 'idempotency-key': o.key } : undefined),
      );
      return msg.status >= 400 ? msg : { status: msg.status, json: { issue: t.json.issue, channel: th.channel.slug, root_id: th.root.id, message: msg.json } };
    },
    doc: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'ticket key'))}/docs`,
        clean({ title: need(o.title, '--title'), url: o.url, path: o.path, kind: o.kind, note: o.note }), o.key ? { 'idempotency-key': o.key } : undefined),
    skills: () =>
      a1 ? proposalsCommand(call, a1, a2, o, need) : call('GET', `/api/v1/skills${qs({ project: o.project, archived: o.archived, audience: o.audience, tag: o.tag?.[0], function: o.function })}`),
    skill: async () => {
      if (a1 === 'save') return saveSkill(call);
      const get = (id: string | number) => call('GET', `/api/v1/skills/${enc(String(id))}${qs({ project: o.project, file: o.file?.[0], revision: o.revision })}`);
      if (a1) return get(a1);
      const res = await call('GET', `/api/v1/skills${qs({ project: o.project, name: need(o.name, 'skill id, or --name'), audience: 'all' })}`);
      if (res.status >= 400) return res;
      const hit = res.json.skills[0];
      return hit ? get(hit.id) : { status: 404, json: { error: { code: 'NOT_FOUND', message: `Skill '${o.name}' not found`, hint: 'List skills with dfly skills.' } } };
    },
    member: () => {
      const fns = o.functions === undefined ? undefined : o.functions.split(',').map((f) => f.trim()).filter(Boolean);
      return call('PUT', `/api/v1/projects/${enc(need(a1, 'project key'))}/members`, clean({ username: need(a2, 'username'), role: o.role, functions: fns }));
    },
    repos: () => call('GET', `/api/v1/projects/${enc(need(a1 ?? o.project, 'project key'))}/repos`),
    clone: () => G.clone(call, need(a1, 'project key (KEY or KEY/repo)'), a2, gitOpts),
    work: () => G.work(call, need(a1, 'ticket key'), gitOpts, url),
    submit: () => G.submit(call, gitOpts),
    change: () => G.change(call, a1),
    changes: () => call('GET', `/api/v1/changes${qs({ project: o.project, waiting_on: o.waiting ? 'me' : undefined, state: o.state, limit: o.limit })}`),
    'test-run': () => G.testRun(call, positionals.slice(1), gitOpts),
    tidy: () => G.tidy(call, gitOpts),
    runs: async () => {
      if (a1 !== 'schedules') {
        if (a1) throw new Error(`unknown runs subcommand "${a1}" (schedules, or none to list runs)\n\n${USAGE}`);
        return call('GET', `/api/v1/runs${qs({ project: o.project, state: o.state, live: o.live, limit: o.limit })}`);
      }
      // dfly runs schedules …: scheduled runs (DF-44).
      const fields = () =>
        clean({
          name: o.name, kind: o.kind, time: o.time, time_zone: o.tz, agent: o.agent, adapter: o.adapter, model: o.model, max_minutes: num(o.minutes),
          days: o.days !== undefined ? o.days.split(',').map((d) => d.trim().toLowerCase().slice(0, 3)).filter(Boolean) : undefined,
          prompt: o['prompt-file'] ? readFileSync(o['prompt-file'], 'utf8') : o.prompt,
        });
      const sid = () => enc(need(a3, 'schedule id'));
      switch (a2) {
        case 'add':
          return call('POST', `/api/v1/projects/${enc(need(a3 ?? o.project, 'project key'))}/schedules`, { ...fields(), ...(o.disabled ? { enabled: false } : {}) });
        case 'show':
          return call('GET', `/api/v1/schedules/${sid()}`);
        case 'edit':
          return call('PATCH', `/api/v1/schedules/${sid()}`, fields());
        case 'enable':
        case 'disable':
          return call('PATCH', `/api/v1/schedules/${sid()}`, { enabled: a2 === 'enable' });
        case 'archive':
        case 'unarchive':
          return call('PATCH', `/api/v1/schedules/${sid()}`, { archived: a2 === 'archive' });
        default:
          return call('GET', `/api/v1/projects/${enc(need(a2 ?? o.project, 'project key'))}/schedules${qs({ archived: o.archived })}`);
      }
    },
    run: async () => {
      const id = () => need(a2, 'run id');
      switch (a1) {
        case 'start':
          return call('POST', `/api/v1/issues/${enc(need(a2, 'ticket key'))}/runs`, clean({ reason: o.reason, adapter: o.adapter, model: o.model, minutes: num(o.minutes) }));
        case 'stop':
          return call('POST', `/api/v1/runs/${enc(id())}/cancel`, clean({ note: o.note }));
        case 'show':
          return call('GET', `/api/v1/runs/${enc(id())}`);
        case 'eligible':
          return call('GET', `/api/v1/runs/eligible${qs({ project: need(a2 ?? o.project, 'project key') })}`);
        case 'log': {
          let offset = 0;
          for (;;) {
            const r = await call('GET', `/api/v1/runs/${enc(id())}/log?offset=${offset}`);
            if (r.status >= 400) return r;
            for (const l of r.json.lines) process.stdout.write(`${l.at ?? ''} ${l.stream.padEnd(6)} ${l.text}\n`);
            offset = r.json.next_offset;
            if (!o.follow || r.json.done) return { status: 200, json: { run: r.json.run, state: r.json.state, bytes: r.json.size, truncated: r.json.truncated } };
            if (!r.json.lines.length) await new Promise((res) => setTimeout(res, 2000));
          }
        }
        default:
          throw new Error(`unknown run subcommand "${a1 ?? ''}" (start, stop, show, log, eligible)\n\n${USAGE}`);
      }
    },
    runner: () =>
      a1 === 'status'
        ? call('GET', '/api/v1/runner/settings')
        : call('PATCH', '/api/v1/runner/settings', clean({ paused: a1 === 'pause', stop_all: a1 === 'pause' && o['stop-all'] ? true : undefined })),
    events: () => call('GET', `/api/v1/events${qs({ after: o.after, project: o.project, limit: o.limit })}`),
    summary: () => call('GET', `/api/v1/summary${qs({ project: o.project })}`),
    factory: () => call('GET', `/api/v1/factory${qs({ project: need(a1 ?? o.project, 'project key'), days: o.days, tz: o.tz })}`),
    chat: () => {
      const sub: Record<string, () => Promise<CallResult>> = {
        channels: () => call('GET', `/api/v1/chat/channels${qs({ all: o.all })}`),
        read: () =>
          o.thread
            ? call('GET', `/api/v1/chat/messages/${enc(o.thread)}/thread`)
            : call('GET', `/api/v1/chat/channels/${enc(need(a2, 'channel'))}/messages${qs({ limit: o.limit, after: o.after })}`),
        post: () =>
          withFiles((ids) =>
            call('POST', `/api/v1/chat/channels/${enc(need(a2, 'channel'))}/messages`,
              clean({ body: ids?.length ? (a3 ?? '') : need(a3, 'message text'), parent_id: num(o.parent), attachment_ids: ids }),
              o.key ? { 'idempotency-key': o.key } : undefined),
          ),
        inbox: () => call('GET', `/api/v1/chat/inbox${qs({ limit: o.limit })}`),
        dm: async () => {
          const usernames = need(a2, 'username(s), comma-separated').split(',').map((u) => u.trim()).filter(Boolean);
          const dm = await call('POST', '/api/v1/chat/dms', { usernames });
          if (dm.status >= 400) return dm;
          const msg = await withFiles((ids) =>
            call('POST', `/api/v1/chat/channels/${enc(dm.json.slug)}/messages`, clean({ body: ids?.length ? (a3 ?? '') : need(a3, 'message text'), attachment_ids: ids }),
              o.key ? { 'idempotency-key': o.key } : undefined),
          );
          return msg.status >= 400 ? msg : { status: msg.status, json: { channel: dm.json.slug, message: msg.json } };
        },
        search: () => call('GET', `/api/v1/chat/search${qs({ q: need(a2, 'search text'), channel: o.channel, sort: o.newest ? 'newest' : undefined, limit: o.limit })}`),
      };
      const go = sub[need(a1, 'chat subcommand (channels, read, post, dm, inbox, search)')];
      if (!go) throw new Error(`unknown chat subcommand "${a1}"\n\n${USAGE}`);
      return go();
    },
  };
  const run = req[cmd];
  if (!run) throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
  const res = await run();
  print(res.json);
  if (res.status >= 400) process.exit(1);
}

/** Read a hook's JSON input from stdin (empty or not JSON: {}), giving up after a moment. */
async function hookInput(): Promise<Record<string, any>> {
  if (process.stdin.isTTY) return {};
  const text = await new Promise<string>((res) => {
    let t = '';
    const done = () => res(t);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (t += c));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    setTimeout(done, 1000).unref();
  });
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * dfly hook session-start | stop: what the Claude Code hooks written by dfly init run. Fast (a hard deadline), and
 * silent with exit 0 whenever anything is off: no sign-in, the server unreachable, not a Dragonfly folder.
 */
async function hook(kind?: string) {
  const deadline = setTimeout(() => process.exit(0), kind === 'stop' ? 8000 : 18000);
  try {
    const input = await hookInput();
    const dir = process.env.CLAUDE_PROJECT_DIR || (typeof input.cwd === 'string' ? input.cwd : '') || process.cwd();
    if (kind === 'stop' && input.stop_hook_active) return;
    const creds = resolveCredentials({ profile: o.profile, cwd: dir });
    const call = httpCaller(creds.url, creds.token, { timeoutMs: 5000 });
    if (kind === 'stop') {
      const d = await stopDecision(input, call, { stateFile: join(cacheDir(), 'hook-state.json') });
      if (d) console.log(JSON.stringify(d));
      return;
    }
    if (kind !== 'session-start') return;
    const found = findFolderConfig(dir);
    const project = found?.config.project?.toUpperCase();
    const extra: string[] = [];
    if (found && project) {
      // dfly sync, quietly: refresh the skills and AGENTS.md before the session reads them.
      try {
        const agents = found.config.agents ?? [...AGENTS];
        const { agreement, skills } = await syncData(call, project);
        const plan = planSync({ dir: found.dir, project, agents, skills, agreement });
        applyInit(plan.changes);
        const n = plan.changes.filter((c) => c.action !== 'unchanged').length;
        if (n) extra.push(`dfly sync refreshed ${n} file(s) (skills, AGENTS.md); reread AGENTS.md if it changed.`);
      } catch {
        // sync is best effort here
      }
    }
    const r = await call('GET', `/api/v1/check-in${project ? `?project=${encodeURIComponent(project)}` : ''}`);
    if (r.status < 400) console.log(checkInText(r.json, extra));
  } catch {
    // silent: a hook must never get in the way
  } finally {
    clearTimeout(deadline);
    process.exitCode = 0;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
