// Version control (0.14.0): the GitHub provider against an in-memory GitHub, branches on claim, credentials, changes,
// review binding to the head, the Dragonfly check and gate, the merge queue, resolve on merge, and webhooks.
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { GitHubProvider, remoteChange } from '../src/git/github.js';
import { trailers } from '../src/git/service.js';
import { FakeGitHub, PEM, SECRET, gitEnv } from './fakegithub.js';
import { migrate } from '../src/db.js';
import { UNDO_0140, setup } from './helpers.js';

describe('migration 21', () => {
  it('adds the version-control tables to an existing database', async () => {
    const { db } = await setup();
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(26);
    db.exec(UNDO_0140 + 'PRAGMA user_version = 20;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(26);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('repos','changes','merge_jobs','provider_deliveries')").get()).toEqual({ n: 4 });
  });
});

async function world(opts: { settings?: Record<string, unknown>; fake?: FakeGitHub } = {}) {
  const gh = opts.fake ?? new FakeGitHub();
  const ctx = await setup({ git: { env: gitEnv(), fetch: gh.fetch, inline: true, publicUrl: 'https://df.test', providerOptions: { writeGapMs: 0 } } });
  const git = (ctx.app as any).dragonfly.git;
  const idle = () => git.idle();
  const link = await ctx.asAdmin('POST', '/projects/YT/repos', { repo: 'acme/app', ...(opts.settings ? { settings: opts.settings } : {}) });
  const author = await ctx.member('author', 'developer');
  const reviewer = await ctx.member('reviewer', 'developer');
  const viewer = await ctx.member('viewer', 'viewer');
  const hook = async (h: { body: string; headers: Record<string, string> }) => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/git/webhooks/github', payload: h.body, headers: h.headers });
    await idle();
    return { status: res.statusCode, body: res.json() as any };
  };
  return { ...ctx, gh, git, idle, link, author, reviewer, viewer, hook };
}

async function report(asAdmin: any, summary: string) {
  const r = await asAdmin('POST', '/issues', { project: 'YT', summary });
  expect(r.status).toBe(201);
  return r.body.issue.key as string;
}

/** An issue claimed by author, with one commit pushed and a change open. */
async function withChange(w: Awaited<ReturnType<typeof world>>) {
  const key = await report(w.asAdmin, 'Calls drop after 30s');
  const claim = await w.author('POST', `/issues/${key}/claim`, {});
  expect(claim.status).toBe(200);
  const head = w.gh.push(claim.body.repo.branch, `Fix keepalive\n\nDragonfly-Agent: author\nDragonfly-Issue: ${key}`, 'author');
  const opened = await w.author('POST', `/issues/${key}/changes`, {});
  expect(opened.status).toBe(201);
  return { key, branch: claim.body.repo.branch as string, head, change: opened.body.change };
}

