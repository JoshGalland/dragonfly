import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from '../src/db.js';
import { UNDO_0120, setup } from './helpers.js';

const report = (as: any, summary: string, extra: Record<string, unknown> = {}) => as('POST', '/issues', { project: 'YT', summary, ...extra });
const resolve = (as: any, key: string, extra: Record<string, unknown> = {}) => as('POST', `/issues/${key}/transition`, { status: 'resolved', ...extra });
const pass = (as: any, key: string, commit?: string) => as('POST', `/issues/${key}/tests`, { name: 't', result: 'pass', ...(commit ? { commit_sha: commit } : {}) });

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('Definition of Done settings', () => {
  it('default to warn with tests_verified and lesson_recorded, are changed by managers, recorded, and validated', async () => {
    const { asAdmin, member } = await setup();
    const dev = await member('dev', 'developer', 'human');
    const mgr = await member('mgr', 'manager', 'human');
    let p = (await dev('GET', '/projects/YT')).body;
    expect(p.done.mode).toBe('warn');
    expect(p.done.rules.tests_verified).toEqual({ enabled: true, tags: [], categories: [] });
    expect(p.done.rules.lesson_recorded).toEqual({ enabled: true, tags: [], categories: [] });
    expect(p.done.rules.docs_linked.enabled).toBe(false);
    expect(p.signoff).toEqual({ tags: [], categories: [], approvers: ['mgr'] }); // managers who are people; else the admins
    expect((await dev('PATCH', '/projects/YT', { done: { mode: 'enforce' } })).status).toBe(403);
    await asAdmin('POST', '/projects/YT/categories', { name: 'Billing' });
    p = (await mgr('PATCH', '/projects/YT', {
      done: { mode: 'enforce', rules: { commit_recorded: true, docs_linked: { tags: ['Public'], categories: ['billing'] }, tests_verified: false } },
      signoff: { tags: ['Security', 'release'], categories: ['billing'] },
    })).body;
    expect(p.done.mode).toBe('enforce');
    expect(p.done.rules).toMatchObject({
      tests_verified: { enabled: false }, commit_recorded: { enabled: true, tags: [] }, docs_linked: { enabled: true, tags: ['public'], categories: ['Billing'] },
    });
    expect(p.signoff).toEqual({ tags: ['release', 'security'], categories: ['Billing'], approvers: ['mgr'] });
    expect((await mgr('PATCH', '/projects/YT', { done: { mode: 'strict' } })).status).toBe(400);
    expect((await mgr('PATCH', '/projects/YT', { done: { rules: { nonsense: true } } })).status).toBe(400);
    const badCat = await mgr('PATCH', '/projects/YT', { signoff: { categories: ['Nope'] } });
    expect(badCat.status).toBe(400);
    expect(badCat.body.error.hint).toContain('Billing');
    const fields = (await asAdmin('GET', '/events?project=YT')).body.events.filter((e: any) => e.type === 'project_updated').map((e: any) => e.field);
    expect(fields).toEqual(['done_mode', 'done_rules', 'signoff_tags', 'signoff_categories']);
  });

  it('the migration gives existing projects the earlier behaviour (warn, tests verified, no sign-off), and the lesson rule of 31', async () => {
    const { asAdmin, db } = await setup();
    db.exec(UNDO_0120 + 'PRAGMA user_version = 18;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    const p = (await asAdmin('GET', '/projects/YT')).body;
    expect(p.done.mode).toBe('warn');
    expect(Object.entries(p.done.rules).filter(([, v]: any) => v.enabled).map(([k]) => k)).toEqual(['tests_verified', 'lesson_recorded']);
    expect(p.signoff.tags).toEqual([]);
    await report(asAdmin, 'Old behaviour');
    const r = await resolve(asAdmin, 'YT-1');
    expect(r.body.warnings.map((w: any) => w.code)).toEqual(['NO_TEST_RUN', 'NO_LESSON']);
  });
});

describe('Definition of Done rules', () => {
  const only = (rule: string, mode: string) => ({ done: { mode, rules: { tests_verified: false, commit_recorded: false, reviewed: false, docs_linked: false, lesson_recorded: false, [rule]: true } } });
  const cases: { rule: string; warn: string; satisfy: (as: any, key: string) => Promise<unknown>; resolveExtra?: Record<string, unknown> }[] = [
    { rule: 'tests_verified', warn: 'NO_TEST_RUN', satisfy: (as, key) => pass(as, key) },
    { rule: 'commit_recorded', warn: 'NO_COMMIT', satisfy: (as, key) => pass(as, key, 'abc1234') },
    { rule: 'docs_linked', warn: 'NO_DOCS', satisfy: (as, key) => as('POST', `/issues/${key}/docs`, { title: 'Runbook', url: 'https://example.com/r' }) },
  ];

  for (const c of cases)
    it(`${c.rule}: off says nothing, warn warns, enforce refuses until it passes`, async () => {
      const { asAdmin, member } = await setup();
      const bot = await member('bot', 'developer');
      for (let n = 1; n <= 4; n++) await report(asAdmin, `Issue ${n}`);
      await asAdmin('PATCH', '/projects/YT', only(c.rule, 'off'));
      let r = await resolve(bot, 'YT-1');
      expect(r.status).toBe(200);
      expect(r.body.warnings).toBeUndefined();
      expect(r.body.done).toEqual({ mode: 'off', rules: [], ok: true });

      await asAdmin('PATCH', '/projects/YT', only(c.rule, 'warn'));
      r = await resolve(bot, 'YT-2');
      expect(r.status).toBe(200);
      expect(r.body.warnings.map((w: any) => w.code)).toEqual([c.warn]);
      expect(r.body.done).toMatchObject({ mode: 'warn', ok: false, rules: [{ rule: c.rule, ok: false }] });

      await asAdmin('PATCH', '/projects/YT', only(c.rule, 'enforce'));
      r = await resolve(bot, 'YT-3');
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'DONE_RULES_FAILING' });
      expect(r.body.error.details.failing).toEqual([c.rule]);
      expect(r.body.error.hint).not.toContain('override');
      expect((await asAdmin('GET', '/issues/YT-3')).body.status).toBe('new'); // nothing half-done
      // Closing as fixed straight away is the same gate.
      expect((await bot('POST', '/issues/YT-3/transition', { status: 'closed' })).body.error.code).toBe('DONE_RULES_FAILING');
      // Resolving as something other than fixed isn't.
      expect((await resolve(bot, 'YT-4', { resolution: 'wont_fix' })).status).toBe(200);

      await c.satisfy(bot, 'YT-3');
      expect((await bot('GET', '/issues/YT-3')).body.done).toMatchObject({ mode: 'enforce', ok: true, rules: [{ rule: c.rule, ok: true }] });
      r = await resolve(bot, 'YT-3');
      expect(r.status).toBe(200);
      expect(r.body.warnings).toBeUndefined();
    });

  it('commit_recorded passes with commit_sha on the resolve itself', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    await report(asAdmin, 'One');
    await asAdmin('PATCH', '/projects/YT', only('commit_recorded', 'enforce'));
    expect((await resolve(bot, 'YT-1')).status).toBe(409);
    const r = await resolve(bot, 'YT-1', { commit_sha: 'deadbeef' });
    expect(r.status).toBe(200);
    expect(r.body.done.rules[0]).toEqual({ rule: 'commit_recorded', ok: true, detail: 'Commit deadbeef' });
  });

  it('reviewed: only an approved review by someone else passes; approving the review counts', async () => {
    const { asAdmin, member, clock } = await setup();
    const bot = await member('bot', 'developer');
    const rev = await member('rev', 'developer');
    await report(asAdmin, 'One');
    await asAdmin('PATCH', '/projects/YT', only('reviewed', 'warn'));
    await bot('POST', '/issues/YT-1/claim', {});
    expect((await resolve(bot, 'YT-1')).body.warnings.map((w: any) => w.code)).toEqual(['NOT_REVIEWED']);
    await asAdmin('PATCH', '/projects/YT', only('reviewed', 'enforce'));
    await bot('POST', '/issues/YT-1/transition', { status: 'confirmed' });
    await bot('POST', '/issues/YT-1/claim', {});
    expect((await resolve(bot, 'YT-1')).body.error.code).toBe('DONE_RULES_FAILING');
    await bot('POST', '/issues/YT-1/review', { note: 'please look' });
    const ok = await rev('POST', '/issues/YT-1/review/submit', { verdict: 'approve', note: 'looks right' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('resolved');
    expect(ok.body.done).toMatchObject({ ok: true, rules: [{ rule: 'reviewed', ok: true, detail: 'Approved by rev' }] });
    // Reopened: the old approval no longer counts.
    clock.t += 60_000;
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'assigned' });
    expect((await asAdmin('GET', '/issues/YT-1')).body.done.rules[0].ok).toBe(false);
  });

  it('approving a review that would resolve is refused while other rules fail', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    const rev = await member('rev', 'developer');
    await report(asAdmin, 'One');
    await asAdmin('PATCH', '/projects/YT', { done: { mode: 'enforce', rules: { tests_verified: true, reviewed: true, lesson_recorded: false } } });
    await bot('POST', '/issues/YT-1/claim', {});
    await bot('POST', '/issues/YT-1/review', { note: 'done' });
    const refused = await rev('POST', '/issues/YT-1/review/submit', { verdict: 'approve' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.failing).toEqual(['tests_verified']);
    const after = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(after.status).toBe('review');
    expect(after.reviews.at(-1).outcome).toBeNull(); // the approval was rolled back with it
    await pass(bot, 'YT-1');
    expect((await rev('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.status).toBe('resolved');
  });

  it('rules scoped to tags or categories apply only to those issues', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    await asAdmin('POST', '/projects/YT/categories', { name: 'Docs' });
    await asAdmin('PATCH', '/projects/YT', { done: { mode: 'enforce', rules: { tests_verified: false, lesson_recorded: false, docs_linked: { tags: ['public'], categories: ['Docs'] } } } });
    await report(asAdmin, 'Internal');
    await report(asAdmin, 'Public', { tags: ['public'] });
    await report(asAdmin, 'Docs', { category: 'Docs' });
    expect((await bot('GET', '/issues/YT-1')).body.done).toEqual({ mode: 'enforce', rules: [], ok: true });
    expect((await resolve(bot, 'YT-1')).status).toBe(200);
    expect((await resolve(bot, 'YT-2')).body.error.code).toBe('DONE_RULES_FAILING');
    expect((await resolve(bot, 'YT-3')).body.error.code).toBe('DONE_RULES_FAILING');
  });
});

