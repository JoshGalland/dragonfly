// Agent runs (0.15.0): migration 22, runner settings, who may start runs and on what (eligibility on every start),
// the runner protocol (register, lease, heartbeat, log, finish), run tokens and what they can't do, limits, stop,
// pause, lost runners, the assigner's dispatch runs, the Factory's runner part, Waiting on you and the MCP tools.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from '../src/db.js';
import { runnerSettings, scrubSecrets } from '../src/runs/service.js';
import { exampleFor, globToRegExp, matchAny } from '../src/runner/glob.js';
import { UNDO_0150, setup } from './helpers.js';

async function world(opts: { settings?: Record<string, unknown>; limits?: Record<string, unknown> } = {}) {
  const logs = mkdtempSync(join(tmpdir(), 'dfly-runlogs-'));
  const ctx = await setup({ runLogsDir: logs, ...(opts.limits ?? {}) });
  await ctx.member('run-1', 'developer');
  await ctx.member('run-2', 'developer');
  const dev = await ctx.member('dev', 'developer', 'human');
  const reporter = await ctx.member('rep', 'reporter', 'human');
  const manager = await ctx.member('boss', 'manager', 'human');
  const assigner = await ctx.member('yt-assigner', 'updater', 'agent');
  const otherAgent = await ctx.member('lane', 'developer', 'agent');
  await ctx.asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
  const runnerToken = ctx.svc.runs.createRunner('runner-1').token.token;
  const runner = ctx.client(runnerToken);
  const reg = await runner('POST', '/runner/register', { adapters: ['fake', 'claude'], max_concurrency: 3, executor: 'local', version: 'test' });
  expect(reg.status).toBe(200);
  const set = await manager('PATCH', '/projects/YT/runner', {
    enabled: true, adapters: ['fake'], pool: ['run-1', 'run-2'], never_touch: ['secrets/**', '.github/workflows/**'], ...(opts.settings ?? {}),
  });
  expect(set.status).toBe(200);
  const issue = async (summary: string, extra: Record<string, unknown> = {}, as = ctx.asAdmin) => {
    const r = await as('POST', '/issues', { project: 'YT', summary, acceptance_criteria: '- [ ] it works', ...extra });
    expect(r.status).toBe(201);
    return r.body.issue.key as string;
  };
  const lease = async () => {
    const r = await runner('POST', '/runner/lease', {});
    expect(r.status).toBe(200);
    return r.body;
  };
  const tick = (ms: number) => void (ctx.clock.t += ms);
  return { ...ctx, logs, dev, reporter, manager, assigner, otherAgent, runner, runnerToken, issue, lease, tick };
}