describe('GitHub provider', () => {
  const prov = (gh = new FakeGitHub()) =>
    new GitHubProvider({ app_id: '4242', client_id: 'Iv1.test', private_key: PEM, webhook_secret: SECRET, installation_id: '77' }, { fetch: gh.fetch, writeGapMs: 0 });

  it('signs an RS256 app JWT a minute in the past, issued by the client id', () => {
    const [h, p] = prov().appJwt().split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    expect(claims.iss).toBe('Iv1.test');
    expect(claims.exp - claims.iat).toBe(600);
  });

  it('pins the API version and uses the installation token for repo calls', async () => {
    const gh = new FakeGitHub();
    const p = prov(gh);
    await p.getBranch({ external_id: '9001', full_name: 'acme/app', default_branch: 'main' } as any, 'main');
    const tokenCall = gh.seen.find((s) => s.path.endsWith('/access_tokens'))!;
    expect(tokenCall.auth).toMatch(/^Bearer ey/); // the app JWT
    const branchCall = gh.seen.find((s) => s.path.includes('/branches/main'))!;
    expect(branchCall.auth).toMatch(/^Bearer ghs_/);
  });

  it('verifies webhook signatures in constant time and rejects anything else', () => {
    const p = prov();
    const raw = Buffer.from('{"a":1}');
    const good = 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');
    expect(p.verifySignature(raw, good)).toBe(true);
    expect(p.verifySignature(raw, good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(p.verifySignature(raw, undefined)).toBe(false);
    expect(p.verifySignature(raw, 'sha1=abc')).toBe(false);
  });

  it('maps pull requests, including SHA-256 heads and merged state', () => {
    const sha256 = 'a'.repeat(64);
    const rc = remoteChange({ number: 3, state: 'closed', merged: true, merged_at: '2026-12-15T00:00:00Z', merge_commit_sha: sha256, head: { ref: 'YT-1', sha: sha256 }, base: { ref: 'main', sha: 'b'.repeat(64) } });
    expect(rc).toMatchObject({ external_id: '3', state: 'merged', merged_sha: sha256, head_sha: sha256, branch: 'YT-1', target: 'main' });
    expect(remoteChange({ number: 4, state: 'open', draft: true, head: {}, base: {} }).state).toBe('draft');
  });

  it('down-scopes agent credentials to one repo and contents', async () => {
    const gh = new FakeGitHub();
    const cred = await prov(gh).issueCredential({ external_id: '9001', full_name: 'acme/app' } as any, 'write', { workflows: false });
    expect(cred.username).toBe('x-access-token');
    expect(gh.tokens.at(-1)).toMatchObject({ repository_ids: [9001], permissions: { contents: 'write', metadata: 'read' } });
    expect(gh.tokens.at(-1).permissions.workflows).toBeUndefined();
  });

  it('reads a free private repo as unable to enforce branch rules', async () => {
    const gh = new FakeGitHub();
    gh.freePrivate = true;
    const caps = await prov(gh).repoCapabilities({ external_id: '9001', full_name: 'acme/app' } as any, 'private');
    expect(caps).toMatchObject({ branch_rules: 'none', required_checks: false });
  });

  it('reads commit trailers from the last paragraph only', () => {
    expect(trailers('Fix\n\nDragonfly-Agent: bot\nDragonfly-Issue: YT-1')).toEqual({ 'Dragonfly-Agent': 'bot', 'Dragonfly-Issue': 'YT-1' });
    expect(trailers('Dragonfly-Agent: bot')).toEqual({});
  });
});

describe('repos and branches', () => {
  it('links a repo once, reading its default branch and hash format', async () => {
    const gh = new FakeGitHub();
    gh.shaLen = 64;
    gh.push('main', 'A SHA-256 commit');
    const w = await world({ fake: gh });
    expect(w.link.status).toBe(201);
    expect(w.link.body.repo).toMatchObject({ full_name: 'acme/app', name: 'app', default_branch: 'main', sha_format: 'sha256' });
    const again = await w.asAdmin('POST', '/projects/YT/repos', { repo: 'acme/app', name: 'other' });
    expect(again.body.error.code).toBe('REPO_LINKED');
    expect((await w.author('POST', '/projects/YT/repos', { repo: 'acme/app' })).status).toBe(403);
  });

  it('says the app is not installed with a status Cloudflare passes through (not 502)', async () => {
    const gh = new FakeGitHub();
    const ctx = await setup({ git: { env: gitEnv({ DRAGONFLY_GITHUB_APP_INSTALLATION_ID: '' }), fetch: gh.fetch, inline: true, publicUrl: 'https://df.test', providerOptions: { writeGapMs: 0 } } });
    for (const [method, url, body] of [['GET', '/git/repos-available', undefined], ['POST', '/projects/YT/repos', { repo: 'acme/app' }]] as const) {
      const res = await ctx.asAdmin(method, url, body as any);
      expect(res.status).toBe(424);
      expect(res.body.error).toMatchObject({ code: 'GIT_FORBIDDEN', message: expect.stringContaining('not installed on any account yet') });
    }
  });

  it('claiming an issue makes its branch from the default branch and says where it is', async () => {
    const w = await world();
    const key = await report(w.asAdmin, 'Crash on start');
    const claim = await w.author('POST', `/issues/${key}/claim`, {});
    expect(claim.status).toBe(200);
    expect(claim.body.repo).toMatchObject({ full_name: 'acme/app', branch: key, clone_url: 'https://github.com/acme/app.git', base_sha: w.gh.tip('main') });
    expect(w.gh.tip(key)).toBe(w.gh.tip('main'));
    // Claiming again (a renewal) reuses it.
    const again = await w.author('POST', `/issues/${key}/claim`, {});
    expect(again.body.repo.branch).toBe(key);
    expect(w.gh.seen.filter((s) => s.method === 'POST' && s.path.endsWith('/git/refs')).length).toBe(1);
    const issue = await w.asAdmin('GET', `/issues/${key}`);
    expect(issue.body.code.branches).toEqual([expect.objectContaining({ name: key, repo: 'app' })]);
  });

  it('gives short-lived, repo-scoped git credentials by role and never stores the secret', async () => {
    const w = await world();
    const cred = await w.author('POST', '/git/credentials', { host: 'github.com', path: 'acme/app.git', access: 'write' });
    expect(cred.status).toBe(200);
    expect(cred.body).toMatchObject({ username: 'x-access-token', access: 'write', repo: { full_name: 'acme/app' } });
    expect(cred.body.password).toMatch(/^ghs_/);
    expect(w.gh.tokens.at(-1)).toMatchObject({ repository_ids: [9001] });
    expect((await w.viewer('POST', '/git/credentials', { host: 'github.com', path: 'acme/app.git', access: 'write' })).status).toBe(403);
    expect((await w.viewer('POST', '/git/credentials', { host: 'github.com', path: 'acme/app.git', access: 'read' })).status).toBe(200);
    expect((await w.author('POST', '/git/credentials', { host: 'github.com', path: 'acme/other.git' })).status).toBe(404);
    const dump = JSON.stringify(w.db.prepare('SELECT * FROM git_credentials').all());
    expect(dump).not.toContain(cred.body.password);
  });
});

describe('changes, review and the merge gate', () => {
  it('refuses to open a change with no commits, then opens one and posts the Dragonfly check', async () => {
    const w = await world();
    const key = await report(w.asAdmin, 'Calls drop');
    await w.author('POST', `/issues/${key}/claim`, {});
    const empty = await w.author('POST', `/issues/${key}/changes`, {});
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('NO_COMMITS');
    const head = w.gh.push(key, 'Fix keepalive');
    const opened = await w.author('POST', `/issues/${key}/changes`, {});
    expect(opened.status).toBe(201);
    expect(opened.body.created).toBe(true);
    expect(opened.body.change).toMatchObject({ number: '1', head_sha: head, branch: key, issue: { key }, author: { username: 'author' } });
    expect(opened.body.change.gate.items).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'reviewed', ok: false })]));
    const check = w.gh.ourCheck(head)!;
    expect(check).toMatchObject({ status: 'completed', conclusion: 'failure', details_url: `https://df.test/git/changes/${opened.body.change.id}` });
    // Opening again returns the same change.
    const again = await w.author('POST', `/issues/${key}/changes`, {});
    expect(again.body).toMatchObject({ created: false, change: { id: opened.body.change.id } });
    expect(w.gh.pulls.length).toBe(1);
  });

  it('binds an approval to the head: approved changes wait for merge, new commits make it stale', async () => {
    const w = await world();
    const { key, branch, change } = await withChange(w);
    expect((await w.author('POST', `/changes/${change.id}/merge`, {})).body.error.code).toBe('MERGE_BLOCKED');
    await w.author('POST', `/issues/${key}/review`, { note: 'please look' });
    let ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.gate.conclusion).toBe('pending');
    const ok = await w.reviewer('POST', `/issues/${key}/review/submit`, { verdict: 'approve', note: 'looks right' });
    expect(ok.status).toBe(200);
    // Approved but not merged: still in review, waiting for the merge.
    expect(ok.body.status).toBe('review');
    expect(ok.body.next_step).toBeTruthy();
    await w.idle();
    ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.gate).toMatchObject({ conclusion: 'success', title: 'Ready to merge' });
    expect(w.gh.ourCheck(ch.head_sha)).toMatchObject({ conclusion: 'success' });
    // A reviewer's next job isn't the approved issue.
    const next = await w.reviewer('POST', '/issues/next', { job: 'review' });
    expect(next.body.issue ?? null).toBeNull();
    // New commits: the approval no longer counts, and a review is asked for again.
    w.gh.push(branch, 'One more thing');
    const res = await w.hook(w.gh.prHook(1, 'synchronize'));
    expect(res.status).toBe(202);
    ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.gate.items).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'reviewed', ok: null })]));
    const types = (await w.asAdmin('GET', `/events?issue=${key}`)).body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['change_opened', 'change_updated', 'review_requested']));
    expect((await w.author('POST', `/changes/${change.id}/merge`, {})).body.error.code).toBe('MERGE_BLOCKED');
  });

  it('records CI checks on the head as test runs and holds the merge while they fail', async () => {
    const w = await world();
    const { key, change, head } = await withChange(w);
    const failed = w.gh.ci(head, 'test', 'failure');
    await w.hook(w.gh.hook('check_run', { action: 'completed', check_run: failed }));
    let ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.gate.items).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'check:test', ok: false })]));
    const tests = (await w.author('GET', `/issues/${key}/tests`)).body;
    expect(tests.tests[0]).toMatchObject({ name: 'ci: test' });
    expect(tests.tests[0].runs[0]).toMatchObject({ result: 'fail', commit_sha: head });
    const types = (await w.asAdmin('GET', `/events?issue=${key}`)).body.events.map((e: any) => e.type);
    expect(types).toContain('check_failed');
    const passed = w.gh.ci(head, 'test', 'success');
    await w.hook(w.gh.hook('check_run', { action: 'completed', check_run: passed }));
    ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.gate.items).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'check:test', ok: true })]));
  });

  it('merges through the queue with a head guard, resolves the issue and archives the branch', async () => {
    const w = await world();
    const { key, branch, change } = await withChange(w);
    await w.author('POST', `/issues/${key}/review`, {});
    await w.reviewer('POST', `/issues/${key}/review/submit`, { verdict: 'approve', note: 'ok' });
    const merged = await w.author('POST', `/changes/${change.id}/merge`, {});
    expect(merged.status).toBe(200);
    await w.idle();
    const ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch).toMatchObject({ state: 'merged', merged_by: 'author' });
    expect(ch.merged_sha).toBe(w.gh.tip('main'));
    const mergeCall = w.gh.seen.find((s) => s.method === 'PUT' && s.path.endsWith('/pulls/1/merge'))!;
    expect(mergeCall.body).toMatchObject({ sha: change.head_sha, merge_method: 'squash' });
    expect(mergeCall.body.commit_message).toContain(`Dragonfly-Issue: ${key}`);
    expect(mergeCall.body.commit_message).toContain('Reviewed-by: reviewer');
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue).toMatchObject({ status: 'resolved', resolution: 'fixed', commit_sha: ch.merged_sha });
    // The branch is gone from heads but its tip is kept.
    expect(w.gh.tip(branch)).toBeUndefined();
    expect([...w.gh.refs.keys()].some((k) => k.startsWith(`refs/dragonfly/archive/${branch}/`))).toBe(true);
  });

  it('fails a queued merge whose head moved, and says so', async () => {
    const w = await world();
    const { key, branch, change } = await withChange(w);
    await w.author('POST', `/issues/${key}/review`, {});
    await w.reviewer('POST', `/issues/${key}/review/submit`, { verdict: 'approve', note: 'ok' });
    // Someone pushes between the gate check and the merge: GitHub refuses the stale sha.
    const orig = w.gh.fetch;
    let pushed = false;
    w.gh.fetch = async (url, init) => {
      if (!pushed && init.method === 'PUT' && url.endsWith('/merge')) {
        pushed = true;
        w.gh.push(branch, 'sneaky');
      }
      return orig(url, init);
    };
    w.git.configure({ fetch: w.gh.fetch });
    await w.author('POST', `/changes/${change.id}/merge`, {});
    await w.idle();
    const ch = (await w.author('GET', `/changes/${change.id}`)).body.change;
    expect(ch.state).not.toBe('merged');
    expect(ch.merge_job).toMatchObject({ state: 'failed', detail: expect.stringContaining('new commits') });
  });

  it('lets a person who manages the project override the gate, but never an agent', async () => {
    const w = await world();
    const { change } = await withChange(w);
    const bot = await w.author('POST', `/changes/${change.id}/merge`, { override_reason: 'urgent' });
    expect(bot.status).toBe(403);
    const person = await w.asAdmin('POST', `/changes/${change.id}/merge`, { override_reason: 'hotfix, reviewed in person' });
    expect(person.status).toBe(200);
    await w.idle();
    expect((await w.asAdmin('GET', `/changes/${change.id}`)).body.change.state).toBe('merged');
  });
});

