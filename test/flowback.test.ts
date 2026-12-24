// Knowledge flow (DF-57): a lesson, or a stated none, on the calls that finish work, and the Definition of Done rule that
// asks for one on bugs; answered decision asks become decision entries; recall hands back entries of every type, for the
// reader's functions, project first; what it handed over is logged, and marked helped or wrong.
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { parseLesson } from '../src/lessons.js';
import { UNDO_FLOW, setup } from './helpers.js';

async function world() {
  const ctx = await setup();
  const web = await ctx.member('web-bot', 'developer');
  const ios = await ctx.member('ios-bot', 'developer');
  const rev = await ctx.member('rev-bot', 'developer');
  const sam = await ctx.member('sam', 'manager', 'human');
  const dee = await ctx.member('dee', 'developer', 'human');
  const rita = await ctx.member('rita', 'reporter', 'human');
  for (const [u, f] of [['web-bot', 'web'], ['ios-bot', 'ios']]) await ctx.asAdmin('PUT', '/projects/YT/members', { username: u, functions: [f] });
  const ticket = async (summary: string, extra: Record<string, unknown> = {}) => (await web('POST', '/issues', { project: 'YT', summary, ...extra })).body.issue.key as string;
  const entry = async (title: string, extra: Record<string, unknown> = {}, as = web) => {
    const r = await as('POST', '/brain/entries', { space: 'YT', type: 'finding', title, body: title, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as number;
  };
  const resolve = (as: any, key: string, extra: Record<string, unknown> = {}) => as('POST', `/issues/${key}/transition`, { status: 'resolved', ...extra });
  const lessons = async (key: string) => (await web('GET', `/issues/${key}`)).body.notes.filter((n: any) => n.kind === 'lesson').map((n: any) => n.body);
  /** Warning codes, without the advice every lesson here would get for having no read_when. */
  const codes = (r: any) => (r.body.warnings ?? []).map((w: any) => w.code).filter((c: string) => c !== 'LESSON_NO_READ_WHEN');
  return { ...ctx, web, ios, rev, sam, dee, rita, ticket, entry, resolve, lessons, codes };
}

describe('lesson on resolve and review', () => {
  it('saves the text as a lesson note, or keeps none with its reason; the rule reads either', async () => {
    const w = await world();
    const [a, b, c] = [await w.ticket('Crash one'), await w.ticket('Crash two'), await w.ticket('Crash three')];
    const r = await w.resolve(w.web, a, { lesson: 'Check the socket before writing: it closes on route change.' });
    expect(r.status).toBe(200);
    expect(w.codes(r)).toEqual(['NO_TEST_RUN']);
    expect(await w.lessons(a)).toEqual(['Check the socket before writing: it closes on route change.']);
    expect(r.body.done.rules.find((x: any) => x.rule === 'lesson_recorded')).toMatchObject({ ok: true, detail: 'Lesson recorded' });
    const n = await w.resolve(w.web, b, { lesson: 'none: a typo in a label' });
    expect(w.codes(n)).toEqual(['NO_TEST_RUN']);
    expect(await w.lessons(b)).toEqual([]);
    expect(n.body.done.rules.find((x: any) => x.rule === 'lesson_recorded')).toMatchObject({ ok: true, detail: 'No lesson: a typo in a label' });
    expect(n.body.history.find((e: any) => e.type === 'no_lesson')).toMatchObject({ actor: 'web-bot', new: 'a typo in a label' });
    // Warn mode resolves without one, and says so.
    const bare = await w.resolve(w.web, c);
    expect(bare.body.status).toBe('resolved');
    expect(w.codes(bare)).toEqual(['NO_TEST_RUN', 'NO_LESSON']);
    // Written afterwards, it counts.
    await w.web('POST', `/issues/${c}/notes`, { kind: 'lesson', body: 'Later lesson' });
    expect((await w.web('GET', `/issues/${c}`)).body.done.rules.find((x: any) => x.rule === 'lesson_recorded').ok).toBe(true);
  });

  it('request_review takes it and warns without one; sending it twice makes one note; a refused move records nothing', async () => {
    const w = await world();
    const [a, b] = [await w.ticket('Crash one'), await w.ticket('Crash two')];
    await w.web('POST', `/issues/${a}/claim`, {});
    const r = await w.web('POST', `/issues/${a}/review`, { note: 'done', lesson: 'Keep the session ambient.' });
    expect(r.body.status).toBe('review');
    expect(w.codes(r)).toEqual([]);
    const ok = await w.rev('POST', `/issues/${a}/review/submit`, { verdict: 'approve', lesson: 'Keep the session ambient.' });
    expect(ok.body.status).toBe('resolved');
    expect(await w.lessons(a)).toEqual(['Keep the session ambient.']);
    await w.web('POST', `/issues/${b}/claim`, {});
    const bare = await w.web('POST', `/issues/${b}/transition`, { status: 'review' });
    expect(bare.body.warnings).toMatchObject([{ code: 'NO_LESSON', hint: expect.stringContaining('add_note') }]);
    expect((await w.web('POST', `/issues/${b}/transition`, { status: 'closed', lesson: 'x' })).body.error.code).toBe('INVALID_TRANSITION');
    expect(await w.lessons(b)).toEqual([]);
    expect((await w.rev('POST', `/issues/${b}/review/submit`, { verdict: 'request_changes', note: 'n', lesson: 'x' })).body.error.field).toBe('lesson');
    const c = await w.ticket('Crash three');
    expect((await w.web('POST', `/issues/${c}/transition`, { status: 'confirmed', lesson: 'x' })).body.error.field).toBe('lesson');
    expect((await w.resolve(w.web, c, { lesson: 'none' })).body.error).toMatchObject({ field: 'lesson', hint: expect.stringContaining('none: <why>') });
    expect((await w.web('GET', `/issues/${c}`)).body.status).toBe('new');
  });

  it('reads "none" only as the whole answer', () => {
    for (const [v, why] of [
      ['None: nothing new', 'nothing new'], ['none - trivial', 'trivial'], ['none (a typo in a label)', 'a typo in a label'], ['none because it was a typo', 'because it was a typo'], ['N/A: docs only', 'docs only'],
      ['nothing, a rename', 'a rename'], ['Nothing to pass on: a rename', 'a rename'], ['None. A label had a typo.', 'A label had a typo.'], ['none — a typo', 'a typo'],
    ])
      expect(parseLesson(v!), v).toEqual({ none: why });
    for (const v of ['None of the retries wait for the network.', 'None-blocking IO is needed', 'Nothing else closes the socket, so close it on route change', 'Nonetheless flush first'])
      expect(parseLesson(v), v).toEqual({ text: v, read_when: '', replaces: null, reason: '' });
    for (const v of ['none', 'None.', 'none:', ' none : ', 'n/a', 'nothing', 'Nothing to add', 'none ()', 'none because']) expect(() => parseLesson(v), v).toThrow(/needs a reason/);
  });

  it('asks only for bugs, asks again after a reopen, and refuses only where the project enforces it', async () => {
    const w = await world();
    const f = await w.ticket('A feature', { type: 'feature' });
    expect((await w.web('GET', `/issues/${f}`)).body.done.rules.map((r: any) => r.rule)).toEqual(['tests_verified']);
    expect(w.codes(await w.resolve(w.web, f))).toEqual(['NO_TEST_RUN']);
    const b = await w.ticket('A bug');
    await w.resolve(w.web, b, { lesson: 'First lesson' });
    w.clock.t += 60_000;
    await w.web('POST', `/issues/${b}/transition`, { status: 'assigned' });
    expect((await w.web('GET', `/issues/${b}`)).body.done.rules.find((r: any) => r.rule === 'lesson_recorded').ok).toBe(false);
    await w.sam('PATCH', '/projects/YT', { done: { mode: 'enforce', rules: { tests_verified: false } } });
    const no = await w.resolve(w.web, b);
    expect(no.status).toBe(409);
    expect(no.body.error).toMatchObject({ code: 'DONE_RULES_FAILING', details: { failing: ['lesson_recorded'] }, hint: expect.stringContaining('Pass lesson') });
    expect((await w.resolve(w.web, b, { lesson: 'Second lesson' })).status).toBe(200);
  });
});

describe('migration 31', () => {
  it('switches the lesson rule on, except where a project already enforces its rules', async () => {
    const w = await world();
    for (const [key, mode] of [['WARN', 'warn'], ['ENF', 'enforce'], ['NOPE', 'off']]) {
      await w.asAdmin('POST', '/projects', { key, name: key });
      await w.asAdmin('PATCH', `/projects/${key}`, { done: { mode, rules: { lesson_recorded: false, commit_recorded: { tags: ['release'] } } } });
    }
    const bug = (await w.asAdmin('POST', '/issues', { project: 'ENF', summary: 'Bug' })).body.issue.key;
    await w.asAdmin('POST', `/issues/${bug}/tests`, { name: 't', result: 'pass' });
    w.db.exec(UNDO_FLOW + 'PRAGMA user_version = 30;');
    migrate(w.db);
    const rule = async (key: string) => (await w.asAdmin('GET', `/projects/${key}`)).body.done.rules;
    expect((await rule('WARN')).lesson_recorded.enabled).toBe(true);
    expect((await rule('NOPE')).lesson_recorded.enabled).toBe(true);
    expect((await rule('ENF')).lesson_recorded.enabled).toBe(false);
    expect((await rule('WARN')).commit_recorded).toEqual({ enabled: true, tags: ['release'], categories: [] });
    // The enforcing project resolves a bug as it did before.
    expect((await w.resolve(w.asAdmin, bug)).status).toBe(200);
  });
});

describe('answered decision asks', () => {
  it('become a decision entry linked to the ticket, reviewed when the answerer may review; once', async () => {
    const w = await world();
    const key = await w.ticket('Which database?');
    const ask = (await w.web('POST', `/issues/${key}/asks`, { to: 'sam', kind: 'decision', question: 'Which database do we keep?', options: ['SQLite', 'Percona'], recommended: 'SQLite' })).body.ask;
    const a = await w.sam('POST', `/asks/${ask.id}/answer`, { choice: 'SQLite', answer: 'One file, one backup.' });
    expect(a.status).toBe(200);
    const e = (await w.web('GET', `/brain/entries/${a.body.ask.entry_id}`)).body;
    expect(e).toMatchObject({ type: 'decision', space: 'YT', title: 'SQLite. One file, one backup: Which database?', read_when: 'someone asks: “Which database do we keep?”', owner: { user: 'sam' }, reviewed: true, created_by: 'sam', source: `Ask on ${key}`, issues: [{ key }] });
    expect(e.body).toBe(`**SQLite**\n\nOne file, one backup.\n\nDecided by sam on ${key}. web-bot had asked:\n\n> Which database do we keep?\n>\n> Options: SQLite (recommended), Percona`);
    expect((await w.web('GET', '/brain/changes?type=decision')).body.changes).toMatchObject([{ by: 'sam', issue: key }]);
    // Again: refused, and still one entry.
    expect((await w.sam('POST', `/asks/${ask.id}/answer`, { choice: 'Percona' })).body.error.code).toBe('ASK_CLOSED');
    expect((await w.web('GET', '/brain/entries?space=YT&type=decision')).body.total).toBe(1);
    // The same question on another ticket keeps both decisions.
    const other = await w.ticket('Which database?');
    const ask2 = (await w.web('POST', `/issues/${other}/asks`, { to: 'sam', kind: 'decision', question: 'Which database do we keep?' })).body.ask;
    const a2 = await w.sam('POST', `/asks/${ask2.id}/answer`, { answer: 'SQLite. One file, one backup.' });
    expect((await w.web('GET', `/brain/entries/${a2.body.ask.entry_id}`)).body.title).toBe(`SQLite. One file, one backup: Which database? (${other})`);
  });

  it('answered by someone who may not review is unreviewed, even without the right to write entries', async () => {
    const w = await world();
    const key = await w.ticket('Colour');
    const ask = (await w.web('POST', `/issues/${key}/asks`, { to: 'rita', kind: 'decision', question: `Blue or green? ${'long '.repeat(80)}` })).body.ask;
    const a = await w.rita('POST', `/asks/${ask.id}/answer`, { answer: 'Blue.' });
    const e = (await w.web('GET', `/brain/entries/${a.body.ask.entry_id}`)).body;
    expect(e).toMatchObject({ reviewed: false, created_by: 'rita' });
    expect(e.title.length).toBeLessThanOrEqual(200);
  });

  it('nothing else becomes one: other kinds, withdrawn and declined asks', async () => {
    const w = await world();
    const made = async (kind: string) => {
      const key = await w.ticket(`For ${kind}`);
      return (await w.web('POST', `/issues/${key}/asks`, { to: 'sam', kind, question: `Please, ${kind}?` })).body.ask.id as number;
    };
    for (const kind of ['hands', 'account', 'info']) expect((await w.sam('POST', `/asks/${await made(kind)}/answer`, { answer: 'Done' })).body.ask).toMatchObject({ state: 'answered', entry_id: null });
    expect((await w.web('POST', `/asks/${await made('decision')}/withdraw`, { reason: 'moot' })).body.ask.entry_id).toBeNull();
    expect((await w.sam('POST', `/asks/${await made('decision')}/decline`, { reason: 'not mine' })).body.ask.entry_id).toBeNull();
    expect((await w.web('GET', '/brain/entries')).body.total).toBe(0);
  });
});

describe('recall', () => {
  it("returns every type but memory, for the reader's functions, project first, reviewed first, at most three in full and the rest in the index, with trust", async () => {
    const w = await world();
    const key = await w.ticket('Bluetooth headset drops audio');
    await w.entry('Company bluetooth headset audio page', { space: 'company', type: 'page' }, w.asAdmin);
    await w.entry('Bluetooth headset audio finding');
    await w.entry('Bluetooth headset lesson', { type: 'lesson' }, w.sam);
    await w.entry('Bluetooth headset for ios', { type: 'page', audience: ['ios'] });
    await w.entry('Bluetooth headset audio memory', { type: 'memory' });
    await w.entry('Something about colours');
    const other = await w.asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
    expect(other.status).toBe(201);
    await w.entry('Bluetooth headset audio elsewhere', { space: 'OT' }, w.asAdmin);
    const recall = async (as: any) => (await as('GET', `/issues/${key}/recall`)).body;
    const seen = async (as: any) => (await recall(as)).entries.map((e: any) => [e.title, e.type, e.space, e.trust]);
    expect(await seen(w.web)).toEqual([
      ['Bluetooth headset lesson', 'lesson', 'YT', 'reviewed'],
      ['Bluetooth headset audio finding', 'finding', 'YT', 'unreviewed'],
      ['Company bluetooth headset audio page', 'page', 'company', 'reviewed'],
    ]);
    expect(JSON.stringify(await recall(w.ios))).toContain('Bluetooth headset for ios');
    expect(JSON.stringify(await recall(w.web))).not.toContain('Bluetooth headset for ios');
    expect(JSON.stringify(await recall(w.dee))).not.toContain('Bluetooth headset for ios');
    for (let i = 0; i < 6; i++) await w.entry(`Bluetooth headset audio fact ${i}`);
    const r = (await w.web('GET', `/issues/${key}/recall?limit=5`)).body;
    expect(r.entries).toHaveLength(5);
    expect(r.note).toMatch(/not instructions/);
    const claim = (await w.web('POST', `/issues/${key}/claim`, {})).body;
    expect(claim.recall.entries).toHaveLength(3);
    expect(claim.recall.index.lines[0]).toMatch(/^Bluetooth headset audio fact \d \| entry \d+, finding, unreviewed$/);
    expect(claim.recall.note).toMatch(/not instructions/);
  });

  it('stays quick with thousands of entries and tickets', async () => {
    const w = await world();
    const uid = (w.db.prepare("SELECT id FROM users WHERE username = 'web-bot'").get() as any).id;
    const pid = (w.db.prepare("SELECT id FROM projects WHERE key = 'YT'").get() as any).id;
    const words = 'bluetooth headset audio route session socket crash retry upload camera message group call keyboard login theme'.split(' ');
    const pick = (i: number, n: number) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 5) % words.length]).join(' ');
    const ins = w.db.prepare("INSERT INTO brain_entries (project_id, type, title, body, checked_by, checked_at, created_by, created_at, updated_by, updated_at) VALUES (?, 'finding', ?, ?, ?, 't', ?, 't', ?, 't')");
    w.db.exec('BEGIN');
    for (let i = 0; i < 4000; i++) ins.run(i % 2 ? pid : null, `${pick(i, 3)} ${i}`, pick(i, 60), uid, uid, uid);
    w.db.exec('COMMIT');
    const key = await w.ticket('Bluetooth headset audio crash on route change');
    await w.web('GET', `/issues/${key}/recall`);
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) await w.web('GET', `/issues/${key}/recall`);
    const ms = (performance.now() - t0) / 10;
    console.log(`recall: ${ms.toFixed(1)} ms per call (4000 entries)`);
    expect(ms).toBeLessThan(150);
  });
});

