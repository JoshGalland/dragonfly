// A small in-memory GitHub for the version-control tests: refs, commits, pull requests, check runs, rulesets and
// installation tokens, answered through an injectable fetch. It does what Dragonfly asks of GitHub, no more.
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import type { HttpFetch } from '../src/git/github.js';

export const APP_ID = '4242';
export const INSTALLATION = '77';
export const SECRET = 'whsec-test-0123456789';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

export function gitEnv(extra: Record<string, string> = {}) {
  return {
    DRAGONFLY_GITHUB_APP_ID: APP_ID,
    DRAGONFLY_GITHUB_APP_CLIENT_ID: 'Iv1.test',
    DRAGONFLY_GITHUB_APP_SLUG: 'dragonfly-test',
    DRAGONFLY_GITHUB_APP_INSTALLATION_ID: INSTALLATION,
    DRAGONFLY_GITHUB_APP_KEY: PEM,
    DRAGONFLY_GITHUB_WEBHOOK_SECRET: SECRET,
    ...extra,
  };
}

interface Commit { sha: string; message: string; parents: string[]; author: string; files: { filename: string; status: string; additions: number; deletions: number; patch: string }[] }
interface Pull {
  number: number; node_id: string; title: string; body: string; head: string; base: string; head_sha: string; base_sha: string; state: 'open' | 'closed'; draft: boolean;
  merged: boolean; merged_at: string | null; merge_commit_sha: string | null; user: string; created_at: string; mergeable_state: string;
}
interface CheckRun { id: number; name: string; head_sha: string; status: string; conclusion: string | null; app: { id: number; slug: string }; output?: any; details_url?: string }
export interface Seen { method: string; path: string; body: any; auth: string }

export class FakeGitHub {
  repo = { id: 9001, full_name: 'acme/app', default_branch: 'main', private: false, visibility: 'public', size: 10 };
  refs = new Map<string, string>(); // full ref name → sha
  commits = new Map<string, Commit>();
  pulls: Pull[] = [];
  checks: CheckRun[] = [];
  statuses: { id: number; sha: string; context: string; state: string }[] = [];
  rulesets: any[] = [];
  reviews: any[] = [];
  comments: any[] = [];
  tokens: any[] = [];
  seen: Seen[] = [];
  /** Respond 403 "Upgrade to GitHub Pro" to protection reads (a free private repo). */
  freePrivate = false;
  shaLen = 40;
  private n = 0;
  private clock = Date.parse('2026-12-15T00:00:00Z');

  constructor() {
    const first = this.commit('Initial commit', [], 'josh');
    this.refs.set('refs/heads/main', first);
  }

  sha(seed: string) {
    return createHash(this.shaLen === 64 ? 'sha256' : 'sha1').update(`${seed}:${++this.n}`).digest('hex');
  }
  at() {
    return new Date((this.clock += 1000)).toISOString();
  }
  commit(message: string, parents: string[], author = 'agent', file = 'src/app.ts') {
    const sha = this.sha(message);
    this.commits.set(sha, { sha, message, parents, author, files: [{ filename: file, status: 'modified', additions: 1, deletions: 0, patch: `@@ -1 +1,2 @@\n line\n+${message}` }] });
    return sha;
  }
  tip(branch: string) {
    return this.refs.get(`refs/heads/${branch}`);
  }
  /** Commit to a branch (as a git push would). */
  push(branch: string, message: string, author = 'agent') {
    const parent = this.tip(branch);
    const sha = this.commit(message, parent ? [parent] : [], author);
    this.refs.set(`refs/heads/${branch}`, sha);
    for (const p of this.pulls) if (p.state === 'open' && p.head === branch) p.head_sha = sha;
    return sha;
  }
  ancestors(sha: string): string[] {
    const out: string[] = [];
    const walk = [sha];
    while (walk.length) {
      const s = walk.pop()!;
      if (out.includes(s)) continue;
      out.push(s);
      walk.push(...(this.commits.get(s)?.parents ?? []));
    }
    return out;
  }
  ahead(base: string, head: string) {
    const b = new Set(this.ancestors(base));
    return this.ancestors(head).filter((s) => !b.has(s));
  }

  // -------------------------------------------------------------- JSON shapes

