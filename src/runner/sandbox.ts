// Inside the sandbox: `dfly sandbox-run` sets up the run's folder, runs the agent, and finishes the run.
//
//   /work/.run/job.json     what the runner leased (no token: that comes in DRAGONFLY_TOKEN)
//   /work/.run/prompt.md    the brief; system.txt, mcp.json, settings.json beside it
//   /work/repo              the checkout on the issue's branch (dfly clone + dfly work --here), or a scratch repo
//   /work/.run/result.json  how it ended, for the runner (also printed as the last line)
//
// Everything it prints is one JSON object per line ({"dfly": kind, ...}), read by the runner:
//   phase {phase}  log {s, m}  agent {m} (a line of the agent's own output)  usage {usage}  result {...}
//
// The finisher, after the agent stops: commit anything left uncommitted; list the files changed since the run began;
// if any matches a never-touch glob, push nothing and report the paths (pushing could run CI on a changed workflow);
// otherwise push, and if the run still holds the issue, open the change and ask for review (or a draft change when the
// run failed or was stopped). The server then hands the issue back with a note if the run still holds it.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { httpCaller } from '../mcp.js';
import { ClaudeStream, claudeArgs, claudeSettings, mcpConfig, type Phase, type Usage } from './claude.js';
import { matchAny } from './glob.js';

export interface SandboxJob {
  run: {
    id: number; public_id: string; job: 'work' | 'dispatch' | 'scheduled'; adapter: string; model: string | null; project: string; issue: string | null; agent: string;
    attempt: number; deadline_at: string; max_minutes: number; max_usd: number | null; never_touch: string[]; allowed_tools: string[] | null;
  };
  context: string;
  system: string;
  repo: { name: string; full_name: string; clone_url: string; default_branch: string; branch: string | null; base_sha: string | null } | null;
}

export interface SandboxResult {
  state: 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
  reason: string | null;
  detail: string | null;
  exit_code: number | null;
  usage: Usage;
  summary: string | null;
  head_sha: string | null;
  never_touch_hits: string[];
}

const emit = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');
const log = (m: string, s = 'runner') => emit({ dfly: 'log', s, m });

