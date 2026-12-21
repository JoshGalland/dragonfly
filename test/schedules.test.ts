// Scheduled runs (DF-44): the migration, due-slot maths across time zones and daylight saving (Intl only), one run
// per slot (close ticks, a second process, a restart), the catch-up window and missed slots, the guards (pause, runs
// off, today's limit, a live run), what a scheduled run's token can do, a run with no ticket through the whole runner
// API, the REST surface, the Factory's next scheduled run and the job kind registry.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { instantOf, nextSlot, slotsBetween, validTimeZone } from '../src/runs/clock.js';
import { jobKind, registerJobKind, runAbility, scheduledPack } from '../src/runs/jobs.js';
import { ScheduleService } from '../src/runs/schedules.js';
import { Service } from '../src/service.js';
import { UNDO_SCHEDULES, setup } from './helpers.js';

const iso = (ms: number) => new Date(ms).toISOString();
const SYD = 'Australia/Sydney';
const EVERY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

async function world(opts: { settings?: Record<string, unknown> } = {}) {
  const logs = mkdtempSync(join(tmpdir(), 'dfly-runlogs-'));
  const ctx = await setup({ runLogsDir: logs });
  await ctx.member('run-1', 'developer');
  await ctx.member('run-2', 'developer');
  const dev = await ctx.member('dev', 'developer', 'human');
  const manager = await ctx.member('boss', 'manager', 'human');
  await ctx.asAdmin('POST', '/users', { username: 'curator', kind: 'agent' });
  await ctx.asAdmin('PUT', '/projects/YT/members', { username: 'curator', role: 'viewer' });
  await ctx.asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
  const runner = ctx.client(ctx.svc.runs.createRunner('runner-1').token.token);
  expect((await runner('POST', '/runner/register', { adapters: ['fake', 'claude'], max_concurrency: 3, executor: 'local', version: 'test' })).status).toBe(200);
  const set = await manager('PATCH', '/projects/YT/runner', { enabled: true, adapters: ['fake'], pool: ['run-1', 'run-2'], ...(opts.settings ?? {}) });
  expect(set.status).toBe(200);
  await ctx.asAdmin('PATCH', '/runner/settings', { time_zone: SYD });
  const at = (t: string) => void (ctx.clock.t = new Date(t).getTime());
  const tick = () => ctx.svc.runs.schedules.tick();
  const schedule = async (body: Record<string, unknown> = {}) => {
    const r = await manager('POST', '/projects/YT/schedules', { name: 'Nightly', time: '03:00', prompt: 'Read the open tickets and post a short digest in #yt.', ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  const lease = async () => (await runner('POST', '/runner/lease', {})).body;
  return { ...ctx, dev, manager, runner, at, tick, schedule, lease };
}

describe('migration 24', () => {
  it('adds schedules, their slots and runs.schedule_id to an existing database', async () => {
    const { db } = await setup();
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(29);
    db.exec(UNDO_SCHEDULES + 'PRAGMA user_version = 24;');
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('run_schedules','run_schedule_slots')").get()).toEqual({ n: 0 });
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(29);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('run_schedules','run_schedule_slots','runs_schedule','runs_one_scheduled')").get()).toEqual({ n: 4 });
    expect(db.prepare("SELECT count(*) AS n FROM pragma_table_info('runs') WHERE name = 'schedule_id'").get()).toEqual({ n: 1 });
  });
});

describe('due slots', () => {
  it('finds the instant of a local time in any zone', () => {
    expect(iso(instantOf({ y: 2026, m: 12, d: 20, hh: 3, mm: 0 }, SYD))).toBe('2026-12-19T16:00:00.000Z'); // AEDT, +11
    expect(iso(instantOf({ y: 2026, m: 7, d: 1, hh: 3, mm: 0 }, SYD))).toBe('2026-06-30T17:00:00.000Z'); // AEST, +10
    expect(iso(instantOf({ y: 2026, m: 12, d: 20, hh: 3, mm: 0 }, 'UTC'))).toBe('2026-12-20T03:00:00.000Z');
    expect(iso(instantOf({ y: 2026, m: 12, d: 20, hh: 23, mm: 45 }, 'America/New_York'))).toBe('2026-12-21T04:45:00.000Z');
    expect(iso(instantOf({ y: 2026, m: 12, d: 20, hh: 9, mm: 30 }, 'Asia/Kolkata'))).toBe('2026-12-20T04:00:00.000Z');
    expect(validTimeZone(SYD)).toBe(true);
    expect(validTimeZone('Mars/Olympus')).toBe(false);
  });

  it('a local time skipped by daylight saving fires once, after the jump; a repeated one fires once, at the first', () => {
    // Sydney 2026-10-04: 02:00 → 03:00. 02:30 doesn't exist: it fires at 03:30 AEDT.
    expect(iso(instantOf({ y: 2026, m: 10, d: 4, hh: 2, mm: 30 }, SYD))).toBe('2026-10-03T16:30:00.000Z');
    // Sydney 2026-04-05: 03:00 → 02:00. 02:30 happens twice: the first (AEDT).
    expect(iso(instantOf({ y: 2026, m: 4, d: 5, hh: 2, mm: 30 }, SYD))).toBe('2026-04-04T15:30:00.000Z');
    // New York 2026-03-08 (skip) and 2026-11-01 (repeat).
    expect(iso(instantOf({ y: 2026, m: 3, d: 8, hh: 2, mm: 30 }, 'America/New_York'))).toBe('2026-03-08T07:30:00.000Z');
    expect(iso(instantOf({ y: 2026, m: 11, d: 1, hh: 1, mm: 30 }, 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z');
    // Exactly one slot per local day across both nights.
    const t = { time: '02:30', time_zone: SYD, days: [...EVERY] };
    const spring = slotsBetween(t, Date.parse('2026-10-01T00:00:00Z'), Date.parse('2026-10-04T12:00:00Z'));
    expect(spring.map((s) => s.local)).toEqual(['2026-10-02 02:30', '2026-10-03 02:30', '2026-10-04 02:30']);
    const autumn = slotsBetween(t, Date.parse('2026-04-02T00:00:00Z'), Date.parse('2026-04-05T12:00:00Z'));
    expect(autumn.map((s) => s.local)).toEqual(['2026-04-03 02:30', '2026-04-04 02:30', '2026-04-05 02:30']);
    expect(new Set(autumn.map((s) => s.at)).size).toBe(3);
  });

  it('honours days of the week and finds the next slot', () => {
    // 2026-12-20 is a Sunday.
    const t = { time: '09:00', time_zone: SYD, days: ['mon', 'wed'] as any };
    const n = nextSlot(t, Date.parse('2026-12-20T00:00:00Z'))!;
    expect(n.local).toBe('2026-12-21 09:00');
    expect(iso(n.at)).toBe('2026-12-20T22:00:00.000Z');
    expect(nextSlot(t, n.at)!.local).toBe('2026-12-23 09:00');
    expect(slotsBetween(t, Date.parse('2026-12-13T00:00:00Z'), Date.parse('2026-12-20T00:00:00Z')).map((s) => s.local)).toEqual(['2026-12-14 09:00', '2026-12-16 09:00']);
  });
});

describe('firing', () => {
  it('queues exactly one run per slot: close ticks, a second process and a restart queue nothing more', async () => {
    const w = await world();
    w.at('2026-12-19T15:00:00Z'); // 02:00 Sydney on the 20th
    const s = await w.schedule();
    expect(s).toMatchObject({ time: '03:00', time_zone: SYD, days: [...EVERY], enabled: true, next_due_at: '2026-12-19T16:00:00.000Z', next_due_local: '2026-12-20 03:00' });
    expect(w.tick()).toEqual([]);
    w.at('2026-12-19T16:00:20Z');
    const first = w.tick();
    expect(first).toMatchObject([{ schedule: s.id, outcome: 'queued', local_time: '2026-12-20 03:00', slot_at: '2026-12-19T16:00:00.000Z' }]);
    w.at('2026-12-19T16:00:21Z');
    expect(w.tick()).toEqual([]);
    // Another process on the same database (or the server after a restart) ticking the same minute.
    const other = new ScheduleService(w.db, () => new Date(w.clock.t), new Service(w.db, () => new Date(w.clock.t)), w.svc.runs);
    expect(other.tick()).toEqual([]);
    expect(w.db.prepare('SELECT count(*) AS n FROM runs WHERE schedule_id = ?').get(s.id)).toEqual({ n: 1 });
    const run = (await w.dev('GET', `/runs/${first[0]!.run}`)).body.run;
    expect(run).toMatchObject({ job: 'scheduled', issue: null, trigger: 'schedule', schedule: { id: s.id, name: 'Nightly', kind: 'prompt' }, request_reason: `Schedule "Nightly": 2026-12-20 03:00 ${SYD}`, state: 'queued' });
    const got = (await w.dev('GET', `/schedules/${s.id}`)).body;
    expect(got.schedule).toMatchObject({ next_due_local: '2026-12-21 03:00', last_slot: { outcome: 'queued', run: { id: run.id, state: 'queued' } }, last_run: { id: run.id } });
    expect(got.slots).toHaveLength(1);
  });

  it('a slot missed while the server was down fires on start-up inside the catch-up window, else is recorded missed', async () => {
    const w = await world();
    w.at('2026-12-19T12:00:00Z');
    const s = await w.schedule();
    // Down from before 03:00 until 08:59 Sydney (5 h 59 min late): fires once.
    w.at('2026-12-19T21:59:00Z');
    w.svc.runs.sweep(); // the minute sweep (and start-up) ticks the schedules
    expect(w.db.prepare('SELECT outcome, local_time FROM run_schedule_slots WHERE schedule_id = ?').all(s.id)).toEqual([{ outcome: 'queued', local_time: '2026-12-20 03:00' }]);
    await w.runner('POST', '/runner/lease', {}); // gets it going; finish it so the next slot isn't refused as live
    const id = (w.db.prepare('SELECT id FROM runs WHERE schedule_id = ?').get(s.id) as any).id;
    await w.runner('POST', `/runner/runs/${id}/finish`, { state: 'succeeded' });
    // Down for two nights, back at 10:00 Sydney on the 22nd: both slots are too old. Missed, nothing queued.
    w.at('2026-12-21T23:00:00Z');
    expect(w.tick()).toMatchObject([
      { outcome: 'missed', reason: 'server_down', local_time: '2026-12-21 03:00', run: null },
      { outcome: 'missed', reason: 'server_down', local_time: '2026-12-22 03:00', run: null },
    ]);
    expect(w.tick()).toEqual([]);
    expect(w.db.prepare('SELECT count(*) AS n FROM runs WHERE schedule_id = ?').get(s.id)).toEqual({ n: 1 });
    const got = (await w.dev('GET', `/schedules/${s.id}`)).body;
    expect(got.slots.map((x: any) => x.outcome)).toEqual(['missed', 'missed', 'queued']);
    expect(got.slots[0].detail).toContain('6 hours');
  });

  it('fires once on a daylight-saving night (skipped and repeated local times)', async () => {
    const w = await world();
    w.at('2026-10-03T10:00:00Z');
    const s = await w.schedule({ time: '02:30' });
    expect(s.next_due_at).toBe('2026-10-03T16:30:00.000Z'); // 03:30 AEDT: 02:30 doesn't exist that night
    w.at('2026-10-03T16:29:00Z');
    expect(w.tick()).toEqual([]);
    w.at('2026-10-03T16:30:30Z');
    expect(w.tick()).toMatchObject([{ outcome: 'queued', local_time: '2026-10-04 02:30' }]);
    w.at('2026-10-03T18:00:00Z');
    expect(w.tick()).toEqual([]);

    const w2 = await world();
    w2.at('2026-04-04T10:00:00Z');
    await w2.schedule({ time: '02:30' });
    w2.at('2026-04-04T15:31:00Z'); // the first 02:30 (AEDT)
    expect(w2.tick()).toMatchObject([{ outcome: 'queued', local_time: '2026-04-05 02:30' }]);
    w2.at('2026-04-04T16:31:00Z'); // the second 02:30 (AEST): nothing more
    expect(w2.tick()).toEqual([]);
  });

  it('turning a schedule back on or moving its time starts afresh: no catch-up for slots due meanwhile', async () => {
    const w = await world();
    w.at('2026-12-19T12:00:00Z');
    const s = await w.schedule();
    await w.manager('PATCH', `/schedules/${s.id}`, { enabled: false });
    w.at('2026-12-19T17:00:00Z'); // 04:00 Sydney, an hour after the slot
    expect(w.tick()).toEqual([]);
    const on = (await w.manager('PATCH', `/schedules/${s.id}`, { enabled: true })).body;
    expect(on.next_due_local).toBe('2026-12-21 03:00');
    expect(w.tick()).toEqual([]);
    const moved = (await w.manager('PATCH', `/schedules/${s.id}`, { time: '02:00' })).body;
    expect(moved.next_due_local).toBe('2026-12-21 02:00');
    expect(w.tick()).toEqual([]);
  });
});

describe('guards', () => {
  it('pause, runs off, a live run of the schedule and the daily limit refuse the slot with a reason, once', async () => {
    const w = await world({ settings: { max_runs_per_day: 2 } });
    w.at('2026-12-19T12:00:00Z');
    const s = await w.schedule();
    const day = (n: number) => `2026-12-${19 + n}T16:00:30Z`;

    await w.asAdmin('PATCH', '/runner/settings', { paused: true });
    w.at(day(0));
    expect(w.tick()).toMatchObject([{ outcome: 'refused', reason: 'paused', run: null }]);
    await w.asAdmin('PATCH', '/runner/settings', { paused: false });
    expect(w.tick()).toEqual([]); // not retried

    await w.manager('PATCH', '/projects/YT/runner', { enabled: false });
    w.at(day(1));
    expect(w.tick()).toMatchObject([{ outcome: 'refused', reason: 'runs_off' }]);
    await w.manager('PATCH', '/projects/YT/runner', { enabled: true });

    w.at(day(2));
    const q = w.tick();
    expect(q).toMatchObject([{ outcome: 'queued' }]);
    w.at(day(3)); // the run from yesterday is still queued (no runner took it)
    expect(w.tick()).toMatchObject([{ outcome: 'refused', reason: 'live_run' }]);
    await w.manager('POST', `/runs/${q[0]!.run}/cancel`, {});

    // Two work runs today use up the limit of 2.
    w.at('2026-12-23T14:00:00Z'); // 01:00 Sydney on the 24th
    for (const n of [1, 2]) {
      const key = (await w.asAdmin('POST', '/issues', { project: 'YT', summary: `Work ${n}`, acceptance_criteria: '- [ ] ok' })).body.issue.key;
      expect((await w.dev('POST', `/issues/${key}/runs`, {})).status).toBe(201);
    }
    w.at(day(4));
    expect(w.tick()).toMatchObject([{ outcome: 'refused', reason: 'daily_limit' }]);
    const slots = (await w.dev('GET', `/schedules/${s.id}`)).body.slots;
    expect(slots.map((x: any) => x.reason ?? x.outcome)).toEqual(['daily_limit', 'live_run', 'queued', 'runs_off', 'paused']);
    expect(slots[0].detail).toContain('its limit (2)');
  });

  it('a scheduled run counts toward the daily limit and takes a run slot', async () => {
    const w = await world({ settings: { max_runs_per_day: 1 } });
    w.at('2026-12-19T15:00:00Z');
    await w.schedule();
    w.at('2026-12-19T16:00:30Z');
    expect(w.tick()).toMatchObject([{ outcome: 'queued' }]);
    const key = (await w.asAdmin('POST', '/issues', { project: 'YT', summary: 'Work', acceptance_criteria: '- [ ] ok' })).body.issue.key;
    const r = await w.dev('POST', `/issues/${key}/runs`, {});
    expect(r.body.error.code).toBe('NOT_ELIGIBLE');
    expect(r.body.error.message).toContain('started 1 run(s) today');
  });
});

describe('a scheduled run', () => {
  it('goes through the whole runner API without a ticket: queued, leased, heartbeats, log, finished', async () => {
    const w = await world();
    await w.manager('PATCH', '/projects/YT', { working_agreement: { instructions: 'Be brief.' } });
    w.at('2026-12-19T15:00:00Z');
    const s = await w.schedule({ agent: 'curator', max_minutes: 20 });
    w.at('2026-12-19T16:00:30Z');
    const [fired] = w.tick();
    const job = await w.lease();
    expect(job.run).toMatchObject({ id: fired!.run, job: 'scheduled', issue: null, agent: 'curator', schedule: { id: s.id, name: 'Nightly', kind: 'prompt' }, max_minutes: 20, adapter: 'fake' });
    expect(job.repo).toBeNull();
    expect(job.context).toContain(`# Scheduled run ${fired!.run}: Nightly (YT)`);
    expect(job.context).toContain('this is the 2026-12-20 03:00 run');
    expect(job.context).toContain('## Instructions');
    expect(job.context).toContain('post a short digest');
    expect(job.context).toContain('Be brief.');
    expect(job.context).toContain('## What you can do');
    expect(job.system).toContain('scheduled run');
    expect(job.system).toContain('You have no ticket');

    const hb = await w.runner('POST', `/runner/runs/${fired!.run}/heartbeat`, { state: 'running', phase: 'act', usage: { turns: 2 } });
    expect(hb.body).toMatchObject({ cancel: false, state: 'running' });
    expect((await w.runner('POST', `/runner/runs/${fired!.run}/log`, { lines: [{ text: 'Reading YT' }] })).body.stored).toBe(1);
    const fin = await w.runner('POST', `/runner/runs/${fired!.run}/finish`, { state: 'succeeded', exit_code: 0, summary: 'Posted the digest.', usage: { cost_usd: 0.1 } });
    expect(fin.body.run).toMatchObject({ state: 'succeeded', outcome: 'none', summary: 'Posted the digest.', issue: null, schedule: { name: 'Nightly' } });
    expect((await w.client(job.token)('GET', '/me')).status).toBe(401);

    const list = (await w.dev('GET', '/runs?job=scheduled')).body.runs;
    expect(list.map((r: any) => r.id)).toEqual([fired!.run]);
    expect((await w.dev('GET', `/runs?schedule=${s.id}`)).body.runs).toHaveLength(1);
    expect((await w.dev('GET', '/runs?job=work')).body.runs).toHaveLength(0);
    const sch = (await w.dev('GET', '/projects/YT/schedules')).body;
    expect(sch.schedules[0]).toMatchObject({ last_run: { id: fired!.run, state: 'succeeded' }, last_slot: { outcome: 'queued', run: { state: 'succeeded' } } });
    const log = (await w.dev('GET', `/runs/${fired!.run}/log`)).body;
    expect(log.lines.map((l: any) => l.text)).toContain('Reading YT');
  });

  it("its token reads the project and posts in its chat, and does nothing else", async () => {
    const w = await world();
    const key = (await w.asAdmin('POST', '/issues', { project: 'YT', summary: 'Something to read', acceptance_criteria: '- [ ] ok' })).body.issue.key;
    const otKey = (await w.asAdmin('POST', '/issues', { project: 'OT', summary: 'Elsewhere' })).body.issue.key;
    w.at('2026-12-19T15:00:00Z');
    await w.schedule();
    w.at('2026-12-19T16:00:30Z');
    w.tick();
    const job = await w.lease();
    expect(job.run.agent).toBe('run-1'); // from the pool (a developer), capped to viewer for this run
    const as = w.client(job.token);
    expect((await as('GET', '/me')).body.projects).toEqual([{ key: 'YT', role: 'viewer', functions: [] }]);
    expect((await as('GET', `/issues/${key}`)).status).toBe(200);
    expect((await as('GET', '/issues?project=YT')).status).toBe(200);
    expect((await as('GET', `/issues/${otKey}`)).status).toBe(404);
    // Chat: its project's channel and ticket threads.
    const channels = (await as('GET', '/chat/channels?all=true')).body.channels as any[];
    const yt = channels.find((c) => c.project === 'YT');
    expect(yt).toBeTruthy();
    expect(yt.can_post).toBe(true);
    expect((await as('POST', `/chat/channels/${yt.slug}/messages`, { body: 'Nightly digest: one open ticket.' })).status).toBe(201);
    const thread = await as('POST', `/issues/${key}/thread`);
    expect(thread.status).toBe(201);
    expect((await as('POST', `/chat/channels/${yt.slug}/messages`, { body: 'Still open.', parent_id: thread.body.thread.root.id })).status).toBe(201);
    // Nothing that changes tickets, runs, settings or tokens.
    expect((await as('POST', `/issues/${key}/notes`, { body: 'x' })).status).toBe(403);
    expect((await as('POST', `/issues/${key}/claim`, {})).status).toBe(403);
    expect((await as('PATCH', `/issues/${key}`, { tags: ['x'] })).status).toBe(403);
    expect((await as('POST', '/issues', { project: 'YT', summary: 'New one' })).status).toBe(403);
    expect((await as('POST', `/issues/${key}/transition`, { status: 'closed' })).status).toBe(403);
    expect((await as('POST', `/issues/${key}/runs`, { reason: 'x' })).status).toBe(403);
    expect((await as('POST', `/runs/${job.run.id}/cancel`, {})).status).toBe(403);
    expect((await as('PATCH', '/projects/YT/runner', { enabled: false })).status).toBe(403);
    expect((await as('POST', '/projects/YT/schedules', { name: 'x', time: '01:00', prompt: 'x' })).status).toBe(403);
    expect((await as('POST', '/tokens', { name: 'x' })).status).toBe(403);
    expect((await as('POST', '/chat/channels', { slug: 'mine', project: 'YT' })).status).toBe(403);
    // Its abilities: chat, and nothing a person or a plain token has.
    const actor = w.svc.authenticate(job.token);
    expect(actor.run).toMatchObject({ job: 'scheduled', issueId: null, abilities: ['chat'] });
    expect(runAbility(actor, 'chat')).toBe(true);
    expect(runAbility(actor, 'propose_skill_change')).toBe(false);
    expect(runAbility(w.svc.authenticate(w.admin), 'chat')).toBe(false);
  });

  it('a job kind can add named abilities and its own context builder', async () => {
    registerJobKind({
      kind: 'test_curator',
      label: 'Test curator',
      description: 'For tests',
      needs_prompt: false,
      abilities: ['propose_skill_change'],
      context: (i) => scheduledPack(i, { title: 'Review the skills', body: `There are ${(i.project.skills ?? []).length} skills.` }),
      system: ['Propose, never apply.'],
    });
    expect(jobKind('test_curator')).toBeTruthy();
    const w = await world();
    w.at('2026-12-19T15:00:00Z');
    const s = await w.schedule({ kind: 'test_curator', prompt: '' });
    expect(s.abilities).toEqual(['chat', 'propose_skill_change']);
    expect((await w.dev('GET', '/projects/YT/schedules')).body.kinds.map((k: any) => k.kind)).toEqual(expect.arrayContaining(['prompt', 'test_curator']));
    w.at('2026-12-19T16:00:30Z');
    w.tick();
    const job = await w.lease();
    expect(job.context).toContain('## Review the skills');
    expect(job.context).toContain('propose skill change');
    expect(job.system).toContain('Propose, never apply.');
    expect(runAbility(w.svc.authenticate(job.token), 'propose_skill_change')).toBe(true);
  });
});

describe('the schedules API', () => {
  it('managers add and change schedules; others read; validation; nothing is deleted', async () => {
    const w = await world();
    w.at('2026-12-19T12:00:00Z');
    expect((await w.dev('POST', '/projects/YT/schedules', { name: 'x', time: '03:00', prompt: 'x' })).status).toBe(403);
    const bad = async (body: Record<string, unknown>) => (await w.manager('POST', '/projects/YT/schedules', { name: 'Bad', time: '03:00', prompt: 'x', ...body })).body.error;
    expect(await bad({ time_zone: 'Mars/Olympus' })).toMatchObject({ code: 'INVALID_INPUT', field: 'time_zone' });
    expect((await bad({ time: '25:00' })).code).toBe('INVALID_INPUT');
    expect((await bad({ kind: 'nope' })).message).toContain('no job kind nope');
    expect((await bad({ prompt: '  ' })).message).toContain('needs instructions');
    expect((await bad({ agent: 'dev' })).message).toContain('is a person');
    expect((await bad({ agent: 'ghost' })).code).toBe('NOT_FOUND');
    expect((await bad({ adapter: 'claude' })).message).toContain('YT allows fake');
    expect((await bad({ max_minutes: 500 })).message).toContain('At most 45');
    expect((await bad({ days: [] })).code).toBe('INVALID_INPUT');
    const s = await w.schedule({ days: ['fri', 'mon'], time_zone: 'UTC' });
    expect(s).toMatchObject({ days: ['mon', 'fri'], time_zone: 'UTC', kind: 'prompt', agent: null, created_by: 'boss', can_edit: true });
    expect((await w.dev('GET', '/projects/YT/schedules')).body).toMatchObject({ time_zone: SYD, catch_up_hours: 6, can_edit: false, schedules: [{ id: s.id, can_edit: false }] });
    expect((await w.manager('POST', '/projects/YT/schedules', { name: 'Nightly', time: '04:00', prompt: 'x' })).body.error.code).toBe('SCHEDULE_NAME_TAKEN');
    const def = await w.schedule({ name: 'Default zone' });
    expect(def.time_zone).toBe(SYD); // the runner time zone
    const ch = (await w.manager('PATCH', `/schedules/${s.id}`, { prompt: 'Changed', agent: 'curator' })).body;
    expect(ch).toMatchObject({ prompt: 'Changed', agent: 'curator', days: ['mon', 'fri'] });
    expect((await w.manager('PATCH', `/schedules/${s.id}`, { archived: true })).body).toMatchObject({ archived: true, next_due_at: null });
    expect((await w.dev('GET', '/projects/YT/schedules')).body.schedules.map((x: any) => x.name)).toEqual(['Default zone']);
    expect((await w.dev('GET', '/projects/YT/schedules?archived=true')).body.schedules).toHaveLength(2);
    expect((await w.manager('DELETE', `/schedules/${s.id}`)).status).toBe(404);
    expect((await w.client()('GET', `/schedules/${s.id}`)).status).toBe(401);
    expect((await w.dev('GET', '/schedules/9999')).status).toBe(404);
    const hist = (await w.asAdmin('GET', '/events?project=YT&limit=200')).body.events.map((e: any) => e.type);
    expect(hist).toEqual(expect.arrayContaining(['schedule_created', 'schedule_changed']));
  });

  it("the Factory's Act stage shows the next scheduled run", async () => {
    const w = await world();
    w.at('2026-12-19T12:00:00Z');
    await w.schedule({ name: 'Late', time: '23:00' });
    await w.schedule({ name: 'Early', time: '03:00' });
    const f = (await w.dev('GET', '/factory?project=YT')).body;
    expect(f.act.runner.next_schedule).toMatchObject({ name: 'Early', due_at: '2026-12-19T16:00:00.000Z', local_time: '2026-12-20 03:00', time_zone: SYD });
  });
});
