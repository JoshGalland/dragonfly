// dfly's version-control commands: a git credential helper backed by Dragonfly, and the work loop around git
// (clone, work, submit, change, tidy, test-run). Runs the system git; never imports server code.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Caller, CallResult } from './mcp.js';

const enc = encodeURIComponent;
const KEY_RE = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,7})\b/;
const HOOK_MARK = '# dragonfly commit-msg hook';

function git(args: string[], cwd?: string, quiet = false): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'pipe'] }).trim();
}
function gitOk(args: string[], cwd?: string): boolean {
  return spawnSync('git', args, { cwd, stdio: 'ignore' }).status === 0;
}

function fail(message: string, hint?: string): CallResult {
  return { status: 400, json: { error: { code: 'CLI', message, ...(hint ? { hint } : {}) } } };
}

/** The command git should run to ask dfly for credentials. */
function helperCommand(profile: string | undefined): string {
  const onPath = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['dfly'], { stdio: 'ignore' }).status === 0;
  const base = onPath ? 'dfly' : `"${process.execPath}" "${process.argv[1]}"`;
  return `!${base}${profile ? ` --profile ${profile}` : ''} git-credential`;
}

/** Point git at dfly for this one repo URL only (other hosts and repos keep their helpers). */
function configureHelper(dir: string, cloneUrl: string, profile: string | undefined) {
  const url = cloneUrl.replace(/\.git$/, '');
  for (const u of [url, `${url}.git`]) {
    spawnSync('git', ['config', '--local', '--unset-all', `credential.${u}.helper`], { cwd: dir, stdio: 'ignore' });
    git(['config', '--local', '--add', `credential.${u}.helper`, ''], dir);
    git(['config', '--local', '--add', `credential.${u}.helper`, helperCommand(profile)], dir);
    git(['config', '--local', `credential.${u}.useHttpPath`, 'true'], dir);
  }
}

function topLevel(cwd = process.cwd()): string | null {
  try {
    return git(['rev-parse', '--show-toplevel'], cwd, true);
  } catch {
    return null;
  }
}

/** The main checkout (not a worktree) of the repo at cwd. */
function mainCheckout(cwd = process.cwd()): string | null {
  try {
    const common = resolve(cwd, git(['rev-parse', '--git-common-dir'], cwd, true));
    return resolve(common, '..');
  } catch {
    return null;
  }
}

