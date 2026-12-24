import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareVersions, versionNumbers } from '../src/failures.js';
import { SELF_REPORT_USER, writeCrashFile } from '../src/selfreport.js';
import { migrate } from '../src/db.js';
import { UNDO_FAILURES, setup } from './helpers.js';

describe('version comparison', () => {
  it('reads the numbers of a version', () => {
    expect(versionNumbers('0.3.1 (42)')).toEqual([0, 3, 1, 42]);
    expect(versionNumbers('nightly')).toBeNull();
  });
  it('compares over the parts both have', () => {
    expect(compareVersions('0.1.0 (12)', '0.2.0')).toBe(-1);
    expect(compareVersions('0.2.0 (3)', '0.2.0')).toBe(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('nightly', '0.2.0')).toBeNull();
  });
});

const crash = (over: Record<string, unknown> = {}) => ({
  project: 'YT', summary: 'Crash in the audio thread', severity: 'crash',
  error: { type: 'SIGSEGV', stack: 'YallTalk+0x1a2b3\nYallTalk+0x99f0\nlibc.so+0x4410' },
  fingerprint: 'crash:android:sigsegv:abc', app_version: '0.1.0 (12)', ...over,
});

describe('migration 28', () => {
  it('adds failure reports to an existing database, with existing tickets at zero', async () => {
    const { db, member } = await setup();
    const dev = await member('dev', 'developer');
    const t = await dev('POST', '/issues', { project: 'YT', summary: 'An older ticket', fingerprint: 'older-ticket' });
    db.exec(UNDO_FAILURES + 'PRAGMA user_version = 27;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    expect((await dev('GET', `/issues/${t.body.issue.key}`)).body).toMatchObject({ failures: 0, failure: null });
  });
});

describe('failure reports', () => {
  it('counts crash reports apart from plain fingerprints, and keeps the app version', async () => {
    const { member } = await setup();
    const dev = await member('dev', 'developer');
    const plain = await dev('POST', '/issues', { project: 'YT', summary: 'Groups on iOS', fingerprint: 'groups-impl-ios' });
    expect(plain.body.issue.failures).toBe(0);
    const first = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0001' }));
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ created: true, deduplicated: false, older_version: false, already_counted: false });
    expect(first.body.issue.failures).toBe(1);
    expect(first.body.issue.environment).toMatchObject({ app_version: '0.1.0 (12)' });
    const again = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0002', app_version: '0.1.1 (14)' }));
    expect(again.body).toMatchObject({ created: false, deduplicated: true, regression: false });
    const full = await dev('GET', `/issues/${first.body.issue.key}`);
    expect(full.body.failures).toBe(2);
    expect(full.body.occurrences).toBe(2);
    expect(full.body.failure.reports).toBe(2);
    expect(full.body.failure.versions.map((v: any) => v.app_version).sort()).toEqual(['0.1.0 (12)', '0.1.1 (14)']);
    expect((await dev('GET', `/issues/${plain.body.issue.key}`)).body.failure).toBeNull();
  });

  it('does not count the same occurrence twice', async () => {
    const { member } = await setup();
    const dev = await member('dev', 'developer');
    const first = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0001' }));
    const dup = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0001' }));
    expect(dup.body).toMatchObject({ created: false, deduplicated: true, already_counted: true, regression: false });
    expect(dup.body.issue.key).toBe(first.body.issue.key);
    const full = await dev('GET', `/issues/${first.body.issue.key}`);
    expect(full.body.occurrences).toBe(1);
    expect(full.body.failures).toBe(1);
    expect(full.body.notes.filter((n: any) => n.kind === 'occurrence')).toHaveLength(0);
  });

  it('keeps a fixed ticket fixed when the crash comes from a version older than the fix', async () => {
    const { member, asAdmin } = await setup();
    const dev = await member('dev', 'developer');
    await asAdmin('POST', '/projects/YT/versions', { name: '0.2.0' });
    const first = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0001' }));
    const key = first.body.issue.key;
    const done = await dev('POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed', fixed_version: '0.2.0' });
    expect(done.status).toBe(200);

    const late = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0002', app_version: '0.1.0 (12)' }));
    expect(late.body).toMatchObject({ deduplicated: true, regression: false, older_version: true });
    expect(late.body.issue.status).toBe('resolved');
    const afterLate = await dev('GET', `/issues/${key}`);
    expect(afterLate.body.occurrences).toBe(2);
    expect(afterLate.body.failure.last_outcome).toBe('older_version');
    expect(afterLate.body.notes.at(-1).body).toMatch(/older than the fix in 0\.2\.0: not reopened/);

    const back = await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0003', app_version: '0.2.0 (20)' }));
    expect(back.body).toMatchObject({ deduplicated: true, regression: true, older_version: false });
    expect(back.body.issue.status).toBe('confirmed');
  });

  it('keeps a fixed ticket fixed when the crash happened before the fix was resolved, whatever the versions', async () => {
    const { member, asAdmin, clock } = await setup();
    const dev = await member('dev', 'developer');
    await asAdmin('POST', '/projects/YT/versions', { name: 'J' });
    const before = new Date(clock.t - 3600_000).toISOString();
    const first = await dev('POST', '/issues', crash({ app_version: '0.1.0 (1)' }));
    const key = first.body.issue.key;
    await dev('POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed', fixed_version: 'J' });
    clock.t += 86_400_000;
    await dev('POST', `/issues/${key}/transition`, { status: 'closed' });

    // A log exported late: the crash is from before the fix. Milestone "J" and build "0.1.0 (1)" don't compare.
    const late = await dev('POST', '/issues', crash({ app_version: '0.1.0 (1)', occurred_at: before, occurrence_key: 'late-report-1' }));
    expect(late.body).toMatchObject({ deduplicated: true, regression: false, older_version: false, before_fix: true });
    expect(late.body.issue.status).toBe('closed');
    const after = await dev('GET', `/issues/${key}`);
    expect(after.body.failures).toBe(2);
    expect(after.body.failure.last_outcome).toBe('older_version');
    expect(after.body.notes.at(-1).body).toMatch(/happened before the fix was resolved .*: not reopened/);

    // The same build crashing after the fix (here between resolving and closing) is a regression.
    const again = await dev('POST', '/issues', crash({ app_version: '0.1.0 (1)', occurred_at: new Date(clock.t - 3600_000).toISOString(), occurrence_key: 'late-report-2' }));
    expect(again.body).toMatchObject({ regression: true, before_fix: false });
    expect(again.body.issue.status).toBe('confirmed');

    // Fixed a second time: a crash from between the two fixes predates this fix too.
    await dev('POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed' });
    const between = await dev('POST', '/issues', crash({ app_version: '0.1.0 (1)', occurred_at: before, occurrence_key: 'late-report-3' }));
    expect(between.body).toMatchObject({ regression: false, before_fix: true });
    // With no time given, it reopens as before.
    const untimed = await dev('POST', '/issues', crash({ app_version: '0.1.0 (1)', occurrence_key: 'late-report-4' }));
    expect(untimed.body).toMatchObject({ regression: true, before_fix: false });
  });

  it('reopens when the version is unknown, as before', async () => {
    const { member, asAdmin } = await setup();
    const dev = await member('dev', 'developer');
    await asAdmin('POST', '/projects/YT/versions', { name: '0.2.0' });
    const first = await dev('POST', '/issues', crash());
    await dev('POST', `/issues/${first.body.issue.key}/transition`, { status: 'resolved', resolution: 'fixed', fixed_version: '0.2.0' });
    const { app_version: _v, ...noVersion } = crash();
    const back = await dev('POST', '/issues', noVersion);
    expect(back.body).toMatchObject({ regression: true, older_version: false });
  });

  it('shows on the Factory once a project has a failure report', async () => {
    const { member } = await setup();
    const dev = await member('dev', 'developer');
    await dev('POST', '/issues', { project: 'YT', summary: 'Groups on iOS', fingerprint: 'groups-impl-ios' });
    const before = await dev('GET', '/factory?project=YT');
    expect(before.body.self_healing.intake.status).toBe('offline');
    expect(before.body.self_healing.failures_open).toBe(0);
    expect(before.body.self_healing.fingerprinted_open).toBe(1);
    await dev('POST', '/issues', crash({ occurrence_key: 'report-line-0001' }));
    const after = await dev('GET', '/factory?project=YT');
    expect(after.body.self_healing.intake).toMatchObject({ status: 'live', reports: 1, new_tickets: 1, total: 1, self_report: false });
    expect(after.body.self_healing.failures_open).toBe(1);
  });
});

