// Agent runs (0.15.0, planning/agent-runner.md): Dragonfly queues runs, hands them to runners, mints short-lived run
// tokens, stores logs and enforces policy. It never runs repository code itself: a runner (dfly runner, on a machine
// with Docker) leases a run and starts a throwaway sandbox for it.
//
//   queued ──lease──> starting ──process up──> running ──exit──> succeeded | failed
//      └──cancel──> cancelled <──cancel──────────────┘   running ──deadline──> timed_out
//                     starting/running ──no heartbeat for 5 min──> failed (runner_lost)
//
// Limits are checked on the server, in the lease transaction and on every start (whoever starts the run): the project's
// eligibility filter, runs per issue, runs per day, live runs per project and across every runner. A project's
// assigner (an agent user granted start_runs) chooses what to start in short dispatch runs, every N minutes and when a
// run slot frees.
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { tx, type DB } from '../db.js';
import { LIVE_RUN_STATES, PRIORITIES, ROLES, RUN_ADAPTERS, SEVERITIES, rankSql, type RunAdapter } from '../enums.js';
import { DfError, conflict, forbidden, invalid, notFound } from '../errors.js';
import type { Actor, Service } from '../service.js';
import { sha256 } from '../service.js';
import { VERSION } from '../version.js';
import { scrubSecrets } from '../runner/scrub.js';
export { scrubSecrets };
import { dispatchPack, systemPrompt, workPack } from './context.js';
import { jobKind } from './jobs.js';
import { ScheduleService } from './schedules.js';
import type * as R from './schemas.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

/** A run with no heartbeat for this long is lost (its runner died or lost the network). */
export const LOST_MS = 5 * 60_000;
/** A runner seen this recently counts as up (the Factory's runner part is live). */
export const RUNNER_LIVE_MS = 2 * 60_000;
/** Claims taken for runs last this long and are renewed by heartbeats. */
export const RUN_CLAIM_TTL = 900;
/** Run tokens outlive the run's deadline by this much, so the finisher can still hand the work on. */
export const TOKEN_GRACE_MS = 10 * 60_000;
/** Largest log kept per run; later lines are dropped and the log says it was cut. */
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
/** The tag a run adds when it stops and needs a person (never-touch path, no handoff, timed out). */
export const RUNNER_FAILED_TAG = 'runner-failed';
const ATTENTION = new Set(['no_go_path', 'no_handoff', 'timed_out']);
const LIVE = `('queued','starting','running')`;
const RUNNING = `('starting','running')`;
/** Jobs that take a run slot and count toward the daily limit: work on a ticket, and scheduled runs (DF-44). */
const SLOT_JOBS = `('work','scheduled')`;

export interface ProjectRunnerSettings {
  enabled: boolean;
  adapters: RunAdapter[];
  model: string | null;
  pool: string[];
  start_runs: string[];
  assigner: { username: string | null; enabled: boolean; every_minutes: number; model: string | null };
  eligible: {
    require_ready: boolean;
    tags: string[];
    exclude_tags: string[];
    types: string[];
    severities: string[];
    categories: string[];
    agent_reports_need_tag: string | null;
  };
  max_concurrent: number;
  max_runs_per_day: number;
  max_minutes: number;
  max_attempts: number;
  max_usd: number | null;
  never_touch: string[];
  allowed_tools: string[] | null;
  egress: string[];
  image: string | null;
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const int = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** A project's stored runner settings with the defaults filled in. */
export function runnerSettings(raw: string | null | undefined): ProjectRunnerSettings {
  let j: Row = {};
  try {
    j = JSON.parse(raw || '{}') ?? {};
  } catch {
    j = {};
  }
  const e = (j.eligible ?? {}) as Row;
  const a = (j.assigner ?? {}) as Row;
  const adapters = arr(j.adapters).filter((x): x is RunAdapter => (RUN_ADAPTERS as readonly string[]).includes(x));
  return {
    enabled: !!j.enabled,
    adapters: adapters.length ? adapters : ['claude'],
    model: typeof j.model === 'string' && j.model ? j.model : null,
    pool: arr(j.pool),
    start_runs: arr(j.start_runs),
    assigner: { username: typeof a.username === 'string' ? a.username : null, enabled: !!a.enabled, every_minutes: int(a.every_minutes, 30), model: typeof a.model === 'string' && a.model ? a.model : null },
    eligible: {
      require_ready: e.require_ready !== false,
      tags: arr(e.tags),
      exclude_tags: e.exclude_tags === undefined ? ['needs-human', RUNNER_FAILED_TAG] : arr(e.exclude_tags),
      types: arr(e.types),
      severities: arr(e.severities),
      categories: arr(e.categories),
      agent_reports_need_tag: e.agent_reports_need_tag === undefined ? 'agent-ok' : typeof e.agent_reports_need_tag === 'string' ? e.agent_reports_need_tag : null,
    },
    max_concurrent: int(j.max_concurrent, 2),
    max_runs_per_day: int(j.max_runs_per_day, 5),
    max_minutes: int(j.max_minutes, 45),
    max_attempts: int(j.max_attempts, 2),
    max_usd: typeof j.max_usd === 'number' ? j.max_usd : null,
    never_touch: arr(j.never_touch),
    allowed_tools: Array.isArray(j.allowed_tools) ? arr(j.allowed_tools) : null,
    egress: arr(j.egress),
    image: typeof j.image === 'string' && j.image ? j.image : null,
  };
}

/** What a runner is handed for one run. The token is the run token, shown only here. */
export interface LeasedRun {
  id: number;
  public_id: string;
  job: 'work' | 'dispatch' | 'scheduled';
  adapter: string;
  model: string | null;
  project: string;
  issue: string | null;
  /** The schedule a scheduled run came from (DF-44). */
  schedule: { id: number; name: string; kind: string } | null;
  agent: string;
  attempt: number;
  deadline_at: string;
  max_minutes: number;
  max_usd: number | null;
  never_touch: string[];
  allowed_tools: string[] | null;
  egress: string[];
  image: string | null;
}
interface Leased {
  run: LeasedRun;
  token: string;
  context: string;
  system: string;
  warnings: Row[];
  agentActor: Actor | null;
  repo: Row | null;
}
export type LeaseOut =
  | { run: null; paused: boolean }
  | {
      run: LeasedRun;
      token: string;
      context: string;
      system: string;
      warnings: Row[];
      paused: boolean;
      repo: { name: string; full_name: string; clone_url: string; default_branch: string; branch: string | null; base_sha: string | null } | null;
    };

/** Why an issue can't start a run now. */
export interface Refusal {
  code: string;
  message: string;
}

export interface RunServiceOptions {
  /** Where run logs go (<data dir>/runs); null keeps no logs. */
  logsDir?: string | null;
  logMaxBytes?: number;
  /** Default for the global limit of live work runs (DRAGONFLY_RUNNER_MAX, else 2). */
  defaultMax?: number;
}

export class RunService {
  private opts: Required<Omit<RunServiceOptions, 'logsDir'>> & { logsDir: string | null } = { logsDir: null, logMaxBytes: LOG_MAX_BYTES, defaultMax: 2 };
  private sweepTimer: NodeJS.Timeout | null = null;
  /** Scheduled runs (DF-44): schedules, due slots and the tick that queues them. */
  readonly schedules: ScheduleService;

  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {
    this.schedules = new ScheduleService(db, now, svc, this);
  }

  configure(o: RunServiceOptions) {
    this.opts = { ...this.opts, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } as typeof this.opts;
    if (this.opts.logsDir) mkdirSync(this.opts.logsDir, { recursive: true, mode: 0o700 });
  }

  private ts() {
    return this.now().toISOString();
  }

  // ---------------------------------------------------------------- settings

  private setting(key: string): string | null {
    return ((this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined)?.value ?? null) as string | null;
  }
  private setSetting(key: string, value: string) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  paused() {
    return this.setting('runner_paused') === '1';
  }
  private globalMax() {
    const v = Number(this.setting('runner_max'));
    return Number.isInteger(v) && v > 0 ? v : this.opts.defaultMax;
  }
  timeZone() {
    return this.setting('runner_tz') || 'UTC';
  }
  private audPerUsd() {
    const v = Number(this.setting('runner_aud_per_usd'));
    return Number.isFinite(v) && v > 0 ? v : 1.5;
  }

  settingsOf(project: Row): ProjectRunnerSettings {
    return runnerSettings(project.runner_settings);
  }

  /** The never-touch globs of a project (for the change check on run tokens). */
  neverTouch(projectId: number): string[] {
    const p = this.db.prepare('SELECT runner_settings FROM projects WHERE id = ?').get(projectId) as Row | undefined;
    return p ? runnerSettings(p.runner_settings).never_touch : [];
  }

  private user(name: string): Row | undefined {
    return this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE AND disabled = 0').get(name) as Row | undefined;
  }
  private userById(id: number | null | undefined): Row | undefined {
    return id ? (this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined) : undefined;
  }
  private memberRole(userId: number, projectId: number) {
    return this.svc.roleLevel({ id: userId, username: '', kind: 'agent', isAdmin: false, scopes: ['read'], via: 'token' }, projectId);
  }