function originUrl(dir: string): string | null {
  try {
    // The configured URL, not get-url's (which applies url.*.insteadOf rewrites, e.g. https → ssh).
    return git(['config', '--get', 'remote.origin.url'], dir, true);
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** git's credential helper protocol: given the key=value lines git sent, the lines to answer (only for get). */
export async function credentialAnswer(call: Caller, action: string | undefined, input: string): Promise<{ out: string; err?: string }> {
  if (action !== 'get') return { out: '' };
  const req = Object.fromEntries(
    input
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  if (req.protocol && req.protocol !== 'https') return { out: '' };
  const ask = (access: 'read' | 'write') => call('POST', '/api/v1/git/credentials', { host: req.host, path: req.path ?? '', access });
  let res = await ask('write');
  if (res.status === 403) res = await ask('read');
  if (res.status >= 400) {
    const e = res.json?.error;
    // Say nothing to git, so it tries its other helpers (or fails with its own message).
    return { out: '', err: `dfly: no git credential: ${e?.message ?? res.status}${e?.hint ? `\n  ${e.hint}` : ''}` };
  }
  const expiry = Math.floor(Date.parse(res.json.expires_at) / 1000);
  return { out: `username=${res.json.username}\npassword=${res.json.password}\n${Number.isFinite(expiry) ? `password_expiry_utc=${expiry}\n` : ''}` };
}

export async function credentialHelper(call: Caller, action: string | undefined): Promise<number> {
  const input = process.stdin.isTTY ? '' : await readStdin();
  const { out, err } = await credentialAnswer(call, action, input);
  if (err) process.stderr.write(err + '\n');
  process.stdout.write(out);
  return 0;
}

interface Opts {
  profile?: string;
  here?: boolean;
  ready?: boolean;
  draft?: boolean;
  review?: boolean;
  /** The lesson, helped and wrong, as request_review takes them. */
  learned?: Record<string, unknown>;
  merge?: boolean;
  note?: string;
  name?: string;
  project?: string;
  repo?: string;
  dryRun?: boolean;
  ttl?: number;
}

async function repoFor(call: Caller, project: string, repo?: string): Promise<{ repo?: any; error?: CallResult }> {
  const res = await call('GET', `/api/v1/projects/${enc(project)}/repos`);
  if (res.status >= 400) return { error: res };
  const repos: any[] = res.json.repos ?? [];
  if (!repos.length) return { error: fail(`${project} has no repo linked`, 'A project manager links one under Project → Repos.') };
  const r = repo ? repos.find((x) => x.name.toLowerCase() === repo.toLowerCase()) : repos[0];
  if (!r) return { error: fail(`${project} has no repo named ${repo}`, `Repos: ${repos.map((x) => x.name).join(', ')}`) };
  return { repo: r };
}

export async function clone(call: Caller, target: string, dir: string | undefined, o: Opts): Promise<CallResult> {
  const [project, repoName] = target.split('/');
  const { repo, error } = await repoFor(call, project!, repoName);
  if (error) return error;
  const dest = resolve(dir ?? repo.name);
  if (existsSync(dest)) return fail(`${dest} already exists`);
  const url = repo.clone_url.replace(/\.git$/, '');
  const helper = helperCommand(o.profile);
  const r = spawnSync(
    'git',
    ['-c', `credential.${url}.helper=`, '-c', `credential.${url}.helper=${helper}`, '-c', `credential.${url}.useHttpPath=true`, '-c', `credential.${url}.git.helper=`, '-c', `credential.${url}.git.helper=${helper}`, '-c', `credential.${url}.git.useHttpPath=true`, 'clone', repo.clone_url, dest],
    { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
  );
  if (r.status !== 0) return fail('git clone failed (see above)');
  configureHelper(dest, repo.clone_url, o.profile);
  return { status: 200, json: { cloned: repo.full_name, dir: dest, default_branch: repo.default_branch, next: `cd ${dest} && dfly work <KEY-n>` } };
}

function installHook(root: string) {
  let hooksDir: string;
  try {
    const custom = git(['config', '--get', 'core.hooksPath'], root, true);
    hooksDir = resolve(root, custom);
  } catch {
    hooksDir = resolve(root, git(['rev-parse', '--git-common-dir'], root), 'hooks');
  }
  const file = join(hooksDir, 'commit-msg');
  if (existsSync(file) && !readFileSync(file, 'utf8').includes(HOOK_MARK)) return `left your existing commit-msg hook in ${file} alone: add the Dragonfly-Agent trailer yourself`;
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh
${HOOK_MARK}: adds Dragonfly-Agent and Dragonfly-Issue trailers (written by dfly work).
agent="$(git config --get dragonfly.agent)"
branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"
issue="$(printf '%s' "$branch" | grep -oE '[A-Z][A-Z0-9]{1,9}-[0-9]+' | head -n 1)"
[ -n "$agent" ] && git interpret-trailers --in-place --if-exists doNothing --trailer "Dragonfly-Agent: $agent" "$1"
[ -n "$issue" ] && git interpret-trailers --in-place --if-exists doNothing --trailer "Dragonfly-Issue: $issue" "$1"
exit 0
`,
  );
  chmodSync(file, 0o755);
  return null;
}

export async function work(call: Caller, key: string, o: Opts, dragonflyUrl: string): Promise<CallResult> {
  if (!KEY_RE.test(key)) return fail(`${key} is not a ticket key`, 'e.g. dfly work YT-142');
  const root = mainCheckout();
  if (!root) return fail('Not in a git checkout', 'Run dfly clone <KEY> first, then dfly work inside it.');
  const claim = await call('POST', `/api/v1/issues/${enc(key)}/claim`, { ...(o.ttl ? { ttl_seconds: o.ttl } : {}), ...(o.repo ? { repo: o.repo } : {}) });
  if (claim.status >= 400) return claim;
  const repo = claim.json.repo;
  if (!repo?.branch) return { status: 200, json: { issue: key, claimed: true, warnings: claim.json.warnings ?? [], message: 'No ticket branch: the project has no repo, or the branch could not be made (see warnings)' } };
  const origin = originUrl(root);
  if (!origin || origin.replace(/\.git$/, '').toLowerCase() !== repo.clone_url.replace(/\.git$/, '').toLowerCase())
    return fail(`This checkout's origin (${origin ?? 'none'}) is not ${repo.full_name}`, `Clone it with dfly clone ${key.split('-')[0]}${repo.name ? `/${repo.name}` : ''}.`);
  configureHelper(root, repo.clone_url, o.profile);
  const me = await call('GET', '/api/v1/me');
  const username: string = me.json?.username ?? me.json?.user?.username ?? 'agent';
  const host = new URL(dragonflyUrl).host;
  git(['config', '--local', 'user.name', me.json?.display_name ?? me.json?.user?.display_name ?? username], root);
  git(['config', '--local', 'user.email', `${username}@agents.${process.env.DRAGONFLY_COMMIT_EMAIL_DOMAIN ?? host}`], root);
  git(['config', '--local', 'dragonfly.agent', username], root);
  const hookNote = installHook(root);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const fetch = spawnSync('git', ['fetch', 'origin', `+refs/heads/${repo.branch}:refs/remotes/origin/${repo.branch}`], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env });
  if (fetch.status !== 0) return fail(`git fetch of ${repo.branch} failed (see above)`);
  const hasLocal = gitOk(['show-ref', '--verify', '--quiet', `refs/heads/${repo.branch}`], root);
  let path = root;
  if (o.here) {
    const sw = hasLocal ? ['switch', repo.branch] : ['switch', '-c', repo.branch, '--track', `origin/${repo.branch}`];
    if (spawnSync('git', sw, { cwd: process.cwd(), stdio: 'inherit' }).status !== 0) return fail('git switch failed (see above)');
    path = topLevel() ?? root;
  } else {
    path = join(root, '.dragonfly', 'work', key);
    const exclude = join(resolve(root, git(['rev-parse', '--git-common-dir'], root)), 'info', 'exclude');
    mkdirSync(join(exclude, '..'), { recursive: true });
    const ex = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!ex.split('\n').includes('/.dragonfly/')) writeFileSync(exclude, `${ex}${ex && !ex.endsWith('\n') ? '\n' : ''}/.dragonfly/\n`);
    if (!existsSync(path)) {
      const add = hasLocal ? ['worktree', 'add', path, repo.branch] : ['worktree', 'add', '--track', '-b', repo.branch, path, `origin/${repo.branch}`];
      if (spawnSync('git', add, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] }).status !== 0) return fail('git worktree add failed (see above)');
    }
  }
  return {
    status: 200,
    json: {
      issue: key,
      repo: repo.full_name,
      branch: repo.branch,
      path,
      claim_expires_at: claim.json.claim?.expires_at ?? claim.json.claim_expires_at ?? null,
      ...(hookNote ? { note: hookNote } : {}),
      ...(claim.json.warnings?.length ? { warnings: claim.json.warnings } : {}),
      next: `cd ${path}, commit your work, then dfly submit (add --review to ask for a review)`,
    },
  };
}