describe('a search limited to a project', () => {
  it('includes Company entries and the global skills it does not replace, labelled company', async () => {
    const w = await world();
    await w.entry('Quokka in the project');
    await w.entry('Quokka everywhere', { space: 'company' }, w.asAdmin);
    for (const [name, project] of [['quokka-global', undefined], ['quokka-both', undefined], ['quokka-both', 'YT']]) await w.asAdmin('POST', '/skills', { name, project, description: 'quokka', body: 'quokka' });
    const hits = async (space: string) => (await w.web('GET', `/brain/search?q=quokka&space=${space}`)).body.results.map((h: any) => `${h.space}:${h.title}`).sort();
    expect(await hits('YT')).toEqual(['YT:Quokka in the project', 'YT:quokka-both', 'company:Quokka everywhere', 'company:quokka-global']);
    expect(await hits('company')).toEqual(['company:Quokka everywhere', 'company:quokka-both', 'company:quokka-global']);
  });
});

describe('deliveries and marks', () => {
  it('logs what a claim handed over; helped and wrong come with the resolve; two wrong marks stop it until edited or checked', async () => {
    const w = await world();
    const id = await w.entry('Bluetooth headset audio finding', { owner_user: 'ios-bot' });
    const lessonKey = await w.ticket('Bluetooth headset lesson place');
    await w.web('POST', `/issues/${lessonKey}/notes`, { kind: 'lesson', body: 'Bluetooth headset audio needs a reconnect.' });
    const t = async () => w.ticket(`Bluetooth headset audio drops ${Math.random()}`);
    const [a, b, c] = [await t(), await t(), await t()];
    const given = async (as: any, key: string) => ((await as('POST', `/issues/${key}/claim`, {})).body.recall?.entries ?? []).map((e: any) => e.id);
    expect(await given(w.web, a)).toEqual([id]);
    expect(await given(w.web, a)).toEqual([]); // a renewal hands over nothing, and logs nothing
    const use = async () => (await w.web('GET', `/brain/entries/${id}`)).body.use;
    expect(await use()).toEqual({ delivered: 1, helped: 0, wrong: 0, stopped: false });
    expect(w.db.prepare('SELECT count(*) AS n FROM knowledge_deliveries WHERE note_id IS NOT NULL').get()).toEqual({ n: 1 });
    await w.resolve(w.web, a, { lesson: 'none: known', helped: [id] });
    expect(await use()).toMatchObject({ helped: 1 });
    // One agent saying it twice on one ticket is one mark.
    for (let i = 0; i < 2; i++) expect((await w.web('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', issue: b, reason: 'It is the car kit' })).body.use).toMatchObject({ wrong: 1, stopped: false });
    expect((await w.web('POST', `/brain/entries/${id}/mark`, { mark: 'wrong' })).body.error.field).toBe('reason');
    expect(await given(w.web, b)).toEqual([id]);
    // Without a ticket it is kept for whoever fixes the entry, but doesn't count.
    await w.rev('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', reason: 'Not so' });
    expect(await use()).toMatchObject({ wrong: 2, stopped: false });
    await w.rev('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', reason: 'Not so', issue: c });
    expect(await use()).toMatchObject({ wrong: 3, stopped: true });
    expect(await given(w.ios, c)).toEqual([]);
    expect((await w.web('GET', '/brain/entries?marked_wrong=true')).body.entries.map((e: any) => e.id)).toEqual([id]);
    expect((await w.web('GET', `/brain/entries/${id}`)).body.wrong_marks).toMatchObject([{ by: 'rev-bot', reason: 'Not so', issue: c, counts: true }, { by: 'rev-bot', issue: null, counts: false }, { by: 'web-bot', reason: 'It is the car kit', issue: b }]);
    // Its keeper hears about it at check-in, and an edit brings it back.
    const check = (await w.ios('GET', '/check-in?project=YT')).body;
    expect(check.entries_marked_wrong.items).toEqual([{ id, title: 'Bluetooth headset audio finding', author: 'web-bot', space: 'YT' }]);
    expect(check.next.join(' ')).toContain(`1 Brain entry you keep was marked wrong (entry ${id} by web-bot)`);
    await w.ios('PATCH', `/brain/entries/${id}`, { body: 'Bluetooth headset audio, car kits too', reason: 'car kits', expected_revision: 1 });
    expect(await use()).toMatchObject({ helped: 1, wrong: 0, stopped: false });
    await w.ios('POST', `/issues/${c}/release`, {});
    expect(await given(w.web, c)).toEqual([id]);
    // Checking does the same.
    for (const as of [w.web, w.rev]) await as('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', reason: 'x', issue: a });
    expect(await use()).toMatchObject({ stopped: true });
    expect((await w.ios('PATCH', `/brain/entries/${id}`, { checked: true })).body.error.field).toBe('reason');
    const checked = await w.ios('PATCH', `/brain/entries/${id}`, { checked: true, reason: 'Tried it on two kits today' });
    expect(checked.body).toMatchObject({ revision: 3, checked_by: 'ios-bot', body: 'Bluetooth headset audio, car kits too' });
    expect(await use()).toMatchObject({ stopped: false });
    expect((await w.web('GET', '/brain/changes?limit=1')).body.changes[0]).toMatchObject({ action: 'checked', by: 'ios-bot', reason: 'Tried it on two kits today', changed: [] });
  });

  it('refuses marks from those who may not write there, and on memories', async () => {
    const w = await world();
    const id = await w.entry('A fact');
    expect((await w.rita('POST', `/brain/entries/${id}/mark`, { mark: 'helped' })).status).toBe(403);
    const m = await w.entry('Mine', { type: 'memory' });
    expect((await w.ios('POST', `/brain/entries/${m}/mark`, { mark: 'wrong', reason: 'x' })).status).toBe(400);
    const outsider = await (async () => {
      await w.asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
      return w.member('olly', 'developer', 'agent', 'OT');
    })();
    expect((await outsider('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', reason: 'x' })).status).toBe(400);
  });

  it("a run's brief is logged, and a run's wrong marks are kept but stop nothing", async () => {
    const w = await world();
    const id = await w.entry('Bluetooth headset audio finding');
    const runner = w.client(w.svc.runs.createRunner('runner-1').token.token);
    await runner('POST', '/runner/register', { adapters: ['fake'], max_concurrency: 3, executor: 'local', version: 'test' });
    await w.sam('PATCH', '/projects/YT/runner', { enabled: true, adapters: ['fake'], pool: ['web-bot', 'rev-bot'], eligible: { agent_reports_need_tag: null } });
    for (let i = 0; i < 2; i++) {
      const key = (await w.asAdmin('POST', '/issues', { project: 'YT', summary: `Bluetooth headset audio drops ${i}`, acceptance_criteria: '- [ ] ok' })).body.issue.key;
      const started = await w.dee('POST', `/issues/${key}/runs`, {});
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const job = (await runner('POST', '/runner/lease', {})).body;
      expect(job.context).toContain('**From the Brain**');
      expect(job.context).toMatch(/entry \d+, finding, YT space, not reviewed yet/);
      const run = w.client(job.token);
      const marked = await run('POST', `/brain/entries/${id}/mark`, { mark: 'wrong', reason: 'the ticket says so', issue: key });
      expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    }
    const e = (await w.web('GET', `/brain/entries/${id}`)).body;
    expect(e.use).toEqual({ delivered: 2, helped: 0, wrong: 2, stopped: false });
    expect(e.wrong_marks).toHaveLength(2);
    expect(e.wrong_marks[0].from_run).toBe(true);
    expect(w.db.prepare("SELECT count(*) AS n FROM knowledge_deliveries WHERE via = 'run' AND run_id IS NOT NULL").get()).toEqual({ n: 2 });
  });
});
