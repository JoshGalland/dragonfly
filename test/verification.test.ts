import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

const tick = (clock: { t: number }, ms = 1000) => (clock.t += ms);

async function withIssue() {
  const env = await setup();
  const r = await env.asAdmin('POST', '/issues', { project: 'YT', summary: 'Call drops after 30s', severity: 'major' });
  expect(r.status).toBe(201);
  return env;
}

describe('tests that verify a fix', () => {
  it('recording a run creates the test; another run with the same name appends', async () => {
    const { asAdmin, clock } = await withIssue();
    const first = await asAdmin('POST', '/issues/YT-1/tests', {
      name: 'drops call after 30s keepalive', result: 'fail', kind: 'integration', location: 'test/call.test.ts', command: 'npm test -- -t keepalive',
      commit_sha: 'abc1234', environment: { node: '22' }, output: 'expected 60 got 30',
    });
    expect(first.status).toBe(201);
    expect(first.body.new_test).toBe(true);
    expect(first.body.test).toMatchObject({ name: 'drops call after 30s keepalive', kind: 'integration', location: 'test/call.test.ts', run_count: 1, retired: null });
    expect(first.body.run).toMatchObject({ result: 'fail', commit_sha: 'abc1234', environment: { node: '22' }, output: 'expected 60 got 30', run_by: 'josh' });
    expect(first.body.verification.state).toBe('failing');

    tick(clock);
    const second = await asAdmin('POST', '/issues/YT-1/tests', { name: 'drops call after 30s keepalive', result: 'pass', commit_sha: 'def5678' });
    expect(second.status).toBe(201);
    expect(second.body.new_test).toBe(false);
    expect(second.body.test).toMatchObject({ kind: 'integration', command: 'npm test -- -t keepalive', run_count: 2, latest: { result: 'pass', commit_sha: 'def5678' } });

    const issue = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(issue.tests).toHaveLength(1);
    expect(issue.tests[0]).toMatchObject({ name: 'drops call after 30s keepalive', run_count: 2, latest: { result: 'pass', run_by: 'josh' } });
    expect(issue.verification).toMatchObject({ state: 'verified', tests: 1, passing: 1, failing: 0 });
    expect(issue.revision).toBe(1); // tests don't bump the revision
    expect(issue.updated_at).not.toBe(issue.created_at);

    const history = (await asAdmin('GET', '/issues/YT-1/tests')).body;
    expect(history.tests[0].runs.map((r: any) => r.result)).toEqual(['pass', 'fail']);
    expect(history.tests[0].runs[1].output).toBe('expected 60 got 30');
    expect(history.verification.state).toBe('verified');
  });

  it('keeps the end of long output', async () => {
    const { asAdmin } = await withIssue();
    const output = 'x'.repeat(30_000) + 'THE END';
    const r = await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'fail', output });
    expect(r.body.run.output.endsWith('THE END')).toBe(true);
    expect(r.body.run.output).toMatch(/^\[10,007 earlier characters not kept\]\n/);
    expect((await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'fail', output: 'y'.repeat(200_001) })).status).toBe(400);
  });

  it('replays an idempotent record', async () => {
    const { asAdmin } = await withIssue();
    const a = await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' }, { 'idempotency-key': 'run-1' });
    const b = await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' }, { 'idempotency-key': 'run-1' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.idempotent_replay).toBe(true);
    expect(b.body.run.id).toBe(a.body.run.id);
    expect((await asAdmin('GET', '/issues/YT-1')).body.tests[0].run_count).toBe(1);
  });

  it('needs the developer role and the write scope', async () => {
    const { member, asAdmin, client } = await withIssue();
    const viewer = await member('viewer1', 'viewer');
    const reporter = await member('reporter1', 'reporter');
    const updater = await member('updater1', 'updater');
    const dev = await member('dev1', 'developer');
    for (const who of [viewer, reporter, updater]) {
      const r = await who('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' });
      expect(r.status).toBe(403);
      expect(r.body.error.message).toMatch(/developer role/);
    }
    expect((await dev('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' })).status).toBe(201);
    const ro = await asAdmin('POST', '/tokens', { username: 'dev1', name: 'ro', scopes: ['read'] });
    expect((await client(ro.body.token)('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' })).status).toBe(403);
    // Reading follows issue visibility.
    expect((await viewer('GET', '/issues/YT-1/tests')).status).toBe(200);
    expect((await viewer('GET', '/issues/YT-1')).body.tests).toHaveLength(1);
    const outsider = await member('outsider', '');
    expect((await outsider('GET', '/issues/YT-1/tests')).status).toBe(404);
  });

  it('validates input with a field and hint', async () => {
    const { asAdmin } = await withIssue();
    const bad = await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'green' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.field).toBe('result');
    expect(bad.body.error.hint).toMatch(/pass, fail, skipped/);
    expect((await asAdmin('POST', '/issues/YT-1/tests', { name: '', result: 'pass' })).status).toBe(400);
    expect((await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'pass', commit_sha: 'not-a-sha' })).body.error.field).toBe('commit_sha');
  });

  it('verification moves untested → failing → verified, and back on a failure or a reopen', async () => {
    const { asAdmin, clock } = await withIssue();
    const state = async () => (await asAdmin('GET', '/issues/YT-1')).body.verification;
    expect((await state()).state).toBe('untested');

    await asAdmin('POST', '/issues/YT-1/tests', { name: 'unit', result: 'fail' });
    expect((await state()).state).toBe('failing');
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'unit', result: 'pass' });
    expect((await state()).state).toBe('verified');

    // A second test that's skipped leaves it pending; passing it verifies again.
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'manual check', kind: 'manual', result: 'skipped' });
    expect(await state()).toMatchObject({ state: 'pending', detail: expect.stringMatching(/1 skipped/) });
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'manual check', result: 'pass' });
    expect((await state()).state).toBe('verified');

    // A failure after verification flips it back.
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'unit', result: 'fail' });
    expect(await state()).toMatchObject({ state: 'failing', failing: 1, tests: 2 });
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'unit', result: 'pass' });
    expect((await state()).state).toBe('verified');

    // Resolve, then reopen: earlier passes no longer count.
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'confirmed' });
    const reopened = await state();
    expect(reopened).toMatchObject({ state: 'pending', passing: 0, detail: expect.stringMatching(/before the ticket was reopened/) });
    expect(reopened.reopened_at).toBeTruthy();
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'unit', result: 'pass' });
    expect((await state()).state).toBe('pending');
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'manual check', result: 'pass' });
    expect((await state()).state).toBe('verified');
  });

  it('retiring a test takes it out of verification; recording it again restores it', async () => {
    const { asAdmin, clock } = await withIssue();
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'good', result: 'pass' });
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'wrong test', result: 'fail' });
    expect((await asAdmin('GET', '/issues/YT-1')).body.verification.state).toBe('failing');
    const r = await asAdmin('POST', '/issues/YT-1/tests/retire', { name: 'wrong test', reason: 'tested the wrong path' });
    expect(r.status).toBe(200);
    expect(r.body.test.retired).toMatchObject({ reason: 'tested the wrong path' });
    expect(r.body.verification.state).toBe('verified');
    const missing = await asAdmin('POST', '/issues/YT-1/tests/retire', { name: 'nope' });
    expect(missing.status).toBe(404);
    expect(missing.body.error.hint).toMatch(/"good", "wrong test"/);
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 'wrong test', result: 'fail' });
    const issue = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(issue.tests[1].retired).toBeNull();
    expect(issue.verification.state).toBe('failing');
    // The runs are all still there.
    expect((await asAdmin('GET', '/issues/YT-1/tests')).body.tests[1].runs).toHaveLength(2);
  });

  it('resolving as fixed without a verifying test succeeds with a warning', async () => {
    const { asAdmin } = await withIssue();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Second issue' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Third issue' });

    const bare = await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    expect(bare.status).toBe(200);
    expect(bare.body.status).toBe('resolved');
    expect(bare.body.warnings).toEqual([
      { code: 'NO_TEST_RUN', message: expect.any(String), hint: 'Record the test that proves the fix with POST /api/v1/issues/YT-1/tests (name, result, commit_sha).' },
      { code: 'NO_LESSON', message: expect.any(String), hint: expect.stringContaining('Pass lesson') },
    ]);

    await asAdmin('POST', '/issues/YT-2/tests', { name: 't', result: 'fail' });
    expect((await asAdmin('POST', '/issues/YT-2/transition', { status: 'resolved' })).body.warnings[0].code).toBe('TESTS_FAILING');

    await asAdmin('POST', '/issues/YT-3/tests', { name: 't', result: 'pass' });
    const ok = await asAdmin('POST', '/issues/YT-3/transition', { status: 'resolved', lesson: 'none: a test ticket' });
    expect(ok.body.warnings).toBeUndefined();
    // Not for other resolutions or statuses.
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Fourth issue' });
    expect((await asAdmin('POST', '/issues/YT-4/transition', { status: 'resolved', resolution: 'not_a_bug' })).body.warnings).toBeUndefined();
    expect((await asAdmin('POST', '/issues/YT-4/transition', { status: 'closed' })).body.warnings).toBeUndefined();
  });

  it('every write emits an event', async () => {
    const { asAdmin, clock } = await withIssue();
    await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'fail', commit_sha: 'abc1234' });
    tick(clock);
    await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' });
    await asAdmin('POST', '/issues/YT-1/tests/retire', { name: 't' });
    await asAdmin('POST', '/issues/YT-1/docs', { title: 'Keepalive', path: 'docs/calls.md' });
    const events = (await asAdmin('GET', '/events?issue=YT-1')).body.events.map((e: any) => [e.type, e.old ?? null, e.new ?? null]);
    expect(events).toEqual([
      ['created', null, null],
      ['test_recorded', null, 'fail'],
      ['verification_changed', 'untested', 'failing'],
      ['test_recorded', null, 'pass'],
      ['verification_changed', 'failing', 'verified'],
      ['test_retired', null, 't'],
      ['verification_changed', 'verified', 'untested'],
      ['doc_added', null, 'Keepalive'],
    ]);
    const rec = (await asAdmin('GET', '/events?issue=YT-1')).body.events[1];
    expect(rec.data).toMatchObject({ test: 't', result: 'fail', commit_sha: 'abc1234', new_test: true });
    // History on the issue shows them too.
    expect((await asAdmin('GET', '/issues/YT-1')).body.history.map((e: any) => e.type)).toContain('test_recorded');
  });
});