describe('migration 22', () => {
  it('adds runners, runs, run tokens and runner settings to an existing database', async () => {
    const { db, asAdmin } = await setup();
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    db.exec(UNDO_0150 + 'PRAGMA user_version = 21;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('runners','runs','runs_one_live','runs_one_dispatch')").get()).toEqual({ n: 4 });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'runner_paused'").get()).toEqual({ value: '0' });
    const r = await asAdmin('GET', '/projects/YT/runner');
    expect(r.body.settings).toMatchObject({ enabled: false, adapters: ['claude'], max_minutes: 45, max_runs_per_day: 5, max_attempts: 2, max_usd: null });
    expect(r.body.settings.eligible).toMatchObject({ require_ready: true, exclude_tags: ['needs-human', 'runner-failed'], agent_reports_need_tag: 'agent-ok' });
  });
});

describe('never-touch globs', () => {
  it('match like .gitignore paths', () => {
    expect(matchAny(['.github/workflows/ci.yml', 'src/a.ts', 'ios/App/App.entitlements', 'a/b/.env.local', 'LICENSE', 'spec/vectors/x/y.json'], [
      '.github/workflows/**', 'ios/**/*.entitlements', '**/.env*', 'LICENSE', 'spec/vectors/**',
    ])).toEqual(['.github/workflows/ci.yml', 'ios/App/App.entitlements', 'a/b/.env.local', 'LICENSE', 'spec/vectors/x/y.json']);
    expect(globToRegExp('ios/Config/*.xcconfig').test('ios/Config/a/b.xcconfig')).toBe(false);
    expect(globToRegExp('*.pem').test('certs/key.pem')).toBe(true);
    expect(matchAny(['android/app/build.gradle.kts'], ['android/**/build.gradle.kts'])).toHaveLength(1);
    expect(exampleFor('.github/workflows/**')).toBe('.github/workflows/x');
    expect(matchAny([exampleFor('**/.env*')], ['**/.env*'])).toHaveLength(1);
  });

  it('scrubs secret-shaped strings from logs', () => {
    expect(scrubSecrets('token dfly_abcdefghijklmnopqrstuvwxyz0123 and ghs_ABCDEFGHIJKLMNOPQRSTUVWX and sk-ant-api03-abcdefghijklmnopqrst')).toBe(
      'token dfly_[redacted] and ghs_[redacted] and sk-[redacted]',
    );
  });
});

describe('runner settings', () => {
  it('managers edit them; others read; validation and warnings', async () => {
    const w = await world();
    expect((await w.dev('PATCH', '/projects/YT/runner', { enabled: false })).status).toBe(403);
    const read = await w.dev('GET', '/projects/YT/runner');
    expect(read.body).toMatchObject({ can_edit: false, can_start: true, settings: { enabled: true, pool: ['run-1', 'run-2'] } });
    expect((await w.manager('PATCH', '/projects/YT/runner', { pool: ['dev'] })).body.error).toMatchObject({ code: 'INVALID_INPUT', message: 'dev is a person' });
    expect((await w.manager('PATCH', '/projects/YT/runner', { pool: ['nobody'] })).status).toBe(404);
    const a = await w.manager('PATCH', '/projects/YT/runner', { assigner: { username: 'yt-assigner', enabled: true } });
    expect(a.body.settings.start_runs).toEqual(['yt-assigner']);
    expect(a.body.settings.assigner).toMatchObject({ username: 'yt-assigner', enabled: true, every_minutes: 30 });
    const warn = await w.manager('PATCH', '/projects/YT/runner', { start_runs: ['yt-assigner', 'lane'] });
    expect(warn.body.warnings.join(' ')).toContain('lane has the developer role or above');
    expect((await w.manager('PATCH', '/projects/YT/runner', { never_touch: ['/etc/passwd'] })).status).toBe(400);
    expect(runnerSettings('{"eligible":{"exclude_tags":[]}}').eligible.exclude_tags).toEqual([]);
  });
});

describe('starting runs', () => {
  it('people with developer or above start runs; reporters and plain agents cannot; agents with start_runs give a reason', async () => {
    const w = await world({ settings: { start_runs: ['yt-assigner'] } });
    const key = await w.issue('Fix the settings toggle');
    expect((await w.reporter('POST', `/issues/${key}/runs`, {})).status).toBe(403);
    expect((await w.otherAgent('POST', `/issues/${key}/runs`, { reason: 'x' })).body.error.message).toContain('start_runs');
    expect((await w.assigner('POST', `/issues/${key}/runs`, {})).body.error).toMatchObject({ code: 'INVALID_INPUT', field: 'reason' });
    const started = await w.assigner('POST', `/issues/${key}/runs`, { reason: 'Small UI fix, ready, nothing else running' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ state: 'queued', trigger: 'assigner', started_by: 'yt-assigner', request_reason: 'Small UI fix, ready, nothing else running', adapter: 'fake', attempt: 1, issue: { key } });
    const again = await w.dev('POST', `/issues/${key}/runs`, {});
    expect(again.body.error.code).toBe('NOT_ELIGIBLE');
    expect(again.body.error.details.reasons.map((r: any) => r.code)).toEqual(['LIVE_RUN']);
    const ev = await w.asAdmin('GET', `/issues/${key}`);
    expect(ev.body.history.some((h: any) => h.type === 'run_queued')).toBe(true);
  });

  it('checks eligibility on every start: runs off, Ready, tags, type, severity, category, agent reports, claims', async () => {
    const w = await world({ settings: { eligible: { exclude_tags: ['owner-josh', 'needs-human'], types: ['bug', 'documentation'], severities: ['minor', 'tweak'], categories: [] } } });
    const codes = async (key: string) => (await w.dev('GET', `/issues/${key}/runs`)).body.eligible.reasons.map((r: any) => r.code);
    expect(await codes(await w.issue('No criteria', { acceptance_criteria: '' }))).toEqual(['NOT_READY']);
    expect(await codes(await w.issue('Owner only', { tags: ['owner-josh'] }))).toEqual(['EXCLUDED_TAG']);
    expect(await codes(await w.issue('Too big', { severity: 'crash' }))).toEqual(['SEVERITY']);
    expect(await codes(await w.issue('A wish', { type: 'suggestion' }))).toEqual(['TYPE']);
    expect(await codes(await w.issue('A docs fix', { type: 'documentation' }))).toEqual([]);
    const byAgent = await w.issue('Agent found this', {}, w.otherAgent);
    expect(await codes(byAgent)).toEqual(['AGENT_REPORT']);
    await w.dev('PATCH', `/issues/${byAgent}`, { tags: ['agent-ok'] });
    expect(await codes(byAgent)).toEqual([]);
    const claimed = await w.issue('Someone has it');
    await w.dev('POST', `/issues/${claimed}/claim`, {});
    expect(await codes(claimed)).toEqual(['CLAIMED']);
    const fb = await w.issue('Asked a question');
    await w.dev('POST', `/issues/${fb}/transition`, { status: 'feedback' });
    expect(await codes(fb)).toEqual(['FEEDBACK']);
    await w.manager('PATCH', '/projects/YT/runner', { enabled: false });
    const off = await w.dev('GET', `/issues/${byAgent}/runs`);
    expect(off.body).toMatchObject({ can_start: false, enabled: false });
    expect(off.body.eligible.reasons[0].code).toBe('RUNS_OFF');
  });

  it('limits runs per issue (attempts) and per day, in the configured time zone', async () => {
    const w = await world({ settings: { max_runs_per_day: 2, max_attempts: 1 } });
    await w.asAdmin('PATCH', '/runner/settings', { time_zone: 'Australia/Sydney' });
    const a = await w.issue('One');
    const b = await w.issue('Two');
    const c = await w.issue('Three');
    expect((await w.dev('POST', `/issues/${a}/runs`, {})).status).toBe(201);
    // Cancelled while queued: doesn't count against the issue or the day.
    const queued = (await w.dev('POST', `/issues/${b}/runs`, {})).body;
    await w.dev('POST', `/runs/${queued.id}/cancel`, {});
    expect((await w.dev('POST', `/issues/${b}/runs`, {})).status).toBe(201);
    const third = await w.dev('POST', `/issues/${c}/runs`, {});
    expect(third.body.error.details.reasons.map((r: any) => r.code)).toEqual(['DAILY_LIMIT']);
    // Run a through to the end: it used its one attempt.
    const job = await w.lease();
    await w.runner('POST', `/runner/runs/${job.run.id}/finish`, { state: 'succeeded' });
    const after = (await w.dev('GET', `/issues/${a}/runs`)).body.eligible.reasons.map((r: any) => r.code);
    expect(after).toContain('ATTEMPTS');
    // A new Sydney day: 2026-12-15T00:00Z is 11:00 in Sydney; 13 hours on is the next day there.
    w.tick(13 * 3600_000);
    expect((await w.dev('GET', `/issues/${c}/runs`)).body.eligible.ok).toBe(true);
  });
});

describe('the runner protocol', () => {
  it('the brief carries the skills for the run agent\'s functions, with always-load ones (briefs) in full', async () => {
    const w = await world();
    await w.asAdmin('PUT', '/projects/YT/members', { username: 'run-1', functions: ['web'] });
    const sk = (name: string, extra: Record<string, unknown> = {}) => w.asAdmin('POST', '/skills', { name, description: `Use for ${name}`, body: `Body of ${name}.`, ...extra });
    await sk('web-identity', { project: 'YT', audience: ['web'], always_load: true });
    await sk('ios-identity', { project: 'YT', audience: ['ios'], always_load: true });
    await sk('web-css', { audience: ['web'] });
    await sk('ios-swift', { audience: ['ios'] });
    await sk('everyone-tests');
    const key = await w.issue('Button is misaligned');
    await w.dev('POST', `/issues/${key}/runs`, { reason: 'try it' });
    const job = await w.lease();
    expect(job.run.agent).toBe('run-1');
    expect(job.context).toContain('## Briefs: skills always loaded for you');
    expect(job.context).toContain('Body of web-identity.');
    expect(job.context).toContain('- `web-css`');
    expect(job.context).toContain('- `everyone-tests`');
    expect(job.context).not.toContain('ios-');
    expect(job.context).not.toContain('- `web-identity`');
  });

  it('leases a run: claims as a pool user, mints a run token scoped to the project and issue, and builds the brief', async () => {
    const w = await world();
    const key = await w.issue('Toggle forgets its state', { description: 'Flip it, reload: it is off again.' });
    const other = await w.issue('Another issue');
    await w.asAdmin('POST', '/issues', { project: 'OT', summary: 'Elsewhere' });
    const run = (await w.dev('POST', `/issues/${key}/runs`, { reason: 'try it' })).body;
    const job = await w.lease();
    expect(job.run).toMatchObject({ id: run.id, job: 'work', adapter: 'fake', issue: key, agent: 'run-1', project: 'YT', never_touch: ['secrets/**', '.github/workflows/**'] });
    expect(job.token).toMatch(/^dfly_/);
    expect(job.context).toContain(`# Run ${run.id}: ${key}`);
    expect(job.context).toContain('Flip it, reload');
    expect(job.context).toContain('## Acceptance criteria');
    expect(job.context).toContain('`secrets/**`');
    expect(job.context).toContain('dfly submit --review');
    expect(job.system).toContain('unattended');
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue).toMatchObject({ status: 'assigned', handler: 'run-1', claim: { holder: 'run-1' } });

    const asRun = w.client(job.token);
    expect((await asRun('GET', '/me')).body.username).toBe('run-1');
    expect((await asRun('GET', '/me')).body.projects).toEqual([{ key: 'YT', role: 'developer', functions: [] }]);
    expect((await asRun('GET', '/projects/OT')).status).toBe(404);
    expect((await asRun('POST', `/issues/${other}/claim`, {})).body.error.message).toContain("only the run's own ticket");
    expect((await asRun('POST', '/issues/next', {})).status).toBe(403);
    expect((await asRun('POST', '/tokens', { name: 'x' })).status).toBe(403);
    expect((await asRun('PATCH', '/projects/YT', { description: 'x' })).status).toBe(403);
    expect((await asRun('PATCH', '/projects/YT/runner', { enabled: false })).status).toBe(403);
    expect((await asRun('POST', `/issues/${other}/runs`, {})).status).toBe(403);
    expect((await asRun('POST', `/issues/${key}/notes`, { body: 'Looking at the toggle', kind: 'analysis' })).status).toBe(201);
    expect((await asRun('GET', `/runs/${run.id}/log`)).status).toBe(200);
    // The runner token can do nothing but runner calls.
    expect((await w.runner('GET', '/issues')).status).toBe(403);

    const hb = await w.runner('POST', `/runner/runs/${run.id}/heartbeat`, { state: 'running', phase: 'act', usage: { turns: 3 } });
    expect(hb.body).toMatchObject({ cancel: false, state: 'running' });
    const got = (await w.dev('GET', `/runs/${run.id}`)).body.run;
    expect(got).toMatchObject({ state: 'running', phase: 'act', agent: 'run-1', runner: 'runner-1', usage: { turns: 3 }, can: { stop: true, log: true } });

    await asRun('POST', `/issues/${key}/release`, { note: 'Needs a design decision on where the state lives.' });
    const fin = await w.runner('POST', `/runner/runs/${run.id}/finish`, { state: 'succeeded', exit_code: 0, usage: { cost_usd: 0.5 }, summary: 'Handed back.' });
    expect(fin.body.run).toMatchObject({ state: 'succeeded', outcome: 'released', cost_usd: 0.5, cost_aud: 0.75, summary: 'Handed back.' });
    expect((await asRun('GET', '/me')).status).toBe(401);
    const again = await w.runner('POST', `/runner/runs/${run.id}/finish`, { state: 'failed' });
    expect(again.body.run.state).toBe('succeeded');
    const hist = (await w.asAdmin('GET', `/issues/${key}`)).body.history.map((h: any) => h.type);
    expect(hist).toEqual(expect.arrayContaining(['run_queued', 'run_started', 'run_finished']));
  });

  it('a run that ends still holding the claim is handed back with a note, fails as no_handoff and waits on a person', async () => {
    const w = await world();
    const key = await w.issue('Silent agent');
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    await w.lease();
    const fin = await w.runner('POST', `/runner/runs/${run.id}/finish`, { state: 'succeeded', exit_code: 0, summary: 'I looked but did nothing.' });
    expect(fin.body.run).toMatchObject({ state: 'failed', reason: 'no_handoff', outcome: 'released' });
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.claim).toBeNull();
    expect(issue.tags).toContain('runner-failed');
    expect(issue.notes.at(-1)).toMatchObject({ kind: 'handoff', author: 'run-1' });
    expect(issue.notes.at(-1).body).toContain('I looked but did nothing.');
    const waiting = (await w.dev('GET', '/waiting')).body;
    expect(waiting.runs).toEqual([expect.objectContaining({ key, run: run.id, state: 'failed', reason: 'no_handoff' })]);
    expect((await w.manager('GET', '/waiting')).body.counts.runs).toBe(1);
    expect((await w.reporter('GET', '/waiting')).body.counts.runs).toBe(0);
    // runner-failed keeps it from running again until a person removes the tag.
    expect((await w.dev('GET', `/issues/${key}/runs`)).body.eligible.reasons.map((r: any) => r.code)).toEqual(['EXCLUDED_TAG']);
  });

  it('a never-touch hit fails the run as no_go_path, opens nothing and hands the issue back naming the files', async () => {
    const w = await world();
    const key = await w.issue('Rotate the CI secret');
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    await w.lease();
    const fin = await w.runner('POST', `/runner/runs/${run.id}/finish`, { state: 'succeeded', exit_code: 0, never_touch_hits: ['.github/workflows/ci.yml'] });
    expect(fin.body.run).toMatchObject({ state: 'failed', reason: 'no_go_path', outcome: 'released', change: null });
    expect(fin.body.run.reason_detail).toContain('.github/workflows/ci.yml');
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.notes.at(-1).body).toContain('paths runs must not touch (.github/workflows/ci.yml)');
    expect(issue.tags).toContain('runner-failed');
  });

  it('a run that hands back without a change puts status and handler back; one a person changed meanwhile is left alone', async () => {
    const w = await world();
    const key = await w.issue('Back to where it was');
    expect((await w.asAdmin('GET', `/issues/${key}`)).body).toMatchObject({ status: 'new', handler: null });
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    const job = await w.lease();
    expect((await w.asAdmin('GET', `/issues/${key}`)).body).toMatchObject({ status: 'assigned', handler: 'run-1' });
    await w.client(job.token)('POST', `/issues/${key}/release`, { note: 'Needs a person to choose.' });
    const fin = await w.runner('POST', `/runner/runs/${run.id}/finish`, { state: 'succeeded' });
    expect(fin.body.run).toMatchObject({ state: 'succeeded', outcome: 'released' });
    expect((await w.asAdmin('GET', `/issues/${key}`)).body).toMatchObject({ status: 'new', handler: null, claim: null });

    // A person reassigns the issue while a run is on it: their change stays.
    const k2 = await w.issue('Reassigned meanwhile');
    await w.dev('PATCH', `/issues/${k2}`, { handler: 'boss' });
    await w.dev('POST', `/issues/${k2}/transition`, { status: 'confirmed' });
    const r2 = (await w.dev('POST', `/issues/${k2}/runs`, {})).body;
    await w.lease();
    await w.manager('PATCH', `/issues/${k2}`, { handler: 'dev' });
    await w.runner('POST', `/runner/runs/${r2.id}/finish`, { state: 'failed', reason: 'agent_error' });
    expect((await w.asAdmin('GET', `/issues/${k2}`)).body).toMatchObject({ status: 'assigned', handler: 'dev', claim: null });

    // A never-touch refusal and a lost runner restore too; prior status and handler come back exactly.
    const k3 = await w.issue('Never-touch restores');
    await w.dev('PATCH', `/issues/${k3}`, { handler: 'boss' });
    await w.dev('POST', `/issues/${k3}/transition`, { status: 'confirmed' });
    const r3 = (await w.dev('POST', `/issues/${k3}/runs`, {})).body;
    await w.lease();
    await w.runner('POST', `/runner/runs/${r3.id}/finish`, { state: 'succeeded', never_touch_hits: ['.github/workflows/ci.yml'] });
    expect((await w.asAdmin('GET', `/issues/${k3}`)).body).toMatchObject({ status: 'confirmed', handler: 'boss' });
    const k4 = await w.issue('Lost runner restores');
    const r4 = (await w.dev('POST', `/issues/${k4}/runs`, {})).body;
    await w.lease();
    w.tick(6 * 60_000);
    w.svc.runs.sweep();
    expect((await w.dev('GET', `/runs/${r4.id}`)).body.run.reason).toBe('runner_lost');
    expect((await w.asAdmin('GET', `/issues/${k4}`)).body).toMatchObject({ status: 'new', handler: null, claim: null });
  });

  it('enforces live-run limits in the lease: global, per runner and per project; one pool user per live run', async () => {
    const w = await world({ settings: { max_concurrent: 5, max_runs_per_day: 50 } });
    const keys = [await w.issue('Issue A'), await w.issue('Issue B'), await w.issue('Issue C')];
    for (const k of keys) expect((await w.dev('POST', `/issues/${k}/runs`, {})).status).toBe(201);
    const first = await w.lease();
    const second = await w.lease();
    expect([first.run.agent, second.run.agent].sort()).toEqual(['run-1', 'run-2']);
    expect((await w.lease()).run).toBeNull(); // global max 2 (and no free pool user)
    await w.asAdmin('PATCH', '/runner/settings', { max_concurrent: 3 });
    expect((await w.lease()).run).toBeNull(); // the pool is busy
    await w.runner('POST', `/runner/runs/${first.run.id}/finish`, { state: 'failed', reason: 'exit_code', exit_code: 1 });
    expect((await w.lease()).run.issue).toBe(keys[2]);
    await w.manager('PATCH', '/projects/YT/runner', { max_concurrent: 1 });
    expect((await w.dev('GET', '/runs?live=true')).body.runs).toHaveLength(2);
  });

  it('pause stops leases (runs wait queued); stop_all cancels live runs; stop on a queued run cancels it at once', async () => {
    const w = await world();
    const a = await w.issue('Issue A');
    const b = await w.issue('Issue B');
    expect((await w.dev('PATCH', '/runner/settings', { paused: true })).status).toBe(403);
    await w.asAdmin('PATCH', '/runner/settings', { paused: true });
    const ra = (await w.dev('POST', `/issues/${a}/runs`, {})).body;
    expect((await w.lease()).run).toBeNull();
    expect((await w.dev('GET', `/runs/${ra.id}`)).body.run.state).toBe('queued');
    await w.asAdmin('PATCH', '/runner/settings', { paused: false });
    const job = await w.lease();
    expect(job.run.id).toBe(ra.id);
    // Stop: whoever started it, a manager or the assigner; not another developer.
    const other = await w.member('dev2', 'developer', 'human');
    expect((await other('POST', `/runs/${ra.id}/cancel`, {})).status).toBe(403);
    const stop = await w.dev('POST', `/runs/${ra.id}/cancel`, { note: 'wrong issue' });
    expect(stop.body.run).toMatchObject({ state: 'starting', cancel_requested: true, cancel_requested_by: 'dev' });
    expect((await w.runner('POST', `/runner/runs/${ra.id}/heartbeat`, {})).body.cancel).toBe(true);
    const fin = await w.runner('POST', `/runner/runs/${ra.id}/finish`, { state: 'cancelled', summary: 'stopped' });
    expect(fin.body.run.state).toBe('cancelled');
    const rb = (await w.dev('POST', `/issues/${b}/runs`, {})).body;
    await w.lease();
    const all = await w.asAdmin('PATCH', '/runner/settings', { paused: true, stop_all: true });
    expect(all.body).toMatchObject({ paused: true, stopped: [rb.id] });
    expect((await w.runner('POST', `/runner/runs/${rb.id}/heartbeat`, {})).body.cancel).toBe(true);
    const c = await w.issue('Issue C');
    const rc = (await w.dev('POST', `/issues/${c}/runs`, {})).body;
    expect((await w.dev('POST', `/runs/${rc.id}/cancel`, {})).body.run).toMatchObject({ state: 'cancelled', live: false });
    expect((await w.dev('POST', `/runs/${rc.id}/cancel`, {})).body.error.code).toBe('RUN_ENDED');
  });

  it('a run whose runner stops heartbeating is failed as runner_lost after 5 minutes, and its token stops working', async () => {
    const w = await world();
    const key = await w.issue('Lost');
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    const job = await w.lease();
    w.tick(4 * 60_000);
    w.svc.runs.sweep();
    expect((await w.dev('GET', `/runs/${run.id}`)).body.run.state).toBe('starting');
    w.tick(2 * 60_000);
    w.svc.runs.sweep();
    expect((await w.dev('GET', `/runs/${run.id}`)).body.run).toMatchObject({ state: 'failed', reason: 'runner_lost' });
    expect((await w.client(job.token)('GET', '/me')).status).toBe(401);
    expect((await w.runner('POST', `/runner/runs/${run.id}/heartbeat`, {})).body).toMatchObject({ cancel: true, ended: true });
  });

  it('heartbeats renew a claim the run still holds when it runs low, and never re-take one it handed on', async () => {
    const w = await world();
    const key = await w.issue('Long one');
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    const job = await w.lease();
    const exp0 = (await w.asAdmin('GET', `/issues/${key}`)).body.claim.expires_at;
    w.tick(6 * 60_000);
    await w.runner('POST', `/runner/runs/${run.id}/heartbeat`, { state: 'running' });
    const exp1 = (await w.asAdmin('GET', `/issues/${key}`)).body.claim.expires_at;
    expect(exp1 > exp0).toBe(true);
    await w.client(job.token)('POST', `/issues/${key}/release`, { note: 'over to a person' });
    w.tick(6 * 60_000);
    await w.runner('POST', `/runner/runs/${run.id}/heartbeat`, {});
    expect((await w.asAdmin('GET', `/issues/${key}`)).body.claim).toBeNull();
  });

  it('stores logs (scrubbed, capped) and serves them by offset to developers only', async () => {
    const w = await world();
    w.svc.runs.configure({ logMaxBytes: 600 });
    (w.app as any).dragonfly.runs.configure({ logMaxBytes: 600 });
    const key = await w.issue('Logs');
    const run = (await w.dev('POST', `/issues/${key}/runs`, {})).body;
    const job = await w.lease();
    const put = await w.runner('POST', `/runner/runs/${run.id}/log`, {
      lines: [{ stream: 'runner', text: 'Cloning' }, { stream: 'agent', text: `{"type":"assistant","token":"${job.token}"}` }],
    });
    expect(put.body).toMatchObject({ stored: 2, truncated: false });
    const page = await w.dev('GET', `/runs/${run.id}/log?offset=0`);
    expect(page.body.lines.map((l: any) => l.stream)).toEqual(['runner', 'agent']);
    expect(page.body.lines[1].text).not.toContain(job.token);
    expect(page.body.lines[1].text).toContain('dfly_[redacted]');
    const next = await w.dev('GET', `/runs/${run.id}/log?offset=${page.body.next_offset}`);
    expect(next.body).toMatchObject({ lines: [], done: false });
    await w.runner('POST', `/runner/runs/${run.id}/log`, { lines: Array.from({ length: 20 }, (_, i) => ({ stream: 'agent', text: `line ${i} `.repeat(5) })) });
    const all = await w.dev('GET', `/runs/${run.id}/log`);
    expect(all.body.truncated).toBe(true);
    expect(all.body.lines.at(-1).text).toContain('Log cut');
    expect((await w.reporter('GET', `/runs/${run.id}/log`)).status).toBe(403);
    expect((await w.reporter('GET', `/runs/${run.id}`)).status).toBe(200);
    expect((await w.dev('GET', `/runs/${run.id}/context`)).body.context).toContain('# Run');
    expect((await w.client(w.admin)('GET', `/runs/${run.id}/log`)).status).toBe(200);
    // Another runner can't report on this run.
    const t2 = w.svc.runs.createRunner('runner-2').token.token;
    await w.client(t2)('POST', '/runner/register', { adapters: ['fake'] });
    expect((await w.client(t2)('POST', `/runner/runs/${run.id}/log`, { lines: [] })).status).toBe(404);
  });
});