describe('Dragonfly reporting itself', () => {
  it('files a server error as a ticket, once per ten minutes for the same error', async () => {
    const { app, asAdmin, clock, svc: _s } = await setup({ selfReport: { project: 'DF' } });
    await asAdmin('POST', '/projects', { key: 'DF', name: 'Dragonfly' });
    const svc = (app as any).dragonfly;
    const boom = () => {
      throw new TypeError('Cannot read properties of undefined (reading "id")');
    };
    const orig = svc.summary.bind(svc);
    svc.summary = boom;
    const res = await asAdmin('GET', '/summary');
    expect(res.status).toBe(500);
    await asAdmin('GET', '/summary');
    svc.summary = orig;
    const found = await asAdmin('GET', '/issues?project=DF');
    expect(found.body.total).toBe(1);
    const t = found.body.issues[0];
    expect(t.summary).toMatch(/^Server error: TypeError: Cannot read properties/);
    expect(t).toMatchObject({ reporter: SELF_REPORT_USER, type: 'bug', failures: 1, occurrences: 1 });
    expect(t.tags).toEqual(['self-report', 'server-error']);
    expect(t.environment).toMatchObject({ component: 'server', method: 'GET', route: '/api/v1/summary' });

    clock.t += 11 * 60_000;
    svc.summary = boom;
    await asAdmin('GET', '/summary');
    svc.summary = orig;
    const later = await asAdmin('GET', `/issues/${t.key}`);
    expect(later.body.occurrences).toBe(2);
    expect(later.body.notes.at(-1).body).toMatch(/Seen again/);
    expect((await asAdmin('GET', '/factory?project=DF')).body.self_healing.intake).toMatchObject({ status: 'live', self_report: true, reports: 2 });
  });

  it('does nothing without a project, and survives a missing one', async () => {
    const off = await setup({ selfReport: null });
    expect((off.app as any).dragonfly.selfReport.serverError(new Error('x'), { method: 'GET', route: '/x' })).toBeNull();
    const missing = await setup({ selfReport: { project: 'NOPE' } });
    expect((missing.app as any).dragonfly.selfReport.serverError(new Error('x'), { method: 'GET', route: '/x' })).toBeNull();
  });

  it('files a crash left by the previous process on the next start, once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfly-crash-'));
    const crashFile = join(dir, 'crash.json');
    writeCrashFile(crashFile, new RangeError('Maximum call stack size exceeded'), 'uncaughtException');
    expect(JSON.parse(readFileSync(crashFile, 'utf8'))).toMatchObject({ v: 1, name: 'RangeError', origin: 'uncaughtException' });
    const { app, asAdmin } = await setup({ selfReport: { project: 'YT', crashFile } });
    // The project didn't exist when the app became ready, so the file was kept; the next start files it.
    expect(existsSync(crashFile)).toBe(true);
    const out = (app as any).dragonfly.selfReport.flushCrashFile();
    expect(out).toMatchObject({ created: true });
    expect(existsSync(crashFile)).toBe(false);
    const t = (await asAdmin('GET', `/issues/${out.key}`)).body;
    expect(t.summary).toBe('Server crashed: RangeError: Maximum call stack size exceeded');
    expect(t.severity).toBe('crash');
    expect(t.tags).toEqual(['self-report', 'server-crash']);
    expect((app as any).dragonfly.selfReport.flushCrashFile()).toBeNull();
  });

  it('files web app errors from signed-in users, and limits them', async () => {
    const { member, asAdmin, client } = await setup({ selfReport: { project: 'DF' } });
    await asAdmin('POST', '/projects', { key: 'DF', name: 'Dragonfly' });
    const viewer = await member('vera', 'viewer', 'human');
    expect((await client()('POST', '/client-errors', { name: 'TypeError' })).status).toBe(401);
    const sent = await viewer('POST', '/client-errors', { name: 'TypeError', message: 'x is not a function', stack: 'TypeError: x is not a function\n    at Board (assets/index-abc.js:1:2)', path: '/board?project=YT', source: 'boundary' });
    expect(sent.status).toBe(202);
    expect(sent.body).toEqual({ reported: true });
    expect((await viewer('POST', '/client-errors', { name: 'TypeError', message: 'x is not a function', stack: 'TypeError: x is not a function\n    at Board (assets/index-abc.js:1:2)' })).body).toEqual({ reported: false });
    const found = await asAdmin('GET', '/issues?project=DF');
    expect(found.body.total).toBe(1);
    expect(found.body.issues[0].summary).toBe('Web app error: TypeError: x is not a function');
    expect(found.body.issues[0].environment).toMatchObject({ component: 'web', path: '/board', source: 'boundary' });
    // vera can't see DF, and the report didn't change that.
    expect((await viewer('GET', '/issues?project=DF')).body.total ?? 0).toBe(0);
    // Five sends per person in ten minutes, filed or not: two are used, so three more get through.
    for (let i = 0; i < 6; i++) await viewer('POST', '/client-errors', { name: 'Error', message: `different ${i}` });
    expect((await asAdmin('GET', '/issues?project=DF')).body.total).toBe(4);
  });
});