describe('documentation links', () => {
  it('adds docs with a url, a path or both; appears on the issue', async () => {
    const { asAdmin } = await withIssue();
    const a = await asAdmin('POST', '/issues/YT-1/docs', { title: 'Calls: keepalive', url: 'https://docs.example.com/calls#keepalive', kind: 'user', note: 'New section' });
    expect(a.status).toBe(201);
    expect(a.body.doc).toMatchObject({ title: 'Calls: keepalive', url: 'https://docs.example.com/calls#keepalive', path: null, kind: 'user', note: 'New section', added_by: 'josh' });
    await asAdmin('POST', '/issues/YT-1/docs', { title: 'Changelog 0.3.2', path: 'CHANGELOG.md', kind: 'changelog' });
    const issue = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(issue.docs.map((d: any) => [d.title, d.kind])).toEqual([['Calls: keepalive', 'user'], ['Changelog 0.3.2', 'changelog']]);
    expect(issue.docs[1].note).toBe('');
    expect(issue.revision).toBe(1);
  });

  it('needs a url or path, and only http(s) urls', async () => {
    const { asAdmin } = await withIssue();
    const none = await asAdmin('POST', '/issues/YT-1/docs', { title: 'Nothing' });
    expect(none.status).toBe(400);
    expect(none.body.error.field).toBe('url');
    expect((await asAdmin('POST', '/issues/YT-1/docs', { title: 'x', url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await asAdmin('POST', '/issues/YT-1/docs', { title: 'x', url: 'ftp://example.com/x' })).status).toBe(400);
    expect((await asAdmin('POST', '/issues/YT-1/docs', { title: 'x', path: 'docs/x.md', kind: 'blog' })).body.error.hint).toMatch(/runbook/);
  });

  it('reporters can add docs; viewers cannot; idempotent', async () => {
    const { member } = await withIssue();
    const viewer = await member('viewer1', 'viewer');
    const reporter = await member('reporter1', 'reporter');
    expect((await viewer('POST', '/issues/YT-1/docs', { title: 'x', path: 'a.md' })).status).toBe(403);
    const a = await reporter('POST', '/issues/YT-1/docs', { title: 'x', path: 'a.md' }, { 'idempotency-key': 'doc-1' });
    const b = await reporter('POST', '/issues/YT-1/docs', { title: 'x', path: 'a.md' }, { 'idempotency-key': 'doc-1' });
    expect(a.status).toBe(201);
    expect(b.body.idempotent_replay).toBe(true);
    expect((await viewer('GET', '/issues/YT-1')).body.docs).toHaveLength(1);
  });
});

describe('issue list', () => {
  it('search results carry the verification state', async () => {
    const { asAdmin } = await withIssue();
    await asAdmin('POST', '/issues/YT-1/tests', { name: 't', result: 'pass' });
    const found = (await asAdmin('GET', '/issues?project=YT')).body.issues;
    expect(found[0].verification.state).toBe('verified');
    expect(found[0].tests).toBeUndefined();
  });
});