  /** A project's runner settings, with who is in the pool and today's count. Anyone who can see the project. */
  projectSettings(actor: Actor, key: string) {
    const p = this.svc.projectFor(actor, key);
    const s = this.settingsOf(p);
    const role = this.svc.roleLevel(actor, p.id);
    const busy = new Set((this.db.prepare(`SELECT agent_user_id FROM runs WHERE state IN ${RUNNING} AND agent_user_id IS NOT NULL`).all() as Row[]).map((r) => r.agent_user_id as number));
    const roleOf = (u: Row | undefined) => (u ? this.memberRole(u.id, p.id) : 0);
    const people = (names: string[]) =>
      names.map((n) => {
        const u = this.user(n);
        const level = roleOf(u);
        return { username: n, exists: !!u, kind: (u?.kind ?? null) as string | null, role: level ? roleNameOf(level) : null, busy: !!u && busy.has(u.id) };
      });
    return {
      project: p.key as string,
      settings: s,
      pool: people(s.pool),
      start_runs: people(s.start_runs),
      today: this.todayCount(p.id),
      can_edit: !actor.run && (actor.isAdmin || role >= ROLES.manager) && !(actor.kind === 'agent' && this.svc.knowledge.directBelow(p.id)),
      can_start: this.mayStart(actor, p, s).ok,
      warnings: this.settingsWarnings(p, s),
    };
  }

  private settingsWarnings(p: Row, s: ProjectRunnerSettings): string[] {
    const out: string[] = [];
    for (const n of s.pool) {
      const u = this.user(n);
      if (!u) out.push(`Pool user ${n} doesn't exist.`);
      else if (u.kind !== 'agent') out.push(`Pool user ${n} is a person; runs act as agent users.`);
      else if (this.memberRole(u.id, p.id) < ROLES.developer) out.push(`Pool user ${n} needs the developer role on ${p.key} to claim and push.`);
    }
    for (const n of s.start_runs) {
      const u = this.user(n);
      if (!u) out.push(`start_runs user ${n} doesn't exist.`);
      else if (u.kind !== 'agent') out.push(`start_runs is for agent users (${n} is a person; people with developer or above can start runs anyway).`);
      else if (this.memberRole(u.id, p.id) >= ROLES.developer) out.push(`${n} has the developer role or above, so outside its runs it could code. Give it updater: it only needs to read, comment and tag.`);
      else if (this.memberRole(u.id, p.id) < ROLES.reporter) out.push(`${n} needs a role on ${p.key} (updater) to read tickets and comment.`);
    }
    if (s.assigner.enabled && !s.assigner.username) out.push('The assigner is on but no agent user is set.');
    if (s.enabled && !s.pool.length) out.push('Runs are on but the pool is empty: add agent users runs can act as.');
    return out;
  }

