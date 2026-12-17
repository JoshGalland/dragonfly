// The GitHub provider: Dragonfly as a GitHub App. Everything GitHub-specific in version control lives here.
//
// - Authenticates as the app (RS256 JWT, 9 minutes) for /app endpoints, and as its installation (tokens last an hour,
//   cached until five minutes before expiry) for everything else. Agents get their own down-scoped installation tokens:
//   one repo, contents read or write, workflows only when the repo allows it.
// - Pins X-GitHub-Api-Version 2026-03-10.
// - GET answers are cached by URL with their ETag: a 304 costs nothing against the rate limit. Anything addressed by a
//   full commit SHA never changes, so it is served from cache without asking.
// - At most `concurrency` requests in flight; writes are spaced by `writeGapMs`. When GitHub says the limit is spent or
//   asks us to back off, nothing goes out until the reset, and GIT_RATE_LIMITED says when.
// - fetch is injectable, so tests run against a fixture server and never touch the network.
// - Secrets (private key, webhook secret, tokens) are only ever put in headers. Never logged, stored or returned in errors.
import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import {
  GitError,
  isSha,
  type Blob,
  type Branch,
  type BranchRules,
  type Capabilities,
  type ChangedFile,
  type CheckConclusion,
  type CheckResult,
  type CheckStatus,
  type Commit,
  type CommitSummary,
  type Comparison,
  type ConnectionHealth,
  type GitCredential,
  type GitProvider,
  type Mergeable,
  type MergeResult,
  type NeutralCheck,
  type NeutralComment,
  type NeutralReview,
  type OpenChange,
  type Page,
  type PageOpts,
  type ParsedDelivery,
  type Person,
  type ProviderEvent,
  type RemoteChange,
  type RemoteRepo,
  type RepoRef,
  type Tag,
  type TreeEntry,
} from './types.js';

export const GITHUB_API_VERSION = '2026-03-10';
/** The name of the check Dragonfly posts on every change head. */
export const CHECK_NAME = 'Dragonfly';
/** The ruleset Dragonfly writes and keeps when a repo's branch rules are managed. */
export const RULESET_NAME = 'Dragonfly';

/** Repository permissions the app asks for, and the level. Administration only when branch rules are managed. */
export const APP_PERMISSIONS: Record<string, 'read' | 'write'> = {
  contents: 'write',
  pull_requests: 'write',
  checks: 'write',
  statuses: 'read',
  actions: 'read',
  metadata: 'read',
  workflows: 'write',
};
export const APP_EVENTS = [
  'push', 'create', 'delete', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread',
  'check_run', 'check_suite', 'repository',
];

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type HttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'follow' | 'manual' },
) => Promise<HttpResponse>;

export interface GitHubAppConfig {
  app_id: string;
  client_id: string;
  /** PEM. */
  private_key: string;
  webhook_secret: string;
  /** The app's slug, for its bot name. */
  slug?: string;
  /** Set once known (verifyConnection finds it when there is exactly one). */
  installation_id?: string;
  api_base?: string;
  web_base?: string;
}

