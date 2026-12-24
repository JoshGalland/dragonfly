// Factory view (0.13.0): phase derivation, GitHub classification from fixtures (no network), caching and rate limits,
// token hygiene, visibility, the endpoint, the project setting, and the MCP tool.
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { derivePhase } from '../src/factory.js';
import { GitHub, GitHubUnavailable, TTL, checkState, classify, type FetchLike } from '../src/github.js';
import { migrate } from '../src/db.js';
import { UNDO_0130, setup } from './helpers.js';

const TOKEN = 'github_pat_TESTSECRET_0123456789abcdef';
type Fx = { status: number; body?: unknown; headers?: Record<string, string> };

/** A fetch that answers from fixtures keyed by path (with query), records what was asked, and 404s the rest. */
function fixtures(routes: Record<string, Fx | (() => Fx | Promise<Fx>)>, opts: { delayMs?: number } = {}) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, headers: init.headers });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const path = url.replace('https://api.github.com', '');
      const r = routes[path];
      const fx: Fx = typeof r === 'function' ? await r() : (r ?? { status: 404, body: { message: 'Not Found' } });
      const headers = new Map(Object.entries({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1999999999', ...(fx.headers ?? {}) }));
      return { status: fx.status, headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null }, json: async () => fx.body ?? null };
    } finally {
      inFlight--;
    }
  };
  return { fetch, seen, max: () => maxInFlight };
}

const ok = (body: unknown): Fx => ({ status: 200, body });
const cmp = (status: string) => ok({ status });
const pr = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, title: `PR ${n}`, html_url: `https://github.com/acme/app/pull/${n}`, state: 'open', draft: false, merged_at: null, merge_commit_sha: null,
  head: { sha: `${n}`.padStart(7, '1'), ref: `fix-${n}` }, ...extra,
});

const SHA = { shipped: 'aaaaaaa1', merged: 'bbbbbbb2', inPr: 'ccccccc3', local: 'ddddddd4', pushed: 'eeeeeee5', squash: 'fffffff6' };
const ROUTES: Record<string, Fx> = {
  '/repos/acme/app': ok({ default_branch: 'main', private: false, html_url: 'https://github.com/acme/app' }),
  '/repos/acme/app/releases/latest': ok({ tag_name: 'v1.0.0', name: 'v1.0.0', html_url: 'https://github.com/acme/app/releases/tag/v1.0.0', published_at: '2026-12-10T00:00:00Z' }),
  [`/repos/acme/app/compare/main...${SHA.shipped}?per_page=1`]: cmp('behind'),
  [`/repos/acme/app/compare/v1.0.0...${SHA.shipped}?per_page=1`]: cmp('behind'),
  [`/repos/acme/app/compare/main...${SHA.merged}?per_page=1`]: cmp('identical'),
  [`/repos/acme/app/compare/v1.0.0...${SHA.merged}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/compare/main...${SHA.inPr}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/commits/${SHA.inPr}/pulls`]: ok([pr(7, { head: { sha: SHA.inPr, ref: 'fix-7' } })]),
  [`/repos/acme/app/commits/${SHA.inPr}/check-runs?per_page=100`]: ok({ check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }] }),
  [`/repos/acme/app/commits/${SHA.inPr}/status`]: ok({ state: 'pending', total_count: 0 }),
  '/repos/acme/app/pulls/7/reviews?per_page=100': ok([{ user: { login: 'kim' }, state: 'COMMENTED' }, { user: { login: 'kim' }, state: 'APPROVED' }]),
  [`/repos/acme/app/compare/main...${SHA.pushed}?per_page=1`]: cmp('diverged'),
  [`/repos/acme/app/commits/${SHA.pushed}/pulls`]: ok([]),
  [`/repos/acme/app/compare/main...${SHA.squash}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/commits/${SHA.squash}/pulls`]: ok([pr(9, { state: 'closed', merged_at: '2026-12-11T00:00:00Z', merge_commit_sha: '9999999', head: { sha: SHA.squash, ref: 'fix-9' } })]),
  '/repos/acme/app/compare/v1.0.0...9999999?per_page=1': cmp('behind'),
  '/repos/acme/app/pulls?head=acme%3Afeature%2Fx&state=all&per_page=5': ok([pr(11, { draft: true, head: { sha: '1111111', ref: 'feature/x' } })]),
  '/repos/acme/app/commits/1111111/check-runs?per_page=100': ok({ check_runs: [{ status: 'in_progress', conclusion: null }] }),
  '/repos/acme/app/commits/1111111/status': ok({ state: 'failure', total_count: 1 }),
  '/repos/acme/app/pulls?head=acme%3Afeature%2Fpushed&state=all&per_page=5': ok([]),
  '/repos/acme/app/branches/feature/pushed': ok({ name: 'feature/pushed' }),
  '/repos/acme/app/pulls?head=acme%3Afeature%2Fgone&state=all&per_page=5': ok([]),
};
const CTX = { repo: 'acme/app', defaultBranch: 'main', latestTag: 'v1.0.0' };

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('phase of an agent loop', () => {
  it('goes context → act → verify, and review for review jobs', () => {
    const none = { job: 'work' as const, notes: 0, code: false, test_runs: 0 };
    expect(derivePhase(none)).toEqual({ phase: 'context', progress: 0.25 });
    expect(derivePhase({ ...none, notes: 1 }).phase).toBe('act');
    expect(derivePhase({ ...none, code: true }).phase).toBe('act');
    expect(derivePhase({ ...none, notes: 2, test_runs: 1 })).toEqual({ phase: 'verify', progress: 0.75 });
    expect(derivePhase({ ...none, test_runs: 1 }).phase).toBe('verify');
    expect(derivePhase({ ...none, job: 'review' })).toEqual({ phase: 'review', progress: 1 });
  });
});

