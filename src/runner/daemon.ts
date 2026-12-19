// `dfly runner`: the daemon that runs agent runs on this machine. It registers with Dragonfly, asks for work (lease),
// starts one sandbox per run, copies the run's output into Dragonfly's log (secrets scrubbed), heartbeats (which
// renews the issue's claim and carries stop requests), stops runs at their deadline, and reports how each ended.
// Run folders are kept for a week (the commits of a run stopped for touching never-touch paths stay there), then removed.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { httpCaller, type Caller } from '../mcp.js';
import { VERSION } from '../version.js';
import type { Usage } from './claude.js';
import type { Executor, Handle } from './executor.js';
import { scrubberFor } from './scrub.js';

export interface RunnerOptions {
  url: string;
  token: string;
  /** The Dragonfly URL as the sandbox reaches it (defaults to url). */
  sandboxUrl?: string;
  name?: string;
  max: number;
  executor: Executor;
  adapters: string[];
  workDir: string;
  pollMs: number;
  keepDays: number;
  /** Extra egress allowlist entries for every run. */
  egress: string[];
  claudeToken?: string;
  log?: (msg: string) => void;
  /** Stop after this many runs (tests). */
  maxRuns?: number;
  /** Heartbeat interval (30 s). */
  heartbeatMs?: number;
  /** Stops the runner like SIGTERM: live runs are stopped and reported. */
  signal?: AbortSignal;
}

/** Hosts every run may reach: Dragonfly itself, GitHub for git, Anthropic for Claude, npm for installs. */
export const DEFAULT_EGRESS = ['github.com', 'api.anthropic.com', 'registry.npmjs.org'];
const HEARTBEAT_MS = 30_000;
const LOG_FLUSH_MS = 2_000;
const LOG_LINE_MAX = 64 * 1024;

interface Active {
  id: number;
  handle: Handle;
  stopping: boolean;
}

