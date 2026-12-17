// Read-only GitHub client for the Factory view: is a fix's commit on the default branch, in a pull request, merged,
// in a release? Everything GitHub-specific lives here.
//
// - Only GET requests, to the REST API. One server-wide token (DRAGONFLY_GITHUB_TOKEN, a fine-grained read-only token)
//   or none: public repositories then work unauthenticated, with GitHub's low anonymous rate limit.
// - The token is only ever put in the Authorization header. It is never stored, logged, returned or put in an error.
// - Answers are cached per URL: short TTLs for things that move (pull requests, checks, "not merged yet"), long ones
//   for facts that don't (a commit already on the default branch or in a tag).
// - Rate limits are respected: when GitHub says the limit is spent (or asks us to back off), no request goes out until
//   the reset time, and cached answers are served as stale (with their age) meanwhile.
// - At most `concurrency` requests in flight, each with a short timeout; the same URL is never fetched twice at once.
// - fetch is injectable, so tests use fixtures and never touch the network.

export type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface GitHubOptions {
  /** A read-only token. Unset: anonymous requests (public repositories only). */
  token?: string | undefined;
  fetch?: FetchLike;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Requests in flight at once. */
  concurrency?: number;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** API root, e.g. for GitHub Enterprise: https://ghe.example.com/api/v3 */
  apiBase?: string;
  /** Warnings worth logging (never includes the token). */
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** What one GET returned: status and body, when it was fetched, and whether it is a stale cached copy. */
export interface GhResponse {
  status: number;
  body: any;
  fetchedAt: number;
  stale: boolean;
}

/** GitHub couldn't be asked (rate limited with nothing cached, timeout, network, 5xx). The message is safe to show. */
export class GitHubUnavailable extends Error {
  constructor(
    message: string,
    public readonly code: 'RATE_LIMITED' | 'TIMEOUT' | 'NETWORK' | 'SERVER' | 'UNAUTHORIZED',
    public readonly retryAt?: number,
  ) {
    super(message);
  }
}

const MIN = 60_000;
export const TTL = {
  repo: 60 * MIN,
  release: 5 * MIN,
  /** Facts that don't change once true: a commit on the default branch, a commit in a tag. */
  settled: 24 * 60 * MIN,
  moving: 3 * MIN,
  pulls: 2 * MIN,
  checks: 2 * MIN,
  /** Cached answers older than this are dropped even when GitHub can't be reached. */
  keepStale: 24 * 60 * MIN,
};

interface Entry {
  res: { status: number; body: any };
  fetchedAt: number;
  expires: number;
}

export class GitHub {
  /** A true private field: not enumerable, so the client can't be serialised with its token. */
  readonly #token: string | undefined;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;
  private readonly limit: number;
  private readonly timeoutMs: number;
  private readonly base: string;
  private readonly log: (msg: string, data?: Record<string, unknown>) => void;
  private cache = new Map<string, Entry>();
  private inflight = new Map<string, Promise<GhResponse>>();
  private active = 0;
  private queue: (() => void)[] = [];
  /** No requests before this time (ms): the rate limit is spent or GitHub asked us to wait. */
  private backoffUntil = 0;
  /** The latest rate-limit headers seen. */
  rate: { limit: number; remaining: number; reset: number } | null = null;
  /** Requests actually sent (tests). */
  requests = 0;

  constructor(opts: GitHubOptions = {}) {
    this.#token = opts.token?.trim() || undefined;
    this.doFetch = opts.fetch ?? ((url, init) => fetch(url, init) as any);
    this.now = opts.now ?? Date.now;
    this.limit = Math.max(1, opts.concurrency ?? 4);
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.base = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    this.log = opts.log ?? (() => {});
  }

  /** Whether a token is configured (never the token itself). */
  get authenticated() {
    return !!this.#token;
  }

  /** Until when requests are held back, if they are (ms since the epoch). */
  get backedOffUntil(): number | null {
    return this.backoffUntil > this.now() ? this.backoffUntil : null;
  }

  /** Forget cached answers (all, or those whose path starts with prefix), e.g. after a webhook. */
  invalidate(prefix = '') {
    for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
  }

  /**
   * GET a path under the API root. A fresh cached answer is returned without a request. ttl may depend on the answer
   * (settled facts live longer). When GitHub can't be asked, a cached answer of any age (up to TTL.keepStale) comes
   * back with stale: true; with nothing cached, GitHubUnavailable is thrown.
   */
  async get(path: string, ttl: number | ((res: { status: number; body: any }) => number)): Promise<GhResponse> {
    const now = this.now();
    const hit = this.cache.get(path);
    if (hit && hit.expires > now) return { ...hit.res, fetchedAt: hit.fetchedAt, stale: false };
    const staleOr = (err: GitHubUnavailable): GhResponse => {
      if (hit && now - hit.fetchedAt < TTL.keepStale) return { ...hit.res, fetchedAt: hit.fetchedAt, stale: true };
      throw err;
    };
    if (this.backoffUntil > now)
      return staleOr(new GitHubUnavailable('GitHub rate limit reached; waiting for it to reset', 'RATE_LIMITED', this.backoffUntil));
    const running = this.inflight.get(path);
    if (running) return running;
    const p = this.slot(() => this.fetchOnce(path))
      .then((res) => {
        const fetchedAt = this.now();
        const life = typeof ttl === 'function' ? ttl(res) : ttl;
        this.cache.set(path, { res, fetchedAt, expires: fetchedAt + life });
        return { ...res, fetchedAt, stale: false };
      })
      .catch((e) => {
        if (e instanceof GitHubUnavailable) return staleOr(e);
        throw e;
      })
      .finally(() => this.inflight.delete(path));
    this.inflight.set(path, p);
    return p;
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  private async fetchOnce(path: string): Promise<{ status: number; body: any }> {
    // Another request may have started a backoff while this one waited for a slot.
    if (this.backoffUntil > this.now()) throw new GitHubUnavailable('GitHub rate limit reached; waiting for it to reset', 'RATE_LIMITED', this.backoffUntil);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dragonfly-factory',
    };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    let res: Awaited<ReturnType<FetchLike>>;
    this.requests++;
    try {
      res = await this.doFetch(this.base + path, { method: 'GET', headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      this.log('GitHub request failed', { path, reason: timeout ? 'timeout' : 'network' });
      throw new GitHubUnavailable(timeout ? 'GitHub did not answer in time' : 'GitHub could not be reached', timeout ? 'TIMEOUT' : 'NETWORK');
    }
    this.noteRate(res);
    const remaining = Number(res.headers.get('x-ratelimit-remaining'));
    const retryAfter = Number(res.headers.get('retry-after'));
    if (res.status === 429 || (res.status === 403 && (remaining === 0 || retryAfter > 0))) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const until = retryAfter > 0 ? this.now() + retryAfter * 1000 : reset > 0 ? reset * 1000 : this.now() + 60_000;
      this.backoffUntil = Math.max(this.backoffUntil, until);
      this.log('GitHub rate limit reached; backing off', { until: new Date(this.backoffUntil).toISOString() });
      throw new GitHubUnavailable('GitHub rate limit reached; waiting for it to reset', 'RATE_LIMITED', this.backoffUntil);
    }
    if (res.status === 401) throw new GitHubUnavailable('GitHub refused the token (expired or revoked?)', 'UNAUTHORIZED');
    if (res.status >= 500) throw new GitHubUnavailable(`GitHub answered ${res.status}`, 'SERVER');
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    // Only the parts callers use are kept: never the whole response.
    return { status: res.status, body };
  }

  private noteRate(res: { headers: { get(name: string): string | null } }) {
    const limit = Number(res.headers.get('x-ratelimit-limit'));
    const remaining = Number(res.headers.get('x-ratelimit-remaining'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(limit) && Number.isFinite(remaining) && res.headers.get('x-ratelimit-remaining') !== null) {
      this.rate = { limit, remaining, reset: reset * 1000 };
      // Leave a little headroom: stop just before zero rather than spend the last request.
      if (remaining <= 1 && reset > 0) this.backoffUntil = Math.max(this.backoffUntil, reset * 1000);
    }
  }
}

// ---------------------------------------------------------------- questions the Factory view asks

const enc = encodeURIComponent;
/** Branch names keep their slashes in paths; everything else is escaped. */
const encRef = (ref: string) => ref.split('/').map(enc).join('/');
const repoPath = (repo: string) => `/repos/${repo.split('/').map(enc).join('/')}`;
export const isSha = (v: string | null | undefined): v is string => !!v && /^[0-9a-f]{7,64}$/i.test(v);

export interface RepoInfo {
  default_branch: string;
  private: boolean;
  html_url: string;
}

/** The repository, or null when it doesn't exist or the token (or anonymous access) can't see it. */
export async function repoInfo(gh: GitHub, repo: string): Promise<(RepoInfo & { stale: boolean; fetchedAt: number }) | null> {
  const r = await gh.get(repoPath(repo), TTL.repo);
  if (r.status !== 200 || !r.body?.default_branch) return null;
  return { default_branch: String(r.body.default_branch), private: !!r.body.private, html_url: String(r.body.html_url ?? `https://github.com/${repo}`), stale: r.stale, fetchedAt: r.fetchedAt };
}

/** The latest release's tag, else the newest tag, else null. */
export async function latestTag(gh: GitHub, repo: string): Promise<{ tag: string; name: string; url: string; published_at: string | null } | null> {
  const r = await gh.get(`${repoPath(repo)}/releases/latest`, TTL.release);
  if (r.status === 200 && r.body?.tag_name)
    return { tag: String(r.body.tag_name), name: String(r.body.name || r.body.tag_name), url: String(r.body.html_url ?? ''), published_at: r.body.published_at ?? null };
  const t = await gh.get(`${repoPath(repo)}/tags?per_page=1`, TTL.release);
  const first = Array.isArray(t.body) ? t.body[0] : null;
  return first?.name ? { tag: String(first.name), name: String(first.name), url: `https://github.com/${repo}/releases/tag/${enc(first.name)}`, published_at: null } : null;
}

/**
 * Whether `head` is contained in `base` (a branch or tag): compare base...head is "behind" or "identical" when head is
 * already in base. "missing" when GitHub doesn't know the commit (never pushed).
 */
export async function contains(gh: GitHub, repo: string, base: string, head: string): Promise<'yes' | 'no' | 'missing'> {
  const r = await gh.get(`${repoPath(repo)}/compare/${encRef(base)}...${enc(head)}?per_page=1`, (res) =>
    res.status === 200 && (res.body?.status === 'behind' || res.body?.status === 'identical') ? TTL.settled : TTL.moving,
  );
  if (r.status === 404 || r.status === 422) return 'missing';
  if (r.status !== 200) return 'missing';
  return r.body?.status === 'behind' || r.body?.status === 'identical' ? 'yes' : 'no';
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  merge_commit_sha: string | null;
  head_sha: string | null;
  head_ref: string | null;
}

const toPr = (p: any): PullRequest => ({
  number: Number(p.number),
  title: String(p.title ?? ''),
  url: String(p.html_url ?? ''),
  state: p.state === 'open' ? 'open' : 'closed',
  draft: !!p.draft,
  merged: !!p.merged_at,
  merge_commit_sha: p.merge_commit_sha ?? null,
  head_sha: p.head?.sha ?? null,
  head_ref: p.head?.ref ?? null,
});

/** Pull requests that contain a commit. */
export async function pullsForCommit(gh: GitHub, repo: string, sha: string): Promise<PullRequest[]> {
  const r = await gh.get(`${repoPath(repo)}/commits/${enc(sha)}/pulls`, TTL.pulls);
  return r.status === 200 && Array.isArray(r.body) ? r.body.map(toPr) : [];
}

/** Pull requests from a branch of the repository itself (any state), newest first. */
export async function pullsForBranch(gh: GitHub, repo: string, branch: string): Promise<PullRequest[]> {
  const owner = repo.split('/')[0]!;
  const r = await gh.get(`${repoPath(repo)}/pulls?head=${enc(`${owner}:${branch}`)}&state=all&per_page=5`, TTL.pulls);
  return r.status === 200 && Array.isArray(r.body) ? r.body.map(toPr) : [];
}

/** Whether a branch exists on GitHub (has been pushed). */
export async function branchExists(gh: GitHub, repo: string, branch: string): Promise<boolean> {
  const r = await gh.get(`${repoPath(repo)}/branches/${encRef(branch)}`, TTL.moving);
  return r.status === 200;
}

export type CheckState = 'success' | 'failure' | 'pending' | 'none';

/** Combined CI state of a commit: check runs (GitHub Actions and apps) and commit statuses. */
export async function checkState(gh: GitHub, repo: string, sha: string): Promise<CheckState> {
  const [runs, status] = await Promise.all([
    gh.get(`${repoPath(repo)}/commits/${enc(sha)}/check-runs?per_page=100`, TTL.checks),
    gh.get(`${repoPath(repo)}/commits/${enc(sha)}/status`, TTL.checks),
  ]);
  const states: CheckState[] = [];
  const conclude = (status: unknown, conclusion: unknown) =>
    status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(String(conclusion)) ? 'success' : 'failure';
  if (runs.status === 200) {
    for (const c of Array.isArray(runs.body?.check_runs) ? runs.body.check_runs : []) states.push(conclude(c.status, c.conclusion));
  } else {
    // Fine-grained personal access tokens can't read check runs (only GitHub Apps can), so fall back to the commit's
    // GitHub Actions workflow runs, which those tokens read with "Actions: Read-only".
    const wf = await gh.get(`${repoPath(repo)}/actions/runs?head_sha=${enc(sha)}&per_page=50`, TTL.checks);
    for (const r of wf.status === 200 && Array.isArray(wf.body?.workflow_runs) ? wf.body.workflow_runs : [])
      states.push(conclude(r.status, r.conclusion));
  }
  if (status.status === 200 && Number(status.body?.total_count ?? 0) > 0) {
    const s = status.body.state;
    states.push(s === 'success' ? 'success' : s === 'pending' ? 'pending' : 'failure');
  }
  if (!states.length) return 'none';
  if (states.includes('failure')) return 'failure';
  if (states.includes('pending')) return 'pending';
  return 'success';
}

export type ReviewState = 'approved' | 'changes_requested' | 'commented' | 'none';

/** A pull request's review state: each reviewer's latest decisive review. */
export async function reviewState(gh: GitHub, repo: string, pr: number): Promise<ReviewState> {
  const r = await gh.get(`${repoPath(repo)}/pulls/${pr}/reviews?per_page=100`, TTL.pulls);
  if (r.status !== 200 || !Array.isArray(r.body) || !r.body.length) return 'none';
  const latest = new Map<string, string>();
  for (const rv of r.body) {
    const who = String(rv.user?.login ?? '');
    if (rv.state === 'APPROVED' || rv.state === 'CHANGES_REQUESTED' || !latest.has(who)) latest.set(who, rv.state);
  }
  const all = [...latest.values()];
  if (all.includes('CHANGES_REQUESTED')) return 'changes_requested';
  if (all.includes('APPROVED')) return 'approved';
  return 'commented';
}

// ---------------------------------------------------------------- classifying one fix

export type ShipStage = 'ready_to_push' | 'in_pr' | 'merged' | 'shipped' | 'unknown';

export interface ShipState {
  stage: ShipStage;
  /** Finer detail: local_only (GitHub doesn't have the commit/branch), pushed (on GitHub, no PR), no_commit, … */
  detail: string;
  pr?: PullRequest & { checks: CheckState; review: ReviewState };
  /** The release tag that contains the fix. */
  tag?: string;
  /** When the answer came from a stale cache (GitHub unreachable or rate limited). */
  stale?: boolean;
}

export interface ShipContext {
  repo: string;
  defaultBranch: string;
  latestTag: string | null;
}

/**
 * Where a resolved issue's fix is, from its commit SHA and/or branch:
 * - shipped: the commit (or the PR's merge commit) is in the latest release tag;
 * - merged: on the default branch (or its PR merged) but not in a release yet;
 * - in_pr: an open pull request contains it (with CI and review state);
 * - ready_to_push: a commit or branch is recorded but not merged: pushed without a PR, or local only;
 * - unknown: no commit or branch recorded (or the commit field isn't a SHA).
 */
export async function classify(gh: GitHub, ctx: ShipContext, fix: { commit_sha: string | null; branch: string | null }): Promise<ShipState> {
  const { repo, defaultBranch, latestTag: tag } = ctx;
  const sha = isSha(fix.commit_sha) ? fix.commit_sha : null;
  const branch = fix.branch?.trim() || null;
  if (!sha && !branch) return { stage: 'unknown', detail: fix.commit_sha ? 'not_a_sha' : 'no_commit' };

  const inTag = async (commit: string) => (tag ? (await contains(gh, repo, tag, commit)) === 'yes' : false);
  const withPr = async (pr: PullRequest): Promise<ShipState['pr']> => {
    const head = pr.head_sha;
    const [checks, review] = await Promise.all([head ? checkState(gh, repo, head) : Promise.resolve('none' as CheckState), reviewState(gh, repo, pr.number)]);
    return { ...pr, checks, review };
  };
  const merged = async (commit: string, pr?: PullRequest): Promise<ShipState> => {
    if (await inTag(commit)) return { stage: 'shipped', detail: 'in_release', tag: tag!, ...(pr ? { pr: { ...pr, checks: 'none', review: 'none' } } : {}) };
    return { stage: 'merged', detail: 'on_default_branch', ...(pr ? { pr: { ...pr, checks: 'none', review: 'none' } } : {}) };
  };

  if (sha) {
    const onDefault = await contains(gh, repo, defaultBranch, sha);
    if (onDefault === 'yes') return merged(sha);
    if (onDefault === 'no') {
      const prs = await pullsForCommit(gh, repo, sha);
      const mergedPr = prs.find((p) => p.merged);
      // Squash and rebase merges put a different commit on the default branch: follow the PR's merge commit.
      if (mergedPr) return merged(mergedPr.merge_commit_sha ?? sha, mergedPr);
      const open = prs.find((p) => p.state === 'open');
      if (open) return { stage: 'in_pr', detail: open.draft ? 'draft' : 'open', pr: await withPr(open) };
      if (!branch) return { stage: 'ready_to_push', detail: 'pushed' };
    }
    if (onDefault === 'missing' && !branch) return { stage: 'ready_to_push', detail: 'local_only' };
  }
  // A branch (and maybe a commit GitHub doesn't have yet).
  const prs = await pullsForBranch(gh, repo, branch!);
  const open = prs.find((p) => p.state === 'open');
  if (open) return { stage: 'in_pr', detail: open.draft ? 'draft' : 'open', pr: await withPr(open) };
  const mergedPr = prs.find((p) => p.merged);
  if (mergedPr && (!sha || mergedPr.head_sha === sha || !mergedPr.head_sha)) return merged(mergedPr.merge_commit_sha ?? mergedPr.head_sha ?? sha!, mergedPr);
  return { stage: 'ready_to_push', detail: (await branchExists(gh, repo, branch!)) ? 'pushed' : 'local_only' };
}

/** The client the server uses: DRAGONFLY_GITHUB_TOKEN when set, else anonymous. */
export function githubFromEnv(log?: GitHubOptions['log']): GitHub {
  return new GitHub({ token: process.env.DRAGONFLY_GITHUB_TOKEN, apiBase: process.env.DRAGONFLY_GITHUB_API || undefined, log });
}