describe('Definition of Done override', () => {
  it('a person who manages the project can resolve anyway with a reason, which is recorded; agents and other people cannot', async () => {
    const { asAdmin, member } = await setup();
    const botMgr = await member('lead-bot', 'manager');
    const dev = await member('dev', 'developer', 'human');
    const mgr = await member('mgr', 'manager', 'human');
    await report(asAdmin, 'One');
    await asAdmin('PATCH', '/projects/YT', { done: { mode: 'enforce' } });
    const asked = await mgr('POST', '/issues/YT-1/transition', { status: 'resolved' });
    expect(asked.status).toBe(409);
    expect(asked.body.error.hint).toContain('override_reason');
    const agent = await botMgr('POST', '/issues/YT-1/transition', { status: 'resolved', override_reason: 'trust me' });
    expect(agent.status).toBe(403);
    expect(agent.body.error.message).toContain("Agents can't override");
    expect((await dev('POST', '/issues/YT-1/transition', { status: 'resolved', override_reason: 'urgent' })).status).toBe(403);
    // A reason in warn mode is ignored; in enforce mode it lets a manager through.
    const ok = await mgr('POST', '/issues/YT-1/transition', { status: 'resolved', override_reason: 'Hotfix verified by hand on staging' });
    expect(ok.status).toBe(200);
    expect(ok.body.warnings.map((w: any) => w.code)).toEqual(['DONE_OVERRIDDEN']);
    const ev = ok.body.history.find((e: any) => e.type === 'done_overridden');
    expect(ev).toMatchObject({ actor: 'mgr', new: 'tests_verified, lesson_recorded', data: { reason: 'Hotfix verified by hand on staging' } });
  });

  it('works on review approval too', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    await report(asAdmin, 'One');
    await asAdmin('PATCH', '/projects/YT', { done: { mode: 'enforce' } });
    await bot('POST', '/issues/YT-1/claim', {});
    await bot('POST', '/issues/YT-1/review', {});
    const ok = await asAdmin('POST', '/issues/YT-1/review/submit', { verdict: 'approve', override_reason: 'Manual check' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('resolved');
  });
});

describe('human sign-off', () => {
  async function signoffSetup() {
    const s = await setup();
    await s.asAdmin('POST', '/projects/YT/categories', { name: 'Migration' });
    await s.asAdmin('PATCH', '/projects/YT', { done: { mode: 'off' }, signoff: { tags: ['security'], categories: ['Migration'] } });
    const bot = await s.member('bot', 'developer');
    const lead = await s.member('lead-bot', 'manager');
    const dev = await s.member('dev', 'developer', 'human');
    const mgr = await s.member('mgr', 'manager', 'human');
    return { ...s, bot, lead, dev, mgr };
  }

  it('is required by tag and by category; agents are refused until a person approves', async () => {
    const { asAdmin, bot, mgr } = await signoffSetup();
    await report(asAdmin, 'Plain');
    await report(asAdmin, 'Rotate keys', { tags: ['security'] });
    await report(asAdmin, 'Add column', { category: 'Migration' });
    expect((await bot('GET', '/issues/YT-1')).body.signoff).toMatchObject({ required: false, state: 'not_required' });
    expect((await bot('GET', '/issues/YT-2')).body.signoff).toMatchObject({ required: true, reason: 'tag security', state: 'needed' });
    expect((await bot('GET', '/issues/YT-3')).body.signoff).toMatchObject({ required: true, reason: 'category Migration', state: 'needed' });
    expect((await resolve(bot, 'YT-1')).status).toBe(200);
    for (const key of ['YT-2', 'YT-3']) {
      const r = await resolve(bot, key);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SIGNOFF_REQUIRED');
      expect(r.body.error.hint).toContain('request_signoff');
      expect((await bot('POST', `/issues/${key}/transition`, { status: 'closed', resolution: 'wont_fix' })).body.error.code).toBe('SIGNOFF_REQUIRED');
    }
    expect((await bot('POST', '/issues/YT-1/signoff', {})).body.error.code).toBe('SIGNOFF_NOT_REQUIRED');

    const asked = await bot('POST', '/issues/YT-2/signoff', { note: 'Keys rotated in staging; check the runbook' });
    expect(asked.status).toBe(200);
    expect(asked.body.signoff).toMatchObject({ state: 'pending', latest: { requested_by: 'bot', action: 'resolve', note: 'Keys rotated in staging; check the runbook' } });
    expect((await bot('POST', '/issues/YT-2/signoff', {})).body.error.code).toBe('SIGNOFF_PENDING');
    const pending = await resolve(bot, 'YT-2');
    expect(pending.body.error.code).toBe('SIGNOFF_REQUIRED');
    expect(pending.body.error.hint).toContain('wait');

    // The approvers are told in the issue's thread, by mention.
    const thread = (await mgr('GET', '/issues/YT-2/thread')).body.thread;
    expect(thread.replies.at(-1)).toMatchObject({ author: { username: 'bot' }, mentions: ['mgr'] });
    expect(thread.replies.at(-1).body).toContain('Sign-off needed to resolve YT-2');

    const approved = await mgr('POST', '/issues/YT-2/signoff/decide', { verdict: 'approve', note: 'Runbook checked' });
    expect(approved.status).toBe(200);
    expect(approved.body.signoff).toMatchObject({ state: 'approved', latest: { decided_by: 'mgr', outcome: 'approved', implicit: false } });
    expect((await bot('GET', '/issues/YT-2/thread')).body.thread.replies.at(-1)).toMatchObject({ mentions: ['bot'] });
    expect((await resolve(bot, 'YT-2')).status).toBe(200);
    const types = (await asAdmin('GET', '/issues/YT-2')).body.history.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['signoff_requested', 'signoff_decided']));
  });

  it('agents cannot approve, even as managers; nor can people who do not manage the project', async () => {
    const { asAdmin, bot, lead, dev, mgr } = await signoffSetup();
    await report(asAdmin, 'Rotate keys', { tags: ['security'] });
    await bot('POST', '/issues/YT-1/signoff', { note: 'ready' });
    const agent = await lead('POST', '/issues/YT-1/signoff/decide', { verdict: 'approve' });
    expect(agent.status).toBe(403);
    expect(agent.body.error.message).toContain("Agents can't sign off");
    expect((await dev('POST', '/issues/YT-1/signoff/decide', { verdict: 'approve' })).status).toBe(403);
    expect((await lead('POST', '/issues/YT-1/transition', { status: 'resolved' })).body.error.code).toBe('SIGNOFF_REQUIRED');
    expect((await dev('POST', '/issues/YT-1/transition', { status: 'resolved' })).body.error.code).toBe('SIGNOFF_REQUIRED');
    expect((await lead('GET', '/issues/YT-1')).body.can_sign_off).toBe(false);
    expect((await mgr('GET', '/issues/YT-1')).body.can_sign_off).toBe(true);
    expect((await asAdmin('GET', '/issues/YT-1')).body.can_sign_off).toBe(true);
  });

  it('a decline needs a note, keeps agents out, and can be asked again', async () => {
    const { asAdmin, bot, mgr } = await signoffSetup();
    await report(asAdmin, 'Rotate keys', { tags: ['security'] });
    expect((await mgr('POST', '/issues/YT-1/signoff/decide', { verdict: 'decline', note: 'no' })).body.error.code).toBe('NO_SIGNOFF_REQUEST');
    await bot('POST', '/issues/YT-1/signoff', {});
    expect((await mgr('POST', '/issues/YT-1/signoff/decide', { verdict: 'decline' })).status).toBe(400);
    const d = await mgr('POST', '/issues/YT-1/signoff/decide', { verdict: 'decline', note: 'Rotate prod keys too' });
    expect(d.body.signoff).toMatchObject({ state: 'declined', latest: { outcome: 'declined', decision_note: 'Rotate prod keys too' } });
    const refused = await resolve(bot, 'YT-1');
    expect(refused.body.error.hint).toContain('Rotate prod keys too');
    expect((await bot('POST', '/issues/YT-1/signoff', { note: 'prod too now' })).body.signoff.state).toBe('pending');
  });

  it("a person's resolve or close counts as the sign-off and is recorded; a reopen needs a new one", async () => {
    const { asAdmin, bot, mgr, clock } = await signoffSetup();
    await report(asAdmin, 'Rotate keys', { tags: ['security'] });
    await report(asAdmin, 'Add column', { category: 'Migration' });
    await bot('POST', '/issues/YT-1/signoff', { note: 'ready' });
    const r = await resolve(mgr, 'YT-1');
    expect(r.status).toBe(200);
    expect(r.body.signoff).toMatchObject({ state: 'approved', latest: { requested_by: 'bot', decided_by: 'mgr', implicit: true } });
    const ev = r.body.history.find((e: any) => e.type === 'signoff_decided');
    expect(ev).toMatchObject({ actor: 'mgr', new: 'approved', data: { implicit: true } });
    // An agent may close it now: the sign-off holds until it is reopened.
    expect((await bot('POST', '/issues/YT-1/transition', { status: 'closed' })).status).toBe(200);
    const closed = await asAdmin('POST', '/issues/YT-2/transition', { status: 'closed', resolution: 'wont_fix' });
    expect(closed.body.signoffs).toEqual([expect.objectContaining({ requested_by: 'josh', decided_by: 'josh', action: 'close', implicit: true })]);
    clock.t += 60_000;
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'confirmed' });
    expect((await bot('GET', '/issues/YT-1')).body.signoff.state).toBe('needed');
    expect((await resolve(bot, 'YT-1')).body.error.code).toBe('SIGNOFF_REQUIRED');
  });

  it('an agent approving a review is held to the sign-off too', async () => {
    const { asAdmin, bot, member, mgr } = await signoffSetup();
    const rev = await member('rev', 'developer');
    await report(asAdmin, 'Rotate keys', { tags: ['security'] });
    await bot('POST', '/issues/YT-1/claim', {});
    await bot('POST', '/issues/YT-1/review', {});
    expect((await rev('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('SIGNOFF_REQUIRED');
    await mgr('POST', '/issues/YT-1/signoff/decide', { verdict: 'approve' });
    expect((await rev('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.status).toBe('resolved');
  });
});

describe('waiting on you', () => {
  it('gathers sign-offs, feedback, reviews and unread mentions, only from what the person can see', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'SEC', name: 'Secret' });
    await asAdmin('PATCH', '/projects/YT', { signoff: { tags: ['security'] } });
    await asAdmin('PATCH', '/projects/SEC', { signoff: { tags: ['security'] } });
    const bot = await member('bot', 'developer');
    await asAdmin('PUT', '/projects/SEC/members', { username: 'bot', role: 'developer' });
    const mgr = await member('mgr', 'manager', 'human');
    const dev = await member('dev', 'developer', 'human');

    await report(asAdmin, 'Rotate keys', { tags: ['security'] }); // YT-1
    await bot('POST', '/issues/YT-1/signoff', { note: 'ready' });
    await asAdmin('POST', '/issues', { project: 'SEC', summary: 'Hidden', tags: ['security'] }); // SEC-1
    await bot('POST', '/issues/SEC-1/signoff', {});
    await report(mgr, 'A question for the reporter'); // YT-2
    await asAdmin('POST', '/issues/YT-2/transition', { status: 'feedback' });
    await report(asAdmin, 'Review me'); // YT-3
    await bot('POST', '/issues/YT-3/claim', {});
    await bot('POST', '/issues/YT-3/review', { note: 'done' });
    await asAdmin('POST', '/chat/channels/yt/messages', { body: 'hey @mgr can you look at YT-2?' });
    await asAdmin('POST', '/chat/channels/sec/messages', { body: 'secret @bot' });

    const w = (await mgr('GET', '/waiting')).body;
    expect(w.signoffs.map((x: any) => x.key)).toEqual(['YT-1']);
    expect(w.signoffs[0]).toMatchObject({ requested_by: 'bot', note: 'ready', action: 'resolve' });
    expect(w.feedback).toEqual([expect.objectContaining({ key: 'YT-2', as: 'reporter' })]);
    expect(w.reviews).toEqual([expect.objectContaining({ key: 'YT-3', requested_by: 'bot', note: 'done' })]);
    // The sign-off request mentioned mgr in YT-1's thread, and josh mentioned them in the channel.
    expect(w.mentions).toEqual([
      expect.objectContaining({ channel: 'yt', author: 'josh', parent_id: null }),
      expect.objectContaining({ channel: 'yt', author: 'bot', body: expect.stringContaining('Sign-off needed to resolve YT-1') }),
    ]);
    expect(w.counts).toEqual({ asks: 0, runs: 0, signoffs: 1, feedback: 1, reviews: 1, mentions: 2, skill_proposals: 0 });
    expect(w.total).toBe(5);

    // The admin sees both projects' sign-offs; a developer sees none, and no reviews (not a manager).
    expect((await asAdmin('GET', '/waiting')).body.signoffs.map((x: any) => x.key)).toEqual(['YT-1', 'SEC-1']);
    expect((await asAdmin('GET', '/waiting?project=SEC')).body.signoffs.map((x: any) => x.key)).toEqual(['SEC-1']);
    const d = (await dev('GET', '/waiting')).body;
    expect(d.total).toBe(0);
    expect((await dev('GET', '/waiting?project=SEC')).status).toBe(404);
    // An agent never gets sign-offs to approve, but sees its mentions.
    const b = (await bot('GET', '/waiting')).body;
    expect(b.signoffs).toEqual([]);
    expect(b.mentions.map((m: any) => m.channel)).toEqual(['sec']);
    // Read mentions drop out.
    const last = Math.max(...w.mentions.map((m: any) => m.id));
    await mgr('POST', '/chat/channels/yt/read', { last_read_id: last });
    expect((await mgr('GET', '/waiting')).body.mentions).toEqual([]);
    // Approved sign-offs leave the list.
    await mgr('POST', '/issues/YT-1/signoff/decide', { verdict: 'approve' });
    expect((await mgr('GET', '/waiting')).body.signoffs).toEqual([]);
  });

  it('lists feedback tickets tagged owner-<username>, and needs-hands / needs-human for managers, each once with a reason', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'SEC', name: 'Secret' });
    const bot = await member('bot', 'developer');
    await asAdmin('PUT', '/projects/SEC/members', { username: 'bot', role: 'developer' });
    const mgr = await member('mgr', 'manager', 'human');
    const dev = await member('dev', 'developer', 'human');
    const feedback = async (as: any, summary: string, tags: string[], project = 'YT') => {
      const key = (await as('POST', '/issues', { project, summary, tags })).body.issue.key;
      await asAdmin('POST', `/issues/${key}/transition`, { status: 'feedback' });
      return key;
    };

    await feedback(bot, 'Pick a plan for the account', ['owner-Dev']); // YT-1: owner tag, any case
    await feedback(bot, 'Plug in the test phone', ['needs-hands']); // YT-2
    await feedback(bot, 'Try it on a real printer', ['needs-human', 'printing']); // YT-3
    await feedback(mgr, 'Mine, and tagged twice', ['needs-hands', 'owner-mgr']); // YT-4: reporter wins, listed once
    await feedback(bot, 'Buy a domain', ['owner-mgr']); // YT-5
    await bot('POST', '/issues', { project: 'YT', summary: 'Not in feedback', tags: ['owner-mgr', 'needs-hands'] }); // YT-6
    await feedback(bot, 'Hidden from dev', ['owner-dev', 'needs-hands'], 'SEC'); // SEC-1

    const d = (await dev('GET', '/waiting')).body;
    expect(d.feedback.map((f: any) => [f.key, f.as])).toEqual([['YT-1', 'owner']]); // a developer gets no needs-hands
    expect(d.feedback[0].tags).toEqual(['owner-dev']);
    expect(d.counts.feedback).toBe(1);
    expect(d.total).toBe(1);

    const m = (await mgr('GET', '/waiting')).body;
    expect(m.feedback.map((f: any) => [f.key, f.as])).toEqual([
      ['YT-2', 'hands'],
      ['YT-3', 'hands'],
      ['YT-4', 'reporter'],
      ['YT-5', 'owner'],
    ]);
    expect(m.feedback[1].tags).toEqual(['needs-human', 'printing']);
    expect(m.counts.feedback).toBe(4);
    expect(m.total).toBe(m.counts.signoffs + m.counts.feedback + m.counts.reviews + m.counts.mentions + m.counts.runs);

    // The admin manages every project, so SEC-1's needs-hands shows; it is not tagged for them.
    const a = (await asAdmin('GET', '/waiting')).body;
    expect(a.feedback.map((f: any) => f.key)).toEqual(['YT-2', 'YT-3', 'YT-4', 'SEC-1']);
    // The handler rule still comes first.
    await asAdmin('PATCH', '/issues/YT-5', { handler: 'mgr' });
    expect((await mgr('GET', '/waiting')).body.feedback.find((f: any) => f.key === 'YT-5').as).toBe('handler');
  });
});