  updateProjectSettings(actor: Actor, key: string, input: In<typeof R.UpdateRunnerSettings>) {
    this.svc.need(actor, 'write');
    this.svc.refuseRunToken(actor, 'change runner settings');
    const p = this.svc.projectFor(actor, key);
    if (!actor.isAdmin && this.svc.roleLevel(actor, p.id) < ROLES.manager) throw forbidden(`You need the manager role on ${p.key} to change its runner settings`);
    this.svc.knowledge.requirePersonWhereDirect(actor, p, 'the runner settings');
    const before = this.settingsOf(p);
    const stored = JSON.parse(p.runner_settings || '{}') as Row;
    const next: Row = { ...stored };
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined) continue;
      if (k === 'assigner' || k === 'eligible') next[k] = { ...(stored[k] ?? {}), ...Object.fromEntries(Object.entries(v as Row).filter(([, x]) => x !== undefined)) };
      else next[k] = v;
    }
    for (const k of ['pool', 'start_runs'] as const) {
      if (!next[k]) continue;
      next[k] = [...new Set((next[k] as string[]).map((n) => n.trim()))];
      for (const n of next[k] as string[]) {
        const u = this.user(n);
        if (!u) throw notFound('User', n, 'Create the agent user first (dragonfly create-user NAME --agent).');
        if (u.kind !== 'agent') throw invalid(k, `${n} is a person`, k === 'pool' ? 'Runs act as agent users.' : 'People with developer or above can already start runs; start_runs is for agent users.');
      }
    }
    const assigner = (next.assigner ?? {}) as Row;
    if (assigner.username) {
      const u = this.user(assigner.username);
      if (!u || u.kind !== 'agent') throw invalid('assigner.username', `${assigner.username} is not an agent user`, 'The assigner is an agent user (e.g. yt-assigner) with the updater role.');
      const grants = (next.start_runs as string[] | undefined) ?? [];
      if (!grants.some((g) => g.toLowerCase() === u.username.toLowerCase())) next.start_runs = [...grants, u.username];
    }
    const after = runnerSettings(JSON.stringify(next));
    tx(this.db, () => {
      this.db.prepare('UPDATE projects SET runner_settings = ? WHERE id = ?').run(JSON.stringify(next), p.id);
      this.svc.projectEvent(actor, p.id, 'runner_settings_changed', 'runner', before, after);
    });
    return this.projectSettings(actor, p.key);
  }

  /** Global runner state: pause, limits, runners. Anyone signed in can read it; administrators change it. */
  globalSettings(actor: Actor) {
    this.svc.need(actor, 'read');
    const now = this.now().getTime();
    const runners = (this.db.prepare('SELECT * FROM runners WHERE archived_at IS NULL ORDER BY name').all() as Row[]).map((r) => this.runnerDto(r, now));
    const counts = this.db.prepare(`SELECT sum(state = 'queued') AS queued, sum(state IN ${RUNNING} AND job IN ${SLOT_JOBS}) AS live FROM runs`).get() as Row;
    return {
      paused: this.paused(),
      max_concurrent: this.globalMax(),
      time_zone: this.timeZone(),
      aud_per_usd: this.audPerUsd(),
      live: (counts.live ?? 0) as number,
      queued: (counts.queued ?? 0) as number,
      runners,
      can_edit: !actor.run && actor.isAdmin && actor.scopes.includes('admin'),
    };
  }

  updateGlobal(actor: Actor, input: In<typeof R.UpdateGlobalRunner>) {
    this.svc.need(actor, 'admin');
    if (!actor.isAdmin) throw forbidden('Only administrators can change runner settings');
    if (input.time_zone !== undefined) {
      try {
        new Intl.DateTimeFormat('en-CA', { timeZone: input.time_zone });
      } catch {
        throw invalid('time_zone', `'${input.time_zone}' is not a time zone`, 'Use an IANA name such as Australia/Sydney.');
      }
    }
    const stopped: number[] = [];
    tx(this.db, () => {
      if (input.paused !== undefined && input.paused !== this.paused()) {
        this.setSetting('runner_paused', input.paused ? '1' : '0');
        this.globalEvent(actor, input.paused ? 'runner_paused' : 'runner_resumed', {});
      }
      if (input.max_concurrent !== undefined) this.setSetting('runner_max', String(input.max_concurrent));
      if (input.time_zone !== undefined) this.setSetting('runner_tz', input.time_zone);
      if (input.aud_per_usd !== undefined) this.setSetting('runner_aud_per_usd', String(input.aud_per_usd));
      if (input.stop_all)
        for (const r of this.db.prepare(`SELECT id FROM runs WHERE state IN ${LIVE}`).all() as Row[]) {
          this.cancelRow(actor, this.runRow(r.id), 'Stop all (global pause)');
          stopped.push(r.id as number);
        }
    });
    return { ...this.globalSettings(actor), stopped };
  }

  /** Record a runner-wide event against every project (there is no project-less event). */
  private globalEvent(actor: Actor, type: string, data: Record<string, unknown>) {
    for (const p of this.db.prepare('SELECT id FROM projects WHERE archived = 0').all() as Row[]) this.svc.projectEvent(actor, p.id, type, null, null, null, data);
  }

  // ---------------------------------------------------------------- who may start, and what

  /** Whether the actor may start runs in the project: people with developer or above, or agents granted start_runs. */
  private mayStart(actor: Actor, p: Row, s: ProjectRunnerSettings): { ok: boolean; why?: string; agent?: boolean } {
    if (!actor.scopes.includes('write')) return { ok: false, why: 'This token is read-only' };
    if (actor.run && actor.run.job !== 'dispatch') return { ok: false, why: "A run's token can't start runs" };
    const granted = s.start_runs.some((n) => n.toLowerCase() === actor.username.toLowerCase());
    if (actor.kind === 'agent' || actor.run) {
      if (!granted) return { ok: false, why: `Agents start runs only with start_runs on ${p.key} (a project manager grants it under Setup → Agent runs)` };
      if (this.svc.roleLevel(actor, p.id) < ROLES.reporter) return { ok: false, why: `${actor.username} has no role on ${p.key}` };
      return { ok: true, agent: true };
    }
    if (actor.isAdmin || this.svc.roleLevel(actor, p.id) >= ROLES.developer) return { ok: true };
    return { ok: false, why: `Starting runs needs the developer role on ${p.key}` };
  }

  private dayOf(d: Date) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }

  /** Work and scheduled runs started (or waiting to start) in a project today, in the server's runner time zone. */
  todayCount(projectId: number) {
    const since = new Date(this.now().getTime() - 50 * 3600_000).toISOString();
    const today = this.dayOf(this.now());
    return (
      this.db
        .prepare(`SELECT created_at FROM runs WHERE project_id = ? AND job IN ${SLOT_JOBS} AND created_at >= ? AND (started_at IS NOT NULL OR state IN ${LIVE})`)
        .all(projectId, since) as Row[]
    ).filter((r) => this.dayOf(new Date(r.created_at)) === today).length;
  }

  private attempts(issueId: number) {
    return (this.db.prepare(`SELECT count(*) AS n FROM runs WHERE issue_id = ? AND job = 'work' AND (started_at IS NOT NULL OR state IN ${LIVE})`).get(issueId) as Row).n as number;
  }

  /** Live runs that hold a run slot (work and scheduled; the assigner's short dispatch runs don't). */
  private liveWork(where = '1', ...args: unknown[]) {
    return (this.db.prepare(`SELECT count(*) AS n FROM runs WHERE job IN ${SLOT_JOBS} AND state IN ${RUNNING} AND ${where}`).get(...(args as [])) as Row).n as number;
  }

  /**
   * Why an issue can't start a run now (empty: it can). Checked on every start whoever starts it, and by the assigner's
   * list: the project allows runs, the issue is open and not in review, Ready (when required), passes the tag, severity
   * and category filter, was reported by a person or tagged agent-ok, isn't claimed by someone else, has no live run,
   * hasn't used up its attempts, and the project hasn't used up today's runs.
   */
  refusals(row: Row, p: Row, s: ProjectRunnerSettings): Refusal[] {
    const out: Refusal[] = [];
    const add = (code: string, message: string) => out.push({ code, message });
    if (!s.enabled) add('RUNS_OFF', `Agent runs are off in ${p.key} (a project manager turns them on under Setup → Agent runs)`);
    if (!s.pool.length) add('NO_POOL', `${p.key} has no agent users for runs to act as`);
    const status = row.status as string;
    if (['resolved', 'closed'].includes(status)) add('NOT_OPEN', `It is ${status}`);
    else if (status === 'review') add('IN_REVIEW', 'It is in review');
    else if (status === 'feedback') add('FEEDBACK', 'It is waiting on a person (feedback)');
    if (s.eligible.require_ready) {
      if (!String(row.acceptance_criteria ?? '').trim()) add('NOT_READY', 'No acceptance criteria');
      if ((row.open_blockers ?? 0) > 0) add('BLOCKED', 'Blocked by an open ticket');
    }
    const tags = (JSON.parse(row.tags_json ?? '[]') as string[]).map((t) => t.toLowerCase());
    const excluded = s.eligible.exclude_tags.filter((t) => tags.includes(t.toLowerCase()));
    if (excluded.length) add('EXCLUDED_TAG', `Tagged ${excluded.join(', ')}`);
    if (s.eligible.tags.length && !s.eligible.tags.some((t) => tags.includes(t.toLowerCase()))) add('MISSING_TAG', `Needs one of the tags ${s.eligible.tags.join(', ')}`);
    if (s.eligible.types.length && !s.eligible.types.includes(row.type)) add('TYPE', `Type ${row.type} isn't one runs take (${s.eligible.types.join(', ')})`);
    if (s.eligible.severities.length && !s.eligible.severities.includes(row.severity)) add('SEVERITY', `Severity ${row.severity} isn't one runs take (${s.eligible.severities.join(', ')})`);
    if (s.eligible.categories.length && !s.eligible.categories.some((c) => c.toLowerCase() === String(row.category ?? '').toLowerCase()))
      add('CATEGORY', `Category ${row.category ?? 'none'} isn't one runs take (${s.eligible.categories.join(', ')})`);
    const need = s.eligible.agent_reports_need_tag;
    if (need && !tags.includes(need.toLowerCase())) {
      const reporter = this.userById(row.reporter_id);
      if (reporter?.kind === 'agent') add('AGENT_REPORT', `Reported by an agent: a person adds the tag ${need} first`);
    }
    const nowIso = this.ts();
    if (row.claim_user_id && row.claim_expires_at > nowIso) {
      const pool = s.pool.map((n) => n.toLowerCase());
      if (!pool.includes(String(row.claim_holder ?? '').toLowerCase())) add('CLAIMED', `Claimed by ${row.claim_holder}`);
    }
    const live = this.db.prepare(`SELECT id FROM runs WHERE issue_id = ? AND state IN ${LIVE}`).get(row.id) as Row | undefined;
    if (live) add('LIVE_RUN', `Run ${live.id} is already on it`);
    const tries = this.attempts(row.id);
    if (tries >= s.max_attempts) add('ATTEMPTS', `It has had ${tries} run(s), the most ${p.key} allows (${s.max_attempts}); a person looks at it now`);
    const today = this.todayCount(p.id);
    if (today >= s.max_runs_per_day) add('DAILY_LIMIT', `${p.key} has started ${today} run(s) today, its limit`);
    return out;
  }

  /** An issue's runs, whether a run can start on it now and why not, and what the actor may do. */
  issueRuns(actor: Actor, ref: string) {
    this.svc.need(actor, 'read');
    const { row, project } = this.svc.issueFor(actor, ref);
    const s = this.settingsOf(project);
    const runs = (this.db.prepare('SELECT * FROM runs WHERE issue_id = ? ORDER BY id DESC LIMIT 50').all(row.id) as Row[]).map((r) => this.dto(r, actor));
    const may = this.mayStart(actor, project, s);
    const refusals = this.refusals(row, project, s);
    return {
      issue: `${row.project_key}-${row.number}`,
      runs,
      eligible: { ok: refusals.length === 0, reasons: refusals },
      can_start: may.ok && refusals.length === 0,
      start_refused: may.ok ? null : may.why,
      enabled: s.enabled,
      adapters: s.adapters,
      max_minutes: s.max_minutes,
      paused: this.paused(),
    };
  }

  /** Issues the server would start a run on now, most urgent first (what the assigner chooses from). */
  eligibleIssues(actor: Actor, key: string) {
    this.svc.need(actor, 'read');
    const p = this.svc.projectFor(actor, key);
    const s = this.settingsOf(p);
    const may = this.mayStart(actor, p, s);
    if (!may.ok && this.svc.roleLevel(actor, p.id) < ROLES.developer) throw forbidden(may.why ?? 'Not allowed');
    return { project: p.key as string, issues: this.eligibleRows(p, s, 50), slots: this.slots(p, s), paused: this.paused() };
  }

  private eligibleRows(p: Row, s: ProjectRunnerSettings, limit: number) {
    if (!s.enabled) return [];
    const rows = this.db
      .prepare(
        `SELECT i.id, i.number FROM issues i WHERE i.project_id = ? AND i.status IN ('new','acknowledged','confirmed','assigned')
         ORDER BY ${rankSql('i.priority', PRIORITIES)} DESC, ${rankSql('i.severity', SEVERITIES)} DESC, i.id ASC LIMIT 500`,
      )
      .all(p.id) as Row[];
    const out: { key: string; summary: string; type: string; severity: string; priority: string; status: string; category: string | null; tags: string[]; attempts: number }[] = [];
    for (const r of rows) {
      if (out.length >= limit) break;
      const full = this.fullRow(r.id);
      if (this.refusals(full, p, s).length) continue;
      out.push({
        key: `${p.key}-${full.number}`, summary: full.summary, type: full.type, severity: full.severity, priority: full.priority, status: full.status,
        category: (full.category ?? null) as string | null, tags: JSON.parse(full.tags_json ?? '[]'), attempts: this.attempts(full.id),
      });
    }
    return out;
  }

  /** An issue row with the fields refusals() reads (tags, category, claim holder, open blockers). */
  private fullRow(issueId: number): Row {
    return this.db
      .prepare(
        `SELECT i.*, c.name AS category, cu.username AS claim_holder,
           (SELECT json_group_array(t.name) FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id) AS tags_json,
           (SELECT count(*) FROM relationships rl JOIN issues bi ON bi.id = rl.source_id WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN ('resolved','closed')) AS open_blockers,
           p.key AS project_key
         FROM issues i JOIN projects p ON p.id = i.project_id LEFT JOIN categories c ON c.id = i.category_id LEFT JOIN users cu ON cu.id = i.claim_user_id WHERE i.id = ?`,
      )
      .get(issueId) as Row;
  }

  private slots(p: Row, s: ProjectRunnerSettings) {
    const global = this.globalMax() - this.liveWork();
    const project = s.max_concurrent - this.liveWork('project_id = ?', p.id);
    const today = this.todayCount(p.id);
    return { free: Math.max(0, Math.min(global, project, s.max_runs_per_day - today)), global_free: Math.max(0, global), project_free: Math.max(0, project), today, daily_max: s.max_runs_per_day };
  }

  // ---------------------------------------------------------------- start, stop, read

  startRun(actor: Actor, ref: string, input: In<typeof R.StartRun>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const { project } = this.svc.issueFor(actor, ref);
      const s = this.settingsOf(project);
      const may = this.mayStart(actor, project, s);
      if (!may.ok) throw forbidden(may.why ?? 'You cannot start runs here');
      const reason = input.reason?.trim() ?? '';
      if (may.agent && !reason) throw invalid('reason', 'Say why this run, in one line', 'Agents starting runs give a reason; it is recorded with the run.');
      const issueId = this.svc.issueRef(actor, ref).id;
      const row = this.fullRow(issueId);
      const refusals = this.refusals(row, project, s);
      if (refusals.length)
        throw conflict('NOT_ELIGIBLE', `${row.project_key}-${row.number} can't start a run: ${refusals.map((r) => r.message).join('; ')}`, 'eligible_issues lists what can start now.', { reasons: refusals });
      const adapter = input.adapter ?? s.adapters[0]!;
      if (!s.adapters.includes(adapter)) throw invalid('adapter', `${project.key} allows ${s.adapters.join(', ')}`, `Use one of: ${s.adapters.join(', ')}.`);
      const minutes = Math.min(input.minutes ?? s.max_minutes, s.max_minutes);
      const now = this.ts();
      const trigger = may.agent ? 'assigner' : 'manual';
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO runs (public_id, project_id, issue_id, job, adapter, model, state, trigger, requested_by, request_reason, attempt, budget, created_at)
             VALUES (?, ?, ?, 'work', ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), project.id, row.id, adapter, input.model ?? s.model, trigger, actor.id, reason, this.attempts(row.id) + 1, JSON.stringify({ max_minutes: minutes, max_usd: s.max_usd }), now)
          .lastInsertRowid,
      );
      this.svc.runEvent(actor, project.id, row.id, 'run_queued', { run: id, adapter, trigger, ...(reason ? { reason } : {}) });
      return this.dto(this.runRow(id), actor);
    });
  }

  private runRow(id: number | string): Row {
    const r = (typeof id === 'number' || /^\d+$/.test(String(id))
      ? this.db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(id))
      : this.db.prepare('SELECT * FROM runs WHERE public_id = ?').get(String(id))) as Row | undefined;
    if (!r) throw notFound('Run', String(id), 'List runs with GET /api/v1/runs.');
    return r;
  }

  /** A run the actor can see (its project's viewers), else 404. */
  private visibleRun(actor: Actor, id: number | string): { r: Row; level: number } {
    this.svc.need(actor, 'read');
    const r = this.runRow(id);
    const level = this.svc.roleLevel(actor, r.project_id);
    if (!level) throw notFound('Run', String(id), 'List runs with GET /api/v1/runs.');
    return { r, level };
  }

  getRun(actor: Actor, id: string) {
    const { r } = this.visibleRun(actor, id);
    return { run: this.dto(r, actor) };
  }

  listRuns(actor: Actor, q: In<typeof R.RunsQuery>) {
    this.svc.need(actor, 'read');
    const roles = this.svc.roles(actor);
    let ids = [...roles.keys()];
    if (q.project) ids = [this.svc.projectFor(actor, q.project).id];
    const where = [`r.project_id IN (${ids.map(() => '?').join(',') || 'NULL'})`];
    const args: unknown[] = [...ids];
    if (q.issue) {
      where.push('r.issue_id = ?');
      args.push(this.svc.issueRef(actor, q.issue).id);
    }
    if (q.state) {
      where.push('r.state = ?');
      args.push(q.state);
    }
    if (q.live) where.push(`r.state IN ${LIVE}`);
    if (q.job) {
      where.push('r.job = ?');
      args.push(q.job);
    }
    if (q.schedule) {
      where.push('r.schedule_id = ?');
      args.push(q.schedule);
    }
    if (q.before) {
      where.push('r.id < ?');
      args.push(q.before);
    }
    const rows = this.db.prepare(`SELECT r.* FROM runs r WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT ?`).all(...(args as []), q.limit + 1) as Row[];
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    return { runs: page.map((r) => this.dto(r, actor)), next_before: more ? (page[page.length - 1]!.id as number) : null, paused: this.paused() };
  }

  /** Stop a run: a queued run is cancelled at once; a live one is asked to stop (its runner stops it within a heartbeat). */
  cancel(actor: Actor, id: string, note?: string) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const { r, level } = this.visibleRun(actor, id);
      if (actor.run && actor.run.job !== 'dispatch') throw forbidden("A run's token can't stop runs");
      const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(r.project_id) as Row;
      const s = this.settingsOf(p);
      const granted = s.start_runs.some((n) => n.toLowerCase() === actor.username.toLowerCase());
      if (!(actor.isAdmin || level >= ROLES.manager || r.requested_by === actor.id || granted))
        throw forbidden('Only whoever started the run, a project manager or the assigner can stop it');
      if (!LIVE_RUN_STATES.includes(r.state)) throw conflict('RUN_ENDED', `Run ${r.id} has already ended (${r.state})`, 'Nothing to stop.');
      this.cancelRow(actor, r, note ?? '');
      return { run: this.dto(this.runRow(r.id), actor) };
    });
  }

  private cancelRow(actor: Actor, r: Row, note: string) {
    const now = this.ts();
    if (r.state === 'queued') {
      this.db.prepare("UPDATE runs SET state = 'cancelled', reason = 'cancelled', reason_detail = ?, outcome = 'none', cancel_requested_at = ?, cancel_requested_by = ?, finished_at = ? WHERE id = ?").run(note || null, now, actor.id, now, r.id);
    } else if (!r.cancel_requested_at) {
      this.db.prepare('UPDATE runs SET cancel_requested_at = ?, cancel_requested_by = ?, reason_detail = COALESCE(?, reason_detail) WHERE id = ?').run(now, actor.id, note || null, r.id);
    }
    this.svc.runEvent(actor, r.project_id, r.issue_id ?? null, 'run_cancelled', { run: r.id, ...(note ? { note } : {}), was: r.state });
  }

  /** A run's log, from a byte offset. Developers and above on its project (logs can hold code and private notes), or the run itself. */
  readLog(actor: Actor, id: string, q: In<typeof R.LogQuery>) {
    const { r, level } = this.visibleRun(actor, id);
    if (level < ROLES.developer && !(actor.run && actor.run.id === r.id)) throw forbidden('Run logs need the developer role on the project');
    const file = this.logFile(r);
    const size = file && existsSync(file) ? statSync(file).size : 0;
    const lines: { at: string | null; stream: string; text: string }[] = [];
    let next = Math.min(q.offset, size);
    if (file && size > q.offset) {
      const len = Math.min(q.limit, size - q.offset);
      const buf = Buffer.alloc(len);
      const fd = openSync(file, 'r');
      try {
        readSync(fd, buf, 0, len, q.offset);
      } finally {
        closeSync(fd);
      }
      let end = buf.lastIndexOf(0x0a);
      // A single line longer than the page: hand it over whole rather than never moving.
      if (end < 0) end = len - 1;
      const text = buf.subarray(0, end + 1).toString('utf8');
      next = q.offset + end + 1;
      for (const l of text.split('\n')) {
        if (!l) continue;
        try {
          const j = JSON.parse(l);
          lines.push({ at: j.at ?? null, stream: j.s ?? 'agent', text: String(j.m ?? '') });
        } catch {
          lines.push({ at: null, stream: 'runner', text: l });
        }
      }
    }
    const ended = !LIVE_RUN_STATES.includes(r.state);
    return { run: r.id as number, lines, next_offset: next, size, truncated: !!r.log_truncated, done: ended && next >= size, state: r.state as string };
  }

  /** The brief the run was given (developers and above). */
  context(actor: Actor, id: string) {
    const { r, level } = this.visibleRun(actor, id);
    if (level < ROLES.developer && !(actor.run && actor.run.id === r.id)) throw forbidden('A run\'s context needs the developer role on the project');
    return { run: r.id as number, context: (r.context ?? null) as string | null };
  }

  // ---------------------------------------------------------------- the runner protocol

  private runnerFor(actor: Actor, registerOk = false): Row {
    this.svc.need(actor, 'runner');
    const r = this.db.prepare('SELECT * FROM runners WHERE user_id = ? AND archived_at IS NULL').get(actor.id) as Row | undefined;
    if (!r) {
      if (registerOk) return null as unknown as Row;
      throw conflict('NOT_REGISTERED', 'This runner has not registered', 'POST /api/v1/runner/register first (dfly runner does).');
    }
    this.db.prepare('UPDATE runners SET last_seen_at = ? WHERE id = ?').run(this.ts(), r.id);
    return r;
  }

  register(actor: Actor, input: In<typeof R.RunnerRegister>) {
    this.runnerFor(actor, true);
    const now = this.ts();
    const name = input.name ?? actor.username;
    tx(this.db, () => {
      const taken = this.db.prepare('SELECT user_id FROM runners WHERE name = ?').get(name) as Row | undefined;
      if (taken && taken.user_id !== actor.id) throw conflict('RUNNER_NAME_TAKEN', `Another runner is called ${name}`, 'Pick another --name.');
      this.db
        .prepare(
          `INSERT INTO runners (name, user_id, adapters, labels, max_concurrency, executor, version, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, adapters = excluded.adapters, labels = excluded.labels, max_concurrency = excluded.max_concurrency,
             executor = excluded.executor, version = excluded.version, last_seen_at = excluded.last_seen_at, archived_at = NULL`,
        )
        .run(name, actor.id, JSON.stringify(input.adapters), JSON.stringify(input.labels), input.max_concurrency, input.executor, input.version ?? null, now, now);
    });
    const r = this.db.prepare('SELECT * FROM runners WHERE user_id = ?').get(actor.id) as Row;
    return { runner: this.runnerDto(r, this.now().getTime()), server: { version: VERSION, paused: this.paused(), time_zone: this.timeZone() } };
  }

  /** The runner's runs that haven't ended (after a restart it re-attaches to them or finishes them). */
  runnerRuns(actor: Actor) {
    const rn = this.runnerFor(actor);
    const rows = this.db.prepare(`SELECT * FROM runs WHERE runner_id = ? AND state IN ${RUNNING} ORDER BY id`).all(rn.id) as Row[];
    return { runs: rows.map((r) => ({ id: r.id as number, public_id: r.public_id as string, state: r.state as string, deadline_at: r.deadline_at as string, cancel: !!r.cancel_requested_at })) };
  }

  /**
   * Hand the runner its next run, or { run: null }. In one transaction: the pause switch, the global, runner and project
   * limits, today's count, a free pool user, the claim (through the ordinary claim, as the pool user), and a run token.
   * The issue's branch is made after the transaction (it calls the git host) and comes back with the job.
   */
  async lease(actor: Actor): Promise<LeaseOut> {
    const job = this.leaseTx(actor);
    if (!job) return { run: null, paused: this.paused() };
    if (job.run.job !== 'work' || !job.agentActor) return this.jobOut(job);
    let repo: Row | null = null;
    try {
      const out = (await this.svc.git.afterClaim(job.agentActor, { issue: { key: job.run.issue } } as Row)) as Row;
      repo = (out.repo as Row | undefined) ?? null;
      if (out.warnings?.length) job.warnings.push(...out.warnings);
    } catch (e) {
      job.warnings.push({ code: 'BRANCH', message: (e as Error).message });
    }
    if (repo?.branch) this.db.prepare('UPDATE runs SET branch = ?, base_sha = ? WHERE id = ?').run(repo.branch, repo.base_sha ?? null, job.run.id);
    return this.jobOut({ ...job, repo });
  }

  private jobOut(job: Leased): LeaseOut {
    const { agentActor: _a, repo, ...out } = job;
    return {
      ...out,
      paused: false,
      repo: repo ? { name: repo.name, full_name: repo.full_name, clone_url: repo.clone_url, default_branch: repo.default_branch, branch: repo.branch ?? null, base_sha: repo.base_sha ?? null } : null,
    };
  }

  private leaseTx(actor: Actor): Leased | null {
    const rn = this.runnerFor(actor);
    return tx(this.db, () => {
      this.sweepLost();
      if (this.paused() || rn.state !== 'active') return null;
      const adapters = JSON.parse(rn.adapters || '[]') as string[];
      const globalFree = this.globalMax() - this.liveWork();
      const runnerFree = rn.max_concurrency - this.liveWork('runner_id = ?', rn.id);
      const queued = this.db.prepare(`SELECT * FROM runs WHERE state = 'queued' ORDER BY job = 'dispatch' DESC, id ASC LIMIT 200`).all() as Row[];
      for (const q of queued) {
        if (!adapters.includes(q.adapter)) continue;
        const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(q.project_id) as Row;
        const s = this.settingsOf(p);
        if (q.job === 'dispatch') {
          const u = s.assigner.username ? this.user(s.assigner.username) : undefined;
          if (!s.enabled || !u || u.kind !== 'agent') {
            this.endQueued(q, 'failed', 'no_assigner', 'The project has no assigner (or runs are off)');
            continue;
          }
          return this.start(rn, q, p, s, u, null);
        }
        if (globalFree <= 0 || runnerFree <= 0) continue;
        if (this.liveWork('project_id = ?', p.id) >= s.max_concurrent) continue;
        if (!s.enabled) {
          this.endQueued(q, 'cancelled', 'runs_off', `Agent runs were turned off in ${p.key}`);
          continue;
        }
        if (q.job === 'scheduled') {
          const pick = this.schedules.agentFor(q, p, s);
          if ('end' in pick) {
            this.endQueued(q, 'cancelled', pick.end.reason, pick.end.detail);
            continue;
          }
          if (!pick.agent) continue; // every agent it may act as is busy: wait
          return this.start(rn, q, p, s, pick.agent, null);
        }
        const row = this.fullRow(q.issue_id);
        if (['review', 'resolved', 'closed'].includes(row.status)) {
          this.endQueued(q, 'cancelled', 'not_eligible', `${p.key}-${row.number} is ${row.status} now`);
          continue;
        }
        const busy = new Set((this.db.prepare(`SELECT agent_user_id FROM runs WHERE state IN ${RUNNING} AND agent_user_id IS NOT NULL`).all() as Row[]).map((r) => r.agent_user_id as number));
        const holder = row.claim_user_id && row.claim_expires_at > this.ts() ? (row.claim_user_id as number) : null;
        const pool = s.pool.map((n) => this.user(n)).filter((u): u is Row => !!u && u.kind === 'agent' && this.memberRole(u.id, p.id) >= ROLES.developer);
        // The pool user already holding the claim (an earlier run of this issue) continues it; else any free one.
        let agent: Row | undefined;
        if (holder) {
          agent = pool.find((u) => u.id === holder);
          if (!agent) {
            this.endQueued(q, 'failed', 'claim_failed', `Claimed by ${row.claim_holder}`);
            continue;
          }
          if (busy.has(agent.id)) continue;
        } else agent = pool.find((u) => !busy.has(u.id));
        if (!agent) continue;
        const agentActor = this.svc.actorForUser(agent);
        // An earlier run of this issue by the same pool user still holding it: keep the state from before that run.
        const earlier = holder === agent.id
          ? (this.db.prepare("SELECT prior_status, prior_handler_id FROM runs WHERE issue_id = ? AND id <> ? AND prior_status IS NOT NULL ORDER BY id DESC LIMIT 1").get(row.id, q.id) as Row | undefined)
          : undefined;
        const prior = earlier ? { status: earlier.prior_status, handler_id: earlier.prior_handler_id ?? null } : { status: row.status, handler_id: row.handler_id ?? null };
        try {
          this.svc.claim(agentActor, `${p.key}-${row.number}`, { ttl_seconds: RUN_CLAIM_TTL, assign: true }, { recall: false });
        } catch (e) {
          this.endQueued(q, 'failed', 'claim_failed', e instanceof DfError ? e.message : String(e));
          continue;
        }
        const after = this.db.prepare('SELECT status, handler_id FROM issues WHERE id = ?').get(row.id) as Row;
        this.db
          .prepare('UPDATE runs SET prior_status = ?, prior_handler_id = ?, set_status = ?, set_handler_id = ? WHERE id = ?')
          .run(prior.status, prior.handler_id, after.status, after.handler_id ?? null, q.id);
        return this.start(rn, q, p, s, agent, row);
      }
      return null;
    });
  }

  /** End a run that never started (refused at lease). */
  private endQueued(q: Row, state: string, reason: string, detail: string) {
    this.db.prepare("UPDATE runs SET state = ?, reason = ?, reason_detail = ?, outcome = 'none', finished_at = ? WHERE id = ?").run(state, reason, detail, this.ts(), q.id);
    const by = this.userById(q.requested_by);
    if (by) this.svc.runEvent(this.svc.actorForUser(by), q.project_id, q.issue_id ?? null, 'run_finished', { run: q.id, state, reason, detail });
  }

  /** Mark a leased run starting, mint its token and build its brief. Inside the lease transaction. */
  private start(rn: Row, q: Row, p: Row, s: ProjectRunnerSettings, agent: Row, issueRow: Row | null): Leased {
    const now = this.now();
    const budget = JSON.parse(q.budget || '{}') as Row;
    const minutes = q.job === 'dispatch' ? 10 : Math.min(int(budget.max_minutes, s.max_minutes), s.max_minutes);
    const sched = q.job === 'scheduled' ? this.schedules.row(q.schedule_id) : null;
    const deadline = new Date(now.getTime() + minutes * 60_000).toISOString();
    const token = 'dfly_' + randomBytes(32).toString('base64url');
    const tokenId = Number(
      this.db
        .prepare('INSERT INTO api_tokens (user_id, name, hash, scopes, expires_at, created_at, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(agent.id, `run ${q.id}`, sha256(token), JSON.stringify(['read', 'write']), new Date(now.getTime() + minutes * 60_000 + TOKEN_GRACE_MS).toISOString(), now.toISOString(), q.id)
        .lastInsertRowid,
    );
    const agentActor = this.svc.actorForUser(agent);
    const key = issueRow ? `${p.key}-${issueRow.number}` : null;
    let context: string;
    if (sched) {
      context = this.schedules.contextFor(q, sched, p, agentActor, agent.username, minutes);
    } else if (q.job === 'dispatch') {
      const live = this.db.prepare(`SELECT r.id, r.state, r.issue_id, u.username AS by FROM runs r LEFT JOIN users u ON u.id = r.requested_by WHERE r.project_id = ? AND r.state IN ${LIVE} AND r.job = 'work'`).all(p.id) as Row[];
      context = dispatchPack({
        run: { id: q.id, agent: agent.username },
        project: { key: p.key, name: p.name },
        eligible: this.eligibleRows(p, s, 40),
        live: live.map((r) => ({ id: r.id, issue: r.issue_id ? `${p.key}-${(this.db.prepare('SELECT number FROM issues WHERE id = ?').get(r.issue_id) as Row).number}` : null, state: r.state, started_by: r.by ?? null })),
        slots: this.slots(p, s),
        skills: this.svc.skills.summaryFor(agentActor, p.key),
        briefs: this.svc.skills.briefsFor(agentActor, p.key),
      });
    } else {
      const issue = this.svc.getIssue(agentActor, key!, { seen: false });
      const project = this.svc.getProject(agentActor, p.key);
      const earlier = this.db.prepare(`SELECT id, state, reason, outcome, summary, finished_at FROM runs WHERE issue_id = ? AND id <> ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 5`).all(issueRow!.id, q.id) as Row[];
      const recall = this.svc.recall.forIssue(agentActor, key!);
      this.svc.brain.recordDelivery(agentActor, issueRow!.id, 'run', recall, q.id);
      const repo = this.db.prepare('SELECT full_name, default_branch FROM repos WHERE project_id = ? AND archived_at IS NULL ORDER BY id LIMIT 1').get(p.id) as Row | undefined;
      context = workPack({
        run: { id: q.id, attempt: q.attempt, minutes, adapter: q.adapter, agent: agent.username },
        issue, project, neverTouch: s.never_touch,
        earlierRuns: earlier.map((r) => ({ id: r.id, state: r.state, reason: r.reason ?? null, outcome: r.outcome ?? null, summary: r.summary ?? null, finished_at: r.finished_at ?? null })),
        repo: repo ? { full_name: repo.full_name, branch: issue.branch ?? null, default_branch: repo.default_branch } : null,
        briefs: this.svc.skills.briefsFor(agentActor, p.key),
        recall,
      });
    }
    this.db
      .prepare(`UPDATE runs SET state = 'starting', runner_id = ?, agent_user_id = ?, token_id = ?, started_at = ?, last_heartbeat_at = ?, deadline_at = ?, phase = 'context', context = ? WHERE id = ?`)
      .run(rn.id, agent.id, tokenId, now.toISOString(), now.toISOString(), deadline, context, q.id);
    this.svc.runEvent(agentActor, p.id, issueRow?.id ?? null, 'run_started', { run: q.id, runner: rn.name, agent: agent.username, adapter: q.adapter, deadline_at: deadline });
    const model = q.model ?? (q.job === 'dispatch' ? s.assigner.model : s.model);
    return {
      run: {
        id: q.id as number, public_id: q.public_id as string, job: q.job as LeasedRun['job'], adapter: q.adapter as string, model: (model ?? null) as string | null,
        project: p.key as string, issue: key, schedule: sched ? { id: sched.id as number, name: sched.name as string, kind: sched.kind as string } : null,
        agent: agent.username as string, attempt: q.attempt as number, deadline_at: deadline, max_minutes: minutes,
        max_usd: s.max_usd, never_touch: s.never_touch, allowed_tools: s.allowed_tools, egress: s.egress, image: s.image,
      },
      token,
      context,
      system: systemPrompt(q.job === 'dispatch' ? 'dispatch' : q.job === 'scheduled' ? 'scheduled' : 'work', sched ? (jobKind(sched.kind)?.system ?? []) : []),
      warnings: [],
      agentActor: q.job === 'work' ? agentActor : null,
      repo: null,
    };
  }

  private ownRun(actor: Actor, id: string): { rn: Row; r: Row } {
    const rn = this.runnerFor(actor);
    const r = this.runRow(id);
    if (r.runner_id !== rn.id) throw notFound('Run', id, 'A runner reports only on its own runs.');
    return { rn, r };
  }

  /** The runner says the run is alive. Renews the claim when it runs low, and says whether to stop. */
  heartbeat(actor: Actor, id: string, input: In<typeof R.RunnerHeartbeat>) {
    return tx(this.db, () => {
      const { r } = this.ownRun(actor, id);
      if (!LIVE_RUN_STATES.includes(r.state)) return { cancel: true, ended: true, state: r.state as string, deadline_at: r.deadline_at as string };
      const now = this.ts();
      const usage = { ...(JSON.parse(r.usage || '{}') as Row), ...(input.usage ?? {}) };
      const state = input.state === 'running' || r.state === 'running' ? 'running' : r.state;
      this.db.prepare('UPDATE runs SET last_heartbeat_at = ?, state = ?, phase = COALESCE(?, phase), usage = ? WHERE id = ?').run(now, state, input.phase ?? null, JSON.stringify(usage), r.id);
      if (r.job === 'work' && r.agent_user_id) {
        const i = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(r.issue_id) as Row;
        // Renew only a claim the run still holds: once the agent hands the issue on (review, release), leave it.
        const left = i.claim_user_id === r.agent_user_id && i.claim_expires_at > now ? new Date(i.claim_expires_at).getTime() - this.now().getTime() : 0;
        if (left > 0 && left < 10 * 60_000) {
          try {
            this.svc.claim(this.svc.actorForUser(this.userById(r.agent_user_id)!), `${i.project_key}-${i.number}`, { ttl_seconds: RUN_CLAIM_TTL, assign: false }, { recall: false });
          } catch {
            /* the issue moved on (closed, reassigned): the run carries on until it ends */
          }
        }
      }
      return { cancel: !!r.cancel_requested_at, ended: false, state, deadline_at: r.deadline_at as string };
    });
  }

  private logFile(r: Row): string | null {
    return this.opts.logsDir ? join(this.opts.logsDir, `${r.public_id}.jsonl`) : null;
  }

  appendLog(actor: Actor, id: string, input: In<typeof R.RunnerLog>) {
    const { r } = this.ownRun(actor, id);
    const file = this.logFile(r);
    if (!file) return { stored: 0, log_bytes: r.log_bytes as number, truncated: false };
    if (r.log_truncated) return { stored: 0, log_bytes: r.log_bytes as number, truncated: true };
    const now = this.ts();
    let out = '';
    let stored = 0;
    let truncated = false;
    const room = this.opts.logMaxBytes - (r.log_bytes as number);
    for (const l of input.lines) {
      const line = JSON.stringify({ at: l.at ?? now, s: l.stream, m: scrubSecrets(l.text) }) + '\n';
      if (Buffer.byteLength(out) + Buffer.byteLength(line) > room) {
        truncated = true;
        out += JSON.stringify({ at: now, s: 'runner', m: `Log cut at ${Math.round(this.opts.logMaxBytes / 1024 / 1024)} MB; later output was dropped.` }) + '\n';
        break;
      }
      out += line;
      stored++;
    }
    if (out) appendFileSync(file, out, { mode: 0o600 });
    const bytes = (r.log_bytes as number) + Buffer.byteLength(out);
    this.db.prepare('UPDATE runs SET log_bytes = ?, log_truncated = ?, last_heartbeat_at = ? WHERE id = ?').run(bytes, truncated ? 1 : 0, now, r.id);
    return { stored, log_bytes: bytes, truncated };
  }

  /**
   * The runner reports the end of a run. The server works out the outcome from the issue itself (status review: review
   * requested; a change: change opened; a handoff: released), releases a claim the run still holds with a handoff note
   * (no handoff from the agent fails the run), revokes the run token and its git credentials, tags runs that need a
   * person, and posts one line in the issue's thread. Repeating a finish returns the run as it ended.
   */
  finish(actor: Actor, id: string, input: In<typeof R.RunnerFinish>) {
    const out = tx(this.db, () => {
      const { r } = this.ownRun(actor, id);
      if (!LIVE_RUN_STATES.includes(r.state)) return { r, again: true };
      this.finalize(r, input, this.svc.actorForUser(this.userById(r.agent_user_id) ?? this.userById(actor.id)!));
      return { r, again: false };
    });
    if (!out.again) this.maybeDispatch(out.r.project_id, 'slot');
    return { run: this.dto(this.runRow(out.r.id), actor) };
  }

  private finalize(r: Row, input: In<typeof R.RunnerFinish>, agentActor: Actor) {
    const now = this.ts();
    let state: string = input.state;
    let reason: string | null = input.reason ?? (state === 'succeeded' ? null : state);
    let detail = input.detail ?? null;
    let outcome = 'none';
    let changeId: number | null = null;
    const hits = input.never_touch_hits ?? [];
    let tag = false;
    if (r.job === 'dispatch') {
      const started = (this.db.prepare("SELECT count(*) AS n FROM runs WHERE project_id = ? AND trigger = 'assigner' AND requested_by = ? AND created_at >= ?").get(r.project_id, r.agent_user_id, r.started_at ?? r.created_at) as Row).n;
      outcome = 'dispatched';
      detail = detail ?? `Started ${started} run(s)`;
    } else if (r.issue_id) {
      const i = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(r.issue_id) as Row;
      const key = `${i.project_key}-${i.number}`;
      const since = r.started_at ?? r.created_at;
      if (hits.length) {
        state = 'failed';
        reason = 'no_go_path';
        detail = `Changed never-touch paths: ${hits.slice(0, 30).join(', ')}`;
      }
      const held = i.claim_user_id === r.agent_user_id && i.claim_expires_at > now;
      if (held && i.status !== 'review') {
        const why = hits.length
          ? `Run ${r.id} stopped without opening a change: it changed paths runs must not touch (${hits.slice(0, 30).join(', ')}). A person decides what happens to the branch.`
          : `Run ${r.id} ended (${state}${reason && reason !== state ? `, ${reason}` : ''}) without handing the ticket on.`;
        const last = input.summary?.trim() ? `\n\nThe agent's last message:\n\n${input.summary.trim().slice(0, 3000)}` : '';
        try {
          this.svc.release(agentActor, key, { note: why + last });
        } catch {
          /* the claim went meanwhile */
        }
        if (state === 'succeeded') {
          state = 'failed';
          reason = 'no_handoff';
        }
      }
      const reviewed = i.status === 'review' && (this.db.prepare('SELECT 1 FROM reviews WHERE issue_id = ? AND requested_by = ? AND requested_at >= ?').get(i.id, r.agent_user_id, since) as Row | undefined);
      const change = this.db.prepare(`SELECT id FROM changes WHERE issue_id = ? AND state <> 'closed' AND (author_id = ? OR updated_at >= ?) ORDER BY id DESC`).get(i.id, r.agent_user_id, since) as Row | undefined;
      const handoff = this.db.prepare("SELECT 1 FROM notes WHERE issue_id = ? AND author_id = ? AND kind = 'handoff' AND created_at >= ?").get(i.id, r.agent_user_id, since) as Row | undefined;
      changeId = change && !hits.length ? (change.id as number) : null;
      outcome = hits.length ? 'released' : reviewed ? 'review_requested' : changeId ? 'change_opened' : handoff || held ? 'released' : 'none';
      if (outcome === 'released' || outcome === 'none') this.restoreIssue(r, agentActor);
      tag = (state === 'failed' || state === 'timed_out') && ATTENTION.has(reason ?? state);
      if (tag) this.svc.addTag(agentActor, i.id, RUNNER_FAILED_TAG);
      const usage = { ...(JSON.parse(r.usage || '{}') as Row), ...(input.usage ?? {}) };
      const mins = Math.max(1, Math.round((this.now().getTime() - new Date(r.started_at ?? r.created_at).getTime()) / 60_000));
      const cost = typeof usage.cost_usd === 'number' ? `, US$${usage.cost_usd.toFixed(2)}` : '';
      const said: Record<string, string> = {
        review_requested: 'change opened and review requested', change_opened: 'change opened', released: 'handed back with a note', none: 'nothing handed on',
      };
      this.svc.chat.postIssueStatus(agentActor, i.id, `Run ${r.id} by ${agentActor.username} ${state.replace('_', ' ')} after ${mins} min${cost}: ${said[outcome]}${reason && state !== 'succeeded' ? ` (${reason})` : ''}. Log: /runs/${r.id}`);
    }
    const usage = { ...(JSON.parse(r.usage || '{}') as Row), ...(input.usage ?? {}) };
    this.db
      .prepare(
        `UPDATE runs SET state = ?, reason = ?, reason_detail = COALESCE(?, reason_detail), outcome = ?, exit_code = ?, usage = ?, summary = ?, head_sha = COALESCE(?, head_sha),
           change_id = COALESCE(?, change_id), phase = NULL, finished_at = ? WHERE id = ?`,
      )
      .run(state, reason, detail, outcome, input.exit_code ?? null, JSON.stringify(usage), input.summary ? input.summary.slice(0, 4096) : null, input.head_sha ?? null, changeId, now, r.id);
    this.revokeRunToken(r);
    this.svc.runEvent(agentActor, r.project_id, r.issue_id ?? null, 'run_finished', { run: r.id, state, outcome, ...(reason ? { reason } : {}), ...(tag ? { tagged: RUNNER_FAILED_TAG } : {}) });
  }

  /** A work run that ended without a change: put the issue's status and handler back as they were before it. */
  private restoreIssue(r: Row, actor: Actor) {
    if (r.job !== 'work' || !r.issue_id || !r.prior_status || !r.set_status) return;
    this.svc.restoreAfterRun(actor, r.issue_id, { status: r.prior_status, handler_id: r.prior_handler_id ?? null }, { status: r.set_status, handler_id: r.set_handler_id ?? null });
  }

  /** A run ended by the sweep: release a claim it still holds (with a note) and restore the issue. */
  private handBack(r: Row, actor: Actor, why: string) {
    if (r.job !== 'work' || !r.issue_id) return;
    const i = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(r.issue_id) as Row;
    if (i.claim_user_id === r.agent_user_id && i.claim_expires_at > this.ts() && i.status !== 'review') {
      try {
        this.svc.release(actor, `${i.project_key}-${i.number}`, { note: why });
      } catch {
        /* the claim went meanwhile */
      }
    }
    if (i.status !== 'review') this.restoreIssue(r, actor);
  }

  private revokeRunToken(r: Row) {
    if (!r.token_id) return;
    this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(this.ts(), r.token_id);
    if (r.agent_user_id) this.svc.git.revokeFor(r.agent_user_id, r.token_id);
  }

  // ---------------------------------------------------------------- sweep and the assigner

  /** Runs whose runner stopped answering are failed (runner_lost); their claims lapse on their own. */
  private sweepLost() {
    const cutoff = new Date(this.now().getTime() - LOST_MS).toISOString();
    const lost = this.db.prepare(`SELECT * FROM runs WHERE state IN ${RUNNING} AND COALESCE(last_heartbeat_at, started_at) < ?`).all(cutoff) as Row[];
    for (const r of lost) {
      const who = this.userById(r.agent_user_id);
      this.finalizeLost(r, who ? this.svc.actorForUser(who) : null);
    }
    // A runner that heartbeats but never stopped its run at the deadline: its token has expired by now anyway.
    const late = new Date(this.now().getTime() - TOKEN_GRACE_MS).toISOString();
    for (const r of this.db.prepare(`SELECT * FROM runs WHERE state IN ${RUNNING} AND deadline_at < ?`).all(late) as Row[]) {
      this.db.prepare("UPDATE runs SET state = 'timed_out', reason = 'timed_out', reason_detail = 'Still running past its deadline', outcome = 'none', phase = NULL, finished_at = ? WHERE id = ?").run(this.ts(), r.id);
      this.revokeRunToken(r);
      const who = this.userById(r.agent_user_id);
      if (who) this.handBack(r, this.svc.actorForUser(who), `Run ${r.id} was still running past its deadline and was ended.`);
    }
    return lost.length;
  }

  private finalizeLost(r: Row, actor: Actor | null) {
    const now = this.ts();
    this.db.prepare("UPDATE runs SET state = 'failed', reason = 'runner_lost', reason_detail = 'No heartbeat from the runner for 5 minutes', outcome = 'none', phase = NULL, finished_at = ? WHERE id = ?").run(now, r.id);
    this.revokeRunToken(r);
    if (actor) this.handBack(r, actor, `Run ${r.id} lost its runner (no heartbeat for 5 minutes).`);
    if (actor) this.svc.runEvent(actor, r.project_id, r.issue_id ?? null, 'run_finished', { run: r.id, state: 'failed', reason: 'runner_lost' });
  }

  /** Every minute: lost runs, each project's assigner when it is due, and scheduled runs whose slot has come (DF-44). */
  sweep() {
    tx(this.db, () => this.sweepLost());
    for (const p of this.db.prepare("SELECT id FROM projects WHERE archived = 0 AND runner_settings LIKE '%assigner%'").all() as Row[]) this.maybeDispatch(p.id, 'schedule');
    this.schedules.tick();
  }

  startSweeps(everyMs = 60_000) {
    if (this.sweepTimer) return;
    // On start-up, at once: a slot missed while the server was down fires now if it is recent enough (catch-up window).
    setTimeout(() => {
      try {
        this.schedules.tick();
      } catch {
        /* the minute sweep tries again */
      }
    }, 0).unref?.();
    this.sweepTimer = setInterval(() => {
      try {
        this.sweep();
      } catch {
        /* next minute */
      }
    }, everyMs);
    this.sweepTimer.unref?.();
  }
  stopSweeps() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  /**
   * Queue a dispatch run for the project's assigner when it is due (every N minutes, or when a run slot frees), unless
   * runs are paused, no slot is free, nothing is eligible or a dispatch run is already live. Returns the run id queued.
   */
  maybeDispatch(projectId: number, why: 'schedule' | 'slot' | 'manual'): number | null {
    return tx(this.db, () => {
      const p = this.db.prepare('SELECT * FROM projects WHERE id = ? AND archived = 0').get(projectId) as Row | undefined;
      if (!p) return null;
      const s = this.settingsOf(p);
      if (!s.enabled || !s.assigner.enabled || !s.assigner.username || this.paused()) return null;
      const u = this.user(s.assigner.username);
      if (!u || u.kind !== 'agent') return null;
      if (this.db.prepare(`SELECT 1 FROM runs WHERE project_id = ? AND job = 'dispatch' AND state IN ${LIVE}`).get(p.id)) return null;
      const last = this.db.prepare("SELECT max(created_at) AS at FROM runs WHERE project_id = ? AND job = 'dispatch'").get(p.id) as Row;
      const gap = why === 'schedule' ? s.assigner.every_minutes * 60_000 : why === 'slot' ? 2 * 60_000 : 0;
      if (last.at && this.now().getTime() - new Date(last.at).getTime() < gap) return null;
      if (this.slots(p, s).free <= 0) return null;
      if (!this.eligibleRows(p, s, 1).length) return null;
      const adapter = s.adapters[0]!;
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO runs (public_id, project_id, issue_id, job, adapter, model, state, trigger, requested_by, request_reason, budget, created_at)
             VALUES (?, ?, NULL, 'dispatch', ?, ?, 'queued', 'schedule', NULL, ?, ?, ?)`,
          )
          .run(randomUUID(), p.id, adapter, s.assigner.model, why === 'slot' ? 'A run slot freed' : why === 'manual' ? 'Started by hand' : `Every ${s.assigner.every_minutes} minutes`, JSON.stringify({ max_minutes: 10 }), this.ts())
          .lastInsertRowid,
      );
      this.svc.runEvent(this.svc.actorForUser(u), p.id, null, 'run_queued', { run: id, job: 'dispatch', trigger: why });
      return id;
    });
  }

  /** Start the project's assigner now (a project manager), whatever its schedule. */
  dispatchNow(actor: Actor, key: string) {
    this.svc.need(actor, 'write');
    this.svc.refuseRunToken(actor, 'start the assigner');
    const p = this.svc.projectFor(actor, key);
    if (!actor.isAdmin && this.svc.roleLevel(actor, p.id) < ROLES.manager) throw forbidden(`Starting the assigner needs the manager role on ${p.key}`);
    const s = this.settingsOf(p);
    if (!s.assigner.username) throw conflict('NO_ASSIGNER', `${p.key} has no assigner`, 'Set one under Setup → Agent runs.');
    const id = this.maybeDispatch(p.id, 'manual');
    if (!id) throw conflict('DISPATCH_SKIPPED', 'The assigner was not started', this.paused() ? 'Runs are paused.' : 'It is off, already running, no run slot is free, or nothing is eligible.');
    return { run: this.dto(this.runRow(id), actor) };
  }

  // ---------------------------------------------------------------- views

  private runnerDto(r: Row, nowMs: number) {
    const seen = r.last_seen_at ? new Date(r.last_seen_at).getTime() : 0;
    const live = (this.db.prepare(`SELECT count(*) AS n FROM runs WHERE runner_id = ? AND state IN ${RUNNING}`).get(r.id) as Row).n as number;
    return {
      name: r.name as string, version: (r.version ?? null) as string | null, adapters: JSON.parse(r.adapters || '[]') as string[], max: r.max_concurrency as number,
      executor: (r.executor ?? null) as string | null, state: r.state as string, last_seen_at: (r.last_seen_at ?? null) as string | null,
      up: !!seen && nowMs - seen <= RUNNER_LIVE_MS, live,
    };
  }

  dto(r: Row, actor?: Actor) {
    const now = this.now().getTime();
    const p = this.db.prepare('SELECT key FROM projects WHERE id = ?').get(r.project_id) as Row;
    const issue = r.issue_id ? (this.db.prepare('SELECT number, summary, status FROM issues WHERE id = ?').get(r.issue_id) as Row) : null;
    const name = (id: number | null | undefined) => (id ? (((this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as Row | undefined)?.username ?? null) as string | null) : null);
    const runner = r.runner_id ? ((this.db.prepare('SELECT name FROM runners WHERE id = ?').get(r.runner_id) as Row | undefined)?.name ?? null) : null;
    const change = r.change_id ? (this.db.prepare('SELECT id, url, state FROM changes WHERE id = ?').get(r.change_id) as Row | undefined) : undefined;
    const sched = r.schedule_id ? (this.db.prepare('SELECT id, name, kind FROM run_schedules WHERE id = ?').get(r.schedule_id) as Row | undefined) : undefined;
    const usage = JSON.parse(r.usage || '{}') as Row;
    const budget = JSON.parse(r.budget || '{}') as Row;
    const start = r.started_at ? new Date(r.started_at).getTime() : null;
    const end = r.finished_at ? new Date(r.finished_at).getTime() : now;
    const live = LIVE_RUN_STATES.includes(r.state);
    let can = { stop: false, log: false };
    if (actor) {
      const level = this.svc.roleLevel(actor, r.project_id);
      const s = this.settingsOf(this.db.prepare('SELECT runner_settings FROM projects WHERE id = ?').get(r.project_id) as Row);
      const granted = s.start_runs.some((n) => n.toLowerCase() === actor.username.toLowerCase());
      const writer = actor.scopes.includes('write') && !(actor.run && actor.run.job !== 'dispatch');
      can = { stop: live && writer && (actor.isAdmin || level >= ROLES.manager || r.requested_by === actor.id || granted), log: level >= ROLES.developer || actor.run?.id === r.id };
    }
    return {
      id: r.id as number,
      public_id: r.public_id as string,
      project: p.key as string,
      issue: issue ? { key: `${p.key}-${issue.number}`, summary: issue.summary as string, status: issue.status as string } : null,
      job: r.job as LeasedRun['job'],
      schedule: sched ? { id: sched.id as number, name: sched.name as string, kind: sched.kind as string } : null,
      adapter: r.adapter as string,
      model: (r.model ?? null) as string | null,
      state: r.state as string,
      live,
      phase: (r.phase ?? null) as string | null,
      reason: (r.reason ?? null) as string | null,
      reason_detail: (r.reason_detail ?? null) as string | null,
      outcome: (r.outcome ?? null) as string | null,
      trigger: r.trigger as string,
      started_by: name(r.requested_by),
      started_by_kind: r.requested_by ? ((this.userById(r.requested_by)?.kind ?? null) as string | null) : null,
      request_reason: (r.request_reason ?? '') as string,
      agent: name(r.agent_user_id),
      runner,
      attempt: r.attempt as number,
      branch: (r.branch ?? null) as string | null,
      change: change ? { id: change.id as number, url: change.url as string, state: change.state as string } : null,
      budget: { max_minutes: (budget.max_minutes ?? null) as number | null, max_usd: (budget.max_usd ?? null) as number | null },
      usage,
      cost_usd: typeof usage.cost_usd === 'number' ? (usage.cost_usd as number) : null,
      cost_aud: typeof usage.cost_usd === 'number' ? Math.round((usage.cost_usd as number) * this.audPerUsd() * 100) / 100 : null,
      exit_code: (r.exit_code ?? null) as number | null,
      summary: (r.summary ?? null) as string | null,
      log_bytes: r.log_bytes as number,
      log_truncated: !!r.log_truncated,
      cancel_requested: !!r.cancel_requested_at,
      cancel_requested_by: name(r.cancel_requested_by),
      created_at: r.created_at as string,
      started_at: (r.started_at ?? null) as string | null,
      finished_at: (r.finished_at ?? null) as string | null,
      deadline_at: (r.deadline_at ?? null) as string | null,
      last_heartbeat_at: (r.last_heartbeat_at ?? null) as string | null,
      elapsed_seconds: start ? Math.max(0, Math.round((end - start) / 1000)) : 0,
      can,
    };
  }

  /** Failed runs that need a person, for Waiting on you: open issues tagged runner-failed, for their managers and whoever started the run. */
  waiting(actor: Actor, projectIds: number[], limit: number) {
    if (!projectIds.length) return [];
    const roles = this.svc.roles(actor);
    const marks = projectIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT r.*, i.number, i.summary, i.status, p.key AS project_key FROM runs r JOIN issues i ON i.id = r.issue_id JOIN projects p ON p.id = r.project_id
         WHERE r.id = (SELECT max(x.id) FROM runs x WHERE x.issue_id = r.issue_id AND x.job = 'work') AND r.project_id IN (${marks})
           AND r.state IN ('failed','timed_out') AND i.status NOT IN ('resolved','closed')
           AND EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id AND t.name = ?)
         ORDER BY r.finished_at DESC LIMIT ?`,
      )
      .all(...projectIds, RUNNER_FAILED_TAG, limit * 2) as Row[];
    return rows
      .filter((r) => r.requested_by === actor.id || (roles.get(r.project_id) ?? 0) >= ROLES.manager)
      .slice(0, limit)
      .map((r) => ({
        key: `${r.project_key}-${r.number}`, project: r.project_key as string, summary: r.summary as string, status: r.status as string,
        run: r.id as number, state: r.state as string, reason: (r.reason ?? null) as string | null, detail: (r.reason_detail ?? null) as string | null, finished_at: r.finished_at as string,
      }));
  }

  /** What the Factory's Act stage shows about runs in a project. */
  factory(projectId: number) {
    const nowMs = this.now().getTime();
    const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as Row;
    const s = this.settingsOf(p);
    const runners = (this.db.prepare('SELECT * FROM runners WHERE archived_at IS NULL ORDER BY name').all() as Row[]).map((r) => this.runnerDto(r, nowMs));
    const up = runners.filter((r) => r.up);
    const last = runners.map((r) => r.last_seen_at).filter(Boolean).sort().pop() ?? null;
    const paused = this.paused();
    const live = (this.db.prepare(`SELECT * FROM runs WHERE project_id = ? AND state IN ${LIVE} ORDER BY id`).all(projectId) as Row[]).map((r) => this.dto(r));
    const today = this.dayOf(this.now());
    const recent = (this.db.prepare(`SELECT * FROM runs WHERE project_id = ? AND job IN ${SLOT_JOBS} AND created_at >= ?`).all(projectId, new Date(nowMs - 50 * 3600_000).toISOString()) as Row[]).filter(
      (r) => this.dayOf(new Date(r.created_at)) === today,
    );
    const cost = recent.reduce((t, r) => t + (Number((JSON.parse(r.usage || '{}') as Row).cost_usd) || 0), 0);
    let status: 'live' | 'offline' = 'live';
    let reason: string | undefined;
    if (!runners.length) {
      status = 'offline';
      reason = 'No runner registered: an administrator creates one (dragonfly create-runner NAME) and starts dfly runner on a machine with Docker.';
    } else if (!up.length) {
      status = 'offline';
      reason = `No runner has checked in for over ${RUNNER_LIVE_MS / 60_000} minutes${last ? ` (last: ${runners.find((r) => r.last_seen_at === last)?.name} at ${last})` : ''}. Runs wait in the queue until one does.`;
    } else if (paused) reason = 'Paused: no new run starts until an administrator resumes runs.';
    const lastDispatch = this.db.prepare("SELECT max(created_at) AS at FROM runs WHERE project_id = ? AND job = 'dispatch'").get(projectId) as Row;
    return {
      status,
      ...(reason ? { reason } : {}),
      paused,
      enabled: s.enabled,
      runners: runners.map((r) => ({ name: r.name, last_seen_at: r.last_seen_at, up: r.up, live: r.live, max: r.max, version: r.version })),
      max_concurrent: this.globalMax(),
      queued: live.filter((r) => r.state === 'queued'),
      running: live.filter((r) => r.state !== 'queued'),
      today: {
        runs: recent.filter((r) => r.started_at || LIVE_RUN_STATES.includes(r.state)).length,
        limit: s.max_runs_per_day,
        succeeded: recent.filter((r) => r.state === 'succeeded').length,
        failed: recent.filter((r) => ['failed', 'timed_out'].includes(r.state)).length,
        cost_usd: Math.round(cost * 100) / 100,
        cost_aud: Math.round(cost * this.audPerUsd() * 100) / 100,
      },
      assigner: s.assigner.username
        ? {
            username: s.assigner.username, enabled: s.assigner.enabled, every_minutes: s.assigner.every_minutes,
            last_dispatch_at: (lastDispatch.at ?? null) as string | null,
          }
        : null,
      next_schedule: this.schedules.nextInProject(projectId),
    };
  }

  /** For the Factory loops: the live work run (if any) behind each claimed issue, by issue id. */
  liveByIssue(projectId: number): Map<number, ReturnType<RunService['dto']>> {
    const out = new Map<number, ReturnType<RunService['dto']>>();
    for (const r of this.db.prepare(`SELECT * FROM runs WHERE project_id = ? AND job = 'work' AND state IN ${RUNNING}`).all(projectId) as Row[]) out.set(r.issue_id, this.dto(r));
    return out;
  }

  /** Server command: make (or reuse) a runner user and give it a runner token. */
  createRunner(name: string, days?: number) {
    let u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(name) as Row | undefined;
    if (!u) {
      this.svc.createUser(null, { username: name, kind: 'agent', is_admin: false, display_name: `Runner ${name}` });
      u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(name) as Row;
    } else if (u.kind !== 'agent') throw invalid('username', `${name} is a person`, 'A runner is an agent user; pick another name.');
    const token = this.svc.createToken(null, { username: name, name: 'runner', scopes: ['runner'], expires_in_days: days });
    return { runner: name, token };
  }
}

function roleNameOf(level: number) {
  if (level >= 90) return 'admin';
  const names = Object.entries(ROLES).sort((a, b) => a[1] - b[1]);
  let best = 'viewer';
  for (const [n, v] of names) if (v <= level) best = n;
  return best;
}