describe('GitHub: where a fix is', () => {
  const gh = () => new GitHub({ token: TOKEN, fetch: fixtures(ROUTES).fetch });
  it('classifies commits: shipped, merged, in a PR (with CI and review), squash-merged, pushed, local only', async () => {
    const g = gh();
    const c = (commit_sha: string | null, branch: string | null = null) => classify(g, CTX, { commit_sha, branch });
    expect(await c(SHA.shipped)).toMatchObject({ stage: 'shipped', tag: 'v1.0.0' });
    expect(await c(SHA.merged)).toMatchObject({ stage: 'merged', detail: 'on_default_branch' });
    const inPr = await c(SHA.inPr);
    expect(inPr).toMatchObject({ stage: 'in_pr', detail: 'open', pr: { number: 7, checks: 'success', review: 'approved', url: 'https://github.com/acme/app/pull/7' } });
    expect(await c(SHA.squash)).toMatchObject({ stage: 'shipped', pr: { number: 9, merged: true } });
    expect(await c(SHA.pushed)).toEqual({ stage: 'ready_to_push', detail: 'pushed' });
    expect(await c(SHA.local)).toEqual({ stage: 'ready_to_push', detail: 'local_only' });
    expect(await c(null)).toEqual({ stage: 'unknown', detail: 'no_commit' });
    expect(await c('not a sha')).toEqual({ stage: 'unknown', detail: 'not_a_sha' });
  });

  it('classifies branches: draft PR with failing CI, pushed without a PR, never pushed', async () => {
    const g = gh();
    expect(await classify(g, CTX, { commit_sha: null, branch: 'feature/x' })).toMatchObject({ stage: 'in_pr', detail: 'draft', pr: { number: 11, checks: 'failure', review: 'none' } });
    expect(await classify(g, CTX, { commit_sha: null, branch: 'feature/pushed' })).toEqual({ stage: 'ready_to_push', detail: 'pushed' });
    expect(await classify(g, CTX, { commit_sha: null, branch: 'feature/gone' })).toEqual({ stage: 'ready_to_push', detail: 'local_only' });
    // A commit GitHub doesn't have, on a branch with an open PR: in the PR.
    expect(await classify(g, CTX, { commit_sha: SHA.local, branch: 'feature/x' })).toMatchObject({ stage: 'in_pr' });
  });

  it('without a release, merged commits stay merged', async () => {
    expect(await classify(gh(), { ...CTX, latestTag: null }, { commit_sha: SHA.shipped, branch: null })).toMatchObject({ stage: 'merged' });
  });
});

