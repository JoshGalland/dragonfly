import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setup } from './helpers.js';

const report = (as: any, summary: string, extra: Record<string, unknown> = {}) => as('POST', '/issues', { project: 'YT', summary, ...extra });
const column = (p: any, st: string) => p.flow.columns.find((c: any) => c.status === st);

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('WIP limits', () => {
  it('are set by managers, merged per column, recorded, and shown with counts', async () => {
    const { asAdmin, member } = await setup();
    const dev = await member('dev', 'developer');
    const mgr = await member('mgr', 'manager', 'human');
    expect((await dev('PATCH', '/projects/YT', { wip_limits: { assigned: 2 } })).status).toBe(403);
    let p = (await mgr('PATCH', '/projects/YT', { wip_limits: { assigned: 2, review: 1 } })).body;
    expect(p.flow).toMatchObject({ wip_limits: { assigned: 2, review: 1 }, wip_mode: 'warn', require_ready: false });
    p = (await mgr('PATCH', '/projects/YT', { wip_limits: { review: null, new: 10 }, wip_mode: 'enforce' })).body;
    expect(p.flow.wip_limits).toEqual({ new: 10, assigned: 2 });
    expect(p.flow.wip_mode).toBe('enforce');
    expect((await mgr('PATCH', '/projects/YT', { wip_limits: { resolved: 3 } })).status).toBe(400);
    expect((await mgr('PATCH', '/projects/YT', { wip_limits: { assigned: 0 } })).status).toBe(400);
    expect((await mgr('PATCH', '/projects/YT', { wip_mode: 'strict' })).status).toBe(400);

    await report(asAdmin, 'One');
    await asAdmin('POST', '/issues/YT-1/claim', {});
    p = (await dev('GET', '/projects/YT')).body;
    expect(column(p, 'assigned')).toEqual({ status: 'assigned', count: 1, limit: 2, full: false, over: false });
    expect(column(p, 'review')).toMatchObject({ count: 0, limit: null });
    const ev = (await asAdmin('GET', '/events?project=YT')).body.events.filter((e: any) => e.type === 'project_updated');
    expect(ev.map((e: any) => e.field)).toEqual(['wip_limits', 'wip_limits', 'wip_mode']);
  });

  it('warn mode: moving into a full column succeeds with a warning', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    await asAdmin('PATCH', '/projects/YT', { wip_limits: { assigned: 1 } });
    await report(asAdmin, 'One');
    await report(asAdmin, 'Two');
    const first = await bot('POST', '/issues/YT-1/claim', {});
    expect(first.body.warnings).toBeUndefined();
    const second = await bot('POST', '/issues/YT-2/claim', {});
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('assigned');
    expect(second.body.warnings).toEqual([expect.objectContaining({ code: 'WIP_LIMIT_EXCEEDED', message: expect.stringContaining('2 of 1') })]);
    expect(column((await asAdmin('GET', '/projects/YT')).body, 'assigned')).toMatchObject({ count: 2, full: true, over: true });
  });

  it('enforce mode refuses agents (claims, transitions, next_issue) but only warns people', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    const ann = await member('ann', 'developer', 'human');
    await asAdmin('PATCH', '/projects/YT', { wip_limits: { assigned: 1, confirmed: 1 }, wip_mode: 'enforce' });
    await report(asAdmin, 'One');
    await report(asAdmin, 'Two', { priority: 'high' });
    await report(asAdmin, 'Three');
    await bot('POST', '/issues/YT-1/claim', {});
    const refused = await bot('POST', '/issues/YT-2/claim', {});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'WIP_LIMIT', hint: expect.stringContaining('review') });
    expect(refused.body.error.details).toMatchObject({ status: 'assigned', count: 1, limit: 1 });
    expect((await asAdmin('GET', '/issues/YT-2')).body).toMatchObject({ status: 'new', claim: null }); // nothing half-done
    // A claim that doesn't move the issue (assign: false) is fine.
    expect((await bot('POST', '/issues/YT-2/claim', { assign: false })).status).toBe(200);
    await bot('POST', '/issues/YT-2/release', {});
    // Transitions into a full column: refused for the agent, a warning for a person.
    await ann('POST', '/issues/YT-3/transition', { status: 'confirmed' });
    expect((await bot('POST', '/issues/YT-2/transition', { status: 'confirmed' })).body.error.code).toBe('WIP_LIMIT');
    const person = await ann('POST', '/issues/YT-2/transition', { status: 'assigned' });
    expect(person.status).toBe(200);
    expect(person.body.warnings[0].code).toBe('WIP_LIMIT_EXCEEDED');
    await ann('POST', '/issues/YT-2/claim', {});
    // next_issue gives the agent no new work while assigned is full, and says why.
    const next = await bot('POST', '/issues/next', { job: 'work' });
    expect(next.body.issue).toBeNull();
    expect(next.body.warnings[0]).toMatchObject({ code: 'WIP_LIMIT', message: expect.stringContaining('assigned column is full (2 of 1)') });
  });
});

