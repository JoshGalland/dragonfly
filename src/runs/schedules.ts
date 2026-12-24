// Scheduled runs (DF-44): a project manager sets schedules (a job kind, a time of day in a time zone, days of the
// week); the server queues a run when one is due. Every minute the runner sweep calls tick(), and once at start-up:
//
//   for each enabled schedule: the slots due since max(active_since, the last slot recorded), oldest first
//     older than the catch-up window (6 h) ─> recorded missed (the server was down at the time)
//     the latest, inside the window ──────────> guards: paused, runs off, a live run of this schedule, today's limit,
//                                               no agent to act as, an unknown job kind ─> recorded refused (reason)
//                                               else a run is queued (job scheduled, no ticket) and the slot records it
//
// A slot row is inserted before anything else, under a unique key (schedule, slot instant), inside one transaction:
// two ticks, two processes or a restart can't queue the same slot twice, and a refused slot isn't retried.
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { tx, type DB } from '../db.js';
import { ROLES } from '../enums.js';
import { conflict, forbidden, invalid, notFound } from '../errors.js';
import type { Actor, Service } from '../service.js';
import { WEEKDAYS, nextSlot, slotsBetween, validTimeZone, type ScheduleTiming, type Weekday } from './clock.js';
import { abilitiesOf, jobKind, jobKinds } from './jobs.js';
import type { ProjectRunnerSettings, RunService } from './service.js';
import type * as R from './schemas.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

/** A slot missed while the server was down still fires on start-up when it is at most this old. */
export const CATCH_UP_MS = 6 * 3600_000;
const LIVE = `('queued','starting','running')`;
const RUNNING = `('starting','running')`;

export interface TickResult {
  schedule: number;
  slot_at: string;
  local_time: string;
  outcome: 'queued' | 'refused' | 'missed';
  reason: string | null;
  run: number | null;
}

