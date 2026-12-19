// Version control, Dragonfly side: connections to git hosts, a project's repos, a branch per claimed issue, changes
// (pull requests) linked to issues, reviews bound to the head they were given on, the Dragonfly check, the merge
// queue, short-lived git credentials for agents, and the webhook inbox. Speaks only neutral terms; providers
// (src/git/github.ts) do the host-specific work. See planning/version-control.md.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { tx, type DB } from '../db.js';
import { ROLES } from '../enums.js';
import { DfError, conflict, forbidden, invalid, notFound } from '../errors.js';
import type { Actor, Service } from '../service.js';
import { matchAny } from '../runner/glob.js';
import { CHECK_NAME, GitHubProvider, appManifest, type HttpFetch } from './github.js';
import * as G from './schemas.js';
import { DEFAULT_REPO_SETTINGS, type RepoSettingsT } from './schemas.js';
import { GitError, isSha, type Capabilities, type CheckResult, type GitProvider, type ProviderEvent, type RemoteChange, type RepoRef } from './types.js';

type Row = Record<string, any>;
type In<T extends z.ZodTypeAny> = z.output<T>;

const ACTIVE = ['draft', 'open', 'queued'];
const FILE_MAX = 1024 * 1024;
const RAW_MAX = 25 * 1024 * 1024;
const PASSING = new Set(['success', 'neutral', 'skipped']);

export interface GitOptions {
  /** Where the manifest flow writes app secrets (mode 600). Default: next to the database. */
  secretsDir?: string | null;
  /** Public base URL of this Dragonfly, for the app manifest, webhooks and check links. */
  publicUrl?: string | null;
  /** Build a provider for a connection (tests inject one with a fixture fetch). */
  fetch?: HttpFetch;
  providerOptions?: { writeGapMs?: number; timeoutMs?: number; concurrency?: number };
  /** Env for the env-configured GitHub connection (defaults to process.env). */
  env?: Record<string, string | undefined>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Run background work (webhook processing, merge jobs) right away and await it (tests). */
  inline?: boolean;
}

/** One line on what a change waits for, and the gate behind the Dragonfly check. */
export interface Gate {
  conclusion: 'success' | 'failure' | 'action_required' | 'pending';
  title: string;
  items: { rule: string; ok: boolean | null; detail: string }[];
}