  repoJson() {
    return { ...this.repo, html_url: `https://github.com/${this.repo.full_name}`, clone_url: `https://github.com/${this.repo.full_name}.git`, archived: false };
  }
  commitJson(sha: string) {
    const c = this.commits.get(sha)!;
    return {
      sha, html_url: `https://github.com/${this.repo.full_name}/commit/${sha}`,
      commit: { message: c.message, author: { name: c.author, email: `${c.author}@example.com`, date: this.at() }, committer: { name: c.author, email: '', date: this.at() } },
      author: { login: c.author }, parents: c.parents.map((p) => ({ sha: p })), files: c.files, stats: { additions: 1, deletions: 0, total: 1 },
    };
  }
  pullJson(p: Pull) {
    return {
      number: p.number, node_id: p.node_id, html_url: `https://github.com/${this.repo.full_name}/pull/${p.number}`, title: p.title, body: p.body,
      state: p.state, draft: p.draft, merged: p.merged, merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha, user: { login: p.user },
      head: { ref: p.head, sha: p.head_sha }, base: { ref: p.base, sha: this.tip(p.base) ?? p.base_sha }, mergeable: p.mergeable_state !== 'dirty',
      mergeable_state: p.mergeable_state, additions: 1, deletions: 0, changed_files: 1, created_at: p.created_at, updated_at: this.at(), closed_at: p.state === 'closed' ? this.at() : null,
    };
  }

  // -------------------------------------------------------------- webhooks

  /** A signed webhook request for Dragonfly. */
  hook(event: string, payload: Record<string, unknown>, opts: { id?: string; secret?: string } = {}) {
    const body = JSON.stringify({ repository: this.repoJson(), ...payload });
    const sig = 'sha256=' + createHmac('sha256', opts.secret ?? SECRET).update(body).digest('hex');
    return { body, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': opts.id ?? `d-${++this.n}`, 'x-hub-signature-256': sig } };
  }
  prHook(n: number, action: string) {
    return this.hook('pull_request', { action, number: n, pull_request: this.pullJson(this.pulls.find((p) => p.number === n)!) });
  }

  // -------------------------------------------------------------- fetch

  fetch: HttpFetch = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.seen.push({ method: init.method, path: path + u.search, body, auth: init.headers.authorization ?? '' });
    const res = (status: number, json?: unknown) => {
      const text = json === undefined ? '' : JSON.stringify(json);
      const h = new Map([['x-ratelimit-remaining', '4999'], ['x-ratelimit-reset', '1999999999']]);
      return {
        status,
        headers: { get: (k: string) => h.get(k.toLowerCase()) ?? null },
        text: async () => text,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
      };
    };
    const m = (re: RegExp) => re.exec(`${init.method} ${path}`);
    const R = `/repos/${this.repo.full_name}`;
    let g: RegExpExecArray | null;

    if (m(/^GET \/app$/)) return res(200, { id: Number(APP_ID), slug: 'dragonfly-test' });
    if (m(/^GET \/app\/installations$/)) return res(200, []); // installed nowhere (only asked when no installation id is set)
    if (m(/^GET \/app\/installations\/77$/))
      return res(200, { id: 77, account: { login: 'acme' }, permissions: { contents: 'write', pull_requests: 'write', checks: 'write', metadata: 'read', administration: 'write', statuses: 'read', actions: 'read', workflows: 'write' } });
    if (m(/^POST \/app\/installations\/77\/access_tokens$/)) {
      const token = `ghs_${this.sha('token').slice(0, 36)}`;
      this.tokens.push({ token, ...(body ?? {}) });
      return res(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body?.permissions ?? {}, repository_selection: 'selected' });
    }
    if (m(/^DELETE \/installation\/token$/)) return res(204);
    if (m(/^GET \/installation\/repositories$/)) return res(200, { total_count: 1, repositories: [this.repoJson()] });
    if (m(new RegExp(`^GET (${R}|/repositories/${this.repo.id})$`))) return res(200, this.repoJson());