function git(args: string[], cwd: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Run a command, copying its output into the log; resolves to its exit code. */
function run(cmd: string, args: string[], cwd: string, stream = 'runner'): Promise<{ code: number | null; out: string }> {
  return new Promise((res) => {
    const p = spawn(cmd, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    createInterface({ input: p.stderr }).on('line', (l) => log(l, stream === 'runner' ? 'stderr' : stream));
    p.on('error', (e) => res({ code: 127, out: String(e) }));
    p.on('close', (code) => res({ code, out }));
  });
}

export async function sandboxRun(o: { work: string; dfly: string[]; claude?: string }): Promise<number> {
  const runDir = join(o.work, '.run');
  const jobPath = join(runDir, 'job.json');
  const job = JSON.parse(readFileSync(jobPath, 'utf8')) as SandboxJob;
  const r = job.run;
  const dfly = (args: string[], cwd: string) => run(o.dfly[0]!, [...o.dfly.slice(1), ...args], cwd);
  const call = httpCaller(process.env.DRAGONFLY_URL!, process.env.DRAGONFLY_TOKEN!);
  let phase: Phase = 'context';
  const setPhase = (p: Phase) => {
    if (p !== phase) emit({ dfly: 'phase', phase: (phase = p) });
  };
  emit({ dfly: 'phase', phase });

  let stopped: 'cancelled' | 'timed_out' | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  const onStop = () => {
    if (stopped) return;
    const file = join(runDir, 'stop');
    stopped = existsSync(file) && readFileSync(file, 'utf8').trim() === 'timed_out' ? 'timed_out' : 'cancelled';
    log(`Stopping (${stopped}).`);
    child?.kill('SIGTERM');
    setTimeout(() => child?.kill('SIGKILL'), 20_000).unref();
  };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);

  const result: SandboxResult = { state: 'failed', reason: null, detail: null, exit_code: null, usage: {}, summary: null, head_sha: null, never_touch_hits: [] };
  const done = (res: SandboxResult) => {
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(res, null, 2));
    emit({ dfly: 'result', ...res });
    return 0;
  };

  // 1. The folder the agent works in.
  const repoDir = join(o.work, r.job === 'work' ? 'repo' : 'scratch');
  let base: string | null = null;
  if (r.job === 'work' && job.repo && r.issue) {
    log(`Cloning ${job.repo.full_name}.`);
    const c = await dfly(['clone', `${r.project}/${job.repo.name}`, repoDir], o.work);
    if (c.code !== 0) return done({ ...result, reason: 'setup', detail: `dfly clone failed: ${c.out.slice(0, 500)}` });
    const w = await dfly(['work', r.issue, '--here'], repoDir);
    if (w.code !== 0) return done({ ...result, reason: 'setup', detail: `dfly work failed: ${w.out.slice(0, 500)}` });
    base = job.repo.base_sha;
    if (!base || !git(['cat-file', '-e', `${base}^{commit}`], repoDir).ok) base = git(['merge-base', 'HEAD', `origin/${job.repo.default_branch}`], repoDir).out || null;
    log(`On branch ${git(['branch', '--show-current'], repoDir).out}${base ? `, from ${base.slice(0, 7)}` : ''}.`);
  } else {
    mkdirSync(repoDir, { recursive: true });
    if (r.job === 'work') {
      git(['init', '-q', '-b', 'main'], repoDir);
      git(['config', 'user.name', r.agent], repoDir);
      git(['config', 'user.email', `${r.agent}@agents.invalid`], repoDir);
      git(['commit', '-q', '--allow-empty', '-m', `Run ${r.id}: start`], repoDir);
      base = git(['rev-parse', 'HEAD'], repoDir).out;
      log('The project has no repository: working in a scratch folder (nothing will be pushed).');
    }
  }

  // 2. The brief and the agent's configuration.
  writeFileSync(join(runDir, 'prompt.md'), job.context);
  writeFileSync(join(runDir, 'system.txt'), job.system);
  const files = { mcpConfig: join(runDir, 'mcp.json'), settings: join(runDir, 'settings.json') };
  writeFileSync(files.mcpConfig, JSON.stringify(mcpConfig(o.dfly), null, 2));
  writeFileSync(files.settings, JSON.stringify(claudeSettings(r.never_touch, repoDir), null, 2));

  // 3. The agent.
  const stream = new ClaudeStream();
  let cmd: string;
  let args: string[];
  if (r.adapter === 'claude') {
    if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) return done({ ...result, reason: 'setup', detail: 'No CLAUDE_CODE_OAUTH_TOKEN on the runner' });
    cmd = o.claude ?? 'claude';
    args = claudeArgs({ public_id: r.public_id, model: r.model, max_usd: r.max_usd, never_touch: r.never_touch, allowed_tools: r.allowed_tools }, job.system, files);
  } else if (r.adapter === 'fake') {
    cmd = o.dfly[0]!;
    args = [...o.dfly.slice(1), 'fake-agent', '--job', jobPath, ...(r.model ? ['--mode', r.model] : [])];
  } else return done({ ...result, reason: 'setup', detail: `Unknown adapter ${r.adapter}` });
  log(`Starting ${r.adapter}${r.model ? ` (${r.model})` : ''}.`);
  const usageTimer = setInterval(() => emit({ dfly: 'usage', usage: stream.usage }), 15_000);
  const exit: number | null = stopped
    ? null
    : await new Promise((res) => {
        child = spawn(cmd, args, { cwd: repoDir, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin!.end(job.context);
        createInterface({ input: child.stdout! }).on('line', (line) => {
          emit({ dfly: 'agent', m: line });
          if (stream.feed(line)) setPhase(stream.phase);
        });
        createInterface({ input: child.stderr! }).on('line', (l) => log(l, 'stderr'));
        child.on('error', (e) => {
          log(`Could not start ${cmd}: ${e.message}`);
          res(127);
        });
        child.on('close', (code) => res(code));
      });
  clearInterval(usageTimer);
  const out = stream.outcome(exit);
  Object.assign(result, { exit_code: exit, usage: stream.usage, summary: stream.summary ?? stream.lastText, state: out.state, reason: out.reason });
  if (stopped) Object.assign(result, { state: stopped, reason: stopped });
  setPhase('finishing');
  log(`The agent exited (${exit ?? 'stopped'}).`);

  // 4. The finisher.
  if (r.job === 'work' && r.issue) {
    if (git(['status', '--porcelain'], repoDir).out) {
      git(['add', '-A'], repoDir);
      git(['commit', '-q', '-m', `${r.issue}: work left uncommitted when run ${r.id} ended`], repoDir);
      log('Committed work the agent left uncommitted.');
    }
    const head = git(['rev-parse', 'HEAD'], repoDir).out || null;
    result.head_sha = head;
    const changed = base && head && base !== head
      ? git(['diff', '--name-only', '--no-renames', `${base}`, `${head}`], repoDir).out.split('\n').filter(Boolean)
      : [];
    result.never_touch_hits = matchAny(changed, r.never_touch);
    if (result.never_touch_hits.length) {
      log(`Never-touch paths changed: ${result.never_touch_hits.join(', ')}. Nothing is pushed; the commits stay in the run folder for a person to look at.`);
    } else if (job.repo && changed.length) {
      const issue = await call('GET', `/api/v1/issues/${encodeURIComponent(r.issue)}`);
      const held = issue.status === 200 && issue.json.claim?.holder === r.agent && issue.json.status !== 'review';
      if (held) {
        const ok = result.state === 'succeeded';
        const note = (result.summary ?? `Run ${r.id}`).slice(0, 2000);
        log(ok ? 'Opening the change and asking for review.' : 'Saving the work as a draft change.');
        const s = await dfly(['submit', ...(ok ? ['--review', '--note', note] : ['--draft'])], repoDir);
        if (s.code !== 0) log(`dfly submit failed: ${s.out.slice(0, 1000)}`);
      } else {
        const p = git(['push', 'origin', `HEAD:refs/heads/${git(['branch', '--show-current'], repoDir).out}`], repoDir);
        log(p.ok ? 'Pushed the branch.' : `git push failed: ${p.err.slice(0, 500)}`);
      }
    }
  }
  return done(result);
}