export class ScheduleService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
    private runs: RunService,
  ) {}

  private ts() {
    return this.now().toISOString();
  }

  row(id: number | null | undefined): Row | null {
    return id ? ((this.db.prepare('SELECT * FROM run_schedules WHERE id = ?').get(id) as Row | undefined) ?? null) : null;
  }

  private timing(r: Row): ScheduleTiming {
    let days: Weekday[] = [];
    try {
      days = (JSON.parse(r.days || '[]') as string[]).filter((d): d is Weekday => (WEEKDAYS as readonly string[]).includes(d));
    } catch {
      days = [];
    }
    return { time: r.time_of_day, time_zone: r.time_zone, days };
  }

  private user(name: string): Row | undefined {
    return this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE AND disabled = 0').get(name) as Row | undefined;
  }
  private userById(id: number | null | undefined): Row | undefined {
    return id ? (this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined) : undefined;
  }
  private roleOf(u: Row, projectId: number) {
    return this.svc.roleLevel(this.svc.actorForUser(u), projectId);
  }

  /** The agent users a schedule may act as: its own agent, else the project's pool. Each needs a role on the project. */
  private candidates(sched: Row, p: Row, s: ProjectRunnerSettings): { users: Row[]; why: string | null } {
    if (sched.agent) {
      const u = this.user(sched.agent);
      if (!u || u.kind !== 'agent') return { users: [], why: `${sched.agent} is not an agent user` };
      if (!this.roleOf(u, p.id)) return { users: [], why: `${sched.agent} has no role on ${p.key}` };
      return { users: [u], why: null };
    }
    const users = s.pool.map((n) => this.user(n)).filter((u): u is Row => !!u && u.kind === 'agent' && this.roleOf(u, p.id) > 0);
    return { users, why: users.length ? null : `${p.key} has no agent users in its pool for scheduled runs to act as` };
  }

  /** At lease: the agent user a queued scheduled run acts as, null while they are all busy, or why it can't run. */
  agentFor(q: Row, p: Row, s: ProjectRunnerSettings): { agent: Row | null } | { end: { reason: string; detail: string } } {
    const sched = this.row(q.schedule_id);
    if (!sched || sched.archived_at || !sched.enabled) return { end: { reason: 'schedule_off', detail: 'The schedule was turned off or archived' } };
    if (!jobKind(sched.kind)) return { end: { reason: 'unknown_kind', detail: `This server has no job kind ${sched.kind}` } };
    const c = this.candidates(sched, p, s);
    if (!c.users.length) return { end: { reason: 'no_agent', detail: c.why ?? 'No agent user to act as' } };
    const busy = new Set((this.db.prepare(`SELECT agent_user_id FROM runs WHERE state IN ${RUNNING} AND agent_user_id IS NOT NULL`).all() as Row[]).map((r) => r.agent_user_id as number));
    return { agent: c.users.find((u) => !busy.has(u.id)) ?? null };
  }

  /** The brief for a leased scheduled run, from its job kind's context builder. */
  contextFor(q: Row, sched: Row, p: Row, agentActor: Actor, agentName: string, minutes: number): string {
    const kind = jobKind(sched.kind)!;
    const slot = this.db.prepare('SELECT local_time FROM run_schedule_slots WHERE run_id = ?').get(q.id) as Row | undefined;
    let options: Row = {};
    try {
      options = JSON.parse(sched.options || '{}');
    } catch {
      options = {};
    }
    return kind.context({
      run: { id: q.id, minutes, agent: agentName },
      schedule: { id: sched.id, name: sched.name, kind: sched.kind, prompt: sched.prompt ?? '', time: sched.time_of_day, time_zone: sched.time_zone, options },
      slot: slot?.local_time ?? null,
      project: this.svc.getProject(agentActor, p.key),
      actor: agentActor,
      abilities: abilitiesOf(sched.kind),
      svc: this.svc,
    });
  }

  // ---------------------------------------------------------------- firing

  /** Queue the runs whose slot has come, record missed and refused slots. Safe to call any number of times. */
  tick(): TickResult[] {
    const out: TickResult[] = [];
    const rows = this.db
      .prepare('SELECT s.id FROM run_schedules s JOIN projects p ON p.id = s.project_id WHERE s.enabled = 1 AND s.archived_at IS NULL AND p.archived = 0 ORDER BY s.id')
      .all() as Row[];
    for (const r of rows) {
      try {
        out.push(...tx(this.db, () => this.fire(r.id)));
      } catch {
        /* one broken schedule doesn't stop the others; the next tick tries again */
      }
    }
    return out;
  }

  private fire(id: number): TickResult[] {
    const sched = this.row(id);
    if (!sched || !sched.enabled || sched.archived_at) return [];
    const nowMs = this.now().getTime();
    const last = (this.db.prepare('SELECT max(slot_at) AS at FROM run_schedule_slots WHERE schedule_id = ?').get(id) as Row).at as string | null;
    const from = Math.max(new Date(sched.active_since).getTime(), last ? new Date(last).getTime() : -Infinity);
    const due = slotsBetween(this.timing(sched), from, nowMs);
    const out: TickResult[] = [];
    due.forEach((slot, i) => {
      const at = new Date(slot.at).toISOString();
      const claim = this.db
        .prepare("INSERT INTO run_schedule_slots (schedule_id, slot_at, local_time, outcome, created_at) VALUES (?, ?, ?, 'pending', ?) ON CONFLICT (schedule_id, slot_at) DO NOTHING")
        .run(id, at, slot.local, this.ts());
      if (!claim.changes) return; // another tick has it
      const record = (outcome: TickResult['outcome'], reason: string | null, detail: string | null, run: number | null = null) => {
        this.db.prepare('UPDATE run_schedule_slots SET outcome = ?, reason = ?, detail = ?, run_id = ? WHERE schedule_id = ? AND slot_at = ?').run(outcome, reason, detail, run, id, at);
        out.push({ schedule: id, slot_at: at, local_time: slot.local, outcome, reason, run });
      };
      if (nowMs - slot.at > CATCH_UP_MS || i < due.length - 1) {
        record('missed', 'server_down', `Due at ${slot.local} ${sched.time_zone}; the server wasn't running then, and it is more than ${CATCH_UP_MS / 3600_000} hours ago`);
        return;
      }
      const refusal = this.refusal(sched);
      if (refusal) {
        record('refused', refusal.code, refusal.message);
        return;
      }
      record('queued', null, null, this.queue(sched, slot.local));
    });
    return out;
  }

  /** Why a due slot can't queue a run now (null: it can). */
  private refusal(sched: Row): { code: string; message: string } | null {
    const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(sched.project_id) as Row;
    const s = this.runs.settingsOf(p);
    if (this.runs.paused()) return { code: 'paused', message: 'Runs were paused (an administrator resumes them on the Runs page)' };
    if (!s.enabled) return { code: 'runs_off', message: `Agent runs are off in ${p.key}` };
    const live = this.db.prepare(`SELECT id FROM runs WHERE schedule_id = ? AND state IN ${LIVE}`).get(sched.id) as Row | undefined;
    if (live) return { code: 'live_run', message: `Run ${live.id} from this schedule is still going` };
    const today = this.runs.todayCount(p.id);
    if (today >= s.max_runs_per_day) return { code: 'daily_limit', message: `${p.key} has started ${today} run(s) today, its limit (${s.max_runs_per_day})` };
    if (!jobKind(sched.kind)) return { code: 'unknown_kind', message: `This server has no job kind ${sched.kind}` };
    const c = this.candidates(sched, p, s);
    if (!c.users.length) return { code: 'no_agent', message: c.why ?? 'No agent user to act as' };
    return null;
  }

  private queue(sched: Row, local: string): number {
    const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(sched.project_id) as Row;
    const s = this.runs.settingsOf(p);
    const adapter = sched.adapter && s.adapters.includes(sched.adapter) ? sched.adapter : s.adapters[0]!;
    const minutes = Math.min(sched.max_minutes ?? s.max_minutes, s.max_minutes);
    const reason = `Schedule "${sched.name}": ${local} ${sched.time_zone}`;
    const id = Number(
      this.db
        .prepare(
          `INSERT INTO runs (public_id, project_id, issue_id, job, adapter, model, state, trigger, requested_by, request_reason, budget, created_at, schedule_id)
           VALUES (?, ?, NULL, 'scheduled', ?, ?, 'queued', 'schedule', NULL, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), p.id, adapter, sched.model ?? s.model, reason, JSON.stringify({ max_minutes: minutes, max_usd: s.max_usd }), this.ts(), sched.id)
        .lastInsertRowid,
    );
    const by = this.userById(sched.created_by);
    if (by) this.svc.runEvent(this.svc.actorForUser(by), p.id, null, 'run_queued', { run: id, job: 'scheduled', trigger: 'schedule', reason: sched.name, schedule: sched.id });
    return id;
  }

  // ---------------------------------------------------------------- reading

  private nextOf(r: Row): { at: string; local: string } | null {
    if (!r.enabled || r.archived_at) return null;
    const after = Math.max(this.now().getTime(), new Date(r.active_since).getTime());
    const n = nextSlot(this.timing(r), after);
    return n ? { at: new Date(n.at).toISOString(), local: n.local } : null;
  }

  /** The Factory's Act stage: the next scheduled run in a project, or null. */
  nextInProject(projectId: number): { id: number; name: string; kind: string; due_at: string; local_time: string; time_zone: string } | null {
    let best: { id: number; name: string; kind: string; due_at: string; local_time: string; time_zone: string } | null = null;
    for (const r of this.db.prepare('SELECT * FROM run_schedules WHERE project_id = ? AND enabled = 1 AND archived_at IS NULL').all(projectId) as Row[]) {
      const n = this.nextOf(r);
      if (n && (!best || n.at < best.due_at)) best = { id: r.id, name: r.name, kind: r.kind, due_at: n.at, local_time: n.local, time_zone: r.time_zone };
    }
    return best;
  }

  private canEdit(actor: Actor, projectId: number) {
    return !actor.run && actor.scopes.includes('write') && (actor.isAdmin || this.svc.roleLevel(actor, projectId) >= ROLES.manager) && !(actor.kind === 'agent' && this.svc.knowledge.directBelow(projectId));
  }

  private slotDto(s: Row) {
    const run = s.run_id ? (this.db.prepare('SELECT * FROM runs WHERE id = ?').get(s.run_id) as Row | undefined) : undefined;
    return {
      slot_at: s.slot_at as string, local_time: s.local_time as string, outcome: s.outcome as string, reason: (s.reason ?? null) as string | null, detail: (s.detail ?? null) as string | null,
      run: run ? { id: run.id as number, state: run.state as string, outcome: (run.outcome ?? null) as string | null, finished_at: (run.finished_at ?? null) as string | null } : null,
    };
  }

  dto(r: Row, actor: Actor) {
    const p = this.db.prepare('SELECT key FROM projects WHERE id = ?').get(r.project_id) as Row;
    const next = this.nextOf(r);
    const slot = this.db.prepare('SELECT * FROM run_schedule_slots WHERE schedule_id = ? ORDER BY slot_at DESC LIMIT 1').get(r.id) as Row | undefined;
    const last = this.db.prepare('SELECT * FROM runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1').get(r.id) as Row | undefined;
    let options: Row = {};
    try {
      options = JSON.parse(r.options || '{}');
    } catch {
      options = {};
    }
    return {
      id: r.id as number,
      project: p.key as string,
      name: r.name as string,
      kind: r.kind as string,
      prompt: (r.prompt ?? '') as string,
      time: r.time_of_day as string,
      time_zone: r.time_zone as string,
      days: this.timing(r).days,
      enabled: !!r.enabled,
      archived: !!r.archived_at,
      agent: (r.agent ?? null) as string | null,
      adapter: (r.adapter ?? null) as string | null,
      model: (r.model ?? null) as string | null,
      max_minutes: (r.max_minutes ?? null) as number | null,
      options,
      abilities: abilitiesOf(r.kind),
      next_due_at: next?.at ?? null,
      next_due_local: next?.local ?? null,
      last_slot: slot ? this.slotDto(slot) : null,
      last_run: last ? this.runs.dto(last, actor) : null,
      created_by: (this.userById(r.created_by)?.username ?? null) as string | null,
      created_at: r.created_at as string,
      updated_at: r.updated_at as string,
      can_edit: this.canEdit(actor, r.project_id),
    };
  }

  /** A project's schedules (anyone who can see the project), with the job kinds this server has. */
  list(actor: Actor, key: string, q: In<typeof R.SchedulesQuery> = {}) {
    this.svc.need(actor, 'read');
    const p = this.svc.projectFor(actor, key);
    const rows = this.db.prepare(`SELECT * FROM run_schedules WHERE project_id = ? ${q.archived ? '' : 'AND archived_at IS NULL'} ORDER BY archived_at IS NOT NULL, time_of_day, id`).all(p.id) as Row[];
    return {
      project: p.key as string,
      time_zone: this.runs.timeZone(),
      catch_up_hours: CATCH_UP_MS / 3600_000,
      kinds: jobKinds().map((k) => ({ kind: k.kind, label: k.label, description: k.description, needs_prompt: k.needs_prompt, abilities: abilitiesOf(k.kind), options: k.options ?? [] })),
      schedules: rows.map((r) => this.dto(r, actor)),
      can_edit: this.canEdit(actor, p.id),
    };
  }

  private visible(actor: Actor, id: number | string): Row {
    this.svc.need(actor, 'read');
    const r = /^\d+$/.test(String(id)) ? this.row(Number(id)) : null;
    if (!r || !this.svc.roleLevel(actor, r.project_id)) throw notFound('Schedule', String(id), 'List schedules with GET /api/v1/projects/{key}/schedules.');
    return r;
  }

  /** One schedule with its recent slots (what fired, what was refused and why, what was missed). */
  get(actor: Actor, id: string) {
    const r = this.visible(actor, id);
    const slots = (this.db.prepare('SELECT * FROM run_schedule_slots WHERE schedule_id = ? ORDER BY slot_at DESC LIMIT 30').all(r.id) as Row[]).map((s) => this.slotDto(s));
    return { schedule: this.dto(r, actor), slots };
  }

  // ---------------------------------------------------------------- writing (managers)

  private mayEdit(actor: Actor, p: Row) {
    this.svc.need(actor, 'write');
    this.svc.refuseRunToken(actor, 'change schedules');
    if (!actor.isAdmin && this.svc.roleLevel(actor, p.id) < ROLES.manager) throw forbidden(`You need the manager role on ${p.key} to change its schedules`);
    this.svc.knowledge.requirePersonWhereDirect(actor, p, 'the schedules');
  }

  private check(p: Row, v: { kind: string; prompt: string; time_zone: string; agent: string | null; adapter: string | null; max_minutes: number | null; options?: Row }) {
    const k = jobKind(v.kind);
    if (!k) throw invalid('kind', `There is no job kind ${v.kind}`, `Use one of: ${jobKinds().map((x) => x.kind).join(', ')}.`);
    for (const o of k.options ?? []) {
      const val = v.options?.[o.key];
      if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isInteger(val) || val < o.min || val > o.max))
        throw invalid('options', `${o.key} must be a whole number from ${o.min} to ${o.max}`, `${o.label}: ${o.hint}`);
    }
    if (k.needs_prompt && !v.prompt.trim()) throw invalid('prompt', 'A prompt schedule needs instructions', 'Write what the session should do, in Markdown.');
    if (!validTimeZone(v.time_zone)) throw invalid('time_zone', `'${v.time_zone}' is not a time zone`, 'Use an IANA name such as Australia/Sydney.');
    const s = this.runs.settingsOf(p);
    if (v.agent) {
      const u = this.user(v.agent);
      if (!u) throw notFound('User', v.agent, 'Create the agent user first (dragonfly create-user NAME --agent).');
      if (u.kind !== 'agent') throw invalid('agent', `${v.agent} is a person`, 'Scheduled runs act as agent users.');
      if (!this.roleOf(u, p.id)) throw invalid('agent', `${v.agent} has no role on ${p.key}`, 'Give it a role on the project first (viewer is enough: a scheduled run only reads and chats).');
    }
    if (v.adapter && !s.adapters.includes(v.adapter as never)) throw invalid('adapter', `${p.key} allows ${s.adapters.join(', ')}`, `Use one of: ${s.adapters.join(', ')}, or null for the default.`);
    if (v.max_minutes != null && v.max_minutes > s.max_minutes) throw invalid('max_minutes', `At most ${s.max_minutes} in ${p.key}`, "Lower it, or raise the project's max_minutes.");
  }

  private nameTaken(e: unknown, name: string): never {
    if (e instanceof Error && /UNIQUE constraint failed: run_schedules/.test(e.message)) throw conflict('SCHEDULE_NAME_TAKEN', `A schedule called "${name}" already exists in this project`, 'Pick another name (archived schedules keep theirs).');
    throw e;
  }

  create(actor: Actor, key: string, input: In<typeof R.CreateSchedule>) {
    const p = this.svc.projectFor(actor, key);
    this.mayEdit(actor, p);
    const v = {
      kind: input.kind, prompt: input.prompt, time_zone: input.time_zone ?? this.runs.timeZone(), agent: input.agent ?? null, adapter: input.adapter ?? null,
      max_minutes: input.max_minutes ?? null, options: (input.options ?? {}) as Row,
    };
    this.check(p, v);
    const days = WEEKDAYS.filter((d) => (input.days ?? WEEKDAYS).includes(d));
    const now = this.ts();
    const id = tx(this.db, () => {
      let id: number;
      try {
        id = Number(
          this.db
            .prepare(
              `INSERT INTO run_schedules (project_id, name, kind, prompt, time_of_day, time_zone, days, enabled, agent, adapter, model, max_minutes, options, active_since, created_by, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(p.id, input.name, v.kind, v.prompt, input.time, v.time_zone, JSON.stringify(days), input.enabled ? 1 : 0, v.agent, v.adapter, input.model ?? null, v.max_minutes, JSON.stringify(input.options ?? {}), now, actor.id, now, now)
            .lastInsertRowid,
        );
      } catch (e) {
        this.nameTaken(e, input.name);
      }
      this.svc.projectEvent(actor, p.id, 'schedule_created', 'schedule', null, input.name, { schedule: id });
      return id;
    });
    return this.dto(this.row(id)!, actor);
  }

  update(actor: Actor, id: string, input: In<typeof R.UpdateSchedule>) {
    const cur = this.visible(actor, id);
    const p = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(cur.project_id) as Row;
    this.mayEdit(actor, p);
    const next = {
      name: input.name ?? cur.name,
      kind: input.kind ?? cur.kind,
      prompt: input.prompt ?? cur.prompt,
      time: input.time ?? cur.time_of_day,
      time_zone: input.time_zone ?? cur.time_zone,
      days: input.days ? JSON.stringify(WEEKDAYS.filter((d) => input.days!.includes(d))) : cur.days,
      enabled: input.enabled === undefined ? !!cur.enabled : input.enabled,
      archived: input.archived === undefined ? !!cur.archived_at : input.archived,
      agent: input.agent === undefined ? cur.agent : input.agent,
      adapter: input.adapter === undefined ? cur.adapter : input.adapter,
      model: input.model === undefined ? cur.model : input.model,
      max_minutes: input.max_minutes === undefined ? cur.max_minutes : input.max_minutes,
      options: input.options === undefined ? cur.options : JSON.stringify(input.options),
    };
    this.check(p, { ...next, options: input.options ?? undefined });
    const now = this.ts();
    const firing = (r: { enabled: boolean; archived: boolean }) => r.enabled && !r.archived;
    // Slots before active_since never fire: turning a schedule back on, or moving its time, starts it afresh from now
    // (no catch-up for a slot that was due while it was off or at another time).
    const restart =
      (firing(next) && !firing({ enabled: !!cur.enabled, archived: !!cur.archived_at })) || next.time !== cur.time_of_day || next.time_zone !== cur.time_zone || next.days !== cur.days;
    tx(this.db, () => {
      try {
        this.db
          .prepare(
            `UPDATE run_schedules SET name = ?, kind = ?, prompt = ?, time_of_day = ?, time_zone = ?, days = ?, enabled = ?, archived_at = ?, agent = ?, adapter = ?, model = ?,
               max_minutes = ?, options = ?, active_since = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            next.name, next.kind, next.prompt, next.time, next.time_zone, next.days, next.enabled ? 1 : 0, next.archived ? (cur.archived_at ?? now) : null, next.agent ?? null,
            next.adapter ?? null, next.model ?? null, next.max_minutes ?? null, next.options, restart ? now : cur.active_since, now, cur.id,
          );
      } catch (e) {
        this.nameTaken(e, next.name);
      }
      const before = this.summary(cur);
      const after = this.summary(this.row(cur.id)!);
      if (JSON.stringify(before) !== JSON.stringify(after)) this.svc.projectEvent(actor, p.id, 'schedule_changed', 'schedule', before, after, { schedule: cur.id });
    });
    return this.dto(this.row(cur.id)!, actor);
  }

  /** What an event records about a schedule (the prompt only as its length: it can be long). */
  private summary(r: Row) {
    return {
      name: r.name, kind: r.kind, time: r.time_of_day, time_zone: r.time_zone, days: this.timing(r).days, enabled: !!r.enabled, archived: !!r.archived_at,
      agent: r.agent ?? null, adapter: r.adapter ?? null, model: r.model ?? null, max_minutes: r.max_minutes ?? null, prompt_chars: String(r.prompt ?? '').length,
    };
  }
}