    if (path.startsWith(R)) {
      const rest = path.slice(R.length);
      const mm = (re: RegExp) => re.exec(`${init.method} ${rest}`);
      if (mm(/^GET \/rulesets$/)) {
        if (this.freePrivate) return res(403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' });
        return res(200, this.rulesets.map((r) => ({ id: r.id, name: r.name })));
      }
      if ((g = mm(/^GET \/rulesets\/(\d+)$/))) return res(200, this.rulesets.find((r) => r.id === Number(g![1])));
      if (mm(/^POST \/rulesets$/)) return (this.rulesets.push({ id: this.rulesets.length + 1, ...body }), res(201, this.rulesets.at(-1)));
      if ((g = mm(/^PUT \/rulesets\/(\d+)$/))) {
        const i = this.rulesets.findIndex((r) => r.id === Number(g![1]));
        this.rulesets[i] = { id: Number(g[1]), ...body };
        return res(200, this.rulesets[i]);
      }
      if (mm(/^GET \/branches$/)) return res(200, [...this.refs].filter(([k]) => k.startsWith('refs/heads/')).map(([k, sha]) => ({ name: k.slice(11), commit: { sha }, protected: false })));
      if ((g = mm(/^GET \/branches\/(.+)$/))) {
        const name = decodeURIComponent(g[1]!);
        const sha = this.tip(name);
        return sha ? res(200, { name, commit: { sha }, protected: false }) : res(404, { message: 'Branch not found' });
      }
      if (mm(/^POST \/git\/refs$/)) {
        if (this.refs.has(body.ref)) return res(422, { message: 'Reference already exists' });
        if (!this.commits.has(body.sha)) return res(422, { message: 'Object does not exist' });
        this.refs.set(body.ref, body.sha);
        return res(201, { ref: body.ref, object: { sha: body.sha } });
      }
      if ((g = mm(/^DELETE \/git\/refs\/heads\/(.+)$/))) {
        const ref = `refs/heads/${decodeURIComponent(g[1]!)}`;
        if (!this.refs.has(ref)) return res(422, { message: 'Reference does not exist' });
        this.refs.delete(ref);
        return res(204);
      }
      if (mm(/^GET \/commits$/)) {
        const tip = this.tip(u.searchParams.get('sha') ?? 'main') ?? u.searchParams.get('sha')!;
        return res(200, this.ancestors(tip).map((s) => this.commitJson(s)));
      }
      if ((g = mm(/^GET \/commits\/([0-9a-f]+)$/))) return this.commits.has(g[1]!) ? res(200, this.commitJson(g[1]!)) : res(404, { message: 'No commit found' });
      if ((g = mm(/^GET \/commits\/([0-9a-f]+)\/check-runs$/))) return res(200, { total_count: 0, check_runs: this.checks.filter((c) => c.head_sha === g![1]) });
      if ((g = mm(/^GET \/commits\/([0-9a-f]+)\/status$/))) return res(200, { state: 'pending', statuses: this.statuses.filter((s) => s.sha === g![1]) });
      if ((g = mm(/^GET \/compare\/(.+)\.\.\.(.+)$/))) {
        const base = this.tip(decodeURIComponent(g[1]!)) ?? g[1]!;
        const head = this.tip(decodeURIComponent(g[2]!)) ?? g[2]!;
        const ahead = this.ahead(base, head);
        const behind = this.ahead(head, base);
        return res(200, { status: ahead.length && behind.length ? 'diverged' : ahead.length ? 'ahead' : behind.length ? 'behind' : 'identical', ahead_by: ahead.length, behind_by: behind.length, merge_base_commit: { sha: base }, commits: ahead.map((s) => this.commitJson(s)), files: ahead.flatMap((s) => this.commits.get(s)!.files) });
      }
      if (mm(/^GET \/contents\/?$/)) return res(200, [{ name: 'README.md', path: 'README.md', type: 'file', size: 12, sha: 'f'.repeat(40) }, { name: 'src', path: 'src', type: 'dir', size: 0, sha: 'e'.repeat(40) }]);
      if (mm(/^GET \/contents\/README\.md$/)) {
        if (init.headers.accept?.includes('raw')) return res(200, '# Acme app\n');
        return res(200, { type: 'file', name: 'README.md', path: 'README.md', size: 11, sha: 'f'.repeat(40), encoding: 'base64', content: Buffer.from('# Acme app\n').toString('base64') });
      }
      if (mm(/^POST \/pulls$/)) {
        const head = this.tip(body.head);
        if (!head) return res(422, { message: 'Validation Failed', errors: [{ message: `head ${body.head} is invalid` }] });
        if (!this.ahead(this.tip(body.base)!, head).length) return res(422, { message: 'Validation Failed', errors: [{ message: `No commits between ${body.base} and ${body.head}` }] });
        if (this.pulls.some((p) => p.state === 'open' && p.head === body.head)) return res(422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] });
        const p: Pull = {
          number: this.pulls.length + 1, node_id: `PR_${this.pulls.length + 1}`, title: body.title, body: body.body ?? '', head: body.head, base: body.base, head_sha: head,
          base_sha: this.tip(body.base)!, state: 'open', draft: !!body.draft, merged: false, merged_at: null, merge_commit_sha: null, user: 'dragonfly-test[bot]', created_at: this.at(), mergeable_state: 'clean',
        };
        this.pulls.push(p);
        return res(201, this.pullJson(p));
      }
      if (mm(/^GET \/pulls$/)) return res(200, this.pulls.filter((p) => p.state === 'open').map((p) => this.pullJson(p)));
      if ((g = mm(/^(GET|PATCH) \/pulls\/(\d+)$/))) {
        const p = this.pulls.find((x) => x.number === Number(g![2]));
        if (!p) return res(404, { message: 'Not Found' });
        if (init.method === 'PATCH') {
          if (body.title !== undefined) p.title = body.title;
          if (body.body !== undefined) p.body = body.body;
          if (body.state === 'closed') p.state = 'closed';
        }
        return res(200, this.pullJson(p));
      }
      if ((g = mm(/^GET \/pulls\/(\d+)\/files$/))) {
        const p = this.pulls.find((x) => x.number === Number(g![1]))!;
        return res(200, this.ahead(p.base_sha, p.head_sha).flatMap((s) => this.commits.get(s)!.files));
      }
      if ((g = mm(/^GET \/pulls\/(\d+)\/commits$/))) {
        const p = this.pulls.find((x) => x.number === Number(g![1]))!;
        return res(200, this.ahead(p.base_sha, p.head_sha).reverse().map((s) => this.commitJson(s)));
      }
      if ((g = mm(/^PUT \/pulls\/(\d+)\/merge$/))) {
        const p = this.pulls.find((x) => x.number === Number(g![1]))!;
        if (p.state !== 'open' || p.merged) return res(405, { message: 'Pull Request is not mergeable' });
        if (body.sha && body.sha !== p.head_sha) return res(409, { message: 'Head branch was modified. Review and try the merge again.' });
        if (p.mergeable_state === 'dirty') return res(405, { message: 'Pull Request is not mergeable' });
        const merged = this.commit(`${body.commit_title}\n\n${body.commit_message ?? ''}`, [this.tip(p.base)!], 'web-flow');
        this.refs.set(`refs/heads/${p.base}`, merged);
        Object.assign(p, { merged: true, merged_at: this.at(), merge_commit_sha: merged, state: 'closed' });
        return res(200, { merged: true, sha: merged, message: 'Pull Request successfully merged' });
      }
      if ((g = mm(/^PUT \/pulls\/(\d+)\/update-branch$/))) {
        const p = this.pulls.find((x) => x.number === Number(g![1]))!;
        if (body.expected_head_sha && body.expected_head_sha !== p.head_sha) return res(422, { message: 'expected head sha didn’t match current head ref.' });
        const sha = this.commit(`Merge branch '${p.base}' into ${p.head}`, [p.head_sha, this.tip(p.base)!], 'web-flow');
        this.refs.set(`refs/heads/${p.head}`, sha);
        p.head_sha = sha;
        p.mergeable_state = 'clean';
        return res(202, { message: 'Updating pull request branch.' });
      }
      if ((g = mm(/^POST \/pulls\/(\d+)\/reviews$/))) return (this.reviews.push({ id: 500 + this.reviews.length, pr: Number(g[1]), ...body }), res(200, this.reviews.at(-1)));
      if ((g = mm(/^POST \/(pulls|issues)\/(\d+)\/comments(\/\d+\/replies)?$/))) return (this.comments.push({ id: 700 + this.comments.length, pr: Number(g[2]), ...body }), res(201, this.comments.at(-1)));
      if (mm(/^POST \/check-runs$/)) {
        const c: CheckRun = { id: 900 + this.checks.length, app: { id: Number(APP_ID), slug: 'dragonfly-test' }, ...body };
        this.checks.push(c);
        return res(201, c);
      }
      if ((g = mm(/^PATCH \/check-runs\/(\d+)$/))) {
        const c = this.checks.find((x) => x.id === Number(g![1]))!;
        Object.assign(c, body);
        if (body.status !== 'completed') c.conclusion = null;
        return res(200, c);
      }
      if ((g = mm(/^POST \/check-runs\/(\d+)\/rerequest$/))) return res(201, {});
    }
    if (m(/^POST \/graphql$/)) {
      const id = body.variables.id;
      const p = this.pulls.find((x) => x.node_id === id);
      if (!p) return res(200, { errors: [{ message: 'Could not resolve to a node' }] });
      p.draft = /convertPullRequestToDraft/.test(body.query);
      return res(200, { data: {} });
    }
    if (m(/^GET \/app\/hook\/deliveries$/)) return res(200, []);
    return res(404, { message: 'Not Found' });
  };

  /** A CI check run from another app (GitHub Actions). */
  ci(sha: string, name: string, conclusion: string | null) {
    const c: CheckRun = { id: 9900 + this.checks.length, name, head_sha: sha, status: conclusion ? 'completed' : 'in_progress', conclusion, app: { id: 15368, slug: 'github-actions' }, details_url: `https://github.com/acme/app/actions/runs/${this.checks.length}` };
    this.checks.push(c);
    return c;
  }
  ourCheck(sha: string) {
    return this.checks.filter((c) => c.head_sha === sha && c.name === 'Dragonfly').at(-1);
  }
}