describe('GitHub: caching, rate limits, timeouts, concurrency', () => {
  it('caches per URL with a TTL, longer for settled facts, and never fetches one URL twice at once', async () => {
    let t = 1_000_000;
    const fx = fixtures(ROUTES, { delayMs: 5 });
    const g = new GitHub({ fetch: fx.fetch, now: () => t });
    await Promise.all([classify(g, CTX, { commit_sha: SHA.merged, branch: null }), classify(g, CTX, { commit_sha: SHA.merged, branch: null })]);
    const first = g.requests;
    expect(first).toBe(2); // compare main, compare tag: once each despite two callers
    await classify(g, CTX, { commit_sha: SHA.merged, branch: null });
    expect(g.requests).toBe(first);
    t += TTL.moving + 1; // "not in the tag yet" expires; "on main" is settled and stays
    await classify(g, CTX, { commit_sha: SHA.merged, branch: null });
    expect(g.requests).toBe(first + 1);
    expect(fx.seen.at(-1)!.url).toContain('/compare/v1.0.0...');
  });

  it('limits requests in flight', async () => {
    const fx = fixtures(ROUTES, { delayMs: 20 });
    const g = new GitHub({ fetch: fx.fetch, concurrency: 2 });
    await Promise.all(Object.values(SHA).map((s) => classify(g, CTX, { commit_sha: s, branch: null })));
    expect(fx.max()).toBeLessThanOrEqual(2);
    expect(g.requests).toBeGreaterThan(6);
  });

  it('backs off when the rate limit is spent, serving stale answers with their age, and resumes after the reset', async () => {
    let t = 1_000_000;
    let limited = false;
    const reset = Math.floor((t + 10 * 60_000) / 1000);
    const path = `/repos/acme/app/compare/main...${SHA.pushed}?per_page=1`;
    const fx = fixtures({
      ...ROUTES,
      [path]: () => (limited ? { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } } : cmp('diverged')),
    });
    const g = new GitHub({ fetch: fx.fetch, now: () => t });
    const fresh = await g.get(path, TTL.moving);
    expect(fresh.stale).toBe(false);
    limited = true;
    t += TTL.moving + 1;
    const r1 = await g.get(path, TTL.moving); // the request is refused: the cached copy comes back stale
    expect(r1).toMatchObject({ status: 200, stale: true, fetchedAt: fresh.fetchedAt });
    expect(g.backedOffUntil).toBe(reset * 1000);
    const sent = g.requests;
    await g.get(path, TTL.moving);
    await expect(g.get('/repos/acme/app/commits/x/pulls', TTL.pulls)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(g.requests).toBe(sent); // nothing goes out while backing off
    limited = false;
    t = reset * 1000 + 1;
    expect((await g.get(path, TTL.moving)).stale).toBe(false);
  });

  it('stops before the last request and honours Retry-After', async () => {
    let t = 5_000_000;
    const fx = fixtures({
      '/a': { status: 200, body: {}, headers: { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': String(Math.floor(t / 1000) + 60) } },
      '/b': { status: 403, body: {}, headers: { 'retry-after': '30', 'x-ratelimit-remaining': '100' } },
    });
    const g = new GitHub({ fetch: fx.fetch, now: () => t });
    await g.get('/a', 1000);
    expect(g.backedOffUntil).not.toBeNull();
    t += 61_000;
    await expect(g.get('/b', 1000)).rejects.toBeInstanceOf(GitHubUnavailable);
    expect(g.backedOffUntil).toBe(t + 30_000);
  });

  it('times out fast', async () => {
    const g = new GitHub({ timeoutMs: 30, fetch: (_u, init) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason))) });
    await expect(g.get('/slow', 1000)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('GitHub token hygiene', () => {
  it('sends the token only in the Authorization header and never in errors or logs', async () => {
    const logs: string[] = [];
    const fx = fixtures({ ...ROUTES, '/boom': { status: 500 }, '/limited': { status: 429, headers: { 'retry-after': '5' } } });
    const g = new GitHub({ token: TOKEN, fetch: fx.fetch, log: (m, d) => logs.push(m + JSON.stringify(d ?? {})) });
    await g.get('/repos/acme/app', 1000);
    expect(fx.seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fx.seen[0]!.url).not.toContain(TOKEN);
    const errors: unknown[] = [];
    await g.get('/boom', 1000).catch((e) => errors.push(e));
    await g.get('/limited', 1000).catch((e) => errors.push(e));
    const net = new GitHub({ token: TOKEN, log: (m, d) => logs.push(m + JSON.stringify(d ?? {})), fetch: async () => { throw new Error(`connect failed with Bearer ${TOKEN}`); } });
    await net.get('/x', 1000).catch((e) => errors.push(e));
    expect(errors).toHaveLength(3);
    for (const e of errors) expect(`${(e as Error).message} ${JSON.stringify(e)} ${(e as Error).stack}`).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(g)).not.toContain(TOKEN.slice(12)); // not even in a serialised client
  });

  it('anonymous when no token is set', async () => {
    const fx = fixtures(ROUTES);
    const g = new GitHub({ fetch: fx.fetch });
    await g.get('/repos/acme/app', 1000);
    expect(fx.seen[0]!.headers.authorization).toBeUndefined();
    expect(g.authenticated).toBe(false);
  });
});

// ---------------------------------------------------------------- the endpoint

async function seeded(github: GitHub | null = new GitHub({ token: TOKEN, fetch: fixtures(ROUTES).fetch })) {
  const s = await setup({ github, githubBudgetMs: 2000 });
  const { asAdmin, member, clock } = s;
  const bot = await member('bot', 'developer');
  const bot2 = await member('bot2', 'developer');
  const kim = await member('kim', 'manager', 'human');
  await asAdmin('POST', '/projects/YT/versions', { name: '1.0' });
  await asAdmin('PATCH', '/projects/YT/versions/1.0', { released: true });
  const report = (summary: string, extra: Record<string, unknown> = {}) => asAdmin('POST', '/issues', { project: 'YT', summary, ...extra });
  // Queue: YT-1 Ready feature, YT-2 bug without criteria, YT-3 waiting on a person, YT-4 blocked by YT-2.
  await report('Dark mode for settings', { severity: 'feature', acceptance_criteria: '- [ ] toggle' });
  await report('Crash on launch', { severity: 'crash', priority: 'urgent' });
  await report('Need a log', { severity: 'minor' });
  await asAdmin('POST', '/issues/YT-3/transition', { status: 'feedback' });
  await report('Blocked thing', { severity: 'major', acceptance_criteria: 'x' });
  await asAdmin('POST', '/issues/YT-2/links', { type: 'blocks', target: 'YT-4' });
  // Loops: YT-5 context, YT-6 act (analysis note), YT-7 verify (test run), YT-8 review job by bot2.
  for (const n of [5, 6, 7, 8]) await report(`Loop ${n}`);
  await bot('POST', '/issues/YT-5/claim', {});
  await bot('POST', '/issues/YT-6/claim', {});
  await bot('POST', '/issues/YT-6/notes', { kind: 'analysis', body: 'Found it' });
  await bot2('POST', '/issues/YT-7/claim', {});
  await bot2('PATCH', '/issues/YT-7', { commit_sha: SHA.inPr });
  await bot2('POST', '/issues/YT-7/tests', { name: 'repro', result: 'pass' });
  await bot('POST', '/issues/YT-8/claim', {});
  await bot('POST', '/issues/YT-8/review', { note: 'please check' });
  await bot2('POST', '/issues/YT-8/claim', {});
  // YT-9 waits in review, unclaimed.
  await report('Loop 9');
  await bot('POST', '/issues/YT-9/claim', {});
  await bot('POST', '/issues/YT-9/review', { note: 'ready' });
  // Resolved fixes: shipped, merged, in PR, local only, version released without commit, no commit.
  const fixed = async (summary: string, extra: Record<string, unknown>) => {
    const k = (await report(summary)).body.issue.key;
    if (extra.branch) await asAdmin('PATCH', `/issues/${k}`, { branch: extra.branch });
    await asAdmin('POST', `/issues/${k}/transition`, { status: 'resolved', ...(extra.commit_sha ? { commit_sha: extra.commit_sha } : {}), ...(extra.fixed_version ? { fixed_version: extra.fixed_version } : {}) });
    return k;
  };
  await fixed('Shipped fix', { commit_sha: SHA.shipped });
  await fixed('Merged fix', { commit_sha: SHA.merged });
  await fixed('PR fix', { commit_sha: SHA.inPr });
  await fixed('Local fix', { commit_sha: SHA.local });
  await fixed('Released by version', { fixed_version: '1.0' });
  await fixed('No commit', {});
  // A regression and an occurrence.
  await report('Fingerprinted', { fingerprint: 'fp-1' });
  await asAdmin('POST', '/issues/YT-16/transition', { status: 'resolved' });
  await report('Fingerprinted', { fingerprint: 'fp-1' });
  clock.t += 60_000;
  return { ...s, bot, bot2, kim };
}

describe('GET /factory', () => {
  it('shows every stage from real data, with GitHub grouping and statuses', async () => {
    const { asAdmin, kim } = await seeded();
    await kim('PATCH', '/projects/YT', { github_repo: 'acme/app' });
    const r = await asAdmin('GET', '/factory?project=YT&tz=Australia/Sydney');
    expect(r.status).toBe(200);
    const f = r.body;
    expect(f.project).toEqual({ key: 'YT', name: 'Yall Talk' });
    expect(f.people).toMatchObject({ status: 'live', managers: [{ username: 'kim', kind: 'human' }], working_agreement: { exists: false } });

    // YT-16 reopened as a regression, so it is back in the queue too.
    expect(f.context).toMatchObject({ status: 'live', total: 5, ready: 1, not_ready: 4, waiting_on_people: 1, blocked: 1, more: 0 });
    expect(f.context.items[0]).toMatchObject({ key: 'YT-2', severity: 'crash', priority: 'urgent' });
    expect(f.context.items.find((i: any) => i.key === 'YT-1')).toMatchObject({ ready: true });
    expect(f.context.items.find((i: any) => i.key === 'YT-4')).toMatchObject({ blocked: true, ready: false });
    expect(f.context.by_severity).toEqual(expect.arrayContaining([{ severity: 'feature', count: 1 }, { severity: 'crash', count: 1 }]));

    const loop = (k: string) => f.act.loops.find((l: any) => l.issue.key === k);
    expect(loop('YT-5')).toMatchObject({ phase: 'context', holder: 'bot', holder_kind: 'agent', job: 'work', stale: false });
    expect(loop('YT-6')).toMatchObject({ phase: 'act', signals: { notes: 1 } });
    expect(loop('YT-7')).toMatchObject({ phase: 'verify', signals: { code: true, test_runs: 1 }, holder: 'bot2' });
    expect(loop('YT-8')).toMatchObject({ phase: 'review', job: 'review', holder: 'bot2' });
    expect(loop('YT-5').seconds_left).toBeGreaterThan(1500);
    expect(f.act.runner).toMatchObject({ status: 'offline', reason: expect.stringContaining('No runner registered'), paused: false });
    expect(loop('YT-5').run).toBeNull();

    expect(f.review.items.map((i: any) => i.key)).toEqual(['YT-8', 'YT-9']);
    expect(f.review.items[0]).toMatchObject({ requested_by: 'bot', reviewer: 'bot2' });
    expect(f.review.items[1]).toMatchObject({ reviewer: null });
    // Sign-off is built (0.12.0) but this project asks for none: offline, saying how to turn it on.
    expect(f.review.signoff).toMatchObject({ status: 'offline', reason: expect.stringContaining('no tags or categories'), pending: [], recent: [], approvers: ['kim'] });
    // The default Definition of Done (warn: tests verified, a lesson on a bug) on items in review and ready to push.
    expect(f.review.done_mode).toBe('warn');
    expect(f.review.items[1]).toMatchObject({ signoff: null, done: { mode: 'warn', ok: false, rules: 2, failing: [{ rule: 'tests_verified' }, { rule: 'lesson_recorded' }] } });
    expect(f.review.ready_to_push).toBe(1);
    expect(f.production.groups.ready_to_push[0].done).toMatchObject({ ok: false, failing: [{ rule: 'tests_verified' }, { rule: 'lesson_recorded' }] });

    expect(f.production.status).toBe('live');
    expect(f.production.github).toMatchObject({ connected: true, repo: 'acme/app', default_branch: 'main', authenticated: true, latest_release: { tag: 'v1.0.0' } });
    const keys = (g: string) => f.production.groups[g].map((i: any) => i.summary);
    expect(keys('shipped').sort()).toEqual(['Released by version', 'Shipped fix']);
    expect(f.production.groups.shipped.find((i: any) => i.summary === 'Released by version')).toMatchObject({ source: 'version', version_released: true });
    expect(keys('merged')).toEqual(['Merged fix']);
    expect(keys('in_pr')).toEqual(['PR fix']);
    expect(f.production.groups.in_pr[0].pr).toMatchObject({ number: 7, checks: 'success', review: 'approved' });
    expect(f.production.groups.ready_to_push[0]).toMatchObject({ summary: 'Local fix', detail: 'local_only' });
    expect(keys('untracked')).toEqual(['No commit']);
    expect(f.production.per_day).toMatchObject({ status: 'live', measure: 'resolved', tz: 'Australia/Sydney' });
    expect(f.production.per_day.days).toHaveLength(30);
    expect(f.production.per_day.days.at(-1).count).toBe(7); // six fixes and the fingerprinted issue, all today
    expect(f.production.deploys.status).toBe('not_built');

    expect(f.learn).toMatchObject({ status: 'live', notes: { analysis: 1, fix: 0 }, lessons: { status: 'live', count: 0 } });
    expect(f.self_healing).toMatchObject({ status: 'live', regression_count: 1, occurrences: 1, fingerprinted_open: 1, failures_open: 0, intake: { status: 'offline' } });
    expect(f.self_healing.regressions[0].key).toBe('YT-16');
    expect(JSON.stringify(f)).not.toContain(TOKEN);
  });

  it('says GitHub is offline (not zero) without a repository, and when the repository is not visible', async () => {
    const { asAdmin, kim } = await seeded();
    let f = (await asAdmin('GET', '/factory?project=YT')).body;
    expect(f.production).toMatchObject({ status: 'offline', reason: expect.stringContaining('GitHub not connected'), github: { connected: false, repo: null } });
    // Without GitHub, only released versions count as shipped; everything else is untracked, not "ready to push".
    expect(f.production.counts).toMatchObject({ shipped: 1, ready_to_push: 0, in_pr: 0, merged: 0, untracked: 5 });
    expect(f.production.groups.untracked[0].detail).toBe('github_offline');
    expect(f.production.per_day.status).toBe('live');
    await kim('PATCH', '/projects/YT', { github_repo: 'acme/secret' });
    f = (await asAdmin('GET', '/factory?project=YT')).body;
    expect(f.production).toMatchObject({ status: 'offline', reason: expect.stringContaining("can't read it") });
    expect(f.production.reason).toContain('Actions, Commit statuses, Contents, Metadata and Pull requests');
  });

  it("follows the project's first linked repository (Repos) before the older github_repo field", async () => {
    const { asAdmin, kim, db } = await seeded();
    await kim('PATCH', '/projects/YT', { github_repo: 'acme/secret', github_default_branch: 'release' });
    const now = new Date().toISOString();
    const conn = db.prepare("INSERT INTO git_connections (provider, name, config, created_at) VALUES ('github', 'gh', '{}', ?)").run(now).lastInsertRowid;
    const pid = (db.prepare("SELECT id FROM projects WHERE key = 'YT'").get() as { id: number }).id;
    const admin = (db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number }).id;
    db.prepare("INSERT INTO repos (project_id, connection_id, external_id, full_name, name, default_branch, visibility, created_by, created_at) VALUES (?, ?, '1', 'acme/app', 'app', 'main', 'public', ?, ?)").run(pid, conn, admin, now);
    const f = (await asAdmin('GET', '/factory?project=YT')).body;
    expect(f.production.status).toBe('live');
    expect(f.production.github).toMatchObject({ repo: 'acme/app', source: 'repos', connected: true });
    db.prepare('UPDATE repos SET archived_at = ?').run(now);
    const g = (await asAdmin('GET', '/factory?project=YT')).body;
    expect(g.production.github).toMatchObject({ repo: 'acme/secret', source: 'project' });
  });

  it('anonymous GitHub: a private repository says to set the token; GitHub off and outages are offline', async () => {
    const anon = await seeded(new GitHub({ fetch: fixtures({}).fetch }));
    await anon.kim('PATCH', '/projects/YT', { github_repo: 'acme/private' });
    expect((await anon.asAdmin('GET', '/factory?project=YT')).body.production.reason).toContain('Set DRAGONFLY_GITHUB_TOKEN');
    const off = await seeded(null);
    await off.kim('PATCH', '/projects/YT', { github_repo: 'acme/app' });
    expect((await off.asAdmin('GET', '/factory?project=YT')).body.production).toMatchObject({ status: 'offline', reason: expect.stringContaining('turned off') });
    const down = await seeded(new GitHub({ token: TOKEN, fetch: fixtures({ '/repos/acme/app': { status: 502 } }).fetch }));
    await down.kim('PATCH', '/projects/YT', { github_repo: 'acme/app' });
    const p = (await down.asAdmin('GET', '/factory?project=YT')).body.production;
    expect(p).toMatchObject({ status: 'offline', reason: 'GitHub offline: GitHub answered 502.' });
    expect(JSON.stringify(p)).not.toContain(TOKEN);
  });

  it('answers within its GitHub budget; slow answers fill in on the next request', async () => {
    const slow = fixtures(ROUTES, { delayMs: 150 });
    const s = await setup({ github: new GitHub({ fetch: slow.fetch }), githubBudgetMs: 200 });
    await s.asAdmin('PATCH', '/projects/YT', { github_repo: 'acme/app' });
    const k = (await s.asAdmin('POST', '/issues', { project: 'YT', summary: 'Merged one' })).body.issue.key;
    await s.asAdmin('POST', `/issues/${k}/transition`, { status: 'resolved', commit_sha: SHA.merged });
    const first = (await s.asAdmin('GET', '/factory?project=YT')).body.production;
    expect(first.groups.untracked[0]).toMatchObject({ detail: 'checking' });
    expect(first.github.pending).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    const second = (await s.asAdmin('GET', '/factory?project=YT')).body.production;
    expect(second.counts.merged).toBe(1);
  });

  it('shows sign-offs waiting and decided, with what asks for them, and the Definition of Done', async () => {
    const { asAdmin, bot, kim } = await seeded();
    await kim('PATCH', '/projects/YT', { github_repo: 'acme/app', signoff: { tags: ['release'] }, done: { mode: 'enforce', rules: { commit_recorded: true } } });
    for (const k of ['YT-9', 'YT-6']) await asAdmin('PATCH', `/issues/${k}`, { tags: ['release'] });
    expect((await bot('POST', '/issues/YT-9/signoff', { note: 'Check the changelog' })).status).toBe(200);
    expect((await bot('POST', '/issues/YT-6/signoff', {})).status).toBe(200);
    expect((await kim('POST', '/issues/YT-6/signoff/decide', { verdict: 'decline', note: 'Needs a migration note' })).status).toBe(200);

    const f = (await kim('GET', '/factory?project=YT')).body;
    expect(f.review.signoff).toMatchObject({ status: 'live', tags: ['release'], categories: [], approvers: ['kim'], can_decide: true });
    expect(f.review.signoff.pending).toEqual([
      expect.objectContaining({ key: 'YT-9', requested_by: 'bot', requested_by_kind: 'agent', action: 'resolve', note: 'Check the changelog', required_by: 'tag release', requested_at: expect.any(String) }),
    ]);
    expect(f.review.signoff.recent).toEqual([
      expect.objectContaining({ key: 'YT-6', outcome: 'declined', decided_by: 'kim', decision_note: 'Needs a migration note', requested_by: 'bot', implicit: false }),
    ]);
    const yt9 = f.review.items.find((i: any) => i.key === 'YT-9');
    expect(yt9).toMatchObject({ signoff: 'pending', done: { mode: 'enforce', ok: false, rules: 3 } });
    expect(yt9.done.failing.map((r: any) => r.rule)).toEqual(['tests_verified', 'commit_recorded', 'lesson_recorded']);
    // The ready-to-push fix has its commit, so only its tests and its lesson are missing.
    expect(f.production.groups.ready_to_push[0].done).toMatchObject({ ok: false, rules: 3, failing: [{ rule: 'tests_verified' }, { rule: 'lesson_recorded' }] });
    // Agents see the same, but can't decide.
    expect((await bot('GET', '/factory?project=YT')).body.review.signoff).toMatchObject({ can_decide: false, pending: [expect.objectContaining({ key: 'YT-9' })] });
    // Definition of Done off: no checks on items.
    await kim('PATCH', '/projects/YT', { done: { mode: 'off' } });
    const off = (await kim('GET', '/factory?project=YT')).body;
    expect(off.review.items.every((i: any) => i.done === null)).toBe(true);
  });

  it('flags lapsed and stale claims and shows WIP limits', async () => {
    const { asAdmin, bot, clock } = await seeded();
    await asAdmin('PATCH', '/projects/YT', { wip_limits: { assigned: 2 } });
    await bot('POST', '/issues/YT-1/claim', { ttl_seconds: 7200 });
    clock.t += 61 * 60_000; // YT-5/6 (30 min leases) lapse; YT-1's lease runs, with no activity for an hour
    const f = (await asAdmin('GET', '/factory?project=YT')).body;
    expect(f.act.lapsed.map((l: any) => l.issue.key)).toEqual(expect.arrayContaining(['YT-5', 'YT-6']));
    expect(f.act.loops.find((l: any) => l.issue.key === 'YT-1')).toMatchObject({ stale: true, phase: 'context' });
    expect(f.act.wip).toEqual([expect.objectContaining({ status: 'assigned', limit: 2 })]);
    // Lapsed claims are back in the queue.
    expect(f.context.items.map((i: any) => i.key)).toEqual(expect.arrayContaining(['YT-5', 'YT-6']));
  });

  it('respects visibility: no project, no factory; private notes count only for developers', async () => {
    const { asAdmin, member, svc } = await seeded();
    const outsider = await member('outsider', '', 'human');
    const r = await outsider('GET', '/factory?project=YT');
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain('Loop');
    await asAdmin('POST', '/issues/YT-6/notes', { kind: 'fix', body: 'secret', visibility: 'private' });
    const reporter = await member('rep', 'reporter', 'human');
    expect((await reporter('GET', '/factory?project=YT')).body.learn.notes.fix).toBe(0);
    expect((await asAdmin('GET', '/factory?project=YT')).body.learn.notes.fix).toBe(1);
    // Another project's work never appears.
    await asAdmin('POST', '/projects', { key: 'OTHER', name: 'Other' });
    await asAdmin('POST', '/issues', { project: 'OTHER', summary: 'Other project issue' });
    expect(JSON.stringify((await asAdmin('GET', '/factory?project=YT')).body)).not.toContain('Other project issue');
    expect(svc).toBeDefined();
    expect((await asAdmin('GET', '/factory')).status).toBe(400);
    expect((await asAdmin('GET', '/factory?project=YT&tz=Mars/Base')).body.error).toMatchObject({ field: 'tz' });
  });
});

describe('project GitHub setting', () => {
  it('the migration adds the columns to existing projects, empty', async () => {
    const { db, asAdmin } = await setup({ github: null });
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    db.exec(UNDO_0130 + 'PRAGMA user_version = 19;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    expect((await asAdmin('GET', '/projects/YT')).body.github).toEqual({ repo: null, default_branch: null });
  });

  it('is set by managers, validated, recorded and cleared', async () => {
    const { asAdmin, member } = await setup({ github: null });
    const dev = await member('dev', 'developer');
    expect((await dev('PATCH', '/projects/YT', { github_repo: 'acme/app' })).status).toBe(403);
    for (const bad of ['acme', 'acme/app/extra', 'ac me/app', '-acme/app', 'acme/..', 'https://github.com/acme/app'])
      expect((await asAdmin('PATCH', '/projects/YT', { github_repo: bad })).status, bad).toBe(400);
    expect((await asAdmin('PATCH', '/projects/YT', { github_default_branch: 'a..b' })).status).toBe(400);
    let p = (await asAdmin('PATCH', '/projects/YT', { github_repo: 'acme/app', github_default_branch: 'release/1.x' })).body;
    expect(p.github).toEqual({ repo: 'acme/app', default_branch: 'release/1.x' });
    p = (await asAdmin('PATCH', '/projects/YT', { github_repo: '', github_default_branch: null })).body;
    expect(p.github).toEqual({ repo: null, default_branch: null });
    const ev = (await asAdmin('GET', '/events?project=YT')).body.events.filter((e: any) => e.type === 'project_updated');
    expect(ev.map((e: any) => e.field)).toEqual(['github_repo', 'github_default_branch', 'github_repo', 'github_default_branch']);
  });
});

describe('MCP factory_state', () => {
  it('returns the factory view to an agent', async () => {
    const { app, svc } = await seeded(null);
    const tok = svc.createToken(null, { username: 'bot', name: 'mcp', scopes: ['read'] }).token;
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    const tool = (await client.listTools()).tools.find((t) => t.name === 'factory_state')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    const res: any = await client.callTool({ name: 'factory_state', arguments: { project: 'YT', days: 14 } });
    const f = JSON.parse(res.content[0].text);
    expect(f.act.loops.length).toBe(4);
    expect(f.production.per_day.days).toHaveLength(14);
    expect(f.production.status).toBe('offline');
    const missing: any = await client.callTool({ name: 'factory_state', arguments: { project: 'NOPE' } });
    expect(missing.isError).toBe(true);
  });
});

describe('CI state with a fine-grained personal access token', () => {
  it('falls back to GitHub Actions workflow runs when check runs are refused', async () => {
    const sha = 'abc1234';
    const runsFor = (runs: unknown[]) =>
      fixtures({
        [`/repos/acme/app/commits/${sha}/check-runs?per_page=100`]: { status: 403, body: { message: 'Resource not accessible by personal access token' } },
        [`/repos/acme/app/commits/${sha}/status`]: ok({ state: 'pending', total_count: 0, statuses: [] }),
        [`/repos/acme/app/actions/runs?head_sha=${sha}&per_page=50`]: ok({ total_count: runs.length, workflow_runs: runs }),
      });
    const state = async (runs: unknown[]) => checkState(new GitHub({ token: 't', fetch: runsFor(runs).fetch }), 'acme/app', sha);
    expect(await state([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }])).toBe('success');
    expect(await state([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }])).toBe('failure');
    expect(await state([{ status: 'in_progress', conclusion: null }])).toBe('pending');
    expect(await state([])).toBe('none');
  });

  it('does not ask for workflow runs when check runs are readable', async () => {
    const fx = fixtures({ '/repos/acme/app/commits/def5678/check-runs?per_page=100': ok({ check_runs: [{ status: 'completed', conclusion: 'success' }] }) });
    expect(await checkState(new GitHub({ token: 't', fetch: fx.fetch }), 'acme/app', 'def5678')).toBe('success');
    expect(fx.seen.some((x) => x.url.includes('/actions/runs'))).toBe(false);
  });
});