describe('webhooks', () => {
  it('rejects bad signatures and ignores redelivered duplicates', async () => {
    const w = await world();
    expect((await w.hook(w.gh.hook('push', { ref: 'refs/heads/x' }, { secret: 'wrong' }))).status).toBe(401);
    const h = w.gh.hook('ping', { zen: 'hi' }, { id: 'same' });
    expect((await w.hook(h)).status).toBe(202);
    expect((await w.hook(h)).body).toMatchObject({ duplicate: true });
    const nowhere = await w.app.inject({ method: 'POST', url: '/api/v1/git/webhooks/nope', payload: h.body, headers: h.headers });
    expect(nowhere.statusCode).toBe(404);
  });

  it('records commits that name issues, and flags pushes straight to the default branch', async () => {
    const w = await world();
    const key = await report(w.asAdmin, 'Bad copy');
    const before = w.gh.tip('main')!;
    const sha = w.gh.push('main', `Tweak copy for ${key}`, 'josh');
    await w.hook(w.gh.hook('push', { ref: 'refs/heads/main', before, after: sha, commits: [{ id: sha, message: `Tweak copy for ${key}`, author: { name: 'josh' }, url: 'u' }], pusher: { name: 'josh' } }));
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.code.commits).toEqual([expect.objectContaining({ sha, repo: 'app' })]);
    const ev = (await w.asAdmin('GET', '/events?project=YT')).body.events.map((e: any) => e.type);
    expect(ev).toContain('default_branch_pushed');
  });

  it('accepts a merge made on GitHub, notes the gate it skipped, and resolves the issue', async () => {
    const w = await world();
    const { key, change } = await withChange(w);
    const pr = w.gh.pulls[0]!;
    const sha = w.gh.push('main', 'Merged on GitHub');
    Object.assign(pr, { state: 'closed', merged: true, merged_at: '2026-12-15T01:00:00Z', merge_commit_sha: sha });
    await w.hook(w.gh.prHook(1, 'closed'));
    expect((await w.author('GET', `/changes/${change.id}`)).body.change.state).toBe('merged');
    const types = (await w.asAdmin('GET', `/events?issue=${key}`)).body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['merged_outside', 'change_merged']));
    expect((await w.asAdmin('GET', `/issues/${key}`)).body).toMatchObject({ status: 'resolved', commit_sha: sha });
  });

  it('imports an approval from a mapped GitHub login on the current head', async () => {
    const w = await world();
    const { key, change } = await withChange(w);
    await w.author('POST', `/issues/${key}/review`, {});
    const linked = await w.asAdmin('PUT', '/git/identities', { username: 'reviewer', login: 'rev-gh' });
    expect(linked.status).toBeLessThan(300);
    await w.hook(w.gh.hook('pull_request_review', { action: 'submitted', pull_request: { number: 1 }, review: { id: 1, state: 'approved', body: 'lgtm', commit_id: change.head_sha, user: { login: 'rev-gh', id: 55, type: 'User' } } }));
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.reviews.at(-1)).toMatchObject({ outcome: 'approved', reviewer: 'reviewer' });
  });
});