describe('the assigner', () => {
  it('queues a dispatch run when due and a slot is free; its run token reads, comments, tags and starts runs with a reason, and cannot code', async () => {
    const w = await world({ settings: { assigner: { username: 'yt-assigner', enabled: true, every_minutes: 30 } } });
    const a = await w.issue('Ready one');
    const notReady = await w.issue('Not ready', { acceptance_criteria: '' });
    const id = w.svc.runs.maybeDispatch(1, 'schedule');
    expect(id).toBeTypeOf('number');
    expect(w.svc.runs.maybeDispatch(1, 'schedule')).toBeNull(); // one live dispatch per project
    const job = await w.lease();
    expect(job.run).toMatchObject({ id, job: 'dispatch', agent: 'yt-assigner', issue: null });
    expect(job.context).toContain(`- ${a} [`);
    expect(job.context).not.toContain(notReady);
    const as = w.client(job.token);
    expect((await as('GET', '/me')).body.projects).toEqual([{ key: 'YT', role: 'updater', functions: [] }]);
    expect((await as('POST', `/issues/${a}/claim`, {})).status).toBe(403);
    expect((await as('POST', `/issues/${notReady}/notes`, { body: 'Needs acceptance criteria before a run can take it.' })).status).toBe(201);
    expect((await as('PATCH', `/issues/${notReady}`, { tags: ['needs-criteria'] })).status).toBe(200);
    expect((await as('GET', '/runs/eligible?project=YT')).body.issues.map((i: any) => i.key)).toEqual([a]);
    expect((await as('POST', `/issues/${notReady}/runs`, { reason: 'try' })).body.error.code).toBe('NOT_ELIGIBLE');
    const started = await as('POST', `/issues/${a}/runs`, { reason: 'Highest priority Ready issue' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ trigger: 'assigner', started_by: 'yt-assigner', request_reason: 'Highest priority Ready issue' });
    const fin = await w.runner('POST', `/runner/runs/${id}/finish`, { state: 'succeeded', summary: `Started ${a}.` });
    expect(fin.body.run).toMatchObject({ state: 'succeeded', outcome: 'dispatched', reason_detail: 'Started 1 run(s)' });
    // Not due again for 30 minutes, and skipped while paused.
    expect(w.svc.runs.maybeDispatch(1, 'schedule')).toBeNull();
    w.tick(31 * 60_000);
    await w.asAdmin('PATCH', '/runner/settings', { paused: true });
    expect(w.svc.runs.maybeDispatch(1, 'schedule')).toBeNull();
    await w.asAdmin('PATCH', '/runner/settings', { paused: false });
    // The work run is queued and 1 more slot is free, but nothing else is eligible: skipped.
    expect(w.svc.runs.maybeDispatch(1, 'schedule')).toBeNull();
    await w.issue('Another ready one');
    expect(w.svc.runs.maybeDispatch(1, 'schedule')).toBeTypeOf('number');
    const f = (await w.dev('GET', '/factory?project=YT')).body;
    expect(f.act.runner).toMatchObject({ status: 'offline', enabled: true, assigner: { username: 'yt-assigner', enabled: true } });
  });
});