function sha256(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

function json<T>(s: unknown, d: T): T {
  if (typeof s !== 'string' || !s) return d;
  try {
    return JSON.parse(s) as T;
  } catch {
    return d;
  }
}

/** Issue keys named in text, e.g. "YT-142: fix" → [["YT", 142]]. */
export function issueKeysIn(text: string, keys: Set<string>): [string, number][] {
  const out: [string, number][] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]{1,9})-(\d{1,7})\b/g)) {
    const k = m[1]!;
    if (!keys.has(k)) continue;
    const id = `${k}-${m[2]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push([k, Number(m[2])]);
  }
  return out;
}

export function branchName(pattern: string, key: string, n: number, summary: string) {
  const slug = summary.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return pattern.replace('{KEY}', key).replace('{n}', String(n)).replace('{slug}', slug || 'work');
}

export class GitService {
  private providers = new Map<number, GitProvider>();
  private queues = new Map<string, Promise<unknown>>();
  private mergeRunning = new Set<number>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private lastSweep: string | null = null;

  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
    private opts: GitOptions = {},
  ) {}

  configure(opts: GitOptions) {
    this.opts = { ...this.opts, ...opts };
    this.providers.clear();
    this.ensureEnvConnection();
  }

  private ts() {
    return this.now().toISOString();
  }
  private log(msg: string, data?: Record<string, unknown>) {
    this.opts.log?.(msg, data);
  }

  // ---------------------------------------------------------------- background work

  /** Run fn in order with other work under the same key (a repo, a connection). Tests run it inline. */
  private enqueue(key: string, fn: () => Promise<unknown>): Promise<unknown> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn).catch((e) => this.log('git background work failed', { key, error: String((e as Error)?.message ?? e) }));
    this.queues.set(key, next);
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
    return next;
  }

  /** Wait for all queued background work (tests and shutdown). */
  async idle() {
    for (let i = 0; i < 20 && this.queues.size; i++) await Promise.all([...this.queues.values()]);
  }

  startSweeps(everyMs = 10 * 60_000) {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep().catch(() => {}), everyMs);
    this.sweepTimer.unref?.();
  }
  stopSweeps() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  // ---------------------------------------------------------------- errors

  /** A provider error as a Dragonfly error with a hint. */
  private wrap(e: unknown, what: string): DfError {
    if (e instanceof DfError) return e;
    if (e instanceof GitError) {
      const hints: Record<GitError['code'], [number, string]> = {
        GIT_NOT_FOUND: [404, 'Check the name, ref or path; the repo may have been renamed or the app removed from it.'],
        GIT_CONFLICT: [409, 'Refresh and try again; the host refused it as it stands.'],
        GIT_STALE_HEAD: [409, 'The branch moved since you looked: re-read the change and try again with its current head.'],
        GIT_RATE_LIMITED: [429, e.retryAt ? `Try again after ${new Date(e.retryAt).toISOString()}.` : 'Try again in a minute.'],
        GIT_UNAVAILABLE: [503, 'The git host could not be reached; try again shortly.'],
        GIT_FORBIDDEN: [424, "The git host refused Dragonfly's app: an administrator can check the connection's permissions under Admin → Git."],
        GIT_INVALID: [400, 'Check the request.'],
      };
      const [status, hint] = hints[e.code];
      return new DfError(status, e.code, `${what}: ${e.message}`, hint);
    }
    return new DfError(500, 'GIT_ERROR', `${what} failed`, 'Try again; if it keeps failing, an administrator can check the server log.');
  }

  // ---------------------------------------------------------------- connections

  private secretsDir(): string | null {
    if (this.opts.secretsDir !== undefined) return this.opts.secretsDir;
    const dbPath = process.env.DRAGONFLY_DB;
    return dbPath && dbPath !== ':memory:' ? join(dirname(dbPath), 'secrets') : null;
  }

  private env() {
    return this.opts.env ?? process.env;
  }

  /** The connection made from DRAGONFLY_GITHUB_APP_* settings, if they are set (env wins over a stored one of the same name). */
  ensureEnvConnection() {
    const env = this.env();
    if (!env.DRAGONFLY_GITHUB_APP_ID) return;
    const name = env.DRAGONFLY_GITHUB_CONNECTION ?? 'github';
    const config = {
      app_id: env.DRAGONFLY_GITHUB_APP_ID,
      client_id: env.DRAGONFLY_GITHUB_APP_CLIENT_ID ?? '',
      slug: env.DRAGONFLY_GITHUB_APP_SLUG ?? undefined,
      installation_id: env.DRAGONFLY_GITHUB_APP_INSTALLATION_ID ?? undefined,
      api_base: env.DRAGONFLY_GITHUB_API_URL ?? undefined,
      web_base: env.DRAGONFLY_GITHUB_WEB_URL ?? undefined,
    };
    const row = this.db.prepare('SELECT id FROM git_connections WHERE name = ?').get(name) as Row | undefined;
    if (row) this.db.prepare("UPDATE git_connections SET config = ?, secret_ref = 'env', archived_at = NULL WHERE id = ?").run(JSON.stringify(config), row.id);
    else
      this.db
        .prepare("INSERT INTO git_connections (provider, name, config, secret_ref, created_at) VALUES ('github', ?, ?, 'env', ?)")
        .run(name, JSON.stringify(config), this.ts());
  }

  private secrets(c: Row): { private_key: string; webhook_secret: string } {
    const ref = String(c.secret_ref ?? '');
    if (ref === 'env') {
      const env = this.env();
      const read = (v: string | undefined, file: string | undefined) => v ?? (file && existsSync(file) ? readFileSync(file, 'utf8') : '');
      return {
        private_key: read(env.DRAGONFLY_GITHUB_APP_KEY, env.DRAGONFLY_GITHUB_APP_KEY_FILE),
        webhook_secret: read(env.DRAGONFLY_GITHUB_WEBHOOK_SECRET, env.DRAGONFLY_GITHUB_WEBHOOK_SECRET_FILE).trim(),
      };
    }
    if (ref.startsWith('file:')) {
      const s = json<Row>(existsSync(ref.slice(5)) ? readFileSync(ref.slice(5), 'utf8') : '', {});
      return { private_key: String(s.pem ?? s.private_key ?? ''), webhook_secret: String(s.webhook_secret ?? '') };
    }
    return { private_key: '', webhook_secret: '' };
  }

  provider(connectionId: number): GitProvider {
    const have = this.providers.get(connectionId);
    if (have) return have;
    const c = this.db.prepare('SELECT * FROM git_connections WHERE id = ?').get(connectionId) as Row | undefined;
    if (!c) throw notFound('Git connection', String(connectionId));
    if (c.provider !== 'github') throw new DfError(501, 'GIT_PROVIDER_UNKNOWN', `No provider for ${c.provider}`, 'This Dragonfly supports GitHub connections.');
    const cfg = json<Row>(c.config, {});
    const p = new GitHubProvider(
      { ...cfg, app_id: String(cfg.app_id ?? ''), client_id: String(cfg.client_id ?? ''), ...this.secrets(c) } as any,
      { fetch: this.opts.fetch, ...this.opts.providerOptions, log: this.opts.log },
    );
    this.providers.set(connectionId, p);
    return p;
  }

  private connectionDto(c: Row) {
    const cfg = json<Row>(c.config, {});
    return {
      id: c.id,
      name: c.name,
      provider: c.provider,
      app_id: cfg.app_id ?? null,
      slug: cfg.slug ?? null,
      account: json<Row>(c.health, {}).account ?? null,
      configured_by: c.secret_ref === 'env' ? 'environment' : c.secret_ref?.startsWith('file:') ? 'setup' : 'none',
      health: json<Row>(c.health, {}),
      repos: (this.db.prepare('SELECT count(*) AS n FROM repos WHERE connection_id = ? AND archived_at IS NULL').get(c.id) as Row).n,
      created_at: c.created_at,
      archived: !!c.archived_at,
    };
  }

  private needAdmin(actor: Actor) {
    if (!actor.isAdmin || !actor.scopes.includes('admin'))
      throw forbidden('Only administrators can manage git connections', 'Use an admin-scope token of an administrator.');
  }

  listConnections(actor: Actor) {
    this.needAdmin(actor);
    const rows = this.db.prepare('SELECT * FROM git_connections WHERE archived_at IS NULL ORDER BY id').all() as Row[];
    const deliveries = this.db
      .prepare("SELECT connection_id, state, count(*) AS n FROM provider_deliveries WHERE received_at >= ? GROUP BY connection_id, state")
      .all(new Date(this.now().getTime() - 24 * 3600_000).toISOString()) as Row[];
    return {
      connections: rows.map((c) => ({
        ...this.connectionDto(c),
        deliveries_24h: Object.fromEntries(deliveries.filter((d) => d.connection_id === c.id).map((d) => [d.state, d.n])),
      })),
      public_url: this.opts.publicUrl ?? null,
      can_setup: !!this.secretsDir() && !!this.opts.publicUrl,
    };
  }

  async verifyConnection(actor: Actor, id: number) {
    this.needAdmin(actor);
    const c = this.connRow(id);
    const health = await this.provider(c.id).verifyConnection();
    const p = this.provider(c.id) as GitHubProvider;
    const cfg = json<Row>(c.config, {});
    if (p.installationId && !cfg.installation_id && c.secret_ref !== 'env') cfg.installation_id = p.installationId;
    this.db.prepare('UPDATE git_connections SET health = ?, config = ? WHERE id = ?').run(JSON.stringify(health), JSON.stringify(cfg), c.id);
    return { connection: this.connectionDto(this.connRow(id)) };
  }

  private connRow(id: number | string): Row {
    const c = (typeof id === 'number'
      ? this.db.prepare('SELECT * FROM git_connections WHERE id = ? AND archived_at IS NULL').get(id)
      : this.db.prepare('SELECT * FROM git_connections WHERE (name = ? OR id = ?) AND archived_at IS NULL').get(id, Number(id) || -1)) as Row | undefined;
    if (!c) throw notFound('Git connection', String(id), 'An administrator connects a git host under Admin → Git.');
    return c;
  }

  /** Start the GitHub manifest flow: what the browser posts to GitHub to create the app. */
  manifestStart(actor: Actor, input: In<typeof G.ManifestStart>) {
    this.needAdmin(actor);
    const base = this.opts.publicUrl;
    if (!base) throw new DfError(503, 'GIT_SETUP_OFF', 'This Dragonfly does not know its public URL', 'Set DRAGONFLY_PUBLIC_URL (e.g. https://dragonfly.example.com) and restart.');
    if (!this.secretsDir()) throw new DfError(503, 'GIT_SETUP_OFF', 'This Dragonfly has nowhere to keep the app secrets', 'Run it with a data directory (DRAGONFLY_DB on a volume), or configure the app through DRAGONFLY_GITHUB_APP_* settings.');
    const connection = input.connection ?? 'github';
    if (this.db.prepare('SELECT 1 FROM git_connections WHERE name = ? AND archived_at IS NULL').get(connection))
      throw conflict('GIT_CONNECTION_EXISTS', `A connection named ${connection} exists`, 'Pick another name, or use the existing connection.');
    const state = randomBytes(18).toString('base64url');
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
      `git_manifest:${state}`,
      JSON.stringify({ connection, by: actor.id, expires: new Date(this.now().getTime() + 3600_000).toISOString() }),
    );
    const web = (this.env().DRAGONFLY_GITHUB_WEB_URL ?? 'https://github.com').replace(/\/$/, '');
    return {
      action: `${web}/settings/apps/new?state=${state}`,
      manifest: appManifest({ name: input.name ?? `Dragonfly ${new URL(base).host}`.slice(0, 34), baseUrl: base, connection }),
      state,
    };
  }

  /** GitHub sends the browser back with a code: swap it for the app's credentials and keep them in the secrets dir. */
  async manifestCallback(code: string, state: string): Promise<{ connection: string }> {
    const key = `git_manifest:${state}`;
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    const s = json<Row>(row?.value, {});
    if (!row || !s.expires || s.expires < this.ts()) throw new DfError(400, 'GIT_SETUP_EXPIRED', 'This setup link has expired or was already used', 'Start again from Admin → Git.');
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) throw invalid('code', 'Not a GitHub setup code');
    const api = (this.env().DRAGONFLY_GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
    const f = this.opts.fetch ?? (globalThis.fetch as unknown as HttpFetch);
    const res = await f(`${api}/app-manifests/${code}/conversions`, {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Dragonfly', 'x-github-api-version': '2026-03-10' },
    });
    if (res.status !== 201 && res.status !== 200) throw new DfError(424, 'GIT_SETUP_FAILED', `GitHub refused the setup code (${res.status})`, 'Start again from Admin → Git.');
    const app = JSON.parse(await res.text()) as Row;
    const dir = this.secretsDir()!;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `github-${s.connection}.json`);
    writeFileSync(file, JSON.stringify({ app_id: app.id, client_id: app.client_id, client_secret: app.client_secret, webhook_secret: app.webhook_secret, pem: app.pem }, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
    this.db
      .prepare("INSERT INTO git_connections (provider, name, config, secret_ref, created_by, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .run(s.connection, JSON.stringify({ app_id: String(app.id), client_id: String(app.client_id ?? ''), slug: app.slug ?? null, html_url: app.html_url ?? null }), `file:${file}`, s.by ?? null, this.ts());
    return { connection: s.connection };
  }

  /** The app's page on GitHub, where it's installed on repositories. */
  installUrl(c: Row) {
    const cfg = json<Row>(c.config, {});
    const web = (cfg.web_base ?? 'https://github.com').replace(/\/$/, '');
    return cfg.slug ? `${web}/apps/${cfg.slug}/installations/new` : null;
  }

  async availableRepos(actor: Actor, connection: string | undefined, cursor?: string) {
    const c = this.connectionFor(actor, connection);
    try {
      const page = await this.provider(c.id).listAvailableRepos({ cursor });
      const linked = new Map((this.db.prepare('SELECT r.external_id, p.key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.connection_id = ? AND r.archived_at IS NULL').all(c.id) as Row[]).map((r) => [String(r.external_id), r.key]));
      return {
        connection: c.name,
        install_url: this.installUrl(c),
        repos: page.items.map((r) => ({ ...r, linked_to: linked.get(r.external_id) ?? null })),
        next_cursor: page.next,
      };
    } catch (e) {
      throw this.wrap(e, 'Listing repositories');
    }
  }

  private connectionFor(actor: Actor, name: string | undefined): Row {
    const managerSomewhere = actor.isAdmin || [...this.svc.roles(actor).values()].some((l) => l >= ROLES.manager);
    if (!managerSomewhere) throw forbidden('Only project managers and administrators can link repositories', 'Ask a project manager.');
    if (name) return this.connRow(name);
    const all = this.db.prepare('SELECT * FROM git_connections WHERE archived_at IS NULL ORDER BY id').all() as Row[];
    if (!all.length) throw new DfError(409, 'GIT_NOT_CONNECTED', 'No git host is connected', 'An administrator connects GitHub under Admin → Git.');
    if (all.length > 1) throw invalid('connection', `More than one git connection: name one (${all.map((c) => c.name).join(', ')})`);
    return all[0]!;
  }

  // ---------------------------------------------------------------- repos

  settingsOf(r: Row): RepoSettingsT {
    return { ...DEFAULT_REPO_SETTINGS, ...json<Partial<RepoSettingsT>>(r.settings, {}) };
  }

  ref(r: Row): RepoRef {
    return { external_id: String(r.external_id), full_name: String(r.full_name), default_branch: String(r.default_branch) };
  }

  private repoDto(r: Row) {
    const p = this.provider(r.connection_id);
    const c = this.db.prepare('SELECT name, provider FROM git_connections WHERE id = ?').get(r.connection_id) as Row;
    return {
      id: r.id,
      project: r.project_key,
      name: r.name,
      full_name: r.full_name,
      provider: c?.provider ?? 'github',
      connection: c?.name ?? null,
      default_branch: r.default_branch,
      visibility: r.visibility,
      sha_format: r.sha_format,
      clone_url: p.cloneUrl(this.ref(r)),
      html_url: c?.provider === 'github' ? `https://github.com/${r.full_name}` : null,
      settings: this.settingsOf(r),
      capabilities: json<Capabilities | Row>(r.capabilities, {}),
      health: json<Row>(r.health, {}),
      archived: !!r.archived_at,
      created_at: r.created_at,
      last_synced_at: r.last_synced_at ?? null,
    };
  }

  private project(actor: Actor, key: string, min: keyof typeof ROLES = 'viewer'): Row {
    const p = this.db.prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE').get(key) as Row | undefined;
    const level = p ? this.svc.roleLevel(actor, p.id) : 0;
    if (!p || level < ROLES.viewer) throw notFound('Project', key, 'List your projects with GET /api/v1/projects.');
    if (level < ROLES[min]) throw forbidden(`You need the ${min} role on ${p.key} for this`, 'Ask a project manager.');
    return p;
  }

  private repoRow(actor: Actor, id: number, min: keyof typeof ROLES = 'viewer'): Row {
    const r = this.db.prepare('SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.id = ?').get(id) as Row | undefined;
    const level = r ? this.svc.roleLevel(actor, r.project_id) : 0;
    if (!r || level < ROLES.viewer) throw notFound('Repo', String(id), 'List a project\'s repos with GET /api/v1/projects/<KEY>/repos.');
    if (level < ROLES[min]) throw forbidden(`You need the ${min} role on ${r.project_key} for this`, 'Ask a project manager.');
    return r;
  }

  listRepos(actor: Actor, key: string, includeArchived = false) {
    const p = this.project(actor, key);
    const rows = this.db
      .prepare(`SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.project_id = ? ${includeArchived ? '' : 'AND r.archived_at IS NULL'} ORDER BY r.id`)
      .all(p.id) as Row[];
    const connected = !!this.db.prepare('SELECT 1 FROM git_connections WHERE archived_at IS NULL').get();
    return { project: p.key, connected, repos: rows.map((r) => this.repoDto(r)) };
  }

  getRepo(actor: Actor, id: number) {
    return { repo: this.repoDto(this.repoRow(actor, id)) };
  }

  async linkRepo(actor: Actor, key: string, input: In<typeof G.LinkRepo>) {
    this.svc.need(actor, 'write');
    const p = this.project(actor, key, 'manager');
    const c = this.connectionFor(actor, input.connection);
    const prov = this.provider(c.id);
    let remote;
    try {
      remote = /^\d+$/.test(input.repo) ? await prov.getRepo({ external_id: input.repo, full_name: '' }) : await prov.getRepo({ external_id: '', full_name: input.repo });
    } catch (e) {
      throw this.wrap(e, `Reading ${input.repo}`);
    }
    const caps = await prov.repoCapabilities(remote, remote.visibility).catch(() => prov.capabilities);
    const name = input.name ?? remote.full_name.split('/')[1]!;
    return tx(this.db, () => {
      const dupe = this.db.prepare('SELECT r.id, p.key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.connection_id = ? AND r.external_id = ?').get(c.id, remote.external_id) as Row | undefined;
      if (dupe) throw conflict('REPO_LINKED', `${remote.full_name} is already linked to ${dupe.key}`, 'A repo belongs to one project; unlink it there first (archive it).');
      if (this.db.prepare('SELECT 1 FROM repos WHERE project_id = ? AND name = ?').get(p.id, name))
        throw conflict('REPO_NAME_TAKEN', `${p.key} already has a repo named ${name}`, 'Pass a different name.');
      const settings = { ...(input.settings ?? {}) };
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO repos (project_id, connection_id, external_id, full_name, name, default_branch, visibility, sha_format, settings, capabilities, created_by, created_at, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(p.id, c.id, remote.external_id, remote.full_name, name, remote.default_branch, remote.visibility, remote.sha_format, JSON.stringify(settings), JSON.stringify(caps), actor.id, this.ts(), this.ts()).lastInsertRowid,
      );
      this.svc.projectEvent(actor, p.id, 'repo_linked', 'repo', null, remote.full_name, { repo_id: id, name });
      return { repo: this.repoDto(this.repoRow(actor, id)), ...(remote.empty ? { warnings: [{ code: 'REPO_EMPTY', message: `${remote.full_name} has no commits yet`, hint: 'Push a first commit to its default branch; branches for tickets start from it.' }] } : {}) };
    });
  }

  updateRepo(actor: Actor, id: number, input: In<typeof G.UpdateRepo>) {
    this.svc.need(actor, 'write');
    return tx(this.db, () => {
      const r = this.repoRow(actor, id, 'manager');
      if (input.settings) {
        const before = this.settingsOf(r);
        const next = { ...json<Row>(r.settings, {}), ...input.settings };
        this.db.prepare('UPDATE repos SET settings = ? WHERE id = ?').run(JSON.stringify(next), r.id);
        const changed = Object.keys(input.settings).filter((k) => JSON.stringify((before as Row)[k]) !== JSON.stringify((input.settings as Row)[k]));
        if (changed.length) this.svc.projectEvent(actor, r.project_id, 'repo_updated', 'settings', Object.fromEntries(changed.map((k) => [k, (before as Row)[k]])), Object.fromEntries(changed.map((k) => [k, (input.settings as Row)[k]])), { repo_id: r.id });
      }
      if (input.archived !== undefined) {
        this.db.prepare('UPDATE repos SET archived_at = ? WHERE id = ?').run(input.archived ? this.ts() : null, r.id);
        this.svc.projectEvent(actor, r.project_id, input.archived ? 'repo_archived' : 'repo_restored', 'repo', null, r.full_name, { repo_id: r.id });
      }
      return { repo: this.repoDto(this.repoRow(actor, id)) };
    });
  }

  async branchRules(actor: Actor, id: number, preview: boolean) {
    const r = this.repoRow(actor, id, 'manager');
    const s = this.settingsOf(r);
    const caps = json<Row>(r.capabilities, {});
    const rules = {
      branch: r.default_branch,
      block_deletion: true,
      block_force_push: true,
      require_change: true,
      required_checks: [CHECK_NAME, ...s.required_checks],
    };
    const prov = this.provider(r.connection_id);
    const current = await prov.getBranchRules(this.ref(r)).catch(() => null);
    if (preview) return { repo: r.id, supported: caps.branch_rules !== 'none', current, proposed: rules };
    this.svc.need(actor, 'write');
    if (caps.branch_rules === 'none')
      throw new DfError(409, 'GIT_RULES_UNSUPPORTED', `${r.full_name} can't have branch rules on its host's current plan`, 'On GitHub, private repos of a personal account need GitHub Pro (or make the repo public). Dragonfly still flags direct pushes and early merges.');
    try {
      await prov.applyBranchRules(this.ref(r), rules);
    } catch (e) {
      throw this.wrap(e, 'Applying branch rules');
    }
    this.svc.projectEvent(actor, r.project_id, 'branch_rules_applied', 'branch_rules', current, rules, { repo_id: r.id });
    return { repo: r.id, supported: true, current: rules, proposed: rules };
  }

  // ---------------------------------------------------------------- credentials

  async credential(actor: Actor, input: In<typeof G.CredentialRequest>, tokenId: number | null) {
    let r: Row | undefined;
    if (input.repo) r = this.repoRow(actor, input.repo);
    else if (input.host && input.path) {
      for (const c of this.db.prepare('SELECT id FROM git_connections WHERE archived_at IS NULL').all() as Row[]) {
        const full = this.provider(c.id).repoForUrl(input.host, input.path);
        if (!full) continue;
        r = this.db.prepare('SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.connection_id = ? AND lower(r.full_name) = lower(?) AND r.archived_at IS NULL').get(c.id, full) as Row | undefined;
        if (r) break;
      }
      if (!r) throw notFound('Repo', `${input.host}/${input.path}`, 'Only repos linked to a Dragonfly project get credentials: a manager links them under Project → Repos.');
      r = this.repoRow(actor, r.id);
    } else if (input.project) {
      const list = this.listRepos(actor, input.project).repos;
      if (list.length !== 1) throw invalid('repo', `${input.project} has ${list.length} repos: pass repo`);
      r = this.repoRow(actor, list[0]!.id);
    } else throw invalid('repo', 'Pass repo, project, or host and path');
    const level = this.svc.roleLevel(actor, r.project_id);
    if (input.access === 'write') {
      this.svc.need(actor, 'write');
      if (level < ROLES.developer) throw forbidden(`Pushing to ${r.full_name} needs the developer role on ${r.project_key}`, 'Ask a project manager, or ask for read access (access: read).');
    }
    const s = this.settingsOf(r);
    let cred;
    try {
      cred = await this.provider(r.connection_id).issueCredential(this.ref(r), input.access, { workflows: s.agent_workflows });
    } catch (e) {
      throw this.wrap(e, 'Getting a git credential');
    }
    this.db
      .prepare('INSERT INTO git_credentials (repo_id, user_id, token_id, access, workflows, fingerprint, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, actor.id, tokenId, input.access, input.access === 'write' && s.agent_workflows ? 1 : 0, sha256(cred.password), cred.expires_at, this.ts());
    return { repo: { id: r.id, full_name: r.full_name, clone_url: this.provider(r.connection_id).cloneUrl(this.ref(r)) }, username: cred.username, password: cred.password, expires_at: cred.expires_at, access: input.access };
  }

  /**
   * Revoke a user's live git credentials (their token was revoked or they were disabled). The secrets aren't kept, so
   * the host's revocation can't be called; credentials lapse within the hour, and they're marked revoked here.
   */
  revokeFor(userId: number, tokenId?: number) {
    const now = this.ts();
    const q = tokenId
      ? this.db.prepare('UPDATE git_credentials SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL AND expires_at > ?').run(now, tokenId, now)
      : this.db.prepare('UPDATE git_credentials SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?').run(now, userId, now);
    return Number(q.changes);
  }

  // ---------------------------------------------------------------- branches

  private projectRepos(projectId: number): Row[] {
    return this.db.prepare('SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.project_id = ? AND r.archived_at IS NULL ORDER BY r.id').all(projectId) as Row[];
  }

  /**
   * After a claim: make sure the issue has its branch (branch_on_claim), and say where it is. Never fails the claim:
   * trouble comes back as a warning.
   */
  async afterClaim<T extends Row>(actor: Actor, out: T, repoName?: string): Promise<T> {
    const issue = (out as Row).issue ?? out;
    if (!issue?.key || (out as Row).job === 'review') return out;
    const row = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ?').get(issue.key.split('-')[0], Number(issue.key.split('-')[1])) as Row | undefined;
    if (!row) return out;
    const repos = this.projectRepos(row.project_id);
    if (!repos.length) return out;
    const r = (repoName && repos.find((x) => x.name.toLowerCase() === repoName.toLowerCase())) || repos[0]!;
    const warnings: Row[] = [...((out as Row).warnings ?? [])];
    let branch: Row | null = this.db.prepare('SELECT * FROM issue_branches WHERE issue_id = ? AND repo_id = ? AND archived_at IS NULL ORDER BY id DESC').get(row.id, r.id) as Row | null;
    if (!branch && this.settingsOf(r).branch_on_claim) {
      try {
        branch = await this.ensureBranch(actor, row, r);
      } catch (e) {
        const err = this.wrap(e, `Creating the branch for ${issue.key}`);
        warnings.push({ code: err.code, message: err.message, hint: err.hint ?? '' });
      }
    }
    const repo = {
      id: r.id,
      name: r.name,
      full_name: r.full_name,
      clone_url: this.provider(r.connection_id).cloneUrl(this.ref(r)),
      default_branch: r.default_branch,
      branch: branch?.name ?? null,
      base_sha: branch?.base_sha ?? null,
      next: branch ? `dfly work ${issue.key}` : null,
    };
    const res = { ...out, repo } as T & { repo: typeof repo; warnings?: Row[] };
    if (warnings.length) res.warnings = warnings;
    return res;
  }

  private async ensureBranch(actor: Actor, issue: Row, r: Row): Promise<Row> {
    const prov = this.provider(r.connection_id);
    const name = branchName(this.settingsOf(r).branch_pattern, issue.project_key, issue.number, issue.summary);
    const ref = this.ref(r);
    let sha: string;
    const existing = await prov.getBranch(ref, name);
    if (existing) sha = existing.sha;
    else {
      const base = await prov.getBranch(ref, r.default_branch);
      if (!base) throw new DfError(409, 'REPO_EMPTY', `${r.full_name} has no ${r.default_branch} branch to start from`, 'Push a first commit to the default branch.');
      try {
        await prov.createBranch(ref, name, base.sha);
        sha = base.sha;
      } catch (e) {
        if (!(e instanceof GitError && e.code === 'GIT_CONFLICT')) throw e;
        sha = (await prov.getBranch(ref, name))?.sha ?? base.sha; // made by someone else meanwhile: use it
      }
    }
    return tx(this.db, () => {
      const have = this.db.prepare('SELECT * FROM issue_branches WHERE repo_id = ? AND name = ? AND archived_at IS NULL').get(r.id, name) as Row | undefined;
      if (have) return have;
      const id = this.db
        .prepare('INSERT INTO issue_branches (issue_id, repo_id, name, base_sha, head_sha, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(issue.id, r.id, name, sha, sha, actor.id, this.ts()).lastInsertRowid;
      this.db.prepare('UPDATE issues SET branch = ? WHERE id = ?').run(name, issue.id);
      this.svc.gitEvent(actor, issue.project_id, issue.id, 'branch_created', { repo: r.full_name, branch: name, sha });
      return this.db.prepare('SELECT * FROM issue_branches WHERE id = ?').get(id) as Row;
    });
  }

  async listBranches(actor: Actor, id: number, cursor?: string) {
    const r = this.repoRow(actor, id);
    let page;
    try {
      page = await this.provider(r.connection_id).listBranches(this.ref(r), { cursor });
    } catch (e) {
      throw this.wrap(e, 'Listing branches');
    }
    const ib = this.db
      .prepare(
        `SELECT b.name, b.issue_id, b.created_at, i.number, i.status, i.summary, i.claim_expires_at, u.username AS claim_holder, p.key AS project_key
         FROM issue_branches b JOIN issues i ON i.id = b.issue_id JOIN projects p ON p.id = i.project_id LEFT JOIN users u ON u.id = i.claim_user_id
         WHERE b.repo_id = ? AND b.archived_at IS NULL`,
      )
      .all(r.id) as Row[];
    const byName = new Map(ib.map((b) => [b.name, b]));
    const changes = new Map((this.db.prepare(`SELECT id, branch, state, external_id FROM changes WHERE repo_id = ? AND state IN ('draft','open','queued')`).all(r.id) as Row[]).map((c) => [c.branch, c]));
    const keys = new Set((this.db.prepare('SELECT key FROM projects').all() as Row[]).map((p) => p.key));
    const now = this.ts();
    const branches = page.items.map((b) => {
      let link = byName.get(b.name);
      if (!link) {
        const k = issueKeysIn(b.name, keys)[0];
        if (k) {
          const i = this.db.prepare('SELECT i.id AS issue_id, i.number, i.status, i.summary, i.claim_expires_at, u.username AS claim_holder, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id LEFT JOIN users u ON u.id = i.claim_user_id WHERE p.key = ? AND i.number = ?').get(k[0], k[1]) as Row | undefined;
          if (i && this.svc.roleLevel(actor, (this.db.prepare('SELECT project_id FROM issues WHERE id = ?').get(i.issue_id) as Row).project_id) >= ROLES.viewer) link = i;
        }
      }
      const ch = changes.get(b.name);
      const flags: string[] = [];
      if (link && ['resolved', 'closed'].includes(link.status) && !ch) flags.push('issue_done');
      if (link && !(link.claim_expires_at > now) && !['resolved', 'closed'].includes(link.status) && b.name !== r.default_branch) flags.push('unclaimed');
      return {
        name: b.name,
        sha: b.sha,
        protected: b.protected,
        default: b.name === r.default_branch,
        issue: link ? { key: `${link.project_key}-${link.number}`, status: link.status, summary: link.summary, claim_holder: link.claim_expires_at > now ? link.claim_holder : null } : null,
        change: ch ? { id: ch.id, number: ch.external_id, state: ch.state } : null,
        flags,
      };
    });
    branches.sort((a, b) => Number(b.default) - Number(a.default) || Number(!!b.issue) - Number(!!a.issue) || a.name.localeCompare(b.name));
    return { repo: r.id, branches, next_cursor: page.next };
  }

  async compareBranch(actor: Actor, id: number, base: string, head: string) {
    const r = this.repoRow(actor, id);
    try {
      const c = await this.provider(r.connection_id).compare(this.ref(r), base, head);
      return { repo: r.id, comparison: { ...c, commits: c.commits.slice(-250), files: c.files.slice(0, 300) } };
    } catch (e) {
      throw this.wrap(e, 'Comparing');
    }
  }

  async archiveIssueBranch(actor: Actor, id: number, name: string) {
    this.svc.need(actor, 'write');
    const r = this.repoRow(actor, id, 'developer');
    if (name === r.default_branch) throw conflict('DEFAULT_BRANCH', `${name} is the default branch`, "The default branch can't be archived.");
    const prov = this.provider(r.connection_id);
    const b = await prov.getBranch(this.ref(r), name).catch((e) => {
      throw this.wrap(e, 'Reading the branch');
    });
    if (!b) throw notFound('Branch', name);
    const open = this.db.prepare(`SELECT id FROM changes WHERE repo_id = ? AND branch = ? AND state IN ('draft','open','queued')`).get(r.id, name);
    if (open) throw conflict('CHANGE_OPEN', `${name} has an open change`, 'Close or merge the change first.');
    try {
      await prov.archiveBranch(this.ref(r), name, b.sha, this.ts());
    } catch (e) {
      throw this.wrap(e, 'Archiving the branch');
    }
    this.markBranchArchived(actor, r, name, b.sha);
    return { repo: r.id, branch: name, archived: true, sha: b.sha };
  }

  private markBranchArchived(actor: Actor, r: Row, name: string, sha: string | null) {
    tx(this.db, () => {
      const rows = this.db.prepare('SELECT * FROM issue_branches WHERE repo_id = ? AND name = ? AND archived_at IS NULL').all(r.id, name) as Row[];
      for (const b of rows) {
        this.db.prepare('UPDATE issue_branches SET archived_at = ?, head_sha = COALESCE(?, head_sha) WHERE id = ?').run(this.ts(), sha, b.id);
        this.svc.gitEvent(actor, r.project_id, b.issue_id, 'branch_archived', { repo: r.full_name, branch: name, sha });
      }
    });
  }

  // ---------------------------------------------------------------- reading code

  async listCommits(actor: Actor, id: number, q: In<typeof G.ListQuery>) {
    const r = this.repoRow(actor, id);
    try {
      const page = await this.provider(r.connection_id).listCommits(this.ref(r), { ref: q.ref ?? r.default_branch, path: q.path, cursor: q.cursor, limit: q.limit ?? 50 });
      const keys = this.keyMap();
      return { repo: r.id, ref: q.ref ?? r.default_branch, commits: page.items.map((c) => ({ ...c, issues: this.visibleIssues(actor, c.message, keys) })), next_cursor: page.next };
    } catch (e) {
      throw this.wrap(e, 'Listing commits');
    }
  }

  async getCommit(actor: Actor, id: number, sha: string, cursor?: string) {
    const r = this.repoRow(actor, id);
    try {
      const c = await this.provider(r.connection_id).getCommit(this.ref(r), sha, { cursor });
      const checks = await this.provider(r.connection_id).listChecks(this.ref(r), c.sha).catch(() => [] as CheckResult[]);
      return { repo: r.id, commit: { ...c, issues: this.visibleIssues(actor, c.message, this.keyMap()), trailers: trailers(c.message) }, checks };
    } catch (e) {
      throw this.wrap(e, 'Reading the commit');
    }
  }

  async tree(actor: Actor, id: number, q: In<typeof G.FileQuery>) {
    const r = this.repoRow(actor, id);
    const ref = q.ref ?? r.default_branch;
    const path = q.path.replace(/^\/+|\/+$/g, '');
    if (path.split('/').some((s) => s === '..')) throw invalid('path', 'Paths cannot contain ..');
    try {
      const prov = this.provider(r.connection_id);
      const entries = await prov.getTree(this.ref(r), ref, path);
      entries.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
      const readme = entries.find((e) => e.type === 'file' && /^readme(\.(md|markdown|txt))?$/i.test(e.name));
      const rm = readme ? await prov.getBlob(this.ref(r), ref, readme.path, { maxBytes: 200_000 }).catch(() => null) : null;
      return { repo: r.id, ref, path, entries, readme: rm && rm.text !== null ? { path: rm.path, text: rm.text } : null };
    } catch (e) {
      throw this.wrap(e, `Reading ${path || '/'}`);
    }
  }

  async blob(actor: Actor, id: number, q: In<typeof G.FileQuery>) {
    const r = this.repoRow(actor, id);
    const ref = q.ref ?? r.default_branch;
    const path = q.path.replace(/^\/+/, '');
    if (!path || path.split('/').some((s) => s === '..')) throw invalid('path', 'Give a file path without ..');
    try {
      return { repo: r.id, ref, file: await this.provider(r.connection_id).getBlob(this.ref(r), ref, path, { maxBytes: FILE_MAX }) };
    } catch (e) {
      throw this.wrap(e, `Reading ${path}`);
    }
  }

  async raw(actor: Actor, id: number, q: In<typeof G.FileQuery>): Promise<{ bytes: Buffer; name: string }> {
    const r = this.repoRow(actor, id);
    const path = q.path.replace(/^\/+/, '');
    if (!path || path.split('/').some((s) => s === '..')) throw invalid('path', 'Give a file path without ..');
    try {
      return { bytes: await this.provider(r.connection_id).getRaw(this.ref(r), q.ref ?? r.default_branch, path, RAW_MAX), name: path.split('/').pop()! };
    } catch (e) {
      throw this.wrap(e, `Reading ${path}`);
    }
  }

  private keyMap(): Set<string> {
    return new Set((this.db.prepare('SELECT key FROM projects').all() as Row[]).map((p) => p.key));
  }

  private visibleIssues(actor: Actor, text: string, keys: Set<string>) {
    const out: { key: string; status: string; summary: string }[] = [];
    for (const [k, n] of issueKeysIn(text, keys)) {
      const i = this.db.prepare('SELECT i.status, i.summary, i.project_id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ?').get(k, n) as Row | undefined;
      if (i && this.svc.roleLevel(actor, i.project_id) >= ROLES.viewer) out.push({ key: `${k}-${n}`, status: i.status, summary: i.summary });
    }
    return out;
  }

  // ---------------------------------------------------------------- changes: sync

  private userByLogin(connectionId: number, login: string | null, userId?: string | null): number | null {
    if (!login && !userId) return null;
    const issuer = `github:${connectionId}`;
    const byId = userId ? (this.db.prepare('SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?').get(issuer, userId) as Row | undefined) : undefined;
    if (byId) return byId.user_id;
    const byLogin = login ? (this.db.prepare('SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?').get(issuer, `login:${login.toLowerCase()}`) as Row | undefined) : undefined;
    return byLogin?.user_id ?? null;
  }

  /** Who a person is on a git host, so their reviews and comments there count as theirs here (administrators set it). */
  linkIdentity(actor: Actor, input: { username: string; connection?: string; login: string | null }) {
    this.needAdmin(actor);
    const c = input.connection ? this.connRow(input.connection) : this.connectionFor(actor, undefined);
    const u = this.svc.userByName(input.username);
    const issuer = `github:${c.id}`;
    tx(this.db, () => {
      this.db.prepare("DELETE FROM user_identities WHERE issuer = ? AND user_id = ? AND subject LIKE 'login:%'").run(issuer, u.id);
      if (input.login) {
        const subject = `login:${input.login.toLowerCase()}`;
        const taken = this.db.prepare('SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?').get(issuer, subject) as Row | undefined;
        if (taken && taken.user_id !== u.id) throw conflict('IDENTITY_TAKEN', `${input.login} is already linked to another user`, 'Unlink it there first (login: null).');
        this.db.prepare('INSERT INTO user_identities (issuer, subject, user_id, email, created_at, last_seen_at) VALUES (?, ?, ?, NULL, ?, ?)').run(issuer, subject, u.id, this.ts(), this.ts());
      }
    });
    return this.identities(actor);
  }

  identities(actor: Actor) {
    this.needAdmin(actor);
    const rows = this.db
      .prepare("SELECT i.issuer, i.subject, u.username, c.name AS connection FROM user_identities i JOIN users u ON u.id = i.user_id JOIN git_connections c ON 'github:' || c.id = i.issuer WHERE i.subject LIKE 'login:%' ORDER BY u.username")
      .all() as Row[];
    return { identities: rows.map((r) => ({ username: r.username, connection: r.connection, login: String(r.subject).slice(6) })) };
  }

  /** Which issue a change belongs to: its branch was made for one, its branch is named after one, or its title/body names exactly one. */
  private issueFor(r: Row, c: { branch: string; title: string; body: string }): number | null {
    const b = this.db.prepare('SELECT issue_id FROM issue_branches WHERE repo_id = ? AND name = ? ORDER BY archived_at IS NOT NULL, id DESC').get(r.id, c.branch) as Row | undefined;
    if (b) return b.issue_id;
    const find = (k: string, n: number) => (this.db.prepare('SELECT i.id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ? AND i.project_id = ?').get(k, n, r.project_id) as Row | undefined)?.id ?? null;
    const keys = new Set([r.project_key]);
    const fromBranch = issueKeysIn(c.branch, keys)[0];
    if (fromBranch) return find(...fromBranch);
    const named = issueKeysIn(`${c.title}\n${c.body}`, keys);
    return named.length === 1 ? find(...named[0]!) : null;
  }

  /** Insert or update a change from the host. Returns the row and whether its head moved. */
  private upsertChange(actor: Actor, r: Row, rc: RemoteChange): { row: Row; newHead: boolean; created: boolean; merged: boolean; closed: boolean } {
    return tx(this.db, () => {
      const now = this.ts();
      const have = this.db.prepare('SELECT * FROM changes WHERE repo_id = ? AND external_id = ?').get(r.id, rc.external_id) as Row | undefined;
      const authorId = this.userByLogin(r.connection_id, rc.author_login);
      // A change queued in Dragonfly stays queued while the host still has it open.
      const state = have?.state === 'queued' && rc.state === 'open' ? 'queued' : rc.state;
      if (!have) {
        const issueId = this.issueFor(r, rc);
        const id = Number(
          this.db
            .prepare(
              `INSERT INTO changes (repo_id, issue_id, external_id, url, branch, target_branch, title, body, author_id, author_external, state, head_sha, base_sha, mergeable,
                 additions, deletions, files_changed, merged_sha, merged_at, closed_at, synced_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(r.id, issueId, rc.external_id, rc.url, rc.branch, rc.target, rc.title, rc.body, authorId, rc.author_login, state, rc.head_sha, rc.base_sha, rc.mergeable,
              rc.additions, rc.deletions, rc.files_changed, rc.merged_sha, rc.merged_at, rc.closed_at, now, rc.created_at || now, now).lastInsertRowid,
        );
        this.db.prepare('INSERT INTO change_heads (change_id, number, head_sha, base_sha, seen_at) VALUES (?, 1, ?, ?, ?)').run(id, rc.head_sha, rc.base_sha, now);
        const row = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(id) as Row;
        if (issueId) this.svc.gitEvent(actor, r.project_id, issueId, 'change_opened', { change_id: id, number: rc.external_id, title: rc.title, branch: rc.branch, url: rc.url });
        if (issueId) this.svc.chat.postIssueStatus(actor, issueId, `Change #${rc.external_id} opened: ${rc.title} (${rc.branch} → ${rc.target}).`);
        return { row, newHead: true, created: true, merged: state === 'merged', closed: state === 'closed' };
      }
      const newHead = have.head_sha !== rc.head_sha && !!rc.head_sha;
      const merged = state === 'merged' && have.state !== 'merged';
      const closed = state === 'closed' && have.state !== 'closed';
      const issueId = have.issue_id ?? this.issueFor(r, rc);
      this.db
        .prepare(
          `UPDATE changes SET issue_id = ?, url = ?, branch = ?, target_branch = ?, title = ?, body = ?, author_id = COALESCE(author_id, ?), author_external = ?, state = ?,
             head_sha = ?, base_sha = ?, mergeable = ?, additions = ?, deletions = ?, files_changed = ?, merged_sha = COALESCE(?, merged_sha), merged_at = COALESCE(?, merged_at),
             closed_at = ?, synced_at = ?, updated_at = ?, revision = revision + ? WHERE id = ?`,
        )
        .run(issueId, rc.url, rc.branch, rc.target, rc.title, rc.body, authorId, rc.author_login, state, rc.head_sha || have.head_sha, rc.base_sha || have.base_sha, rc.mergeable,
          rc.additions, rc.deletions, rc.files_changed, rc.merged_sha, rc.merged_at, rc.closed_at, now, now,
          newHead || have.state !== state || have.title !== rc.title ? 1 : 0, have.id);
      if (newHead) {
        const n = (this.db.prepare('SELECT coalesce(max(number), 0) + 1 AS n FROM change_heads WHERE change_id = ?').get(have.id) as Row).n;
        this.db.prepare('INSERT INTO change_heads (change_id, number, head_sha, base_sha, seen_at) VALUES (?, ?, ?, ?, ?)').run(have.id, n, rc.head_sha, rc.base_sha, now);
        if (issueId) this.svc.gitEvent(actor, r.project_id, issueId, 'change_updated', { change_id: have.id, number: rc.external_id, head_sha: rc.head_sha, head: n });
        this.staleApproval(actor, have.id, issueId, rc.head_sha);
        // A queued merge was for the old head.
        this.db.prepare(`UPDATE merge_jobs SET state = 'cancelled', detail = 'The change got a new head after it was queued', finished_at = ? WHERE change_id = ? AND state = 'waiting'`).run(now, have.id);
        if (have.state === 'queued') this.db.prepare(`UPDATE changes SET state = 'open' WHERE id = ? AND state = 'queued'`).run(have.id);
      }
      if (closed) {
        this.db.prepare(`UPDATE merge_jobs SET state = 'cancelled', detail = 'The change was closed', finished_at = ? WHERE change_id = ? AND state IN ('waiting')`).run(now, have.id);
        if (issueId) this.svc.gitEvent(actor, r.project_id, issueId, 'change_closed', { change_id: have.id, number: rc.external_id });
      }
      return { row: this.db.prepare('SELECT * FROM changes WHERE id = ?').get(have.id) as Row, newHead, created: false, merged, closed };
    });
  }

  /**
   * A new head after an approval: the approval no longer counts. If the issue is still waiting in review (approved,
   * not merged), a new review request is opened on the old requester's behalf, so a reviewer looks again.
   */
  private staleApproval(actor: Actor, changeId: number, issueId: number | null, head: string) {
    if (!issueId) return;
    const last = this.db.prepare('SELECT * FROM reviews WHERE issue_id = ? ORDER BY id DESC LIMIT 1').get(issueId) as Row | undefined;
    if (!last || last.outcome !== 'approved' || last.change_id !== changeId || last.head_sha === head) return;
    const issue = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(issueId) as Row;
    if (issue.status !== 'review') return;
    this.db
      .prepare('INSERT INTO reviews (issue_id, requested_by, author_handler_id, request_note, requested_at, change_id, head_sha) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(issueId, last.requested_by, last.author_handler_id, `New commits after approval (head ${head.slice(0, 12)}): review again.`, this.ts(), changeId, head);
    this.svc.gitEvent(actor, issue.project_id, issueId, 'review_requested', { reason: 'new_head', head_sha: head, change_id: changeId });
    this.svc.chat.postIssueStatus(actor, issueId, `New commits after approval: the change needs reviewing again (head ${head.slice(0, 12)}).`);
  }

  /** Read a change from the host and bring Dragonfly's copy up to date (and act on a merge or close). */
  async refreshChange(changeId: number): Promise<Row> {
    const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(changeId) as Row;
    const r = this.repoById(ch.repo_id);
    const rc = await this.provider(r.connection_id).getChange(this.ref(r), ch.external_id);
    return this.applyRemoteChange(this.system(), r, rc);
  }

  private async applyRemoteChange(actor: Actor, r: Row, rc: RemoteChange): Promise<Row> {
    const res = this.upsertChange(actor, r, rc);
    if (res.merged) await this.onMerged(actor, r, res.row, null);
    else if (res.row.state !== 'merged' && res.row.state !== 'closed') await this.postCheck(res.row.id).catch((e) => this.log('check update failed', { error: String(e?.message ?? e) }));
    if (res.newHead && res.row.state !== 'merged') await this.syncChecks(res.row.id).catch(() => {});
    return this.db.prepare('SELECT * FROM changes WHERE id = ?').get(res.row.id) as Row;
  }

  private repoById(id: number): Row {
    return this.db.prepare('SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.id = ?').get(id) as Row;
  }

  private system(): Actor {
    let u = this.db.prepare("SELECT * FROM users WHERE username = 'dragonfly'").get() as Row | undefined;
    if (!u) {
      this.db.prepare("INSERT INTO users (username, display_name, kind, created_at) VALUES ('dragonfly', 'Dragonfly', 'agent', ?)").run(this.ts());
      u = this.db.prepare("SELECT * FROM users WHERE username = 'dragonfly'").get() as Row;
    }
    return { id: u.id, username: u.username, kind: 'agent', isAdmin: true, scopes: ['read', 'write', 'admin'], via: 'token' };
  }

  // ---------------------------------------------------------------- changes: API

  private changeRow(actor: Actor, id: number, min: keyof typeof ROLES = 'viewer'): { ch: Row; r: Row } {
    const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(id) as Row | undefined;
    if (!ch) throw notFound('Change', String(id));
    const r = this.repoById(ch.repo_id);
    const level = this.svc.roleLevel(actor, r.project_id);
    if (level < ROLES.viewer) throw notFound('Change', String(id));
    if (level < ROLES[min]) throw forbidden(`You need the ${min} role on ${r.project_key} for this`, 'Ask a project manager.');
    return { ch, r };
  }

  private changeDto(ch: Row, r: Row, gate?: Gate) {
    const issue = ch.issue_id ? (this.db.prepare('SELECT i.number, i.status, i.summary, p.key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(ch.issue_id) as Row) : null;
    const author = ch.author_id ? (this.db.prepare('SELECT username, kind FROM users WHERE id = ?').get(ch.author_id) as Row) : null;
    const mergedBy = ch.merged_by ? (this.db.prepare('SELECT username FROM users WHERE id = ?').get(ch.merged_by) as Row) : null;
    const job = this.db.prepare(`SELECT * FROM merge_jobs WHERE change_id = ? ORDER BY id DESC LIMIT 1`).get(ch.id) as Row | undefined;
    return {
      id: ch.id,
      repo: { id: r.id, name: r.name, full_name: r.full_name, project: r.project_key },
      issue: issue ? { key: `${issue.key}-${issue.number}`, status: issue.status, summary: issue.summary } : null,
      number: ch.external_id,
      url: ch.url,
      branch: ch.branch,
      target: ch.target_branch,
      title: ch.title,
      body: ch.body,
      author: author ? { username: author.username, kind: author.kind } : null,
      author_external: ch.author_external,
      state: ch.state,
      head_sha: ch.head_sha,
      base_sha: ch.base_sha,
      mergeable: ch.mergeable,
      additions: ch.additions,
      deletions: ch.deletions,
      files_changed: ch.files_changed,
      merged_sha: ch.merged_sha,
      merged_at: ch.merged_at,
      merged_by: mergedBy?.username ?? null,
      closed_at: ch.closed_at,
      created_at: ch.created_at,
      updated_at: ch.updated_at,
      revision: ch.revision,
      merge_job: job ? { id: job.id, state: job.state, detail: job.detail, method: job.method, queued_at: job.queued_at, finished_at: job.finished_at, position: this.queuePosition(job) } : null,
      status_line: this.statusLine(ch, gate, job),
      ...(gate ? { gate } : {}),
    };
  }

  private queuePosition(job: Row): number | null {
    if (job.state !== 'waiting') return null;
    return (this.db.prepare(`SELECT count(*) AS n FROM merge_jobs WHERE repo_id = ? AND state IN ('waiting','updating','checking','merging') AND id <= ?`).get(job.repo_id, job.id) as Row).n;
  }

  private statusLine(ch: Row, gate: Gate | undefined, job: Row | undefined): string {
    if (ch.state === 'merged') return `Merged${ch.merged_at ? '' : ''}`;
    if (ch.state === 'closed') return 'Closed without merging';
    if (job && ['waiting', 'updating', 'checking', 'merging'].includes(job.state)) return job.state === 'waiting' ? `Queued to merge${this.queuePosition(job) ? `, ${ordinal(this.queuePosition(job)!)}` : ''}` : job.state === 'updating' ? 'Merging: bringing it up to date' : job.state === 'checking' ? 'Merging: waiting for checks' : 'Merging';
    if (job?.state === 'failed') return `Merge failed: ${job.detail}`;
    if (ch.state === 'draft') return 'Draft';
    return gate?.title ?? (ch.mergeable === 'conflict' ? `Conflicts with ${ch.target_branch}` : 'Open');
  }

  /** The gate: what stands between this change and a merge. Synchronous (database only). */
  gate(changeId: number): Gate {
    const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(changeId) as Row;
    const r = this.repoById(ch.repo_id);
    const s = this.settingsOf(r);
    const items: Gate['items'] = [];
    let actionRequired = false;
    if (ch.state === 'draft') items.push({ rule: 'ready', ok: false, detail: 'Still a draft' });
    if (ch.mergeable === 'conflict') items.push({ rule: 'mergeable', ok: false, detail: `Conflicts with ${ch.target_branch}` });
    else if (ch.mergeable === 'behind') items.push({ rule: 'mergeable', ok: true, detail: s.require_up_to_date ? `Behind ${ch.target_branch}: the queue updates it first` : `Behind ${ch.target_branch}` });
    // Review: an approval given on this head.
    if (s.require_review) {
      const ap = ch.issue_id
        ? (this.db.prepare(`SELECT rv.*, u.username FROM reviews rv LEFT JOIN users u ON u.id = rv.reviewer_id WHERE rv.issue_id = ? ORDER BY rv.id DESC LIMIT 1`).get(ch.issue_id) as Row | undefined)
        : undefined;
      if (!ch.issue_id) items.push({ rule: 'reviewed', ok: false, detail: 'Not linked to a ticket, so it has no review' });
      else if (ap?.outcome === 'approved' && ap.head_sha === ch.head_sha) items.push({ rule: 'reviewed', ok: true, detail: `Approved by ${ap.username}` });
      else if (ap?.outcome === 'approved') items.push({ rule: 'reviewed', ok: false, detail: `Approved by ${ap.username} before the latest commits: needs another look` });
      else if (ap?.outcome === 'changes_requested') items.push({ rule: 'reviewed', ok: false, detail: `Changes requested by ${ap.username}` });
      else if (ap && !ap.decided_at) items.push({ rule: 'reviewed', ok: null, detail: 'Waiting for review' });
      else items.push({ rule: 'reviewed', ok: false, detail: 'No review asked for yet' });
    }
    // Checks on this head (not ours).
    const checks = this.db.prepare(`SELECT * FROM change_checks WHERE change_id = ? AND head_sha = ? AND source <> 'dragonfly'`).all(ch.id, ch.head_sha) as Row[];
    const wanted = s.required_checks.length ? s.required_checks : [...new Set(checks.map((c) => c.name))];
    for (const name of wanted) {
      const c = checks.find((x) => x.name === name);
      if (!c) items.push({ rule: `check:${name}`, ok: null, detail: `${name}: not reported yet` });
      else if (c.status !== 'completed') items.push({ rule: `check:${name}`, ok: null, detail: `${name}: running` });
      else items.push({ rule: `check:${name}`, ok: PASSING.has(c.conclusion), detail: `${name}: ${c.conclusion}` });
    }
    // The issue's Definition of Done and sign-off (rules a merge itself satisfies are left out).
    if (ch.issue_id) {
      const q = this.svc.issueQuality(ch.issue_id);
      if (q) {
        for (const rule of q.done.rules) {
          if (['change_merged', 'commit_recorded', 'reviewed', 'checks_passing'].includes(rule.rule)) continue;
          items.push({ rule: rule.rule, ok: rule.ok ? true : q.done.mode === 'enforce' ? false : true, detail: rule.ok ? rule.detail : `${rule.detail}${q.done.mode === 'enforce' ? '' : ' (warning only)'}` });
        }
        if (q.signoff.required && q.signoff.state !== 'approved') {
          actionRequired = true;
          items.push({ rule: 'signoff', ok: false, detail: q.signoff.state === 'pending' ? 'Waiting for a person to sign off' : 'Needs a person to sign off' });
        }
      }
    }
    const failing = items.filter((i) => i.ok === false);
    const pending = items.filter((i) => i.ok === null);
    const conclusion: Gate['conclusion'] = failing.length && !(actionRequired && failing.length === 1) ? 'failure' : actionRequired ? 'action_required' : pending.length ? 'pending' : 'success';
    const title =
      conclusion === 'success'
        ? 'Ready to merge'
        : conclusion === 'action_required'
          ? 'Waiting for a person to sign off'
          : conclusion === 'pending'
            ? pending[0]!.detail.startsWith('Waiting for review')
              ? this.waitingForReviewLine(ch)
              : pending.map((p) => p.detail).join('; ')
            : failing.map((f) => f.detail).join('; ');
    return { conclusion, title: title.slice(0, 200), items };
  }

  private waitingForReviewLine(ch: Row) {
    if (!ch.issue_id) return 'Waiting for review';
    const holder = this.db.prepare(`SELECT u.username FROM issues i JOIN users u ON u.id = i.claim_user_id WHERE i.id = ? AND i.claim_expires_at > ? AND i.status = 'review'`).get(ch.issue_id, this.ts()) as Row | undefined;
    return holder ? `Waiting for review by ${holder.username}` : 'Waiting for a reviewer';
  }

  /** Post the Dragonfly check for the change's head (and remember its id). */
  async postCheck(changeId: number) {
    const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(changeId) as Row;
    if (!ch || ch.state === 'closed') return;
    const r = this.repoById(ch.repo_id);
    const g = ch.state === 'merged' ? ({ conclusion: 'success', title: 'Merged', items: [] } as Gate) : this.gate(ch.id);
    const have = this.db.prepare(`SELECT * FROM change_checks WHERE change_id = ? AND head_sha = ? AND source = 'dragonfly'`).get(ch.id, ch.head_sha) as Row | undefined;
    const summary = this.checkSummary(ch, g);
    if (have && have.conclusion === (g.conclusion === 'pending' ? null : g.conclusion) && have.summary === summary) return;
    const base = this.opts.publicUrl;
    const external = await this.provider(r.connection_id).upsertCheck(this.ref(r), ch.head_sha, {
      name: CHECK_NAME,
      external_id: have?.external_id ?? null,
      status: g.conclusion === 'pending' ? 'in_progress' : 'completed',
      conclusion: g.conclusion === 'pending' ? null : g.conclusion,
      title: g.title,
      summary,
      details_url: base ? `${base}/git/changes/${ch.id}` : null,
      actions: [{ id: 'recheck', label: 'Re-check', description: 'Re-evaluate in Dragonfly' }],
    });
    this.db
      .prepare(
        `INSERT INTO change_checks (change_id, head_sha, name, source, status, conclusion, url, external_id, summary, started_at, completed_at)
         VALUES (?, ?, ?, 'dragonfly', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (change_id, head_sha, name, source) DO UPDATE SET status = excluded.status, conclusion = excluded.conclusion, external_id = excluded.external_id,
           summary = excluded.summary, completed_at = excluded.completed_at`,
      )
      .run(ch.id, ch.head_sha, CHECK_NAME, g.conclusion === 'pending' ? 'in_progress' : 'completed', g.conclusion === 'pending' ? null : g.conclusion, base ? `${base}/git/changes/${ch.id}` : null, external, summary, this.ts(), g.conclusion === 'pending' ? null : this.ts());
  }

  private checkSummary(ch: Row, g: Gate) {
    const mark = (ok: boolean | null) => (ok === true ? '✅' : ok === false ? '❌' : '⏳');
    const lines = g.items.map((i) => `- ${mark(i.ok)} ${i.detail}`);
    const issue = ch.issue_id ? (this.db.prepare('SELECT i.number, p.key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(ch.issue_id) as Row) : null;
    return [`**${g.title}**`, '', issue ? `Ticket ${issue.key}-${issue.number}.` : 'Not linked to a ticket.', '', ...lines].join('\n');
  }

  /** Read the host's checks for the change's head into change_checks (and CI results into test runs). */
  async syncChecks(changeId: number) {
    const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(changeId) as Row;
    const r = this.repoById(ch.repo_id);
    const checks = await this.provider(r.connection_id).listChecks(this.ref(r), ch.head_sha);
    for (const c of checks) if (c.name !== CHECK_NAME || c.source !== (this.provider(r.connection_id) as GitHubProvider).botLogin?.replace('[bot]', '')) this.storeCheck(ch, r, c);
    await this.postCheck(ch.id).catch(() => {});
  }

  private storeCheck(ch: Row, r: Row, c: CheckResult) {
    if (c.name === CHECK_NAME && (c.source === 'dragonfly' || c.source.includes('dragonfly'))) return;
    const before = this.db.prepare(`SELECT status, conclusion FROM change_checks WHERE change_id = ? AND head_sha = ? AND name = ? AND source = ?`).get(ch.id, ch.head_sha, c.name, c.source) as Row | undefined;
    this.db
      .prepare(
        `INSERT INTO change_checks (change_id, head_sha, name, source, status, conclusion, url, external_id, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (change_id, head_sha, name, source) DO UPDATE SET status = excluded.status, conclusion = excluded.conclusion, url = excluded.url,
           external_id = excluded.external_id, started_at = excluded.started_at, completed_at = excluded.completed_at`,
      )
      .run(ch.id, ch.head_sha, c.name, c.source, c.status, c.conclusion, c.url, c.external_id, c.started_at, c.completed_at);
    const done = c.status === 'completed' && (before?.status !== 'completed' || before?.conclusion !== c.conclusion);
    if (!done || !ch.issue_id) return;
    const s = this.settingsOf(r);
    if (c.conclusion && !PASSING.has(c.conclusion))
      this.svc.gitEvent(this.system(), r.project_id, ch.issue_id, 'check_failed', { change_id: ch.id, check: c.name, conclusion: c.conclusion, head_sha: ch.head_sha, url: c.url });
    const required = s.required_checks.length ? s.required_checks.includes(c.name) : true;
    if (s.ci_checks_as_tests && required && c.conclusion !== 'cancelled' && c.conclusion !== 'stale') {
      const result = c.conclusion === 'success' || c.conclusion === 'neutral' ? 'pass' : c.conclusion === 'skipped' ? 'skipped' : 'fail';
      try {
        this.svc.recordCiRun(ch.issue_id, { name: `ci: ${c.name}`.slice(0, 200), result, commit_sha: ch.head_sha, change_id: ch.id, output: c.url ? `Details: ${c.url}` : '' });
      } catch (e) {
        this.log('recording a CI run failed', { error: String((e as Error).message) });
      }
    }
  }

  listChanges(actor: Actor, q: In<typeof G.ChangesQuery>) {
    const roles = this.svc.roles(actor);
    const visible = [...roles.entries()].filter(([, l]) => l >= ROLES.viewer).map(([id]) => id);
    if (actor.isAdmin) for (const p of this.db.prepare('SELECT id FROM projects').all() as Row[]) if (!visible.includes(p.id)) visible.push(p.id);
    const where = [`r.project_id IN (${visible.map(() => '?').join(',') || 'NULL'})`];
    const args: (string | number)[] = [...visible];
    if (q.project) {
      where.push('p.key = ? COLLATE NOCASE');
      args.push(q.project);
    }
    if (q.repo) {
      where.push('r.id = ?');
      args.push(q.repo);
    }
    if (q.state === 'active') where.push(`c.state IN ('draft','open','queued')`);
    else if (q.state !== 'all') {
      where.push('c.state = ?');
      args.push(q.state);
    }
    if (q.author) {
      where.push('(au.username = ? COLLATE NOCASE OR c.author_external = ? COLLATE NOCASE)');
      args.push(q.author, q.author);
    }
    if (q.q) {
      where.push('(c.title LIKE ? OR c.branch LIKE ?)');
      args.push(`%${q.q}%`, `%${q.q}%`);
    }
    const rows = this.db
      .prepare(
        `SELECT c.*, au.username AS author_name FROM changes c JOIN repos r ON r.id = c.repo_id JOIN projects p ON p.id = r.project_id LEFT JOIN users au ON au.id = c.author_id
         WHERE ${where.join(' AND ')} ORDER BY c.updated_at DESC LIMIT ?`,
      )
      .all(...args, q.limit) as Row[];
    const out = rows.map((ch) => {
      const r = this.repoById(ch.repo_id);
      const g = ACTIVE.includes(ch.state) ? this.gate(ch.id) : undefined;
      const dto = this.changeDto(ch, r, g);
      return { ...dto, needs_you: this.needsYou(actor, ch, g) };
    });
    const filtered = q.waiting_on === 'me' ? out.filter((c) => c.needs_you) : out;
    return { changes: filtered.map(({ body: _b, gate: _g, ...c }) => c) };
  }

  /** Why this change waits on the actor, if it does: a review they hold or can take, or their own change failing. */
  private needsYou(actor: Actor, ch: Row, g?: Gate): string | null {
    if (!g || !ACTIVE.includes(ch.state)) return null;
    if (ch.author_id === actor.id && g.conclusion === 'failure') return 'Your change has a failing check or conflict';
    if (ch.issue_id) {
      const i = this.db.prepare('SELECT status, claim_user_id, claim_expires_at, handler_id FROM issues WHERE id = ?').get(ch.issue_id) as Row;
      if (i.status === 'review' && i.claim_user_id === actor.id && i.claim_expires_at > this.ts()) return 'You are reviewing it';
    }
    return null;
  }

  async getChange(actor: Actor, id: number, refresh = false) {
    let { ch, r } = this.changeRow(actor, id);
    if (refresh) {
      try {
        ch = await this.refreshChange(ch.id);
      } catch (e) {
        this.log('refresh failed', { error: String((e as Error).message) });
      }
    }
    const g = ACTIVE.includes(ch.state) ? this.gate(ch.id) : undefined;
    const heads = this.db.prepare('SELECT number, head_sha, base_sha, seen_at FROM change_heads WHERE change_id = ? ORDER BY number').all(ch.id) as Row[];
    const reviews = ch.issue_id
      ? (this.db
          .prepare(
            `SELECT rv.id, rv.outcome, rv.note, rv.request_note, rv.requested_at, rv.decided_at, rv.head_sha, rq.username AS requested_by, ru.username AS reviewer
             FROM reviews rv LEFT JOIN users rq ON rq.id = rv.requested_by LEFT JOIN users ru ON ru.id = rv.reviewer_id WHERE rv.issue_id = ? ORDER BY rv.id`,
          )
          .all(ch.issue_id) as Row[]).map((rv) => ({ ...rv, outdated: !!rv.head_sha && rv.head_sha !== ch.head_sha && ch.state !== 'merged' }))
      : [];
    const checks = this.db.prepare(`SELECT name, source, status, conclusion, url, started_at, completed_at FROM change_checks WHERE change_id = ? AND head_sha = ? ORDER BY source = 'dragonfly' DESC, name`).all(ch.id, ch.head_sha) as Row[];
    const jobs = this.db.prepare('SELECT j.*, u.username AS queued_by_name FROM merge_jobs j JOIN users u ON u.id = j.queued_by WHERE change_id = ? ORDER BY id DESC LIMIT 10').all(ch.id) as Row[];
    return {
      change: this.changeDto(ch, r, g),
      heads,
      reviews,
      checks,
      merge_jobs: jobs.map((j) => ({ id: j.id, state: j.state, detail: j.detail, method: j.method, head_sha: j.head_sha, queued_by: j.queued_by_name, queued_at: j.queued_at, started_at: j.started_at, finished_at: j.finished_at })),
      comments: (this.db.prepare('SELECT count(*) AS n FROM change_comments WHERE change_id = ?').get(ch.id) as Row).n,
      can: this.can(actor, ch, r),
    };
  }

  private can(actor: Actor, ch: Row, r: Row) {
    const level = this.svc.roleLevel(actor, r.project_id);
    const write = actor.scopes.includes('write');
    const active = ACTIVE.includes(ch.state);
    return {
      merge: write && level >= ROLES.developer && active,
      close: write && active && (ch.author_id === actor.id || level >= ROLES.manager),
      comment: write && level >= ROLES.reporter,
      edit: write && active && (ch.author_id === actor.id || level >= ROLES.manager),
    };
  }

  async openChange(actor: Actor, issueRef: string, input: In<typeof G.OpenChange>) {
    this.svc.need(actor, 'write');
    const { id: issueId, key } = this.svc.issueRef(actor, issueRef);
    const issue = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(issueId) as Row;
    if (this.svc.roleLevel(actor, issue.project_id) < ROLES.developer) throw forbidden(`Opening changes needs the developer role on ${issue.project_key}`, 'Ask a project manager.');
    const repos = this.projectRepos(issue.project_id);
    if (!repos.length) throw new DfError(409, 'NO_REPO', `${issue.project_key} has no repo linked`, 'A project manager links one under Project → Repos.');
    const branch = this.db
      .prepare(`SELECT b.*, r.name AS repo_name FROM issue_branches b JOIN repos r ON r.id = b.repo_id WHERE b.issue_id = ? AND b.archived_at IS NULL ${input.repo ? 'AND r.name = ?' : ''} ORDER BY b.id DESC`)
      .get(...([issueId, ...(input.repo ? [input.repo] : [])] as [number])) as Row | undefined;
    const r = branch ? repos.find((x) => x.id === branch.repo_id)! : input.repo ? repos.find((x) => x.name.toLowerCase() === input.repo!.toLowerCase()) : repos[0];
    if (!r) throw notFound('Repo', input.repo ?? '', `Repos in ${issue.project_key}: ${repos.map((x) => x.name).join(', ')}.`);
    const name = branch?.name ?? branchName(this.settingsOf(r).branch_pattern, issue.project_key, issue.number, issue.summary);
    const open = this.db.prepare(`SELECT id FROM changes WHERE repo_id = ? AND branch = ? AND state IN ('draft','open','queued')`).get(r.id, name) as Row | undefined;
    if (open) return { ...(await this.getChange(actor, open.id)), created: false };
    const prov = this.provider(r.connection_id);
    const tip = await prov.getBranch(this.ref(r), name).catch((e) => {
      throw this.wrap(e, 'Reading the branch');
    });
    if (!tip) throw new DfError(409, 'NO_BRANCH', `${key} has no branch ${name} on ${r.full_name}`, `Claim the ticket (it creates the branch), or push one: dfly work ${key}.`);
    // A run's change must not touch the project's never-touch paths (0.15.0): refused here, so it waits on a person.
    if (actor.run) {
      const globs = this.svc.runs.neverTouch(issue.project_id);
      if (globs.length) {
        let files: string[] = [];
        try {
          files = (await prov.compare(this.ref(r), r.default_branch, name)).files.flatMap((f) => [f.path, ...(f.previous_path ? [f.previous_path] : [])]);
        } catch (e) {
          throw this.wrap(e, 'Checking the branch against never-touch paths');
        }
        const hits = matchAny(files, globs);
        if (hits.length)
          throw new DfError(409, 'NEVER_TOUCH', `${name} changes paths runs must not touch: ${hits.slice(0, 20).join(', ')}`, 'Undo those changes, or release the ticket with a handoff note saying what a person needs to do.', undefined, { files: hits });
      }
    }
    const crit = String(issue.acceptance_criteria ?? '').trim();
    const body =
      input.body ??
      [`Ticket: ${key}${this.opts.publicUrl ? ` (${this.opts.publicUrl}/issues/${key})` : ''}`, crit ? `\n**Acceptance criteria**\n\n${crit}` : '', '\n---\n_Opened through Dragonfly. The **Dragonfly** check shows what this change waits for._'].join('\n');
    let rc: RemoteChange;
    try {
      rc = await prov.openChange(this.ref(r), { branch: name, target: r.default_branch, title: input.title ?? `${key}: ${issue.summary}`.slice(0, 250), body, draft: input.draft });
    } catch (e) {
      if (e instanceof GitError && e.code === 'GIT_CONFLICT' && /no commits/i.test(e.message))
        throw new DfError(409, 'NO_COMMITS', `${name} has no commits ahead of ${r.default_branch}`, 'Commit and push your work first.');
      throw this.wrap(e, 'Opening the change');
    }
    const res = this.upsertChange(actor, r, rc);
    this.db.prepare('UPDATE changes SET author_id = ?, issue_id = COALESCE(issue_id, ?) WHERE id = ?').run(actor.id, issueId, res.row.id);
    await this.postCheck(res.row.id).catch(() => {});
    return { ...(await this.getChange(actor, res.row.id)), created: true };
  }

  async updateChange(actor: Actor, id: number, input: In<typeof G.UpdateChange>) {
    this.svc.need(actor, 'write');
    const { ch, r } = this.changeRow(actor, id, 'developer');
    if (input.expected_revision !== undefined && input.expected_revision !== ch.revision)
      throw conflict('REVISION_CONFLICT', `Change ${ch.id} is at revision ${ch.revision}, not ${input.expected_revision}`, 'Re-read it and apply your edit again.', { current_revision: ch.revision });
    const level = this.svc.roleLevel(actor, r.project_id);
    if (ch.author_id !== actor.id && level < ROLES.manager && (input.title !== undefined || input.body !== undefined || input.draft !== undefined))
      throw forbidden('Only the change author or a project manager can edit it', 'Leave a comment instead.');
    if (input.issue !== undefined) {
      let issueId: number | null = null;
      if (input.issue) {
        const ref = this.svc.issueRef(actor, input.issue);
        const pid = (this.db.prepare('SELECT project_id FROM issues WHERE id = ?').get(ref.id) as Row).project_id;
        if (pid !== r.project_id) throw invalid('issue', `${ref.key} is in another project than ${r.full_name}`);
        issueId = ref.id;
      }
      this.db.prepare('UPDATE changes SET issue_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(issueId, this.ts(), ch.id);
      if (issueId) this.svc.gitEvent(actor, r.project_id, issueId, 'change_linked', { change_id: ch.id, number: ch.external_id });
    }
    if (input.title !== undefined || input.body !== undefined || input.draft !== undefined) {
      try {
        const rc = await this.provider(r.connection_id).updateChange(this.ref(r), ch.external_id, { title: input.title, body: input.body, draft: input.draft });
        this.upsertChange(actor, r, rc);
      } catch (e) {
        throw this.wrap(e, 'Updating the change');
      }
    }
    await this.postCheck(ch.id).catch(() => {});
    return this.getChange(actor, ch.id);
  }

  async closeChange(actor: Actor, id: number, note: string) {
    this.svc.need(actor, 'write');
    const { ch, r } = this.changeRow(actor, id, 'developer');
    if (ch.author_id !== actor.id && this.svc.roleLevel(actor, r.project_id) < ROLES.manager) throw forbidden('Only the change author or a project manager can close it', 'Ask them.');
    if (!ACTIVE.includes(ch.state)) throw conflict('CHANGE_NOT_OPEN', `Change ${ch.id} is ${ch.state}`, 'Nothing to close.');
    try {
      const rc = await this.provider(r.connection_id).closeChange(this.ref(r), ch.external_id);
      this.upsertChange(actor, r, rc);
    } catch (e) {
      throw this.wrap(e, 'Closing the change');
    }
    if (ch.issue_id && note) this.svc.chat.postIssueStatus(actor, ch.issue_id, `Change #${ch.external_id} closed by ${actor.username}: ${note}`);
    return this.getChange(actor, ch.id);
  }

  async changeFiles(actor: Actor, id: number, q: In<typeof G.ChangeFilesQuery>) {
    const { ch, r } = this.changeRow(actor, id);
    const prov = this.provider(r.connection_id);
    try {
      if (q.against) {
        const head = q.head ?? ch.head_sha;
        const c = await prov.compare(this.ref(r), q.against, head);
        return { change: ch.id, head, against: q.against, files: c.files, next_cursor: null };
      }
      const page = await prov.listChangeFiles(this.ref(r), ch.external_id, { cursor: q.cursor });
      return { change: ch.id, head: ch.head_sha, against: null, files: page.items, next_cursor: page.next };
    } catch (e) {
      throw this.wrap(e, 'Reading the changed files');
    }
  }

  async changeCommits(actor: Actor, id: number) {
    const { ch, r } = this.changeRow(actor, id);
    try {
      const commits = await this.provider(r.connection_id).listChangeCommits(this.ref(r), ch.external_id);
      return { change: ch.id, commits: commits.map((c) => ({ ...c, trailers: trailers(c.message) })) };
    } catch (e) {
      throw this.wrap(e, 'Reading the commits');
    }
  }

  listComments(actor: Actor, id: number) {
    const { ch } = this.changeRow(actor, id);
    const rows = this.db
      .prepare('SELECT c.*, u.username AS author, ru.username AS resolver FROM change_comments c LEFT JOIN users u ON u.id = c.author_id LEFT JOIN users ru ON ru.id = c.resolved_by WHERE c.change_id = ? ORDER BY c.id')
      .all(ch.id) as Row[];
    return {
      change: ch.id,
      comments: rows.map((c) => ({
        id: c.id, parent_id: c.parent_id, path: c.path, line: c.line, start_line: c.start_line, side: c.side, body: c.body, head_sha: c.head_sha,
        outdated: c.head_sha !== ch.head_sha, author: c.author ?? (c.author_external ? `${c.author_external} (GitHub)` : null), resolved: !!c.resolved_at,
        resolved_by: c.resolver ?? null, created_at: c.created_at, edited_at: c.edited_at,
      })),
    };
  }

  async comment(actor: Actor, id: number, input: In<typeof G.ChangeComment>) {
    this.svc.need(actor, 'write');
    const { ch, r } = this.changeRow(actor, id, 'reporter');
    let parent: Row | undefined;
    if (input.parent_id) {
      parent = this.db.prepare('SELECT * FROM change_comments WHERE id = ? AND change_id = ?').get(input.parent_id, ch.id) as Row | undefined;
      if (!parent) throw notFound('Comment', String(input.parent_id));
      if (parent.parent_id) parent = this.db.prepare('SELECT * FROM change_comments WHERE id = ?').get(parent.parent_id) as Row; // one level deep
    }
    if (input.line && !input.path) throw invalid('path', 'A line comment needs the file path');
    const path = parent ? parent.path : (input.path ?? null);
    const now = this.ts();
    const cid = Number(
      this.db
        .prepare('INSERT INTO change_comments (change_id, head_sha, parent_id, path, line, start_line, side, body, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ch.id, ch.head_sha, parent?.id ?? null, path, parent ? parent.line : (input.line ?? null), parent ? parent.start_line : (input.start_line ?? null), path ? (parent ? parent.side : input.side) : null, input.body, actor.id, now).lastInsertRowid,
    );
    try {
      const external = await this.provider(r.connection_id).postComment(this.ref(r), ch.external_id, {
        body: `**${actor.username}** (Dragonfly): ${input.body}`,
        head_sha: ch.head_sha,
        path,
        line: parent ? null : (input.line ?? null),
        start_line: parent ? null : (input.start_line ?? null),
        side: path ? (input.side ?? 'new') : null,
        in_reply_to: parent?.external_id ?? null,
      });
      if (external) this.db.prepare('UPDATE change_comments SET external_id = ? WHERE id = ?').run(external, cid);
    } catch (e) {
      this.log('mirroring a comment failed', { error: String((e as Error).message) });
    }
    if (ch.issue_id) this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'change_commented', { change_id: ch.id, comment_id: cid, path });
    return this.listComments(actor, ch.id);
  }

  resolveComment(actor: Actor, id: number, cid: number, resolved: boolean) {
    this.svc.need(actor, 'write');
    const { ch } = this.changeRow(actor, id, 'reporter');
    const c = this.db.prepare('SELECT * FROM change_comments WHERE id = ? AND change_id = ?').get(cid, ch.id) as Row | undefined;
    if (!c) throw notFound('Comment', String(cid));
    const root = c.parent_id ?? c.id;
    this.db.prepare('UPDATE change_comments SET resolved_at = ?, resolved_by = ? WHERE id = ? OR parent_id = ?').run(resolved ? this.ts() : null, resolved ? actor.id : null, root, root);
    return this.listComments(actor, ch.id);
  }

  async recheck(actor: Actor, id: number) {
    const { ch } = this.changeRow(actor, id);
    try {
      await this.refreshChange(ch.id);
      await this.syncChecks(ch.id);
    } catch (e) {
      throw this.wrap(e, 'Re-checking');
    }
    return this.getChange(actor, ch.id);
  }

  // ---------------------------------------------------------------- merging

  async queueMerge(actor: Actor, id: number, input: In<typeof G.MergeChange>) {
    this.svc.need(actor, 'write');
    // Agent runs never merge (0.15.0): a person presses Merge.
    this.svc.refuseRunToken(actor, 'merge changes');
    let { ch, r } = this.changeRow(actor, id, 'developer');
    if (!ACTIVE.includes(ch.state) || ch.state === 'queued') {
      if (ch.state === 'queued') throw conflict('ALREADY_QUEUED', `Change ${ch.id} is already queued`, 'Wait for the queue; get_change shows its position.');
      throw conflict('CHANGE_NOT_OPEN', `Change ${ch.id} is ${ch.state}`, 'Only open changes merge.');
    }
    ch = await this.refreshChange(ch.id).catch(() => ch);
    const s = this.settingsOf(r);
    const method = input.method ?? s.merge_method;
    const caps = json<Capabilities>(r.capabilities, this.provider(r.connection_id).capabilities);
    if (caps.merge_methods && !caps.merge_methods.includes(method)) throw invalid('method', `${r.full_name} doesn't allow ${method} merges`);
    const override = input.override_reason?.trim();
    if (override) {
      const level = this.svc.roleLevel(actor, r.project_id);
      if (actor.kind === 'agent' || level < ROLES.manager) throw forbidden('Only a person who manages the project can override the merge gate', 'Make the failing items pass instead.');
    }
    const g = this.gate(ch.id);
    const blocking = g.items.filter((i) => i.ok === false || (i.ok === null && !i.rule.startsWith('check:')));
    if (blocking.length && !override)
      throw conflict('MERGE_BLOCKED', `Change ${ch.id} can't merge yet: ${blocking.map((b) => b.detail).join('; ')}`, 'Fix what the gate lists (get_change shows it), or, as a person who manages the project, merge with override_reason.', { gate: g });
    const jobId = tx(this.db, () => {
      const jid = Number(
        this.db
          .prepare(`INSERT INTO merge_jobs (change_id, repo_id, head_sha, method, state, override_reason, queued_by, queued_at) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)`)
          .run(ch.id, r.id, ch.head_sha, method, override ?? null, actor.id, this.ts()).lastInsertRowid,
      );
      this.db.prepare(`UPDATE changes SET state = 'queued', revision = revision + 1, updated_at = ? WHERE id = ?`).run(this.ts(), ch.id);
      if (ch.issue_id) this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'merge_queued', { change_id: ch.id, job_id: jid, method, ...(override ? { override_reason: override } : {}) });
      if (override && ch.issue_id) this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'merge_gate_overridden', { change_id: ch.id, reason: override, gate: g });
      return jid;
    });
    const work = this.enqueue(`merge:${r.id}`, () => this.runMergeQueue(r.id));
    if (this.opts.inline) await work;
    return { ...(await this.getChange(actor, ch.id)), job_id: jobId };
  }

  /** Work through a repo's waiting merge jobs in order. One at a time per repo. */
  async runMergeQueue(repoId: number) {
    if (this.mergeRunning.has(repoId)) return;
    this.mergeRunning.add(repoId);
    try {
      for (;;) {
        const job = this.db.prepare(`SELECT * FROM merge_jobs WHERE repo_id = ? AND state = 'waiting' ORDER BY id LIMIT 1`).get(repoId) as Row | undefined;
        if (!job) break;
        await this.runMergeJob(job);
      }
    } finally {
      this.mergeRunning.delete(repoId);
    }
  }

  private setJob(job: Row, state: string, detail = '') {
    const done = ['merged', 'failed', 'cancelled'].includes(state);
    this.db.prepare(`UPDATE merge_jobs SET state = ?, detail = ?, started_at = COALESCE(started_at, ?), finished_at = ? WHERE id = ?`).run(state, detail, this.ts(), done ? this.ts() : null, job.id);
  }

  private async runMergeJob(job: Row) {
    const r = this.repoById(job.repo_id);
    const prov = this.provider(r.connection_id);
    const s = this.settingsOf(r);
    const actorRow = this.db.prepare('SELECT * FROM users WHERE id = ?').get(job.queued_by) as Row;
    const actor: Actor = { id: actorRow.id, username: actorRow.username, kind: actorRow.kind, isAdmin: !!actorRow.is_admin, scopes: ['read', 'write'], via: 'token' };
    const fail = (detail: string) => {
      this.setJob(job, 'failed', detail);
      const ch = this.db.prepare('SELECT * FROM changes WHERE id = ?').get(job.change_id) as Row;
      if (ch.state === 'queued') this.db.prepare(`UPDATE changes SET state = 'open', updated_at = ? WHERE id = ?`).run(this.ts(), ch.id);
      if (ch.issue_id) {
        this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'merge_failed', { change_id: ch.id, job_id: job.id, detail });
        const who = ch.author_id ? (this.db.prepare('SELECT username FROM users WHERE id = ?').get(ch.author_id) as Row)?.username : null;
        this.svc.chat.postIssueStatus(actor, ch.issue_id, `Merge of change #${ch.external_id} failed${who ? ` (${who})` : ''}: ${detail}`);
      }
    };
    try {
      this.setJob(job, 'merging');
      let ch = await this.refreshChange(job.change_id);
      if (ch.state === 'merged') return this.setJob(job, 'merged', 'Already merged on the host');
      if (ch.state === 'closed') return this.setJob(job, 'cancelled', 'The change was closed');
      if (ch.head_sha !== job.head_sha) return fail('The change got new commits after it was queued: queue it again');
      // Re-check the gate now (reviews or checks may have changed), unless a person overrode it.
      if (!job.override_reason) {
        const g = this.gate(ch.id);
        const blocking = g.items.filter((i) => i.ok === false);
        if (blocking.length) return fail(blocking.map((b) => b.detail).join('; '));
      }
      if (s.require_up_to_date && ch.mergeable === 'behind') {
        this.setJob(job, 'updating');
        await prov.updateChangeBranch(this.ref(r), ch.external_id, ch.head_sha);
        const deadline = this.now().getTime() + s.merge_check_timeout_minutes * 60_000;
        // The update makes a new head; wait for it and its checks.
        for (;;) {
          ch = await this.refreshChange(ch.id);
          if (ch.head_sha !== job.head_sha) {
            this.db.prepare('UPDATE merge_jobs SET head_sha = ? WHERE id = ?').run(ch.head_sha, job.id);
            // Dragonfly's own update keeps the approval: carry it to the new head.
            this.db.prepare(`UPDATE reviews SET head_sha = ? WHERE change_id = ? AND outcome = 'approved' AND head_sha = ?`).run(ch.head_sha, ch.id, job.head_sha);
            this.db.prepare(`DELETE FROM reviews WHERE change_id = ? AND decided_at IS NULL AND head_sha = ? AND request_note LIKE 'New commits after approval%'`).run(ch.id, ch.head_sha);
            job.head_sha = ch.head_sha;
            this.setJob(job, 'checking');
          }
          await this.syncChecks(ch.id).catch(() => {});
          const g = this.gate(ch.id);
          if (g.items.some((i) => i.ok === false)) return fail(g.items.filter((i) => i.ok === false).map((i) => i.detail).join('; '));
          if (job.head_sha !== ch.head_sha || g.items.every((i) => i.ok !== null)) {
            if (ch.head_sha === job.head_sha && ch.mergeable !== 'behind') break;
          }
          if (this.now().getTime() > deadline) return fail(`Checks did not finish within ${s.merge_check_timeout_minutes} minutes`);
          await new Promise((res) => setTimeout(res, this.opts.inline ? 0 : 15_000));
        }
      }
      if (ch.mergeable === 'conflict') return fail(`Conflicts with ${ch.target_branch}`);
      this.setJob(job, 'merging');
      const issueKey = ch.issue_id ? (this.db.prepare('SELECT p.key || \'-\' || i.number AS k FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(ch.issue_id) as Row).k : null;
      const reviewer = ch.issue_id ? (this.db.prepare(`SELECT u.username FROM reviews rv JOIN users u ON u.id = rv.reviewer_id WHERE rv.issue_id = ? AND rv.outcome = 'approved' ORDER BY rv.id DESC LIMIT 1`).get(ch.issue_id) as Row | undefined)?.username : undefined;
      const title = `${issueKey && !ch.title.startsWith(issueKey) ? `${issueKey}: ` : ''}${ch.title} (#${ch.external_id})`.slice(0, 250);
      const message = [ch.body ? '' : '', reviewer ? `Reviewed-by: ${reviewer}` : '', issueKey ? `Dragonfly-Issue: ${issueKey}` : '', this.opts.publicUrl ? `Change: ${this.opts.publicUrl}/git/changes/${ch.id}` : ''].filter(Boolean).join('\n');
      let res;
      try {
        res = await prov.mergeChange(this.ref(r), ch.external_id, { sha: job.head_sha, method: job.method, title, message });
      } catch (e) {
        if (e instanceof GitError && e.code === 'GIT_STALE_HEAD') return fail('The change got new commits while merging: queue it again');
        return fail(e instanceof GitError ? e.message : 'The host refused the merge');
      }
      if (!res.merged) return fail(res.message || 'The host did not merge it');
      this.setJob(job, 'merged', res.sha ? `Merged as ${res.sha.slice(0, 12)}` : 'Merged');
      const fresh = await this.refreshChange(ch.id).catch(() => null);
      const row = fresh ?? (this.db.prepare('SELECT * FROM changes WHERE id = ?').get(ch.id) as Row);
      // The host may not report the merge yet: record it from the merge result.
      if (row.state !== 'merged') {
        this.db.prepare(`UPDATE changes SET state = 'merged', merged_sha = COALESCE(?, merged_sha), merged_at = COALESCE(merged_at, ?), merged_by = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`).run(res.sha, this.ts(), actor.id, this.ts(), ch.id);
        await this.onMerged(actor, r, this.db.prepare('SELECT * FROM changes WHERE id = ?').get(ch.id) as Row, job);
      } else {
        this.db.prepare('UPDATE changes SET merged_sha = COALESCE(merged_sha, ?), merged_by = ? WHERE id = ?').run(res.sha, actor.id, ch.id);
      }
    } catch (e) {
      fail(e instanceof GitError || e instanceof DfError ? e.message : 'Unexpected error while merging');
    }
  }

  /** A change merged (by Dragonfly or on the host): record it on the issue, archive the branch, resolve the issue. */
  private handledMerges = new Set<number>();
  private async onMerged(actor: Actor, r: Row, ch: Row, job: Row | null) {
    if (this.handledMerges.has(ch.id)) return;
    this.handledMerges.add(ch.id);
    const s = this.settingsOf(r);
    const viaQueue = job ?? (this.db.prepare(`SELECT * FROM merge_jobs WHERE change_id = ? AND state = 'merged' ORDER BY id DESC LIMIT 1`).get(ch.id) as Row | undefined);
    if (!viaQueue && ch.state === 'merged') {
      // Merged on the host, not through Dragonfly: accept it, check the gate after the fact.
      const g = this.gate(ch.id);
      const failing = g.items.filter((i) => i.ok === false && i.rule !== 'mergeable' && i.rule !== 'ready');
      if (ch.issue_id) {
        this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'merged_outside', { change_id: ch.id, number: ch.external_id, by: ch.merged_by_login ?? null, failing: failing.map((f) => f.detail) });
        if (failing.length) this.svc.chat.postIssueStatus(actor, ch.issue_id, `Change #${ch.external_id} was merged on GitHub before Dragonfly's gate passed: ${failing.map((f) => f.detail).join('; ')}.`);
      }
    }
    if (ch.issue_id) {
      const issue = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(ch.issue_id) as Row;
      const key = `${issue.project_key}-${issue.number}`;
      this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'change_merged', { change_id: ch.id, number: ch.external_id, merged_sha: ch.merged_sha });
      if (ch.merged_sha) this.svc.recordMergeCommit(actor, ch.issue_id, ch.merged_sha);
      this.svc.chat.postIssueStatus(actor, ch.issue_id, `Change #${ch.external_id} merged into ${ch.target_branch}${ch.merged_sha ? ` as ${ch.merged_sha.slice(0, 12)}` : ''}.`);
      if (s.resolve_on_merge && !['resolved', 'closed'].includes(issue.status)) {
        const resolver = viaQueue ? actor : this.system();
        try {
          this.svc.resolveMerged(resolver, key, { commit_sha: ch.merged_sha ?? undefined, override_reason: viaQueue?.override_reason ?? undefined });
        } catch (e) {
          const msg = e instanceof DfError ? `${e.message}${e.hint ? ` ${e.hint}` : ''}` : 'unexpected error';
          this.svc.chat.postIssueStatus(actor, ch.issue_id, `${key} was not resolved on merge: ${msg}`);
          this.svc.gitEvent(actor, r.project_id, ch.issue_id, 'resolve_on_merge_failed', { change_id: ch.id, reason: msg });
        }
      }
    }
    if (s.archive_on_close !== false) {
      const prov = this.provider(r.connection_id);
      const b = await prov.getBranch(this.ref(r), ch.branch).catch(() => null);
      if (b && b.name !== r.default_branch) {
        await prov.archiveBranch(this.ref(r), ch.branch, b.sha, this.ts()).catch((e) => this.log('archiving a merged branch failed', { error: String(e?.message ?? e) }));
        this.markBranchArchived(actor, r, ch.branch, b.sha);
      }
    }
    await this.postCheck(ch.id).catch(() => {});
  }

  mergeQueue(actor: Actor, repoId: number) {
    const r = this.repoRow(actor, repoId);
    const jobs = this.db
      .prepare(
        `SELECT j.*, c.external_id, c.title, u.username AS queued_by_name FROM merge_jobs j JOIN changes c ON c.id = j.change_id JOIN users u ON u.id = j.queued_by
         WHERE j.repo_id = ? AND (j.state IN ('waiting','updating','checking','merging') OR j.finished_at >= ?) ORDER BY j.id`,
      )
      .all(r.id, new Date(this.now().getTime() - 24 * 3600_000).toISOString()) as Row[];
    return {
      repo: r.id,
      jobs: jobs.map((j) => ({ id: j.id, change: j.change_id, number: j.external_id, title: j.title, state: j.state, detail: j.detail, method: j.method, queued_by: j.queued_by_name, queued_at: j.queued_at, finished_at: j.finished_at })),
    };
  }

  // ---------------------------------------------------------------- issues

  /** What the issue page shows under Code: branches, changes, commits naming it. Database only. */
  issueCode(issueId: number) {
    const branches = this.db
      .prepare('SELECT b.name, b.base_sha, b.head_sha, b.created_at, b.archived_at, r.id AS repo_id, r.name AS repo, r.full_name FROM issue_branches b JOIN repos r ON r.id = b.repo_id WHERE b.issue_id = ? ORDER BY b.id')
      .all(issueId) as Row[];
    const changes = (this.db.prepare('SELECT * FROM changes WHERE issue_id = ? ORDER BY id').all(issueId) as Row[]).map((ch) => {
      const r = this.repoById(ch.repo_id);
      const g = ACTIVE.includes(ch.state) ? this.gate(ch.id) : undefined;
      const { body: _b, ...dto } = this.changeDto(ch, r, g);
      return dto;
    });
    const commits = this.db
      .prepare('SELECT c.sha, c.branch, c.author_name, c.message_head, c.url, c.committed_at, r.name AS repo FROM commit_issue_refs c JOIN repos r ON r.id = c.repo_id WHERE c.issue_id = ? ORDER BY c.committed_at DESC LIMIT 50')
      .all(issueId) as Row[];
    const repos = this.db.prepare('SELECT count(*) AS n FROM repos r JOIN issues i ON i.project_id = r.project_id WHERE i.id = ? AND r.archived_at IS NULL').get(issueId) as Row;
    if (!repos.n && !branches.length && !changes.length && !commits.length) return null;
    return { branches, changes, commits };
  }

  /** Change badge per issue for the board: the most advanced active or merged change. */
  boardBadges(issueIds: number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!issueIds.length) return out;
    const rows = this.db.prepare(`SELECT * FROM changes WHERE issue_id IN (${issueIds.map(() => '?').join(',')}) ORDER BY id`).all(...issueIds) as Row[];
    for (const ch of rows) {
      let badge: string = ch.state;
      if (ACTIVE.includes(ch.state) && ch.state !== 'queued') {
        const g = this.gate(ch.id);
        badge = ch.mergeable === 'conflict' ? 'conflict' : g.items.some((i) => i.rule.startsWith('check:') && i.ok === false) ? 'failing' : g.conclusion === 'success' ? 'approved' : ch.state === 'draft' ? 'draft' : 'open';
      }
      if (ch.state !== 'closed' || !out.has(ch.issue_id)) out.set(ch.issue_id, badge);
    }
    return out;
  }

  /** The issue's state changed (a review decided, tests recorded, sign-off): refresh the Dragonfly check on its changes. */
  issueChanged(issueId: number) {
    const rows = this.db.prepare(`SELECT id, repo_id FROM changes WHERE issue_id = ? AND state IN ('draft','open','queued')`).all(issueId) as Row[];
    for (const ch of rows) {
      const work = this.enqueue(`check:${ch.id}`, () => this.postCheck(ch.id));
      if (this.opts.inline) void work;
    }
  }

  // ---------------------------------------------------------------- webhooks

  /** Take a delivery: verify, record, acknowledge. Processing happens after the response. */
  async receive(connection: string, headers: Record<string, string | string[] | undefined>, raw: Buffer): Promise<{ status: number; body: Row }> {
    const c = this.db.prepare('SELECT * FROM git_connections WHERE name = ? AND archived_at IS NULL').get(connection) as Row | undefined;
    if (!c) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'No such connection' } } };
    const parsed = this.provider(c.id).parseDelivery(headers, raw);
    if (!parsed) return { status: 401, body: { error: { code: 'BAD_SIGNATURE', message: 'Signature did not match' } } };
    if (!parsed.delivery_id) return { status: 400, body: { error: { code: 'NO_DELIVERY_ID', message: 'Missing delivery id' } } };
    const ins = this.db
      .prepare(`INSERT OR IGNORE INTO provider_deliveries (connection_id, delivery_id, event, action, repo_external_id, payload, state, received_at) VALUES (?, ?, ?, ?, ?, ?, 'received', ?)`)
      .run(c.id, parsed.delivery_id, parsed.event, parsed.action, parsed.repo, JSON.stringify(parsed.events), this.ts());
    if (!ins.changes) return { status: 200, body: { ok: true, duplicate: true } };
    const id = Number(ins.lastInsertRowid);
    const work = this.enqueue(`hook:${c.id}:${parsed.repo ?? '-'}`, () => this.process(id));
    if (this.opts.inline) await work;
    return { status: 202, body: { ok: true } };
  }

  /** Process one recorded delivery. */
  async process(deliveryId: number) {
    const d = this.db.prepare('SELECT * FROM provider_deliveries WHERE id = ?').get(deliveryId) as Row;
    const events = json<ProviderEvent[]>(d.payload, []);
    if (!events.length) {
      this.db.prepare(`UPDATE provider_deliveries SET state = 'ignored', processed_at = ? WHERE id = ?`).run(this.ts(), d.id);
      return;
    }
    try {
      for (const e of events) await this.handle(d.connection_id, e);
      this.db.prepare(`UPDATE provider_deliveries SET state = 'processed', processed_at = ?, error = NULL WHERE id = ?`).run(this.ts(), d.id);
    } catch (e) {
      this.db.prepare(`UPDATE provider_deliveries SET state = 'failed', processed_at = ?, error = ? WHERE id = ?`).run(this.ts(), String((e as Error)?.message ?? e).slice(0, 500), d.id);
    }
  }

  private repoByExternal(connectionId: number, external: string): Row | undefined {
    return this.db.prepare('SELECT r.*, p.key AS project_key FROM repos r JOIN projects p ON p.id = r.project_id WHERE r.connection_id = ? AND r.external_id = ? AND r.archived_at IS NULL').get(connectionId, external) as Row | undefined;
  }

  private async handle(connectionId: number, e: ProviderEvent) {
    const sys = this.system();
    if (e.kind === 'installation') {
      for (const ext of e.repos_removed) {
        const r = this.repoByExternal(connectionId, ext);
        if (r) this.db.prepare('UPDATE repos SET health = ? WHERE id = ?').run(JSON.stringify({ ok: false, error: 'The GitHub App was removed from this repository', checked_at: this.ts() }), r.id);
      }
      for (const ext of e.repos_added) {
        const r = this.repoByExternal(connectionId, ext);
        if (r) this.db.prepare('UPDATE repos SET health = ? WHERE id = ?').run(JSON.stringify({ ok: true, checked_at: this.ts() }), r.id);
      }
      return;
    }
    const r = this.repoByExternal(connectionId, e.repo);
    if (!r) return;
    switch (e.kind) {
      case 'push':
        return this.onPush(sys, r, e);
      case 'branch_deleted':
        return this.markBranchArchived(sys, r, e.branch, null);
      case 'branch_created':
        return;
      case 'change':
        await this.applyRemoteChange(sys, r, e.change);
        return;
      case 'review':
        return this.onReview(sys, r, e);
      case 'comment':
        return this.onComment(r, e);
      case 'thread': {
        const ch = this.db.prepare('SELECT id FROM changes WHERE repo_id = ? AND external_id = ?').get(r.id, e.change) as Row | undefined;
        if (!ch) return;
        for (const cid of e.comment_ids)
          this.db.prepare('UPDATE change_comments SET resolved_at = ? WHERE change_id = ? AND (external_id = ? OR parent_id IN (SELECT id FROM change_comments WHERE external_id = ?))').run(e.resolved ? this.ts() : null, ch.id, cid, cid);
        return;
      }
      case 'check': {
        const changes = this.db.prepare(`SELECT * FROM changes WHERE repo_id = ? AND head_sha = ?`).all(r.id, e.head_sha) as Row[];
        if (e.mine) {
          if (e.action === 'requested_action' || e.action === 'rerequested') for (const ch of changes) await this.refreshChange(ch.id).then(() => this.syncChecks(ch.id));
          return;
        }
        for (const ch of changes) {
          this.storeCheck(ch, r, e.check);
          await this.postCheck(ch.id).catch(() => {});
        }
        return;
      }
      case 'repo': {
        this.db.prepare('UPDATE repos SET full_name = ?, default_branch = ?, visibility = ?, last_synced_at = ? WHERE id = ?').run(e.full_name, e.default_branch, e.visibility, this.ts(), r.id);
        const prov = this.provider(r.connection_id);
        const caps = await prov.repoCapabilities({ ...this.ref(r), full_name: e.full_name }, e.visibility).catch(() => null);
        if (caps) this.db.prepare('UPDATE repos SET capabilities = ? WHERE id = ?').run(JSON.stringify(caps), r.id);
        return;
      }
      case 'rules':
        this.svc.projectEvent(sys, r.project_id, 'branch_rules_changed', 'branch_rules', null, e.action, { repo_id: r.id });
        return;
    }
  }

  private onPush(sys: Actor, r: Row, e: Extract<ProviderEvent, { kind: 'push' }>) {
    if (!e.ref.startsWith('refs/heads/')) return;
    const branch = e.ref.slice('refs/heads/'.length);
    if (e.deleted) return this.markBranchArchived(sys, r, branch, e.before);
    tx(this.db, () => {
      this.db.prepare('UPDATE issue_branches SET head_sha = ? WHERE repo_id = ? AND name = ? AND archived_at IS NULL').run(e.after, r.id, branch);
      const keys = new Set([r.project_key]);
      for (const c of e.commits) {
        for (const [k, n] of issueKeysIn(c.message, keys)) {
          const i = this.db.prepare('SELECT i.id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ? AND i.project_id = ?').get(k, n, r.project_id) as Row | undefined;
          if (!i) continue;
          this.db
            .prepare('INSERT OR IGNORE INTO commit_issue_refs (repo_id, sha, issue_id, branch, author_name, message_head, url, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(r.id, c.sha, i.id, branch, c.author.name.slice(0, 100), c.message.split('\n')[0]!.slice(0, 200), c.url || null, c.author.date || this.ts());
        }
      }
      // Pushes straight to the default branch that aren't a known change's merge.
      if (branch === r.default_branch && !e.created) {
        const known = this.db.prepare('SELECT 1 FROM changes WHERE repo_id = ? AND merged_sha = ?').get(r.id, e.after);
        const head = e.commits[e.commits.length - 1];
        const prRef = head ? /(?:#|pull request #)(\d+)/.exec(head.message)?.[1] : undefined;
        const viaChange = prRef ? this.db.prepare('SELECT 1 FROM changes WHERE repo_id = ? AND external_id = ?').get(r.id, prRef) : undefined;
        if (!known && !viaChange && e.commits.length) {
          this.svc.projectEvent(sys, r.project_id, 'default_branch_pushed', 'repo', e.before, e.after, { repo_id: r.id, repo: r.full_name, pusher: e.pusher, commits: e.commits.length, forced: e.forced });
        }
      }
      // A push to an issue branch by someone other than its claim holder (by commit trailers; pushes all look like the app).
      const ib = this.db.prepare('SELECT b.issue_id, i.claim_user_id, i.claim_expires_at, u.username FROM issue_branches b JOIN issues i ON i.id = b.issue_id LEFT JOIN users u ON u.id = i.claim_user_id WHERE b.repo_id = ? AND b.name = ? AND b.archived_at IS NULL').get(r.id, branch) as Row | undefined;
      if (ib?.username && ib.claim_expires_at > this.ts()) {
        const agents = new Set(e.commits.map((c) => trailers(c.message)['Dragonfly-Agent']).filter(Boolean));
        const others = [...agents].filter((a) => a !== ib.username);
        if (others.length) this.svc.gitEvent(sys, r.project_id, ib.issue_id, 'branch_push_by_non_owner', { branch, holder: ib.username, pushed_by: others });
      }
    });
  }

  private async onReview(sys: Actor, r: Row, e: Extract<ProviderEvent, { kind: 'review' }>) {
    if (e.review.by_app) return;
    const ch = this.db.prepare('SELECT * FROM changes WHERE repo_id = ? AND external_id = ?').get(r.id, e.change) as Row | undefined;
    if (!ch?.issue_id) return;
    const userId = this.userByLogin(r.connection_id, e.review.login, e.review.user_id);
    if (e.review.body.trim() || e.review.verdict !== 'comment') {
      const label = e.review.verdict === 'approve' ? 'approved' : e.review.verdict === 'request_changes' ? 'requested changes' : 'commented';
      this.svc.chat.postIssueStatus(sys, ch.issue_id, `${e.review.login} ${label} on GitHub (change #${ch.external_id})${e.review.body.trim() ? `: ${e.review.body.trim().slice(0, 500)}` : '.'}`);
    }
    if (!userId || e.action !== 'submitted' || e.review.verdict === 'comment') return;
    const u = this.db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(userId) as Row | undefined;
    if (!u) return;
    const actor: Actor = { id: u.id, username: u.username, kind: u.kind, isAdmin: !!u.is_admin, scopes: ['read', 'write'], via: 'sign-in' };
    const issue = this.db.prepare('SELECT i.*, p.key AS project_key FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(ch.issue_id) as Row;
    if (issue.status !== 'review') return;
    if (e.review.head_sha && e.review.head_sha !== ch.head_sha) return;
    try {
      this.svc.submitReview(actor, `${issue.project_key}-${issue.number}`, { verdict: e.review.verdict, note: `On GitHub: ${e.review.body}`.slice(0, 5000) } as any);
    } catch (err) {
      this.svc.gitEvent(sys, r.project_id, ch.issue_id, 'review_import_failed', { login: e.review.login, reason: err instanceof DfError ? err.message : 'error' });
    }
  }

  private onComment(r: Row, e: Extract<ProviderEvent, { kind: 'comment' }>) {
    if (e.comment.by_app) return;
    const ch = this.db.prepare('SELECT * FROM changes WHERE repo_id = ? AND external_id = ?').get(r.id, e.change) as Row | undefined;
    if (!ch) return;
    const have = this.db.prepare('SELECT * FROM change_comments WHERE change_id = ? AND external_id = ?').get(ch.id, e.comment.external_id) as Row | undefined;
    if (e.action === 'deleted') return; // nothing is deleted in Dragonfly; the copy stays
    if (have) {
      if (have.body !== e.comment.body) this.db.prepare('UPDATE change_comments SET body = ?, edited_at = ? WHERE id = ?').run(e.comment.body, this.ts(), have.id);
      return;
    }
    const parent = e.comment.in_reply_to ? (this.db.prepare('SELECT id FROM change_comments WHERE change_id = ? AND external_id = ?').get(ch.id, e.comment.in_reply_to) as Row | undefined) : undefined;
    this.db
      .prepare('INSERT INTO change_comments (change_id, head_sha, parent_id, path, line, start_line, side, body, author_id, author_external, external_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ch.id, e.comment.head_sha || ch.head_sha, parent?.id ?? null, e.comment.path, e.comment.line, e.comment.start_line, e.comment.side, e.comment.body, this.userByLogin(r.connection_id, e.comment.login, e.comment.user_id), e.comment.login, e.comment.external_id, e.comment.at || this.ts());
  }

  /** The reconcile sweep: redeliver failed webhooks, refresh active changes, and drain merge queues. */
  async sweep() {
    const since = this.lastSweep ?? new Date(this.now().getTime() - 6 * 3600_000).toISOString();
    this.lastSweep = this.ts();
    for (const c of this.db.prepare('SELECT * FROM git_connections WHERE archived_at IS NULL').all() as Row[]) {
      const prov = this.provider(c.id);
      if (prov.listFailedDeliveries && prov.redeliver) {
        try {
          for (const d of await prov.listFailedDeliveries(since)) {
            const seen = this.db.prepare(`SELECT state FROM provider_deliveries WHERE connection_id = ? AND delivery_id = ?`).get(c.id, d.delivery_id) as Row | undefined;
            if (!seen) await prov.redeliver(d.id).catch(() => {});
          }
        } catch (e) {
          this.log('webhook redelivery sweep failed', { error: String((e as Error).message) });
        }
      }
    }
    // Deliveries that failed to process here: try once more.
    for (const d of this.db.prepare(`SELECT id FROM provider_deliveries WHERE state IN ('failed', 'received') AND received_at >= ?`).all(since) as Row[]) await this.process(d.id);
    for (const ch of this.db.prepare(`SELECT id FROM changes WHERE state IN ('draft','open','queued')`).all() as Row[]) {
      try {
        await this.refreshChange(ch.id);
      } catch {
        /* next time */
      }
    }
    for (const r of this.db.prepare(`SELECT DISTINCT repo_id FROM merge_jobs WHERE state = 'waiting'`).all() as Row[]) await this.enqueue(`merge:${r.repo_id}`, () => this.runMergeQueue(r.repo_id));
    // Keep delivery rows, drop old payloads.
    this.db.prepare(`UPDATE provider_deliveries SET payload = '[]' WHERE received_at < ? AND payload <> '[]'`).run(new Date(this.now().getTime() - 30 * 86400_000).toISOString());
  }

  deliveries(actor: Actor, connection: string, limit = 50) {
    this.needAdmin(actor);
    const c = this.connRow(connection);
    return {
      connection: c.name,
      deliveries: (this.db.prepare('SELECT id, delivery_id, event, action, repo_external_id, state, error, received_at, processed_at FROM provider_deliveries WHERE connection_id = ? ORDER BY id DESC LIMIT ?').all(c.id, limit) as Row[]),
    };
  }

  async retryDelivery(actor: Actor, connection: string, id: number) {
    this.needAdmin(actor);
    const c = this.connRow(connection);
    const d = this.db.prepare('SELECT id FROM provider_deliveries WHERE id = ? AND connection_id = ?').get(id, c.id) as Row | undefined;
    if (!d) throw notFound('Delivery', String(id));
    await this.process(d.id);
    return this.deliveries(actor, connection, 1);
  }
}

function ordinal(n: number) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0])!;
}

/** Git trailers at the end of a commit message ("Key: value" lines in the last paragraph). */
export function trailers(message: string): Record<string, string> {
  const paras = message.trim().split(/\n\s*\n/);
  const last = paras.length > 1 ? paras[paras.length - 1]! : '';
  const out: Record<string, string> = {};
  for (const line of last.split('\n')) {
    const m = /^([A-Za-z][A-Za-z0-9-]{0,40}):\s+(.{1,200})$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

export { isSha };