describe('quality gates over MCP', () => {
  it('lists request_signoff, decide_signoff and waiting_on_me; an agent token cannot decide', async () => {
    const { app, asAdmin, member, svc } = await setup();
    await member('bot', 'manager');
    await asAdmin('PATCH', '/projects/YT', { signoff: { tags: ['release'] } });
    const botToken = svc.createToken(null, { username: 'bot', name: 'mcp', scopes: ['read', 'write'] }).token;
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${botToken}` } } }));
    const tools = (await client.listTools()).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.waiting_on_me?.annotations?.readOnlyHint).toBe(true);
    expect(byName.request_signoff?.annotations?.readOnlyHint).toBe(false);
    expect(Object.keys((byName.update_project!.inputSchema as any).properties)).toEqual(expect.arrayContaining(['done', 'signoff']));
    expect(Object.keys((byName.transition_issue!.inputSchema as any).properties)).toContain('override_reason');
    expect(client.getInstructions()).toMatch(/request_signoff/);
    const parse = (r: any) => JSON.parse(r.content[0].text);
    await report(asAdmin, 'Ship 1.0', { tags: ['release'] });
    const asked = parse(await client.callTool({ name: 'request_signoff', arguments: { issue: 'YT-1', note: 'notes drafted' } }));
    expect(asked.signoff.state).toBe('pending');
    const self = await client.callTool({ name: 'decide_signoff', arguments: { issue: 'YT-1', verdict: 'approve' } });
    expect(self.isError).toBe(true);
    expect(parse(self).error.code).toBe('FORBIDDEN');
    const waiting = parse(await client.callTool({ name: 'waiting_on_me', arguments: {} }));
    expect(waiting).toMatchObject({ signoffs: [], total: expect.any(Number) });
    await client.close();
  });
});