export async function runRunner(o: RunnerOptions): Promise<void> {
  const say = o.log ?? ((m: string) => process.stderr.write(`[dfly runner] ${new Date().toISOString()} ${m}\n`));
  const call: Caller = httpCaller(o.url, o.token);
  mkdirSync(o.workDir, { recursive: true, mode: 0o700 });
  const reg = await call('POST', '/api/v1/runner/register', { ...(o.name ? { name: o.name } : {}), adapters: o.adapters, max_concurrency: o.max, executor: o.executor.name, version: VERSION });
  if (reg.status !== 200) throw new Error(`register refused (${reg.status}): ${reg.json?.error?.message ?? ''} ${reg.json?.error?.hint ?? ''}`);
  const name: string = reg.json.runner.name;
  say(`registered as ${name} (${o.executor.name}, max ${o.max}, adapters ${o.adapters.join(',')}); server ${reg.json.server.version}${reg.json.server.paused ? ', runs are paused' : ''}`);

  const active = new Map<number, Active>();
  let stopping = false;
  let started = 0;
  const sandboxUrl = (o.sandboxUrl ?? o.url).replace(/\/+$/, '');
  const dfHost = new URL(sandboxUrl);
  const dfEntry = dfHost.port ? `${dfHost.hostname}:${dfHost.port}` : dfHost.hostname;

  /** Watch one run's sandbox to the end, then report it. */
  function watch(id: number, workDir: string, token: string | null, handle: Handle & { onLine: (l: string) => void }, deadline: number, first: Record<string, unknown> = {}) {
    const scrub = scrubberFor([token, o.claudeToken, o.token]);
    let phase: string | null = (first.phase as string) ?? null;
    let usage: Usage & { egress_refused?: number } = {};
    let result: Record<string, unknown> | null = null;
    let buf: { at: string; stream: string; text: string }[] = [];
    const entry: Active = { id, handle, stopping: false };
    active.set(id, entry);
    const push = (stream: string, text: string) => buf.push({ at: new Date().toISOString(), stream, text: scrub(text.length > LOG_LINE_MAX ? text.slice(0, LOG_LINE_MAX) + '…' : text) });
    const flush = async () => {
      while (buf.length) {
        const lines = buf.splice(0, 500);
        const r = await call('POST', `/api/v1/runner/runs/${id}/log`, { lines }).catch(() => null);
        if (!r || r.status >= 500) {
          buf.unshift(...lines);
          return;
        }
      }
    };
    handle.onLine = (raw: string) => {
      let j: any;
      try {
        j = JSON.parse(raw);
      } catch {
        return push('stderr', raw);
      }
      switch (j?.dfly) {
        case 'phase':
          phase = j.phase;
          return push('runner', `phase: ${j.phase}`);
        case 'log':
          return push(j.s ?? 'runner', String(j.m ?? ''));
        case 'agent':
          return push('agent', String(j.m ?? ''));
        case 'usage':
          usage = { ...usage, ...j.usage };
          return;
        case 'egress':
          usage.egress_refused = (usage.egress_refused ?? 0) + 1;
          return push('egress', String(j.m ?? ''));
        case 'result':
          result = j;
          return;
        default:
          return push('stderr', raw);
      }
    };
    const stop = (why: 'cancelled' | 'timed_out') => {
      if (entry.stopping) return;
      entry.stopping = true;
      push('runner', why === 'timed_out' ? 'Deadline reached: stopping.' : 'Stop requested: stopping.');
      handle.stop(why);
    };
    const beat = async () => {
      const r = await call('POST', `/api/v1/runner/runs/${id}/heartbeat`, {
        state: 'running', ...(phase && ['context', 'act', 'verify', 'finishing'].includes(phase) ? { phase } : {}),
        usage: { ...pick(usage), ...(usage.egress_refused ? { egress_refused: usage.egress_refused } : {}) },
      }).catch(() => null);
      if (r?.status === 200 && r.json.cancel) stop('cancelled');
    };
    void beat();
    const hb = setInterval(() => void beat(), o.heartbeatMs ?? HEARTBEAT_MS);
    const fl = setInterval(() => void flush(), LOG_FLUSH_MS);
    const dl = setTimeout(() => stop('timed_out'), Math.max(1000, deadline - Date.now()));
    void handle.done.then(async (code) => {
      clearInterval(hb);
      clearInterval(fl);
      clearTimeout(dl);
      if (!result) {
        const file = join(workDir, '.run', 'result.json');
        if (existsSync(file)) result = JSON.parse(readFileSync(file, 'utf8'));
      }
      const res = (result ?? { state: entry.stopping ? 'cancelled' : 'failed', reason: 'sandbox_exit', detail: `The sandbox exited (${code}) without a result`, exit_code: code }) as Record<string, any>;
      const finalUsage = { ...pick(usage), ...pick(res.usage ?? {}), ...(usage.egress_refused ? { egress_refused: usage.egress_refused } : {}) };
      push('runner', `Finished: ${res.state}${res.reason ? ` (${res.reason})` : ''}.`);
      await flush();
      const body = {
        state: res.state, reason: res.reason ?? undefined, detail: res.detail ?? undefined, exit_code: typeof res.exit_code === 'number' ? res.exit_code : undefined, usage: finalUsage,
        summary: typeof res.summary === 'string' ? scrub(res.summary).slice(0, 4000) : undefined, head_sha: res.head_sha ?? undefined, never_touch_hits: res.never_touch_hits ?? [],
      };
      for (let tries = 0; tries < 5; tries++) {
        const r = await call('POST', `/api/v1/runner/runs/${id}/finish`, clean(body)).catch(() => null);
        if (r && r.status < 500) {
          if (r.status >= 400) say(`finish ${id} refused: ${r.json?.error?.message}`);
          else say(`run ${id} ended: ${r.json.run.state}, ${r.json.run.outcome ?? 'none'}`);
          break;
        }
        await sleep(2000 * (tries + 1));
      }
      active.delete(id);
    });
  }

  // After a restart: re-attach to sandboxes still running, report the ones that ended meanwhile.
  const mine = await call('GET', '/api/v1/runner/runs');
  if (mine.status === 200) {
    for (const r of mine.json.runs as { id: number; public_id: string; deadline_at: string }[]) {
      const workDir = join(o.workDir, r.public_id);
      const launch = { runId: r.id, workDir, env: {}, image: null, egress: [], privateOk: [], onLine: () => {} };
      const h = o.executor.reattach?.(launch) ?? null;
      if (h) {
        say(`re-attached to run ${r.id}`);
        watch(r.id, workDir, null, wrap(h, launch), new Date(r.deadline_at).getTime());
      } else {
        const file = join(workDir, '.run', 'result.json');
        const res = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { state: 'failed', reason: 'runner_restarted', detail: 'The runner restarted and the sandbox was gone' };
        await call('POST', `/api/v1/runner/runs/${r.id}/finish`, clean({ ...res, summary: res.summary ?? undefined, head_sha: res.head_sha ?? undefined, exit_code: res.exit_code ?? undefined }));
        say(`run ${r.id}: reported after restart (${res.state})`);
      }
    }
    o.executor.sweep?.((mine.json.runs as { id: number }[]).map((r) => r.id));
  }

  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    say(`stopping: ${active.size} run(s) to stop`);
    for (const a of active.values()) {
      a.stopping = true;
      a.handle.stop('cancelled');
    }
  };
  if (o.signal) o.signal.addEventListener('abort', onSignal, { once: true });
  else {
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }

  let lastClean = 0;
  while (!stopping) {
    if (Date.now() - lastClean > 3600_000) {
      lastClean = Date.now();
      removeOld(o.workDir, o.keepDays, new Set([...active.values()].map((a) => String(a.id))), say);
    }
    if (o.maxRuns !== undefined && started >= o.maxRuns) {
      if (!active.size) break;
      await sleep(250);
      continue;
    }
    if (active.size >= o.max) {
      await sleep(1000);
      continue;
    }
    const lease = await call('POST', '/api/v1/runner/lease', {}).catch((e) => ({ status: 0, json: { error: { message: String(e) } } }));
    if (lease.status !== 200 || !lease.json.run) {
      if (lease.status !== 200) say(`lease failed (${lease.status}): ${lease.json?.error?.message ?? ''}`);
      await sleep(o.pollMs);
      continue;
    }
    started++;
    const job = lease.json;
    const run = job.run;
    const workDir = join(o.workDir, run.public_id);
    mkdirSync(join(workDir, '.run'), { recursive: true, mode: 0o700 });
    const { token, ...withoutToken } = job;
    writeFileSync(join(workDir, '.run', 'job.json'), JSON.stringify(withoutToken, null, 2), { mode: 0o600 });
    say(`run ${run.id}: ${run.job} ${run.issue ?? run.project} as ${run.agent} (${run.adapter}${run.model ? `/${run.model}` : ''}), deadline ${run.deadline_at}`);
    const env: Record<string, string> = { DRAGONFLY_URL: sandboxUrl, DRAGONFLY_TOKEN: token };
    if (run.adapter === 'claude' && o.claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = o.claudeToken;
    const launch = {
      runId: run.id, workDir, env, image: run.image ?? null,
      egress: [...new Set([dfEntry, ...DEFAULT_EGRESS, ...o.egress, ...(run.egress ?? [])])],
      privateOk: [dfHost.hostname],
      onLine: (_: string) => {},
    };
    try {
      const h = await o.executor.start({ ...launch, onLine: (l) => launch.onLine(l) });
      watch(run.id, workDir, token, wrap(h, launch), new Date(run.deadline_at).getTime(), { phase: 'context' });
    } catch (e) {
      say(`run ${run.id}: could not start the sandbox: ${(e as Error).message}`);
      await call('POST', `/api/v1/runner/runs/${run.id}/finish`, { state: 'failed', reason: 'sandbox_start', detail: (e as Error).message.slice(0, 1000) });
    }
  }
  while (active.size) await sleep(250);
  say('stopped');
}