describe('review stage', () => {
  async function inReview() {
    const ctx = await setup();
    const author = await ctx.member('author', 'developer');
    const reviewer = await ctx.member('reviewer', 'developer');
    const reporter = await ctx.member('rep', 'reporter');
    await report(ctx.asAdmin, 'Calls drop');
    await author('POST', '/issues/YT-1/claim', {});
    const asked = await author('POST', '/issues/YT-1/review', { note: 'Changed the keepalive; see the unit test' });
    return { ...ctx, author, reviewer, reporter, asked };
  }

  it('request_review moves an assigned issue to review, releases the claim and records it', async () => {
    const { asAdmin, asked, author } = await inReview();
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({
      status: 'review', claim: null, handler: 'author', allowed_transitions: ['assigned', 'resolved'],
      review: { requested_by: 'author', note: 'Changed the keepalive; see the unit test' },
    });
    expect(asked.body.reviews).toEqual([expect.objectContaining({ requested_by: 'author', outcome: null, reviewer: null })]);
    const types = (await asAdmin('GET', '/events?issue=YT-1')).body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['status_changed', 'review_requested']));
    const ev = (await asAdmin('GET', '/events?issue=YT-1')).body.events.find((e: any) => e.type === 'review_requested');
    expect(ev.data).toMatchObject({ note: 'Changed the keepalive; see the unit test', claim_released: 'author' });
    expect((await author('POST', '/issues/YT-1/review', {})).body.error.code).toBe('ALREADY_IN_REVIEW');
    // Only from assigned.
    await report(asAdmin, 'Fresh');
    const fresh = await author('POST', '/issues/YT-2/review', {});
    expect(fresh.status).toBe(409);
    expect(fresh.body.error).toMatchObject({ code: 'INVALID_TRANSITION', hint: expect.stringContaining('Claim it first') });
    // Review is an open status: it shows in open searches.
    expect((await asAdmin('GET', '/issues?open=true&status=review')).body.total).toBe(1);
  });

  it("the author can't approve their own work by any route or token", async () => {
    const { asAdmin, author, svc, client, asked } = await inReview();
    expect(asked.status).toBe(200);
    const own = await author('POST', '/issues/YT-1/review/submit', { verdict: 'approve' });
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('OWN_WORK');
    // Another token of the same user is the same principal.
    const second = client(svc.createToken(null, { username: 'author', name: 'second', scopes: ['read', 'write'] }).token);
    expect((await second('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('OWN_WORK');
    expect((await second('POST', '/issues/YT-1/transition', { status: 'resolved' })).body.error.code).toBe('OWN_WORK');
    expect((await second('POST', '/issues/YT-1/review/submit', { verdict: 'request_changes', note: 'x' })).body.error.code).toBe('OWN_WORK');
    const claim = await second('POST', '/issues/YT-1/claim', {});
    expect(claim.status).toBe(403);
    expect(claim.body.error.hint).toContain('withdraw');
    expect((await asAdmin('GET', '/issues/YT-1')).body.status).toBe('review');
  });

  it('the handler is an author too, when someone else asked for the review', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    const lead = await member('lead', 'manager');
    await report(asAdmin, 'Work');
    await bot('POST', '/issues/YT-1/claim', {});
    await bot('POST', '/issues/YT-1/release', {});
    await lead('POST', '/issues/YT-1/review', { note: 'Sending bot work for review' });
    expect((await bot('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('OWN_WORK');
    expect((await lead('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('OWN_WORK');
    expect((await asAdmin('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.status).toBe('resolved');
  });

  it('approve resolves the issue and records the review', async () => {
    const { asAdmin, reviewer } = await inReview();
    const ok = await reviewer('POST', '/issues/YT-1/review/submit', { verdict: 'approve', note: 'Looks right', commit_sha: 'abc1234' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'resolved', resolution: 'fixed', handler: 'author', commit_sha: 'abc1234', review: null, claim: null });
    expect(ok.body.reviews[0]).toMatchObject({ outcome: 'approved', reviewer: 'reviewer', note: 'Looks right' });
    expect(ok.body.warnings[0].code).toBe('NO_TEST_RUN'); // the usual resolve rules apply
    const ev = (await asAdmin('GET', '/events?issue=YT-1')).body.events.find((e: any) => e.type === 'review_submitted');
    expect(ev).toMatchObject({ actor: 'reviewer', new: 'approved', data: { verdict: 'approve', note: 'Looks right' } });
    const tl = (await asAdmin('GET', '/issues/YT-1/timeline')).body.items.filter((x: any) => x.type === 'event').map((x: any) => x.event.type);
    expect(tl).toEqual(expect.arrayContaining(['review_requested', 'review_submitted']));
  });

  it('request changes sends it back to the handler with a note, and the author can ask again', async () => {
    const { asAdmin, author, reviewer } = await inReview();
    expect((await reviewer('POST', '/issues/YT-1/review/submit', { verdict: 'request_changes' })).status).toBe(400);
    const back = await reviewer('POST', '/issues/YT-1/review/submit', { verdict: 'request_changes', note: 'Missing the reconnect case' });
    expect(back.body).toMatchObject({ status: 'assigned', handler: 'author', resolution: 'open', review: null });
    expect(back.body.reviews[0]).toMatchObject({ outcome: 'changes_requested', reviewer: 'reviewer', note: 'Missing the reconnect case' });
    await author('POST', '/issues/YT-1/claim', {});
    const again = await author('POST', '/issues/YT-1/review', { note: 'Added the reconnect case' });
    expect(again.body.status).toBe('review');
    expect(again.body.reviews).toHaveLength(2);
    // Withdrawing: the author moves it back to assigned before anyone decides.
    const withdrawn = await author('POST', '/issues/YT-1/transition', { status: 'assigned' });
    expect(withdrawn.body.status).toBe('assigned');
    expect(withdrawn.body.reviews[1].outcome).toBe('withdrawn');
    expect((await asAdmin('GET', '/events?issue=YT-1')).body.events.some((e: any) => e.type === 'review_withdrawn')).toBe(true);
  });

  it('needs the developer role, and a reviewer claim keeps others out', async () => {
    const { asAdmin, reviewer, reporter, member } = await inReview();
    expect((await reporter('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).status).toBe(403);
    expect((await reporter('POST', '/issues/YT-1/review', {})).status).toBe(403);
    // Claiming a review job keeps the handler and status.
    const claimed = await reviewer('POST', '/issues/YT-1/claim', {});
    expect(claimed.body).toMatchObject({ status: 'review', handler: 'author', claim: { holder: 'reviewer' } });
    const other = await member('other', 'developer');
    expect((await other('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('CLAIMED');
    expect((await reviewer('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.status).toBe('resolved');
    // Not in review.
    expect((await asAdmin('POST', '/issues/YT-1/review/submit', { verdict: 'approve' })).body.error.code).toBe('NOT_IN_REVIEW');
  });

  it('WIP: request_review into a full review column is refused for agents when enforced; review decisions never are', async () => {
    const { asAdmin, member } = await setup();
    const a = await member('alice', 'developer');
    const b = await member('brian', 'developer');
    await asAdmin('PATCH', '/projects/YT', { wip_limits: { review: 1, assigned: 1 }, wip_mode: 'enforce' });
    await report(asAdmin, 'One');
    await report(asAdmin, 'Two');
    await a('POST', '/issues/YT-1/claim', {});
    await a('POST', '/issues/YT-1/review', {});
    await asAdmin('POST', '/issues/YT-2/claim', {});
    await asAdmin('PATCH', '/issues/YT-2', { handler: 'alice' });
    await asAdmin('POST', '/issues/YT-2/release', {});
    await a('POST', '/issues/YT-2/claim', {});
    expect((await a('POST', '/issues/YT-2/review', {})).body.error.code).toBe('WIP_LIMIT');
    // assigned is full (YT-2), yet changes requested on YT-1 still go back to assigned.
    const back = await b('POST', '/issues/YT-1/review/submit', { verdict: 'request_changes', note: 'Redo' });
    expect(back.status).toBe(200);
    expect(back.body.status).toBe('assigned');
  });
});

describe('next_issue with reviews', () => {
  it('hands out review jobs to eligible reviewers, first when the review column is full', async () => {
    const { asAdmin, member } = await setup();
    const a = await member('alice', 'developer');
    const b = await member('brian', 'developer');
    await report(asAdmin, 'Reviewed work', { priority: 'low' });
    await report(asAdmin, 'Urgent new work', { priority: 'urgent' });
    await a('POST', '/issues/YT-1/claim', {});
    await a('POST', '/issues/YT-1/review', { note: 'Please check' });

    // No limit: most urgent first, so b gets the urgent work.
    let next = await b('POST', '/issues/next', {});
    expect(next.body).toMatchObject({ job: 'work', issue: { key: 'YT-2' } });
    expect(next.body.next_step).toBeUndefined();
    await b('POST', '/issues/YT-2/release', {});

    // Review column full (1 of 1): review work comes before new work.
    await asAdmin('PATCH', '/projects/YT', { wip_limits: { review: 1 } });
    next = await b('POST', '/issues/next', {});
    expect(next.body).toMatchObject({ job: 'review', issue: { key: 'YT-1', status: 'review', handler: 'alice', claim: { holder: 'brian' }, review: { requested_by: 'alice' } } });
    expect(next.body.next_step).toContain('submit_review');
    await b('POST', '/issues/YT-1/release', {});

    // job: work skips reviews; the author never gets their own review.
    expect((await b('POST', '/issues/next', { job: 'work' })).body).toMatchObject({ job: 'work', issue: { key: 'YT-2' } });
    await b('POST', '/issues/YT-2/release', {});
    expect((await a('POST', '/issues/next', { job: 'review' })).body).toMatchObject({ job: null, issue: null });
    const mine = await a('POST', '/issues/next', {});
    expect(mine.body).toMatchObject({ job: 'work', issue: { key: 'YT-2' } });
  });

  it('job review returns only review jobs, by priority', async () => {
    const { asAdmin, member } = await setup();
    const a = await member('alice', 'developer');
    const b = await member('brian', 'developer');
    await report(asAdmin, 'Low', { priority: 'low' });
    await report(asAdmin, 'High', { priority: 'high' });
    await report(asAdmin, 'Plain new');
    for (const k of ['YT-1', 'YT-2']) {
      await a('POST', `/issues/${k}/claim`, {});
      await a('POST', `/issues/${k}/review`, {});
    }
    const r = await b('POST', '/issues/next', { job: 'review' });
    expect(r.body).toMatchObject({ job: 'review', issue: { key: 'YT-2' }, remaining: 1 });
  });
});

describe('Ready gate', () => {
  it('readiness and its reasons are on every issue, and search filters by it', async () => {
    const { asAdmin } = await setup();
    await report(asAdmin, 'No criteria');
    await report(asAdmin, 'Has criteria', { acceptance_criteria: '- [ ] Calls survive 30 s idle' });
    await report(asAdmin, 'Blocked', { acceptance_criteria: '- [ ] x' });
    await report(asAdmin, 'Waiting', { acceptance_criteria: '- [ ] y' });
    await asAdmin('POST', '/issues/YT-3/links', { type: 'blocked_by', target: 'YT-1' });
    await asAdmin('POST', '/issues/YT-4/transition', { status: 'feedback' });
    const get = async (k: string) => (await asAdmin('GET', `/issues/${k}`)).body;
    expect((await get('YT-1')).ready).toEqual({ ready: false, required: false, reasons: [{ code: 'NO_ACCEPTANCE_CRITERIA', message: expect.any(String) }] });
    expect((await get('YT-2')).ready).toMatchObject({ ready: true, reasons: [] });
    expect((await get('YT-2')).acceptance_criteria).toBe('- [ ] Calls survive 30 s idle');
    expect((await get('YT-3')).ready.reasons.map((r: any) => r.code)).toEqual(['BLOCKED']);
    expect((await get('YT-4')).ready.reasons.map((r: any) => r.code)).toEqual(['WAITING_ON_FEEDBACK']);
    const keys = async (q: string) => (await asAdmin('GET', `/issues?${q}`)).body.issues.map((i: any) => i.key).sort();
    expect(await keys('ready=true')).toEqual(['YT-2']);
    expect(await keys('ready=false')).toEqual(['YT-1', 'YT-3', 'YT-4']);
    // Resolving the blocker makes YT-3 ready; editing criteria is a field change (revision moves, event recorded).
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    expect((await get('YT-3')).ready.ready).toBe(true);
    const before = (await get('YT-1')).revision;
    const upd = await asAdmin('PATCH', '/issues/YT-1', { acceptance_criteria: '- [x] done', expected_revision: before });
    expect(upd.body.revision).toBe(before + 1);
    const ev = (await asAdmin('GET', '/events?issue=YT-1')).body.events.find((e: any) => e.field === 'acceptance_criteria');
    expect(ev).toMatchObject({ type: 'updated', new: '- [x] done' });
  });

  it('when required, next_issue hands out only Ready issues (blocked ones even with include_blocked)', async () => {
    const { asAdmin, member } = await setup();
    const bot = await member('bot', 'developer');
    const mgr = await member('mgr', 'manager', 'human');
    await report(asAdmin, 'Urgent but vague', { priority: 'urgent' });
    await report(asAdmin, 'Blocked but clear', { priority: 'high', acceptance_criteria: '- [ ] a' });
    await report(asAdmin, 'Clear', { acceptance_criteria: '- [ ] b' });
    await asAdmin('POST', '/issues/YT-2/links', { type: 'blocked_by', target: 'YT-1' });
    // Off: the urgent issue goes first.
    expect((await bot('POST', '/issues/next', {})).body.issue.key).toBe('YT-1');
    await bot('POST', '/issues/YT-1/release', {});
    const on = await mgr('PATCH', '/projects/YT', { require_ready: true });
    expect(on.body.flow.require_ready).toBe(true);
    expect((await asAdmin('GET', '/issues/YT-1')).body.ready.required).toBe(true);
    const r = await bot('POST', '/issues/next', { include_blocked: true });
    expect(r.body).toMatchObject({ job: 'work', issue: { key: 'YT-3' }, remaining: 0 });
    await bot('POST', '/issues/YT-3/release', {});
    // Review jobs aren't gated: the work is already done.
    const bob = await member('bob', 'developer');
    await bob('POST', '/issues/YT-1/claim', {});
    await bob('POST', '/issues/YT-1/review', {});
    expect((await bot('POST', '/issues/next', { job: 'review' })).body.issue.key).toBe('YT-1');
  });
});

describe('MCP: review and flow tools', () => {
  it('lists request_review, submit_review and update_project and runs a review', async () => {
    const { app, asAdmin, member, svc } = await setup();
    await member('bot', 'developer');
    const botToken = svc.createToken(null, { username: 'bot', name: 'mcp', scopes: ['read', 'write'] }).token;
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${botToken}` } } }));
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['request_review', 'submit_review', 'update_project']));
    const props = (n: string) => Object.keys((tools.find((t) => t.name === n)!.inputSchema as any).properties);
    expect(props('next_issue')).toContain('job');
    expect(props('search_issues')).toContain('ready');
    expect(props('report_issue')).toContain('acceptance_criteria');
    expect(props('update_project')).toEqual(expect.arrayContaining(['wip_limits', 'wip_mode', 'require_ready']));
    const parse = (r: any) => JSON.parse(r.content[0].text);
    await report(asAdmin, 'Via MCP');
    await client.callTool({ name: 'claim_issue', arguments: { issue: 'YT-1' } });
    const asked = parse(await client.callTool({ name: 'request_review', arguments: { issue: 'YT-1', note: 'done' } }));
    expect(asked.status).toBe('review');
    const self = await client.callTool({ name: 'submit_review', arguments: { issue: 'YT-1', verdict: 'approve' } });
    expect(self.isError).toBe(true);
    expect(parse(self).error.code).toBe('OWN_WORK');
    const notMgr = await client.callTool({ name: 'update_project', arguments: { project: 'YT', wip_mode: 'enforce' } });
    expect(notMgr.isError).toBe(true);
  });
});