function currentIssue(cwd = process.cwd()): { branch: string; key: string } | null {
  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, true);
    const m = KEY_RE.exec(branch);
    return m ? { branch, key: `${m[1]}-${m[2]}` } : null;
  } catch {
    return null;
  }
}

export async function submit(call: Caller, o: Opts): Promise<CallResult> {
  const here = currentIssue();
  if (!here) return fail('This branch is not named after a ticket', 'Run it inside a folder made by dfly work.');
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  const warnings: string[] = [];
  if (dirty) warnings.push('You have uncommitted changes; only commits are pushed.');
  const push = spawnSync('git', ['push', '--set-upstream', 'origin', `HEAD:refs/heads/${here.branch}`], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (push.status !== 0) return fail('git push failed (see above)', 'If the branch moved on the server, pull or rebase first.');
  const opened = await call('POST', `/api/v1/issues/${enc(here.key)}/changes`, { draft: !!o.draft });
  if (opened.status >= 400) return opened;
  const change = opened.json.change;
  const out: Record<string, unknown> = { issue: here.key, branch: here.branch, change: { id: change.id, number: change.number, url: change.url, status: change.status_line }, created: opened.json.created };
  if (o.ready && change.state === 'draft') {
    const r = await call('PATCH', `/api/v1/changes/${change.id}`, { draft: false });
    if (r.status >= 400) return r;
  }
  if (o.review) {
    const r = await call('POST', `/api/v1/issues/${enc(here.key)}/review`, { note: o.note ?? '', ...o.learned });
    out.review = r.status >= 400 ? r.json : { requested: true, status: r.json.status, ...(r.json.warnings?.length ? { warnings: r.json.warnings } : {}) };
  }
  if (o.merge) {
    const r = await call('POST', `/api/v1/changes/${change.id}/merge`, {});
    out.merge = r.status >= 400 ? r.json : { queued: true, status: r.json.change?.status_line };
  }
  if (warnings.length) out.warnings = warnings;
  return { status: 200, json: out };
}

export async function change(call: Caller, ref: string | undefined): Promise<CallResult> {
  let id = ref && /^\d+$/.test(ref) ? ref : undefined;
  const key = ref && KEY_RE.test(ref) ? ref : !ref ? currentIssue()?.key : undefined;
  if (!id && key) {
    const issue = await call('GET', `/api/v1/issues/${enc(key)}`);
    if (issue.status >= 400) return issue;
    const list: any[] = issue.json.code?.changes ?? [];
    const pick = [...list].reverse().find((c) => c.state !== 'closed') ?? list[list.length - 1];
    if (!pick) return fail(`${key} has no change yet`, 'Push and open one with dfly submit.');
    id = String(pick.id);
  }
  if (!id) return fail('Give a change id or a ticket key, or run it in a ticket branch');
  return call('GET', `/api/v1/changes/${id}?refresh=true`);
}

export async function tidy(call: Caller, o: Opts): Promise<CallResult> {
  const root = mainCheckout();
  if (!root) return fail('Not in a git checkout');
  const lines = git(['worktree', 'list', '--porcelain'], root).split('\n');
  const trees: { path: string; branch: string | null }[] = [];
  for (const l of lines) {
    if (l.startsWith('worktree ')) trees.push({ path: l.slice(9), branch: null });
    else if (l.startsWith('branch ') && trees.length) trees[trees.length - 1]!.branch = l.slice(7).replace('refs/heads/', '');
  }
  const removed: string[] = [];
  const kept: { path: string; why: string }[] = [];
  for (const t of trees) {
    if (resolve(t.path) === resolve(root) || !t.branch) continue;
    const m = KEY_RE.exec(t.branch);
    if (!m) continue;
    const key = `${m[1]}-${m[2]}`;
    const issue = await call('GET', `/api/v1/issues/${enc(key)}`);
    if (issue.status >= 400) {
      kept.push({ path: t.path, why: `couldn't read ${key}` });
      continue;
    }
    const changes: any[] = issue.json.code?.changes ?? [];
    const finished = ['resolved', 'closed'].includes(issue.json.status) || changes.some((c) => c.state === 'merged');
    if (!finished) {
      kept.push({ path: t.path, why: `${key} is ${issue.json.status}` });
      continue;
    }
    const dirty = (() => {
      try {
        return git(['status', '--porcelain'], t.path, true);
      } catch {
        return 'unreadable';
      }
    })();
    if (dirty) {
      kept.push({ path: t.path, why: 'has uncommitted work' });
      continue;
    }
    let unpushed = '';
    try {
      unpushed = git(['log', '--oneline', '@{u}..HEAD'], t.path, true);
    } catch {
      unpushed = changes.some((c) => c.state === 'merged') ? '' : 'no upstream';
    }
    if (unpushed) {
      kept.push({ path: t.path, why: 'has commits that were never pushed' });
      continue;
    }
    if (!o.dryRun) {
      if (spawnSync('git', ['worktree', 'remove', t.path], { cwd: root, stdio: 'ignore' }).status !== 0) {
        kept.push({ path: t.path, why: 'git worktree remove refused' });
        continue;
      }
      spawnSync('git', ['branch', '-D', t.branch], { cwd: root, stdio: 'ignore' });
    }
    removed.push(t.path);
  }
  return { status: 200, json: { [o.dryRun ? 'would_remove' : 'removed']: removed, kept } };
}

export async function testRun(call: Caller, argv: string[], o: Opts): Promise<CallResult> {
  if (!argv.length) return fail('Give the command after --', 'e.g. dfly test-run --name unit -- npm test');
  const here = currentIssue();
  if (!here) return fail('This branch is not named after a ticket', 'Run it inside a folder made by dfly work.');
  const sha = git(['rev-parse', 'HEAD']);
  const r = spawnSync(argv[0]!, argv.slice(1), { stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-20_000);
  const result = r.status === 0 ? 'pass' : 'fail';
  const rec = await call('POST', `/api/v1/issues/${enc(here.key)}/tests`, {
    name: o.name ?? argv.join(' ').slice(0, 200),
    result,
    commit_sha: sha,
    command: argv.join(' ').slice(0, 2000),
    output,
  });
  if (rec.status >= 400) return rec;
  return { status: r.status === 0 ? 200 : 400, json: { issue: here.key, result, commit_sha: sha, verification: rec.json.verification } };
}