/** A handle whose output goes to whatever onLine the watcher sets (output can start before the watcher is set). */
function wrap(h: Handle, launch: { onLine: (l: string) => void }): Handle & { onLine: (l: string) => void } {
  const early: string[] = [];
  launch.onLine = (l) => early.push(l);
  const out = h as Handle & { onLine: (l: string) => void };
  Object.defineProperty(out, 'onLine', {
    set(fn: (l: string) => void) {
      launch.onLine = fn;
      for (const l of early.splice(0)) fn(l);
    },
    get() {
      return launch.onLine;
    },
  });
  return out;
}

const USAGE_KEYS = ['cost_usd', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'turns', 'tool_calls'] as const;
function pick(u: object) {
  const v = u as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const k of USAGE_KEYS) if (typeof v[k] === "number" && Number.isFinite(v[k])) out[k] = v[k] as number;
  return out;
}
function clean(o: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Remove run folders older than keepDays (not those of live runs). */
export function removeOld(dir: string, keepDays: number, live: Set<string>, say: (m: string) => void) {
  const cutoff = Date.now() - keepDays * 86_400_000;
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const p = join(dir, name);
    try {
      const st = statSync(p);
      if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
      const job = join(p, '.run', 'job.json');
      if (existsSync(job) && live.has(String(JSON.parse(readFileSync(job, 'utf8')).run?.id))) continue;
      rmSync(p, { recursive: true, force: true });
      say(`removed old run folder ${name}`);
    } catch {
      /* in use or gone */
    }
  }
}