describe('Factory and MCP', () => {
  it("draws a run's loop with who started it and why, and the runner part live, paused or offline", async () => {
    const w = await world();
    const key = await w.issue('Factory loop');
    const run = (await w.dev('POST', `/issues/${key}/runs`, { reason: 'quick one' })).body;
    let f = (await w.dev('GET', '/factory?project=YT')).body;
    expect(f.act.runner).toMatchObject({ status: 'live', paused: false, queued: [expect.objectContaining({ id: run.id })], runners: [expect.objectContaining({ name: 'runner-1', up: true })] });
    await w.lease();
    await w.runner('POST', `/runner/runs/${run.id}/heartbeat`, { state: 'running', phase: 'verify' });
    f = (await w.dev('GET', '/factory?project=YT')).body;
    const loop = f.act.loops.find((l: any) => l.issue.key === key);
    expect(loop).toMatchObject({ holder: 'run-1', phase: 'verify', run: { id: run.id, adapter: 'fake', started_by: 'dev', reason: 'quick one', log_url: `/runs/${run.id}` } });
    expect(f.act.runner.today).toMatchObject({ runs: 1, limit: 5 });
    await w.asAdmin('PATCH', '/runner/settings', { paused: true });
    expect((await w.dev('GET', '/factory?project=YT')).body.act.runner).toMatchObject({ status: 'live', paused: true, reason: expect.stringContaining('Paused') });
    w.tick(3 * 60_000);
    w.svc.runs.sweep();
    expect((await w.dev('GET', '/factory?project=YT')).body.act.runner).toMatchObject({ status: 'offline', reason: expect.stringContaining('runner-1') });
  });

  it('start_run, list_runs, get_run, stop_run and eligible_issues over MCP', async () => {
    const w = await world();
    const key = await w.issue('MCP run');
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (w.app.server.address() as any).port;
    const tok = (await w.asAdmin('POST', '/tokens', { username: 'dev', name: 'mcp', scopes: ['read', 'write'] })).body.token;
    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['start_run', 'stop_run', 'list_runs', 'get_run', 'eligible_issues']));
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    expect((await call('eligible_issues', { project: 'YT' })).issues.map((i: any) => i.key)).toEqual([key]);
    const run = await call('start_run', { issue: key, reason: 'over MCP' });
    expect(run).toMatchObject({ state: 'queued', request_reason: 'over MCP' });
    expect((await call('list_runs', { project: 'YT', live: true })).runs.map((r: any) => r.id)).toEqual([run.id]);
    expect((await call('get_run', { run: run.id })).run.id).toBe(run.id);
    expect((await call('stop_run', { run: run.id })).run.state).toBe('cancelled');
    await client.close();
    await w.app.close();
  });
});