export interface GitHubProviderOptions {
  fetch?: HttpFetch;
  now?: () => number;
  concurrency?: number;
  timeoutMs?: number;
  /** Minimum gap between writes (GitHub asks for a second). */
  writeGapMs?: number;
  /** Merge polling: wait between polls for a computed mergeable state. */
  pollMs?: number;
  cacheEntries?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

interface CacheEntry {
  etag: string | null;
  body: unknown;
  at: number;
  immutable: boolean;
}

const enc = encodeURIComponent;
const encPath = (p: string) => p.split('/').filter(Boolean).map(enc).join('/');
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function person(p: any, login?: string | null): Person {
  return { name: String(p?.name ?? ''), email: String(p?.email ?? ''), login: login ?? p?.username ?? null, date: String(p?.date ?? p?.timestamp ?? '') };
}

function commitSummary(c: any): CommitSummary {
  return {
    sha: String(c.sha ?? c.id),
    message: String(c.commit?.message ?? c.message ?? ''),
    author: person(c.commit?.author ?? c.author, c.author?.login ?? c.author?.username ?? null),
    committer: person(c.commit?.committer ?? c.committer, c.committer?.login ?? c.committer?.username ?? null),
    parents: Array.isArray(c.parents) ? c.parents.map((p: any) => String(p.sha)) : [],
    url: String(c.html_url ?? c.url ?? ''),
  };
}

function changedFile(f: any): ChangedFile {
  return {
    path: String(f.filename),
    previous_path: f.previous_filename ?? null,
    status: f.status,
    additions: Number(f.additions ?? 0),
    deletions: Number(f.deletions ?? 0),
    patch: typeof f.patch === 'string' ? f.patch : null,
    sha: f.sha ?? null,
  };
}

function mergeable(pr: any): Mergeable {
  if (pr.merged) return 'clean';
  const s = String(pr.mergeable_state ?? '').toLowerCase();
  if (s === 'dirty' || pr.mergeable === false) return 'conflict';
  if (s === 'behind') return 'behind';
  if (s === 'blocked') return 'blocked';
  if (s === 'clean' || s === 'unstable' || s === 'has_hooks') return 'clean';
  return 'unknown';
}

export function remoteChange(pr: any): RemoteChange {
  const state = pr.merged || pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open';
  return {
    external_id: String(pr.number),
    url: String(pr.html_url ?? ''),
    branch: String(pr.head?.ref ?? ''),
    target: String(pr.base?.ref ?? ''),
    title: String(pr.title ?? ''),
    body: String(pr.body ?? ''),
    author_login: pr.user?.login ?? null,
    state,
    head_sha: String(pr.head?.sha ?? ''),
    base_sha: String(pr.base?.sha ?? ''),
    mergeable: mergeable(pr),
    additions: Number(pr.additions ?? 0),
    deletions: Number(pr.deletions ?? 0),
    files_changed: Number(pr.changed_files ?? 0),
    merged_sha: isSha(pr.merge_commit_sha) && (pr.merged || pr.merged_at) ? pr.merge_commit_sha : null,
    merged_at: pr.merged_at ?? null,
    merged_by_login: pr.merged_by?.login ?? null,
    closed_at: pr.closed_at ?? null,
    created_at: String(pr.created_at ?? ''),
    updated_at: String(pr.updated_at ?? ''),
  };
}

function checkFrom(c: any): CheckResult {
  return {
    external_id: String(c.id),
    name: String(c.name),
    source: String(c.app?.slug ?? 'unknown'),
    status: (['queued', 'in_progress', 'completed'].includes(c.status) ? c.status : 'queued') as CheckStatus,
    conclusion: (c.conclusion ?? null) as CheckConclusion | null,
    url: c.html_url ?? c.details_url ?? null,
    started_at: c.started_at ?? null,
    completed_at: c.completed_at ?? null,
  };
}

/** A legacy commit status as a check (state error|failure|pending|success). */
function statusAsCheck(s: any): CheckResult {
  const state = String(s.state);
  return {
    external_id: `status:${s.id}`,
    name: String(s.context),
    source: 'status',
    status: state === 'pending' ? 'in_progress' : 'completed',
    conclusion: state === 'success' ? 'success' : state === 'pending' ? null : 'failure',
    url: s.target_url ?? null,
    started_at: s.created_at ?? null,
    completed_at: state === 'pending' ? null : (s.updated_at ?? null),
  };
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

export class GitHubProvider implements GitProvider {
  readonly kind = 'github';
  readonly capabilities: Capabilities = {
    hosts_git: false,
    branch_rules: 'protect_default',
    required_checks: true,
    merge_queue: 'dragonfly',
    merge_methods: ['squash', 'merge', 'rebase'],
    credentials: 'short_lived',
    ci: 'host',
    events: 'webhook',
    review: 'mirror',
    sha_formats: ['sha1', 'sha256'],
  };

  private readonly fetchImpl: HttpFetch;
  private readonly now: () => number;
  private readonly api: string;
  private readonly web: string;
  private readonly cache = new Map<string, CacheEntry>();
  private inFlight = 0;
  private waiters: (() => void)[] = [];
  private lastWrite = 0;
  private blockedUntil = 0;
  private installToken: { token: string; expires: number } | null = null;
  private appSlug: string | null;

  constructor(
    private cfg: GitHubAppConfig,
    private opts: GitHubProviderOptions = {},
  ) {
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as HttpFetch);
    this.now = opts.now ?? (() => Date.now());
    this.api = (cfg.api_base ?? 'https://api.github.com').replace(/\/$/, '');
    this.web = (cfg.web_base ?? 'https://github.com').replace(/\/$/, '');
    this.appSlug = cfg.slug ?? null;
  }

  get installationId() {
    return this.cfg.installation_id ?? null;
  }

  // ------------------------------------------------------------ auth

  /** The app's JWT: RS256, issued a minute in the past (clock drift), valid nine minutes. */
  appJwt(): string {
    const nowS = Math.floor(this.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: this.cfg.client_id || this.cfg.app_id }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${b64url(signer.sign(this.cfg.private_key))}`;
  }

  private async installation(): Promise<string> {
    if (this.cfg.installation_id) return this.cfg.installation_id;
    const list = (await this.call('GET', '/app/installations?per_page=100', { auth: 'app' })) as any[];
    if (!Array.isArray(list) || list.length === 0)
      throw new GitError('GIT_FORBIDDEN', 'The GitHub App is not installed on any account yet: install it on the repositories Dragonfly should use');
    if (list.length > 1) throw new GitError('GIT_INVALID', 'The GitHub App is installed on more than one account: set the installation id on the connection');
    this.cfg.installation_id = String(list[0].id);
    return this.cfg.installation_id;
  }

  private async token(): Promise<string> {
    if (this.installToken && this.installToken.expires - 5 * 60_000 > this.now()) return this.installToken.token;
    const id = await this.installation();
    const res = (await this.call('POST', `/app/installations/${id}/access_tokens`, { auth: 'app', body: {} })) as any;
    this.installToken = { token: String(res.token), expires: Date.parse(res.expires_at) || this.now() + 60 * 60_000 };
    return this.installToken.token;
  }

  // ------------------------------------------------------------ transport

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    const max = this.opts.concurrency ?? 8;
    while (this.inFlight >= max) await new Promise<void>((r) => this.waiters.push(r));
    this.inFlight++;
    try {
      return await fn();
    } finally {
      this.inFlight--;
      this.waiters.shift()?.();
    }
  }

  private remember(key: string, entry: CacheEntry) {
    this.cache.delete(key);
    this.cache.set(key, entry);
    const max = this.opts.cacheEntries ?? 2000;
    while (this.cache.size > max) {
      // Evict the oldest mutable entry first; immutable ones go last.
      let victim: string | undefined;
      for (const [k, v] of this.cache) if (!v.immutable) { victim = k; break; }
      this.cache.delete(victim ?? this.cache.keys().next().value!);
    }
  }

  /**
   * One request. auth: 'app' (JWT), 'install' (Dragonfly's installation token), or a token string (an agent's).
   * Returns the parsed JSON (or raw text/bytes for `as`). Throws GitError.
   */
  private async call(
    method: string,
    path: string,
    o: { auth?: 'app' | 'install' | { token: string }; body?: unknown; accept?: string; as?: 'json' | 'text' | 'bytes'; maxBytes?: number; okStatuses?: number[] } = {},
  ): Promise<any> {
    const url = path.startsWith('http') ? path : this.api + path;
    const auth = o.auth ?? 'install';
    const accept = o.accept ?? 'application/vnd.github+json';
    const cacheKey = `${accept} ${url}`;
    const isGet = method === 'GET';
    const cached = isGet && auth === 'install' ? this.cache.get(cacheKey) : undefined;
    if (cached?.immutable) return cached.body;
    if (this.blockedUntil > this.now()) {
      if (cached) return cached.body;
      throw new GitError('GIT_RATE_LIMITED', 'GitHub asked Dragonfly to wait before sending more requests', this.blockedUntil);
    }
    return this.slot(async () => {
      if (!isGet) {
        const gap = this.opts.writeGapMs ?? 1000;
        const wait = this.lastWrite + gap - this.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this.lastWrite = this.now();
      }
      const headers: Record<string, string> = {
        accept,
        'x-github-api-version': GITHUB_API_VERSION,
        'user-agent': 'Dragonfly',
      };
      headers.authorization =
        auth === 'app' ? `Bearer ${this.appJwt()}` : auth === 'install' ? `Bearer ${await this.token()}` : `Bearer ${auth.token}`;
      if (cached?.etag) headers['if-none-match'] = cached.etag;
      let body: string | undefined;
      if (o.body !== undefined) {
        body = JSON.stringify(o.body);
        headers['content-type'] = 'application/json';
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 15_000);
      let res: HttpResponse;
      try {
        res = await this.fetchImpl(url, { method, headers, body, signal: ctl.signal, redirect: 'follow' });
      } catch (e) {
        if (cached) return cached.body;
        throw new GitError('GIT_UNAVAILABLE', (e as Error)?.name === 'AbortError' ? 'GitHub did not answer in time' : 'GitHub could not be reached');
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 304 && cached) {
        cached.at = this.now();
        return cached.body;
      }
      const remaining = res.headers.get('x-ratelimit-remaining');
      const retryAfter = Number(res.headers.get('retry-after') ?? NaN);
      if ((res.status === 403 || res.status === 429) && (remaining === '0' || Number.isFinite(retryAfter))) {
        const reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN);
        this.blockedUntil = Number.isFinite(retryAfter) ? this.now() + retryAfter * 1000 : Number.isFinite(reset) ? reset * 1000 : this.now() + 60_000;
        this.opts.log?.('GitHub rate limit reached', { until: new Date(this.blockedUntil).toISOString() });
        if (cached) return cached.body;
        throw new GitError('GIT_RATE_LIMITED', 'GitHub rate limit reached', this.blockedUntil);
      }
      if (o.okStatuses?.includes(res.status)) return { status: res.status, body: await res.text().catch(() => '') };
      if (res.status >= 400) {
        let msg = '';
        try {
          const j = JSON.parse(await res.text());
          msg = String(j?.message ?? '');
          if (Array.isArray(j?.errors) && j.errors.length) msg += ': ' + j.errors.map((e: any) => e?.message ?? e?.code ?? '').filter(Boolean).join('; ');
        } catch {
          /* not JSON */
        }
        msg = msg.slice(0, 300);
        if (res.status === 401) throw new GitError('GIT_FORBIDDEN', `GitHub refused the app's credentials${msg ? `: ${msg}` : ''}`);
        if (res.status === 403) throw new GitError('GIT_FORBIDDEN', msg || 'GitHub refused the request (permission)');
        if (res.status === 404) throw new GitError('GIT_NOT_FOUND', msg || 'Not found on GitHub');
        if (res.status === 405 || res.status === 409 || res.status === 422) throw new GitError('GIT_CONFLICT', msg || `GitHub refused it (${res.status})`);
        if (res.status === 410) throw new GitError('GIT_NOT_FOUND', msg || 'Gone on GitHub');
        throw new GitError('GIT_UNAVAILABLE', `GitHub answered ${res.status}${msg ? `: ${msg}` : ''}`);
      }
      if (res.status === 204) return null;
      if (o.as === 'bytes') {
        const buf = Buffer.from(await res.arrayBuffer());
        return o.maxBytes && buf.length > o.maxBytes ? buf.subarray(0, o.maxBytes) : buf;
      }
      const text = await res.text();
      const out = o.as === 'text' ? text : text ? JSON.parse(text) : null;
      if (isGet && auth === 'install') {
        // A URL naming a full commit SHA (not a branch) can never change.
        const immutable = /\/(commits|git\/trees|compare)\/[0-9a-f]{40}([0-9a-f]{24})?(\.\.\.[0-9a-f]{40}([0-9a-f]{24})?)?([/?]|$)/.test(url) || /[?&]ref=[0-9a-f]{40}([0-9a-f]{24})?(&|$)/.test(url);
        this.remember(cacheKey, { etag: res.headers.get('etag'), body: out, at: this.now(), immutable });
      }
      return out;
    });
  }

  private repoPath(repo: Pick<RepoRef, 'full_name'>) {
    const [owner, name] = repo.full_name.split('/');
    return `/repos/${enc(owner!)}/${enc(name!)}`;
  }

  private page(opts?: PageOpts) {
    const n = Math.max(1, Number(opts?.cursor ?? 1) || 1);
    const per = Math.min(100, Math.max(1, opts?.limit ?? 50));
    return { n, per, q: `per_page=${per}&page=${n}` };
  }

  private paged<T>(items: T[], per: number, n: number): Page<T> {
    return { items, next: items.length >= per ? String(n + 1) : null };
  }

  // ------------------------------------------------------------ connection

  async verifyConnection(): Promise<ConnectionHealth> {
    const checked_at = new Date(this.now()).toISOString();
    try {
      const app = (await this.call('GET', '/app', { auth: 'app' })) as any;
      this.appSlug = app?.slug ?? this.appSlug;
      const id = await this.installation();
      const inst = (await this.call('GET', `/app/installations/${id}`, { auth: 'app' })) as any;
      const permissions: Record<string, string> = inst?.permissions ?? {};
      const missing = Object.entries(APP_PERMISSIONS)
        .filter(([k, lvl]) => !(permissions[k] === lvl || (lvl === 'read' && permissions[k] === 'write')))
        .map(([k, lvl]) => `${k}:${lvl}`);
      return { ok: missing.length === 0, checked_at, error: missing.length ? `Missing permissions: ${missing.join(', ')}` : null, account: inst?.account?.login ?? null, permissions, missing };
    } catch (e) {
      return { ok: false, checked_at, error: (e as Error).message, account: null, permissions: {}, missing: [] };
    }
  }

  get botLogin() {
    return this.appSlug ? `${this.appSlug}[bot]` : null;
  }

  private remoteRepo(r: any): RemoteRepo {
    return {
      external_id: String(r.id),
      full_name: String(r.full_name),
      default_branch: String(r.default_branch ?? 'main'),
      visibility: (r.visibility ?? (r.private ? 'private' : 'public')) as RemoteRepo['visibility'],
      sha_format: r.object_format === 'sha256' ? 'sha256' : 'sha1',
      html_url: String(r.html_url ?? `${this.web}/${r.full_name}`),
      clone_url: String(r.clone_url ?? `${this.web}/${r.full_name}.git`),
      archived: !!r.archived,
      empty: r.size === 0,
    };
  }

  async listAvailableRepos(opts?: PageOpts): Promise<Page<RemoteRepo>> {
    const p = this.page({ ...opts, limit: 100 });
    const res = (await this.call('GET', `/installation/repositories?${p.q}`)) as any;
    const items = (res?.repositories ?? []).map((r: any) => this.remoteRepo(r));
    return { items, next: res?.total_count > p.n * p.per ? String(p.n + 1) : null };
  }

  async getRepo(repo: Pick<RepoRef, 'external_id' | 'full_name'>): Promise<RemoteRepo> {
    const r = repo.external_id ? await this.call('GET', `/repositories/${enc(repo.external_id)}`) : await this.call('GET', this.repoPath(repo));
    const out = this.remoteRepo(r);
    // GitHub's repository JSON doesn't say which hash a repo uses; a branch tip does.
    if (!out.empty) {
      const b = await this.getBranch(out, out.default_branch).catch(() => null);
      if (b) out.sha_format = b.sha.length === 64 ? 'sha256' : 'sha1';
      else out.empty = true;
    }
    return out;
  }

  /**
   * Rulesets and required checks work on public repos on any plan, and on private repos only on paid plans. GitHub
   * answers a protection read on a private repo of a free account with "Upgrade to GitHub Pro", which tells us.
   */
  async repoCapabilities(repo: RepoRef, visibility: RemoteRepo['visibility']): Promise<Capabilities> {
    const caps = { ...this.capabilities };
    if (visibility === 'public') return caps;
    try {
      await this.call('GET', `${this.repoPath(repo)}/rulesets?per_page=1`);
      return caps;
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_FORBIDDEN' && /upgrade|pro\b|plan/i.test(e.message)) {
        return { ...caps, branch_rules: 'none', required_checks: false };
      }
      // Without Administration read GitHub won't say; assume the plan allows it and let applying rules find out.
      return caps;
    }
  }

  cloneUrl(repo: RepoRef) {
    return `${this.web}/${repo.full_name}.git`;
  }

  repoForUrl(host: string, path: string): string | null {
    if (host.toLowerCase() !== new URL(this.web).host.toLowerCase()) return null;
    const m = /^\/?([^/]+)\/([^/]+?)(\.git)?\/?$/.exec(path);
    return m ? `${m[1]}/${m[2]}` : null;
  }

  async issueCredential(repo: RepoRef, access: 'read' | 'write', opts: { workflows: boolean }): Promise<GitCredential> {
    const id = await this.installation();
    const permissions: Record<string, string> = { contents: access, metadata: 'read' };
    if (access === 'write' && opts.workflows) permissions.workflows = 'write';
    const res = (await this.call('POST', `/app/installations/${id}/access_tokens`, {
      auth: 'app',
      body: { repository_ids: [Number(repo.external_id)], permissions },
    })) as any;
    return { username: 'x-access-token', password: String(res.token), expires_at: String(res.expires_at) };
  }

  async revokeCredential(password: string): Promise<void> {
    await this.call('DELETE', '/installation/token', { auth: { token: password }, okStatuses: [204, 401] });
  }

  // ------------------------------------------------------------ refs

  async listBranches(repo: RepoRef, opts?: PageOpts): Promise<Page<Branch>> {
    const p = this.page({ ...opts, limit: opts?.limit ?? 100 });
    const res = (await this.call('GET', `${this.repoPath(repo)}/branches?${p.q}`)) as any[];
    return this.paged(res.map((b) => ({ name: String(b.name), sha: String(b.commit?.sha), protected: !!b.protected })), p.per, p.n);
  }

  async getBranch(repo: RepoRef, name: string): Promise<Branch | null> {
    try {
      const b = (await this.call('GET', `${this.repoPath(repo)}/branches/${encPath(name)}`)) as any;
      return { name: String(b.name), sha: String(b.commit?.sha), protected: !!b.protected };
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_NOT_FOUND') return null;
      throw e;
    }
  }

  async createBranch(repo: RepoRef, name: string, fromSha: string): Promise<Branch> {
    try {
      await this.call('POST', `${this.repoPath(repo)}/git/refs`, { body: { ref: `refs/heads/${name}`, sha: fromSha } });
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_CONFLICT') throw new GitError('GIT_CONFLICT', `Branch ${name} already exists`);
      throw e;
    }
    this.forget(`/branches/${encPath(name)}`);
    return { name, sha: fromSha, protected: false };
  }

  async archiveBranch(repo: RepoRef, name: string, sha: string, stamp: string): Promise<void> {
    const safe = stamp.replace(/[^0-9TZ]/g, '');
    try {
      await this.call('POST', `${this.repoPath(repo)}/git/refs`, { body: { ref: `refs/dragonfly/archive/${name}/${safe}`, sha } });
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== 'GIT_CONFLICT') throw e;
      // GitHub may refuse refs outside heads/tags: keep the tip as a branch under archive/ instead.
      await this.call('POST', `${this.repoPath(repo)}/git/refs`, { body: { ref: `refs/heads/archive/${name}/${safe}`, sha } });
    }
    await this.call('DELETE', `${this.repoPath(repo)}/git/refs/heads/${encPath(name)}`, { okStatuses: [204, 422] });
    this.forget(`/branches/${encPath(name)}`);
  }

  private forget(fragment: string) {
    for (const k of this.cache.keys()) if (k.includes(fragment)) this.cache.delete(k);
  }

  async listTags(repo: RepoRef, opts?: PageOpts): Promise<Page<Tag>> {
    const p = this.page(opts);
    const res = (await this.call('GET', `${this.repoPath(repo)}/tags?${p.q}`)) as any[];
    return this.paged(res.map((t) => ({ name: String(t.name), sha: String(t.commit?.sha) })), p.per, p.n);
  }

  // ------------------------------------------------------------ reading code

  async listCommits(repo: RepoRef, opts: PageOpts & { ref?: string; path?: string }): Promise<Page<CommitSummary>> {
    const p = this.page(opts);
    const q = [p.q, opts.ref ? `sha=${enc(opts.ref)}` : '', opts.path ? `path=${enc(opts.path)}` : ''].filter(Boolean).join('&');
    const res = (await this.call('GET', `${this.repoPath(repo)}/commits?${q}`)) as any[];
    return this.paged(res.map(commitSummary), p.per, p.n);
  }

  async getCommit(repo: RepoRef, sha: string, opts?: PageOpts): Promise<Commit> {
    const p = this.page({ ...opts, limit: 100 });
    const c = (await this.call('GET', `${this.repoPath(repo)}/commits/${enc(sha)}?${p.q}`)) as any;
    const files = (c.files ?? []).map(changedFile);
    return {
      ...commitSummary(c),
      stats: { additions: Number(c.stats?.additions ?? 0), deletions: Number(c.stats?.deletions ?? 0), total: Number(c.stats?.total ?? 0) },
      files,
      files_next: files.length >= p.per && p.n * p.per < 3000 ? String(p.n + 1) : null,
    };
  }

  async compare(repo: RepoRef, base: string, head: string): Promise<Comparison> {
    const c = (await this.call('GET', `${this.repoPath(repo)}/compare/${enc(base)}...${enc(head)}`)) as any;
    return {
      base,
      head,
      merge_base: String(c.merge_base_commit?.sha ?? ''),
      status: c.status,
      ahead_by: Number(c.ahead_by ?? 0),
      behind_by: Number(c.behind_by ?? 0),
      commits: (c.commits ?? []).map(commitSummary),
      files: (c.files ?? []).map(changedFile),
    };
  }

  async getTree(repo: RepoRef, ref: string, path: string): Promise<TreeEntry[]> {
    const res = (await this.call('GET', `${this.repoPath(repo)}/contents/${encPath(path)}?ref=${enc(ref)}`)) as any;
    if (!Array.isArray(res)) throw new GitError('GIT_INVALID', `${path || '/'} is a file, not a folder`);
    return res.map((e: any) => ({
      name: String(e.name),
      path: String(e.path),
      type: e.type === 'dir' ? 'dir' : e.type === 'symlink' ? 'symlink' : e.type === 'submodule' ? 'submodule' : 'file',
      size: typeof e.size === 'number' ? e.size : null,
      sha: String(e.sha),
    }));
  }

  async getBlob(repo: RepoRef, ref: string, path: string, opts: { maxBytes: number }): Promise<Blob> {
    const meta = (await this.call('GET', `${this.repoPath(repo)}/contents/${encPath(path)}?ref=${enc(ref)}`)) as any;
    if (Array.isArray(meta)) throw new GitError('GIT_INVALID', `${path} is a folder, not a file`);
    if (meta.type !== 'file') throw new GitError('GIT_INVALID', `${path} is a ${meta.type}, not a file`);
    const size = Number(meta.size ?? 0);
    let bytes: Buffer;
    if (typeof meta.content === 'string' && meta.encoding === 'base64' && meta.content.length) bytes = Buffer.from(meta.content, 'base64');
    else bytes = await this.getRaw(repo, ref, path, opts.maxBytes);
    const binary = isBinary(bytes);
    const truncated = size > opts.maxBytes || bytes.length > opts.maxBytes;
    return { path, sha: String(meta.sha), size, binary, truncated, text: binary ? null : bytes.subarray(0, opts.maxBytes).toString('utf8') };
  }

  async getRaw(repo: RepoRef, ref: string, path: string, maxBytes: number): Promise<Buffer> {
    return this.call('GET', `${this.repoPath(repo)}/contents/${encPath(path)}?ref=${enc(ref)}`, {
      accept: 'application/vnd.github.raw+json',
      as: 'bytes',
      maxBytes,
    });
  }

  async getReadme(repo: RepoRef, ref: string, dir: string): Promise<Blob | null> {
    try {
      const meta = (await this.call('GET', `${this.repoPath(repo)}/readme${dir ? '/' + encPath(dir) : ''}?ref=${enc(ref)}`)) as any;
      const bytes = Buffer.from(String(meta.content ?? ''), 'base64');
      return { path: String(meta.path), sha: String(meta.sha), size: Number(meta.size ?? bytes.length), binary: false, truncated: false, text: bytes.toString('utf8') };
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_NOT_FOUND') return null;
      throw e;
    }
  }

  // ------------------------------------------------------------ changes

  async openChange(repo: RepoRef, input: OpenChange): Promise<RemoteChange> {
    const pr = await this.call('POST', `${this.repoPath(repo)}/pulls`, {
      body: { title: input.title, head: input.branch, base: input.target, body: input.body, draft: input.draft },
    });
    return remoteChange(pr);
  }

  async getChange(repo: RepoRef, externalId: string): Promise<RemoteChange> {
    return remoteChange(await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}`));
  }

  async updateChange(repo: RepoRef, externalId: string, patch: { title?: string; body?: string; draft?: boolean }): Promise<RemoteChange> {
    let pr: any = null;
    if (patch.title !== undefined || patch.body !== undefined)
      pr = await this.call('PATCH', `${this.repoPath(repo)}/pulls/${enc(externalId)}`, { body: { title: patch.title, body: patch.body } });
    if (patch.draft !== undefined) {
      pr ??= await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}`);
      if (!!pr.draft !== patch.draft) {
        // REST can't change draft state; GraphQL can.
        const mutation = patch.draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
        await this.graphql(`mutation($id: ID!) { ${mutation}(input: {pullRequestId: $id}) { pullRequest { id } } }`, { id: pr.node_id });
        pr = await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}`);
      }
    }
    return remoteChange(pr ?? (await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}`)));
  }

  private async graphql(query: string, variables: Record<string, unknown>) {
    const res = (await this.call('POST', '/graphql', { body: { query, variables } })) as any;
    if (res?.errors?.length) throw new GitError('GIT_CONFLICT', String(res.errors[0]?.message ?? 'GitHub GraphQL error').slice(0, 300));
    return res?.data;
  }

  async listOpenChanges(repo: RepoRef, opts?: PageOpts): Promise<Page<RemoteChange>> {
    const p = this.page({ ...opts, limit: 100 });
    const res = (await this.call('GET', `${this.repoPath(repo)}/pulls?state=open&${p.q}`)) as any[];
    return this.paged(res.map(remoteChange), p.per, p.n);
  }

  async listChangeFiles(repo: RepoRef, externalId: string, opts?: PageOpts): Promise<Page<ChangedFile>> {
    const p = this.page({ ...opts, limit: opts?.limit ?? 100 });
    const res = (await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}/files?${p.q}`)) as any[];
    return { items: res.map(changedFile), next: res.length >= p.per && p.n * p.per < 3000 ? String(p.n + 1) : null };
  }

  async listChangeCommits(repo: RepoRef, externalId: string): Promise<CommitSummary[]> {
    const out: CommitSummary[] = [];
    for (let n = 1; n <= 3; n++) {
      const res = (await this.call('GET', `${this.repoPath(repo)}/pulls/${enc(externalId)}/commits?per_page=100&page=${n}`)) as any[];
      out.push(...res.map(commitSummary));
      if (res.length < 100) break;
    }
    return out;
  }

  async closeChange(repo: RepoRef, externalId: string): Promise<RemoteChange> {
    return remoteChange(await this.call('PATCH', `${this.repoPath(repo)}/pulls/${enc(externalId)}`, { body: { state: 'closed' } }));
  }

  async updateChangeBranch(repo: RepoRef, externalId: string, expectedHeadSha: string): Promise<void> {
    try {
      await this.call('PUT', `${this.repoPath(repo)}/pulls/${enc(externalId)}/update-branch`, { body: { expected_head_sha: expectedHeadSha } });
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_CONFLICT' && /expected|head/i.test(e.message)) throw new GitError('GIT_STALE_HEAD', e.message);
      throw e;
    }
  }

  async mergeChange(repo: RepoRef, externalId: string, o: { sha: string; method: 'squash' | 'merge' | 'rebase'; title: string; message: string }): Promise<MergeResult> {
    try {
      const res = (await this.call('PUT', `${this.repoPath(repo)}/pulls/${enc(externalId)}/merge`, {
        body: { sha: o.sha, merge_method: o.method, ...(o.method === 'rebase' ? {} : { commit_title: o.title, commit_message: o.message }) },
      })) as any;
      return { merged: !!res?.merged, sha: isSha(res?.sha) ? res.sha : null, message: String(res?.message ?? '') };
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_CONFLICT' && /head branch was modified|sha/i.test(e.message)) throw new GitError('GIT_STALE_HEAD', e.message);
      throw e;
    }
  }

  // ------------------------------------------------------------ review mirroring

  async postReview(repo: RepoRef, externalId: string, review: NeutralReview): Promise<string | null> {
    const label = review.verdict === 'approve' ? 'Approved' : review.verdict === 'request_changes' ? 'Changes requested' : 'Comment';
    const res = (await this.call('POST', `${this.repoPath(repo)}/pulls/${enc(externalId)}/reviews`, {
      body: { commit_id: review.head_sha, event: 'COMMENT', body: `**${label} in Dragonfly.** ${review.body}`.trim() },
    })) as any;
    return res?.id ? String(res.id) : null;
  }

  async postComment(repo: RepoRef, externalId: string, c: NeutralComment): Promise<string | null> {
    let res: any;
    if (c.in_reply_to) {
      res = await this.call('POST', `${this.repoPath(repo)}/pulls/${enc(externalId)}/comments/${enc(c.in_reply_to)}/replies`, { body: { body: c.body } });
    } else if (c.path) {
      const side = c.side === 'old' ? 'LEFT' : 'RIGHT';
      res = await this.call('POST', `${this.repoPath(repo)}/pulls/${enc(externalId)}/comments`, {
        body: {
          body: c.body,
          commit_id: c.head_sha,
          path: c.path,
          ...(c.line ? { line: c.line, side } : { subject_type: 'file' }),
          ...(c.start_line && c.line && c.start_line < c.line ? { start_line: c.start_line, start_side: side } : {}),
        },
      });
    } else {
      res = await this.call('POST', `${this.repoPath(repo)}/issues/${enc(externalId)}/comments`, { body: { body: c.body } });
    }
    return res?.id ? String(res.id) : null;
  }

  // ------------------------------------------------------------ checks

  async upsertCheck(repo: RepoRef, sha: string, check: NeutralCheck): Promise<string> {
    const body: Record<string, unknown> = {
      name: check.name,
      status: check.status,
      output: { title: check.title.slice(0, 250), summary: check.summary.slice(0, 65_000) },
      ...(check.details_url ? { details_url: check.details_url } : {}),
      actions: check.actions.slice(0, 3).map((a) => ({ label: a.label.slice(0, 20), identifier: a.id.slice(0, 20), description: a.description.slice(0, 40) })),
    };
    if (check.status === 'completed') body.conclusion = check.conclusion ?? 'neutral';
    if (check.external_id) {
      const res = (await this.call('PATCH', `${this.repoPath(repo)}/check-runs/${enc(check.external_id)}`, { body })) as any;
      return String(res?.id ?? check.external_id);
    }
    const res = (await this.call('POST', `${this.repoPath(repo)}/check-runs`, { body: { ...body, head_sha: sha } })) as any;
    return String(res.id);
  }

  async listChecks(repo: RepoRef, sha: string): Promise<CheckResult[]> {
    const runs = (await this.call('GET', `${this.repoPath(repo)}/commits/${enc(sha)}/check-runs?per_page=100&filter=latest`)) as any;
    const out = (runs?.check_runs ?? []).map(checkFrom);
    try {
      const st = (await this.call('GET', `${this.repoPath(repo)}/commits/${enc(sha)}/status`)) as any;
      for (const s of st?.statuses ?? []) out.push(statusAsCheck(s));
    } catch {
      /* statuses are optional */
    }
    return out;
  }

  async rerunCheck(repo: RepoRef, externalId: string): Promise<void> {
    await this.call('POST', `${this.repoPath(repo)}/check-runs/${enc(externalId)}/rerequest`, { body: {} });
  }

  // ------------------------------------------------------------ branch rules

  private rulesetBody(rules: BranchRules, appId: number) {
    const list: any[] = [];
    if (rules.block_deletion) list.push({ type: 'deletion' });
    if (rules.block_force_push) list.push({ type: 'non_fast_forward' });
    if (rules.require_change)
      list.push({
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
        },
      });
    if (rules.required_checks.length)
      list.push({
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: rules.required_checks.map((c) => (c === CHECK_NAME ? { context: c, integration_id: appId } : { context: c })),
        },
      });
    return {
      name: RULESET_NAME,
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: [`refs/heads/${rules.branch}`], exclude: [] } },
      bypass_actors: [],
      rules: list,
    };
  }

  private async ourRuleset(repo: RepoRef): Promise<any | null> {
    const list = (await this.call('GET', `${this.repoPath(repo)}/rulesets?per_page=100`)) as any[];
    const ours = (list ?? []).find((r) => r.name === RULESET_NAME);
    return ours ? this.call('GET', `${this.repoPath(repo)}/rulesets/${ours.id}`) : null;
  }

  async getBranchRules(repo: RepoRef): Promise<BranchRules | null> {
    const rs = await this.ourRuleset(repo);
    if (!rs) return null;
    const rules: any[] = rs.rules ?? [];
    const include: string[] = rs.conditions?.ref_name?.include ?? [];
    return {
      branch: (include[0] ?? `refs/heads/${repo.default_branch}`).replace(/^refs\/heads\//, ''),
      block_deletion: rules.some((r) => r.type === 'deletion'),
      block_force_push: rules.some((r) => r.type === 'non_fast_forward'),
      require_change: rules.some((r) => r.type === 'pull_request'),
      required_checks: rules.find((r) => r.type === 'required_status_checks')?.parameters?.required_status_checks?.map((c: any) => String(c.context)) ?? [],
    };
  }

  async applyBranchRules(repo: RepoRef, rules: BranchRules): Promise<void> {
    const body = this.rulesetBody(rules, Number(this.cfg.app_id));
    const existing = await this.ourRuleset(repo);
    if (existing) await this.call('PUT', `${this.repoPath(repo)}/rulesets/${existing.id}`, { body });
    else await this.call('POST', `${this.repoPath(repo)}/rulesets`, { body });
  }

  // ------------------------------------------------------------ webhooks

  verifySignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature || !signature.startsWith('sha256=') || !this.cfg.webhook_secret) return false;
    const want = Buffer.from(createHmac('sha256', this.cfg.webhook_secret).update(rawBody).digest('hex'));
    const got = Buffer.from(signature.slice(7));
    return want.length === got.length && timingSafeEqual(want, got);
  }

  parseDelivery(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): ParsedDelivery | null {
    const h = (k: string) => {
      const v = headers[k];
      return Array.isArray(v) ? v[0] : v;
    };
    if (!this.verifySignature(rawBody, h('x-hub-signature-256'))) return null;
    const event = String(h('x-github-event') ?? '');
    const delivery_id = String(h('x-github-delivery') ?? '');
    let p: any;
    try {
      p = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { delivery_id, event, action: null, repo: null, events: [] };
    }
    const repo = p?.repository?.id !== undefined ? String(p.repository.id) : null;
    return { delivery_id, event, action: p?.action ?? null, repo, events: this.events(event, p, repo) };
  }

  /** Map one GitHub payload to neutral events. Unknown or uninteresting events give none. */
  events(event: string, p: any, repo: string | null): ProviderEvent[] {
    const action = String(p?.action ?? '');
    const byApp = (u: any) => u?.type === 'Bot';
    const sideOf = (s: unknown): 'old' | 'new' | null => (s === 'LEFT' ? 'old' : s === 'RIGHT' ? 'new' : null);
    switch (event) {
      case 'push': {
        if (!repo) return [];
        const commits = (p.commits ?? []).map((c: any) => commitSummary(c));
        return [{
          kind: 'push', repo, ref: String(p.ref), before: String(p.before), after: String(p.after), forced: !!p.forced, deleted: !!p.deleted, created: !!p.created,
          commits, truncated: commits.length >= 2048 || (p.size ?? 0) > commits.length, pusher: p.pusher?.name ?? null,
        }];
      }
      case 'create':
      case 'delete':
        if (!repo || p.ref_type !== 'branch') return [];
        return [{ kind: event === 'create' ? 'branch_created' : 'branch_deleted', repo, branch: String(p.ref) }];
      case 'pull_request':
        if (!repo || !p.pull_request) return [];
        return [{ kind: 'change', repo, action, change: remoteChange(p.pull_request) }];
      case 'pull_request_review': {
        if (!repo || !p.review || !p.pull_request) return [];
        const st = String(p.review.state ?? '').toLowerCase();
        const verdict = st === 'approved' ? 'approve' : st === 'changes_requested' ? 'request_changes' : 'comment';
        return [{
          kind: 'review', repo, change: String(p.pull_request.number), action: (action === 'dismissed' ? 'dismissed' : action === 'edited' ? 'edited' : 'submitted'),
          review: { external_id: String(p.review.id), login: String(p.review.user?.login ?? ''), user_id: String(p.review.user?.id ?? ''), verdict, body: String(p.review.body ?? ''), head_sha: String(p.review.commit_id ?? ''), at: String(p.review.submitted_at ?? ''), by_app: byApp(p.review.user) },
        }];
      }
      case 'pull_request_review_comment': {
        if (!repo || !p.comment || !p.pull_request) return [];
        const c = p.comment;
        return [{
          kind: 'comment', repo, change: String(p.pull_request.number), action: (['created', 'edited', 'deleted'].includes(action) ? action : 'created') as 'created',
          comment: {
            external_id: String(c.id), login: String(c.user?.login ?? ''), user_id: String(c.user?.id ?? ''), body: String(c.body ?? ''), head_sha: String(c.commit_id ?? ''),
            path: c.path ?? null, line: c.line ?? null, start_line: c.start_line ?? null, side: sideOf(c.side), in_reply_to: c.in_reply_to_id ? String(c.in_reply_to_id) : null,
            at: String(c.created_at ?? ''), by_app: byApp(c.user),
          },
        }];
      }
      case 'pull_request_review_thread':
        if (!repo || !p.thread || !p.pull_request) return [];
        return [{ kind: 'thread', repo, change: String(p.pull_request.number), resolved: action === 'resolved', comment_ids: (p.thread.comments ?? []).map((c: any) => String(c.id)) }];
      case 'check_run': {
        if (!repo || !p.check_run) return [];
        const mine = String(p.check_run.app?.id ?? '') === String(this.cfg.app_id);
        return [{ kind: 'check', repo, head_sha: String(p.check_run.head_sha), check: checkFrom(p.check_run), action, requested_action: p.requested_action?.identifier ?? null, mine }];
      }
      case 'check_suite':
        if (!repo || !p.check_suite || action !== 'rerequested') return [];
        return [{
          kind: 'check', repo, head_sha: String(p.check_suite.head_sha), action: 'rerequested', requested_action: null, mine: true,
          check: { external_id: '', name: CHECK_NAME, source: 'dragonfly', status: 'queued', conclusion: null, url: null, started_at: null, completed_at: null },
        }];
      case 'repository':
        if (!repo || !p.repository) return [];
        return [{ kind: 'repo', repo, action, full_name: String(p.repository.full_name), default_branch: String(p.repository.default_branch ?? 'main'), visibility: (p.repository.visibility ?? (p.repository.private ? 'private' : 'public')) }];
      case 'installation':
      case 'installation_repositories':
        return [{
          kind: 'installation', action,
          repos_added: (p.repositories_added ?? (action === 'created' ? p.repositories : []) ?? []).map((r: any) => String(r.id)),
          repos_removed: (p.repositories_removed ?? (action === 'deleted' ? p.repositories : []) ?? []).map((r: any) => String(r.id)),
        }];
      case 'repository_ruleset':
        return repo ? [{ kind: 'rules', repo, action }] : [];
      default:
        return [];
    }
  }

  async listFailedDeliveries(sinceIso: string) {
    const since = Date.parse(sinceIso);
    const res = (await this.call('GET', '/app/hook/deliveries?per_page=100', { auth: 'app' })) as any[];
    return (res ?? [])
      .filter((d) => Date.parse(d.delivered_at) >= since && !(d.status_code >= 200 && d.status_code < 300) && !d.redelivery)
      .map((d) => ({ id: String(d.id), delivery_id: String(d.guid), event: String(d.event), at: String(d.delivered_at) }));
  }

  async redeliver(id: string) {
    await this.call('POST', `/app/hook/deliveries/${enc(id)}/attempts`, { auth: 'app', body: {} });
  }
}

/** The manifest GitHub uses to create the app (Admin → Git → Connect GitHub). */
export function appManifest(o: { name: string; baseUrl: string; connection: string }) {
  return {
    name: o.name,
    url: o.baseUrl,
    hook_attributes: { url: `${o.baseUrl}/api/v1/git/webhooks/${o.connection}`, active: true },
    redirect_url: `${o.baseUrl}/api/v1/git/connections/github/callback`,
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: APP_EVENTS,
  };
}