describe('dfly git-credential', () => {
  it('answers git with a short-lived credential for the repo, and stays quiet when refused', async () => {
    const { credentialAnswer } = await import('../src/gitcli.js');
    const { httpCaller } = await import('../src/mcp.js');
    const w = await world();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const { port } = w.app.server.address() as any;
      const tok = await w.asAdmin('POST', '/tokens', { username: 'author', name: 'cli', scopes: ['read', 'write'] });
      const call = httpCaller(`http://127.0.0.1:${port}`, tok.body.token);
      const got = await credentialAnswer(call, 'get', 'protocol=https\nhost=github.com\npath=acme/app.git\n');
      expect(got.out).toMatch(/^username=x-access-token\npassword=ghs_\w+\npassword_expiry_utc=\d+\n$/);
      expect((await credentialAnswer(call, 'store', 'protocol=https\nhost=github.com\n')).out).toBe('');
      expect((await credentialAnswer(call, 'get', 'protocol=http\nhost=github.com\npath=acme/app.git\n')).out).toBe('');
      const other = await credentialAnswer(call, 'get', 'protocol=https\nhost=github.com\npath=acme/nope.git\n');
      expect(other.out).toBe('');
      expect(other.err).toContain('no git credential');
      // A viewer is given read access, not refused.
      const vt = await w.asAdmin('POST', '/tokens', { username: 'viewer', name: 'cli', scopes: ['read', 'write'] });
      const ro = await credentialAnswer(httpCaller(`http://127.0.0.1:${port}`, vt.body.token), 'get', 'protocol=https\nhost=github.com\npath=acme/app.git\n');
      expect(ro.out).toContain('username=x-access-token');
      expect(w.gh.tokens.at(-1).permissions).toEqual({ contents: 'read', metadata: 'read' });
    } finally {
      await w.app.close();
    }
  });
});
