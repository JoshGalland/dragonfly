import { createHash, randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { afterCommit, tx, type DB } from './db.js';
import {
  ADMIN_LEVEL, CANONICAL_LINKS, DONE_RULES, DONE_STATUSES, LINK_INVERSE, OPEN_STATUSES, PRIORITIES, ROLES, SEVERITIES, WIP_STATUSES, WORKFLOW,
  defaultTicketType, rankSql, roleName, type DoneMode, type DoneRule, type LinkType, type Priority, type RoleName, type Scope, type Severity, type Status, type TicketType, type VERIFICATION_STATES, type WipMode,
} from './enums.js';
import { DfError, conflict, forbidden, invalid, notFound } from './errors.js';
import type * as S from './schemas.js';
import { SearchFilters, SearchQuery, TEST_OUTPUT_KEEP, TOKEN_MAX_DAYS } from './schemas.js';
import { parseCidr } from './ratelimit.js';
import type { OidcIdentity } from './oidc.js';
import { ChatService } from './chat.js';
import { ChatHub } from './chathub.js';
import { AttachmentService } from './attachments.js';
import { MARK_CLOSE, MARK_OPEN, ftsQuery, hasMark, parseSnippet } from './search.js';
import { FactoryService } from './factory.js';
import { SkillService } from './skills.js';
import { AskService } from './asks.js';
import { ProposalService } from './proposals.js';
import './curator.js';
import { CommsService } from './comms.js';
import { GitService } from './git/service.js';
import { RunService } from './runs/service.js';
import { abilitiesOf } from './runs/jobs.js';
import { SelfReporter } from './selfreport.js';
import { RecallService, hasRecall } from './recall.js';
import { KnowledgeService } from './knowledge.js';
import { lessonAdvice, parseLesson } from './lessons.js';
import { BrainService } from './brain.js';
import { oneLine } from './text.js';
import { compareVersions, failureSummary, insertFailure, isFailureReport, type FailureOutcome } from './failures.js';

/** An Idempotency-Key bound to the request it came with. */
export interface IdemKey {
  key: string;
  method: string;
  /** The route pattern, e.g. /api/v1/issues/:ref/notes. */
  route: string;
  /** SHA-256 of the route parameters and the parsed body, as canonical JSON (keys sorted). */
  hash: string;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

/** Bind an Idempotency-Key to its request; undefined when no key was sent. */
export function idemKey(key: string | undefined, method: string, route: string, params: unknown, body: unknown): IdemKey | undefined {
  if (key === undefined) return undefined;
  const hash = createHash('sha256').update(JSON.stringify(canonical({ params: params ?? {}, body: body ?? null }))).digest('hex');
  return { key, method: method.toUpperCase(), route, hash };
}

export interface Actor {
  id: number;
  username: string;
  kind: 'human' | 'agent';
  isAdmin: boolean;
  scopes: Scope[];
  /** How the request authenticated: an API token, or a Keycloak (OIDC) sign-in. */
  via: 'token' | 'sign-in';
  /** Set when the token is a run token (0.15.0): minted for one agent run, limited to its project and job. */
  run?: RunScope;
}

/** What a run token may reach: one project, and for a work run one issue. */
export interface RunScope {
  id: number;
  projectId: number;
  issueId: number | null;
  job: 'work' | 'dispatch' | 'scheduled';
  /** Named abilities (scheduled runs, DF-44): chat, plus any its job kind grants. Check with runAbility(). */
  abilities?: string[];
}

type Row = Record<string, any>;

/** Events version control writes itself: they never refresh the Dragonfly check (it wrote them). */
const GIT_EVENTS = new Set(['run_queued', 'run_started', 'run_finished', 'run_cancelled', 'branch_created', 'branch_archived', 'change_opened', 'change_updated', 'change_closed', 'change_merged', 'change_linked', 'change_commented', 'merge_queued', 'merge_failed', 'merge_gate_overridden', 'merged_outside', 'check_failed', 'branch_push_by_non_owner', 'resolve_on_merge_failed', 'review_import_failed', 'claimed', 'claim_renewed', 'claim_released']);

/** A non-fatal note on a successful call, e.g. resolving without a verified test or going past a WIP limit. */
export interface Warning {
  code: string;
  message: string;
  hint: string;
}

export interface Verification {
  state: (typeof VERIFICATION_STATES)[number];
  /** One line saying why, e.g. "1 of 2 tests failing". */
  detail: string;
  /** Tests that count (not retired). */
  tests: number;
  passing: number;
  failing: number;
  last_run_at: string | null;
  /** When the issue was last reopened; passes before this don't count. */
  reopened_at: string | null;
}
type In<T extends z.ZodTypeAny> = z.output<T>;

/** Where one Definition of Done rule applies: every issue (both lists empty), or issues with any of the tags or categories. */
export interface DoneRuleSetting {
  enabled: boolean;
  tags: string[];
  categories: string[];
}
/** One rule checked against one issue. */
export interface DoneCheck {
  rule: DoneRule;
  ok: boolean;
  detail: string;
}
/** An issue against its project's Definition of Done: the rules that apply to it, and whether they all pass. */
export interface DoneState {
  mode: DoneMode;
  rules: DoneCheck[];
  ok: boolean;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Derive a stable fingerprint from an error type and the top stack frames (line/column numbers stripped). */
export function fingerprintFromError(err: { type: string; stack?: string | undefined }): string {
  const frames = (err.stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(caused by|\.\.\.)/i.test(l))
    .filter((l) => /^at |\(|\.(kt|swift|java|ts|js|py)\b|0x[0-9a-f]+/i.test(l))
    .map((l) => l.replace(/:\d+(:\d+)?/g, '').replace(/0x[0-9a-f]+/gi, '0x').replace(/\s+/g, ' '))
    .slice(0, 5);
  return 'err:' + sha256([err.type.trim(), ...frames].join('\n')).slice(0, 32);
}

/** Waiting on you's "most important" list (DF-47): how many entries, and how much must wait before it is shown. */
const WAITING_TOP_MAX = 5;
const WAITING_TOP_MIN = 4;
const WAITING_PRIORITY_SCORE: Partial<Record<Priority, number>> = { immediate: 100, urgent: 70, high: 40, normal: 15, low: 5 };
const WAITING_SEVERITY_SCORE: Partial<Record<Severity, number>> = { block: 40, crash: 30, major: 15 };
const WAITING_PRIORITY_TEXT: Partial<Record<Priority, string>> = { immediate: 'Immediate priority', urgent: 'Urgent priority', high: 'High priority' };
const WAITING_SEVERITY_TEXT: Partial<Record<Severity, string>> = { block: 'Blocks work', crash: 'Crash', major: 'Major' };

/** What only a lesson note has: when to read it, and the later lesson that replaced it. */
const lessonFields = (n: Row) => (n.kind === 'lesson' ? { read_when: (n.read_when ?? '') as string, superseded_by: (n.superseded_by ?? null) as number | null } : {});

export class Service {
  /** Chat: channels, DMs, threads (src/chat.ts). */
  readonly chat: ChatService;
  /** Files and photos on messages, issues and notes (src/attachments.ts). */
  readonly attachments: AttachmentService;
  /** Skills agents load on demand, global or per project (src/skills.ts). */
  readonly skills: SkillService;
  /** Questions to one person on a ticket, and @mentions in notes (src/asks.ts). */
  readonly asks: AskService;
  /** check_in, the inbox notice and the unread list (DF-41). */
  readonly comms: CommsService;
  /** The Factory view: a project's work as a flow (src/factory.ts). buildApp gives it a GitHub client. */
  factory: FactoryService;
  /** Version control: repos, branches per issue, changes, the merge queue (src/git/service.ts). */
  readonly git: GitService;
  /** Agent runs: runners, runs, run tokens, the assigner (src/runs/service.ts). */
  readonly runs: RunService;
  /** Skill change proposals: suggested, then decided by a person (src/proposals.ts). */
  readonly proposals: ProposalService;
  /** Dragonfly filing its own failures as tickets (src/selfreport.ts). Off until buildApp names a project. */
  readonly selfReport: SelfReporter;
  /** What the project already learned that bears on a ticket: related fixed tickets and lessons (src/recall.ts). */
  readonly recall: RecallService;
  /** The Brain: pages, decisions, lessons and findings, their review, and one search over everything (src/brain.ts). */
  readonly brain: BrainService;
  /** Who edits knowledge directly, the log of changes, and tags (src/knowledge.ts). */
  readonly knowledge: KnowledgeService;

  constructor(
    private db: DB,
    private now: () => Date = () => new Date(),
    hub: ChatHub = new ChatHub(),
  ) {
    this.chat = new ChatService(db, now, this, hub);
    this.attachments = new AttachmentService(db, now, this);
    this.skills = new SkillService(db, now, this);
    this.asks = new AskService(db, now, this);
    this.comms = new CommsService(db, now, this);
    this.factory = new FactoryService(db, now, this);
    this.git = new GitService(db, now, this);
    this.runs = new RunService(db, now, this);
    this.proposals = new ProposalService(db, now, this);
    this.selfReport = new SelfReporter(db, now, this);
    this.brain = new BrainService(db, now, this);
    this.knowledge = new KnowledgeService(db, this);
    this.recall = new RecallService(db, this);
  }

  private ts() {
    return this.now().toISOString();
  }

  // ---------------------------------------------------------------- auth

  authenticate(token: string | undefined): Actor {
    if (!token) throw new DfError(401, 'UNAUTHENTICATED', 'Missing bearer token', 'Send "Authorization: Bearer dfly_..." with an API token.');
    const row = this.db
      .prepare(
        `SELECT t.id AS token_id, t.scopes, t.expires_at, t.revoked_at, t.run_id, u.* FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?`,
      )
      .get(sha256(token)) as Row | undefined;
    const now = this.ts();
    if (!row || row.revoked_at || row.disabled || (row.expires_at && row.expires_at < now))
      throw new DfError(401, 'UNAUTHENTICATED', 'Token is invalid, expired or revoked', 'Ask an admin for a new token.');
    const run = row.run_id ? this.runScope(row.run_id) : undefined;
    if (row.run_id && !run) throw new DfError(401, 'UNAUTHENTICATED', 'This run has ended, so its token no longer works', 'Run tokens last only as long as their run.');
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.token_id);
    return {
      id: row.id, username: row.username, kind: row.kind, isAdmin: run ? false : !!row.is_admin, scopes: JSON.parse(row.scopes), via: 'token',
      ...(run ? { run } : {}),
    };
  }

  /** A live run's scope, for its token; undefined once the run has ended. */
  private runScope(runId: number): RunScope | undefined {
    const r = this.db
      .prepare("SELECT r.id, r.project_id, r.issue_id, r.job, s.kind FROM runs r LEFT JOIN run_schedules s ON s.id = r.schedule_id WHERE r.id = ? AND r.state IN ('queued','starting','running')")
      .get(runId) as Row | undefined;
    if (!r) return undefined;
    if (r.job === 'scheduled') return { id: r.id, projectId: r.project_id, issueId: null, job: 'scheduled', abilities: abilitiesOf(r.kind) };
    return { id: r.id, projectId: r.project_id, issueId: r.issue_id ?? null, job: r.job === 'dispatch' ? 'dispatch' : 'work' };
  }

  /** Refuse a run token (0.15.0): runs can't create tokens, change settings or merge. */
  refuseRunToken(actor: Actor, what: string) {
    if (actor.run) throw forbidden(`A run's token can't ${what}`, 'Runs work on one ticket and hand it on with a change and a review request; a person does the rest.');
  }

  /**
   * Map a verified sign-in identity (issuer + subject) to a Dragonfly user. The first sign-in creates a human user
   * with no project roles (default deny); an admin grants roles afterwards. Signed-in users get read and write,
   * plus admin when the user is an administrator.
   */
  actorForIdentity(id: OidcIdentity): Actor {
    const now = this.ts();
    const found = this.db
      .prepare('SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ?')
      .get(id.issuer, id.subject) as Row | undefined;
    let user = found;
    if (user) this.db.prepare('UPDATE user_identities SET last_seen_at = ?, email = COALESCE(?, email) WHERE issuer = ? AND subject = ?').run(now, id.email ?? null, id.issuer, id.subject);
    else {
      user = tx(this.db, () => {
        const base = (id.username ?? id.email?.split('@')[0] ?? 'user')
          .replace(/[^a-zA-Z0-9._-]/g, '-')
          .replace(/^[^a-zA-Z0-9]+/, '')
          .slice(0, 56) || 'user';
        let username = base.length >= 2 ? base : `${base}-user`;
        for (let n = 2; this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(username); n++) username = `${base}-${n}`;
        this.db
          .prepare('INSERT INTO users (username, display_name, kind, is_admin, created_at) VALUES (?, ?, ?, 0, ?)')
          .run(username, id.name ?? username, 'human', now);
        const u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as Row;
        this.db
          .prepare('INSERT INTO user_identities (issuer, subject, user_id, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id.issuer, id.subject, u.id, id.email ?? null, now, now);
        return u;
      });
    }
    if (user!.disabled) throw new DfError(401, 'UNAUTHENTICATED', 'This user is disabled', 'Ask an admin to re-enable your account.');
    const isAdmin = !!user!.is_admin;
    return { id: user!.id, username: user!.username, kind: user!.kind, isAdmin, scopes: isAdmin ? ['read', 'write', 'admin'] : ['read', 'write'], via: 'sign-in' };
  }

  /**
   * Re-check a long-lived caller (an open chat stream) against the database: null when its token was revoked or
   * expired, or the user disabled; otherwise the actor with current admin status and scopes.
   */
  refreshActor(actor: Actor, token: string | undefined): Actor | null {
    const now = this.ts();
    if (actor.via === 'token') {
      if (!token) return null;
      const row = this.db
        .prepare('SELECT t.scopes, t.expires_at, t.revoked_at, t.run_id, u.id, u.is_admin, u.disabled FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?')
        .get(sha256(token)) as Row | undefined;
      if (!row || row.id !== actor.id || row.revoked_at || row.disabled || (row.expires_at && row.expires_at < now)) return null;
      if (row.run_id && !this.runScope(row.run_id)) return null;
      return { ...actor, isAdmin: row.run_id ? false : !!row.is_admin, scopes: JSON.parse(row.scopes) };
    }
    const u = this.db.prepare('SELECT is_admin, disabled FROM users WHERE id = ?').get(actor.id) as Row | undefined;
    if (!u || u.disabled) return null;
    const isAdmin = !!u.is_admin;
    return { ...actor, isAdmin, scopes: isAdmin ? ['read', 'write', 'admin'] : ['read', 'write'] };
  }

  /** Local admin command: make a user an administrator. */
  grantAdmin(username: string) {
    const u = this.userByName(username);
    this.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(u.id);
    return this.userDto(this.userByName(username));
  }

  /** Local admin command: block an IP or range (CIDR) from the whole site, for `days` or until lifted. */
  blockIp(cidr: string, days?: number, reason = '') {
    const c = parseCidr(cidr);
    if (!c) throw invalid('ip', `'${cidr}' is not an IP address or range`, 'Use e.g. 203.0.113.7, 203.0.113.0/24 or 2001:db8::/48.');
    if (days !== undefined && (!Number.isInteger(days) || days < 1)) throw invalid('days', 'Days must be a whole number of 1 or more');
    const norm = c.prefix === (c.type === 'ipv4' ? 32 : 128) ? c.address : `${c.address}/${c.prefix}`;
    const until = days ? new Date(this.now().getTime() + days * 86400_000).toISOString() : null;
    const r = this.db.prepare('INSERT INTO ip_blocks (cidr, reason, until, created_at) VALUES (?, ?, ?, ?)').run(norm, reason, until, this.ts());
    return { id: Number(r.lastInsertRowid), ip: norm, reason, until };
  }

  /** Local admin command: lift every active block on exactly this IP or range. */
  unblockIp(cidr: string) {
    const c = parseCidr(cidr);
    if (!c) throw invalid('ip', `'${cidr}' is not an IP address or range`);
    const norm = c.prefix === (c.type === 'ipv4' ? 32 : 128) ? c.address : `${c.address}/${c.prefix}`;
    const r = this.db.prepare('UPDATE ip_blocks SET lifted_at = ? WHERE cidr = ? AND lifted_at IS NULL').run(this.ts(), norm);
    return { ip: norm, lifted: Number(r.changes) };
  }

  /** Local admin command: blocks still in force. */
  listIpBlocks() {
    return this.db
      .prepare('SELECT id, cidr AS ip, reason, until, created_at FROM ip_blocks WHERE lifted_at IS NULL AND (until IS NULL OR until > ?) ORDER BY id')
      .all(this.ts());
  }

  /** Local admin command: set a user's role on a project, without an acting user. */
  setRole(username: string, projectKey: string, role: RoleName) {
    if (!(role in ROLES)) throw invalid('role', `Unknown role '${role}'`, `Use one of: ${Object.keys(ROLES).join(', ')}`);
    const u = this.userByName(username);
    const p = this.db.prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE').get(projectKey) as Row | undefined;
    if (!p) throw notFound('Project', projectKey);
    this.db
      .prepare('INSERT INTO memberships (project_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role')
      .run(p.id, u.id, ROLES[role]);
    this.event({ id: u.id, username: u.username, kind: u.kind, isAdmin: !!u.is_admin, scopes: [], via: 'token' }, p.id, null, 'member_set', 'role', null, role, {
      username: u.username, via: 'cli',
    });
    return { username: u.username, project: p.key, role };
  }

  /** Throw 403 unless the actor's token carries this scope. */
  need(actor: Actor, scope: Scope) {
    if (!actor.scopes.includes(scope))
      throw forbidden(`This token lacks the "${scope}" scope`, `Create a token with scopes including "${scope}".`);
  }

  private needAdmin(actor: Actor) {
    this.need(actor, 'admin');
    if (!actor.isAdmin) throw forbidden('Only administrators can do this');
  }

  /** Effective role per project id. Membership of a parent project carries down to subprojects. */
  roles(actor: Actor): Map<number, number> {
    if (actor.run) return this.runRoles(actor);
    const projects = this.db.prepare('SELECT id, parent_id FROM projects').all() as Row[];
    const out = new Map<number, number>();
    if (actor.isAdmin) {
      for (const p of projects) out.set(p.id, ADMIN_LEVEL);
      return out;
    }
    const direct = new Map<number, number>();
    for (const m of this.db.prepare('SELECT project_id, role FROM memberships WHERE user_id = ?').all(actor.id) as Row[])
      direct.set(m.project_id, m.role);
    const parent = new Map(projects.map((p) => [p.id as number, p.parent_id as number | null]));
    for (const p of projects) {
      let level = 0;
      for (let id: number | null | undefined = p.id, hops = 0; id && hops < 50; id = parent.get(id), hops++)
        level = Math.max(level, direct.get(id) ?? 0);
      if (level > 0) out.set(p.id, level);
    }
    return out;
  }

  /**
   * A run token sees only its run's project, with the user's role there, capped: developer for a work run (it can't
   * manage the project), updater for a dispatch run (the assigner reads, comments and tags, and never codes), viewer
   * for a scheduled run (it reads; its chat ability lets it post, see runs/jobs.ts).
   */
  private runRoles(actor: Actor): Map<number, number> {
    const run = actor.run!;
    const { run: _r, ...plain } = actor;
    const level = this.roles({ ...plain, isAdmin: false }).get(run.projectId) ?? 0;
    const cap = run.job === 'dispatch' ? ROLES.updater : run.job === 'scheduled' ? ROLES.viewer : ROLES.developer;
    return level > 0 ? new Map([[run.projectId, Math.min(level, cap)]]) : new Map();
  }

  private roleOn(actor: Actor, projectId: number) {
    return this.roles(actor).get(projectId) ?? 0;
  }

  private requireRole(actor: Actor, projectId: number, role: RoleName, action: string) {
    const have = this.roleOn(actor, projectId);
    if (have < ROLES[role])
      throw forbidden(
        `You need the ${role} role on this project to ${action}`,
        have ? `Your role is ${roleName(have)}. Ask a project manager to raise it.` : 'You are not a member of this project.',
      );
  }

  // ---------------------------------------------------------------- users & tokens

  private userDto(u: Row) {
    return { username: u.username, display_name: u.display_name, kind: u.kind, is_admin: !!u.is_admin };
  }

  me(actor: Actor) {
    const roles = this.roles(actor);
    const projects = this.db.prepare('SELECT id, key FROM projects').all() as Row[];
    return {
      ...this.userDto(this.db.prepare('SELECT * FROM users WHERE id = ?').get(actor.id) as Row),
      scopes: actor.scopes,
      projects: (() => {
        const fns = this.skills.functionsByProject(actor.id);
        return projects.filter((p) => roles.has(p.id)).map((p) => ({ key: p.key, role: roleName(roles.get(p.id)!), functions: fns.get(p.id) ?? [] }));
      })(),
    };
  }

  listUsers(actor: Actor) {
    this.need(actor, 'read');
    return (this.db.prepare('SELECT * FROM users WHERE disabled = 0 ORDER BY username').all() as Row[]).map((u) => this.userDto(u));
  }

  createUser(actor: Actor | null, input: In<typeof S.CreateUser>) {
    if (actor) this.needAdmin(actor);
    if (this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(input.username))
      throw conflict('USERNAME_TAKEN', `User '${input.username}' already exists`, 'Pick another username.');
    this.db
      .prepare('INSERT INTO users (username, display_name, kind, is_admin, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.username, input.display_name ?? input.username, input.kind, input.is_admin ? 1 : 0, this.ts());
    return this.userDto(this.db.prepare('SELECT * FROM users WHERE username = ?').get(input.username) as Row);
  }

  userByName(name: string): Row {
    const u = this.db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0').get(name) as Row | undefined;
    if (!u) throw notFound('User', name, 'List users with GET /api/v1/users.');
    return u;
  }

  /**
   * Create an API token. Over the API this needs a web sign-in or an admin token, so a leaked token can't mint
   * siblings that outlive its revocation. The local CLI (actor null) is unrestricted.
   */
  createToken(actor: Actor | null, input: Omit<In<typeof S.CreateToken>, 'expires_in_days'> & { expires_in_days?: number }) {
    let user: Row;
    if (!actor) user = this.userByName(input.username!);
    else {
      this.refuseRunToken(actor, 'create tokens');
      if (input.scopes.includes('runner')) {
        // A runner token is made for a runner user by an administrator, and holds nothing but the runner scope.
        this.needAdmin(actor);
        if (input.scopes.length !== 1) throw invalid('scopes', 'A runner token holds only the runner scope', 'Use scopes ["runner"].');
      }
      if (actor.via === 'token' && !(actor.isAdmin && actor.scopes.includes('admin')))
        throw forbidden(
          'API tokens can only be created from a web sign-in or with an admin token',
          'Sign in to the Dragonfly web app and create the token on your Account page, or ask an administrator. On the server, `dragonfly token` also works.',
        );
      this.need(actor, 'write');
      user = input.username ? this.userByName(input.username) : (this.db.prepare('SELECT * FROM users WHERE id = ?').get(actor.id) as Row);
      if (user.id !== actor.id) this.needAdmin(actor);
      if (input.scopes.includes('admin') && !actor.isAdmin) throw forbidden('Only administrators can grant the admin scope');
      const over = input.scopes.filter((s) => s !== 'runner' && !actor.scopes.includes(s));
      if (over.length) throw forbidden(`You can't grant scopes you don't hold: ${over.join(', ')}`);
    }
    const token = 'dfly_' + randomBytes(32).toString('base64url');
    const days = input.expires_in_days ?? TOKEN_MAX_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > TOKEN_MAX_DAYS)
      throw invalid('expires_in_days', `Tokens expire after 1 to ${TOKEN_MAX_DAYS} days`, `Use at most ${TOKEN_MAX_DAYS} (12 months).`);
    const expires = new Date(this.now().getTime() + days * 86400_000).toISOString();
    const r = this.db
      .prepare('INSERT INTO api_tokens (user_id, name, hash, scopes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(user.id, input.name, sha256(token), JSON.stringify(input.scopes), expires, this.ts());
    return { id: Number(r.lastInsertRowid), username: user.username, name: input.name, scopes: input.scopes, expires_at: expires, token };
  }

  listTokens(actor: Actor) {
    this.need(actor, 'read');
    return (
      this.db
        .prepare('SELECT id, name, scopes, expires_at, revoked_at, last_used_at, created_at FROM api_tokens WHERE user_id = ? ORDER BY id')
        .all(actor.id) as Row[]
    ).map((t) => ({ ...t, scopes: JSON.parse(t.scopes) }));
  }

  /** Revoking marks the token unusable; nothing is deleted. */
  revokeToken(actor: Actor, id: number) {
    this.need(actor, 'write');
    const t = this.db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as Row | undefined;
    if (!t || (t.user_id !== actor.id && !actor.isAdmin)) throw notFound('Token', String(id));
    this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(this.ts(), id);
    this.git.revokeFor(t.user_id, id);
    return { id, revoked: true };
  }

  // ---------------------------------------------------------------- projects

  private projectByKey(actor: Actor, key: string, min: RoleName = 'viewer'): Row {
    const p = this.db.prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE').get(key) as Row | undefined;
    if (!p || !this.roles(actor).has(p.id)) throw notFound('Project', key, 'List your projects with GET /api/v1/projects.');
    this.requireRole(actor, p.id, min, 'do this');
    return p;
  }

  /** A project row the actor can see (404 otherwise), for services outside this class (the Factory view). */
  projectFor(actor: Actor, key: string): Row {
    this.need(actor, 'read');
    return this.projectByKey(actor, key);
  }

  /** The actor's role level on a project (0 when none). */
  roleLevel(actor: Actor, projectId: number): number {
    return this.roleOn(actor, projectId);
  }

  /**
   * The Definition of Done check and sign-off state of some of a project's issues, by number, as their issue pages show
   * them (for the Factory view). The caller has already checked the actor can see the project.
   */
  qualityOf(projectId: number, numbers: number[]): Map<number, { done: DoneState; signoff: ReturnType<Service['signoffState']> }> {
    const out = new Map<number, { done: DoneState; signoff: ReturnType<Service['signoffState']> }>();
    if (!numbers.length) return out;
    const rows = this.db
      .prepare(`${this.issueSelect} WHERE i.project_id = ? AND i.number IN (SELECT value FROM json_each(?))`)
      .all(projectId, JSON.stringify([...new Set(numbers)])) as Row[];
    const cycles = this.cycleStarts(rows);
    const tests = this.testRowsFor(rows.map((r) => r.id as number));
    for (const row of rows) {
      const cycle = cycles.get(row.id)!;
      const verification = this.verification(row, tests.get(row.id) ?? [], cycle);
      out.set(row.number as number, { done: this.doneCheck(row, verification, cycle), signoff: this.signoffState(row, cycle) });
    }
    return out;
  }

  listProjects(actor: Actor) {
    this.need(actor, 'read');
    const roles = this.roles(actor);
    const rows = this.db
      .prepare(
        `SELECT p.*, pp.key AS parent_key,
          (SELECT count(*) FROM issues i WHERE i.project_id = p.id AND i.status IN (${OPEN_STATUSES.map(() => '?').join(',')})) AS open_issues
         FROM projects p LEFT JOIN projects pp ON pp.id = p.parent_id ORDER BY p.key`,
      )
      .all(...OPEN_STATUSES) as Row[];
    return rows
      .filter((p) => roles.has(p.id))
      .map((p) => ({
        key: p.key, name: p.name, description: p.description, parent: p.parent_key ?? null, archived: !!p.archived,
        open_issues: p.open_issues, your_role: roleName(roles.get(p.id)!),
      }));
  }

  createProject(actor: Actor, input: In<typeof S.CreateProject>) {
    this.needAdmin(actor);
    if (this.db.prepare('SELECT 1 FROM projects WHERE key = ?').get(input.key))
      throw conflict('PROJECT_EXISTS', `Project ${input.key} already exists`, 'Pick another key.');
    const parent = input.parent ? this.projectByKey(actor, input.parent) : null;
    tx(this.db, () => {
      const r = this.db
        .prepare('INSERT INTO projects (key, name, description, parent_id, done_rules, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(input.key, input.name, input.description, parent?.id ?? null, JSON.stringify({ tests_verified: {}, lesson_recorded: {} }), this.ts());
      this.chat.createProjectChannel(Number(r.lastInsertRowid), input.key, input.name);
    });
    return this.getProject(actor, input.key);
  }

  updateProject(actor: Actor, key: string, input: In<typeof S.UpdateProject>) {
    this.need(actor, 'write');
    this.refuseRunToken(actor, 'change project settings');
    const p = this.projectByKey(actor, key, 'manager');
    for (const [field, what] of [['working_agreement', 'the working agreement'], ['done', 'the Definition of Done'], ['signoff', 'the sign-off settings']] as const)
      if (input[field] !== undefined) this.knowledge.requirePersonWhereDirect(actor, p, what);
    tx(this.db, () => {
      this.db
        .prepare('UPDATE projects SET name = COALESCE(?, name), description = COALESCE(?, description), archived = COALESCE(?, archived) WHERE id = ?')
        .run(input.name ?? null, input.description ?? null, input.archived === undefined ? null : input.archived ? 1 : 0, p.id);
      // Flow settings: each change is recorded as a project event.
      const before = this.flowSettings(p);
      if (input.wip_limits) {
        const limits: Record<string, number> = { ...before.wip_limits };
        for (const [status, n] of Object.entries(input.wip_limits)) {
          if (n === null || n === undefined) delete limits[status];
          else limits[status] = n;
        }
        const ordered = Object.fromEntries(WIP_STATUSES.filter((st) => limits[st] !== undefined).map((st) => [st, limits[st]!]));
        if (JSON.stringify(ordered) !== JSON.stringify(before.wip_limits)) {
          this.db.prepare('UPDATE projects SET wip_limits = ? WHERE id = ?').run(JSON.stringify(ordered), p.id);
          this.event(actor, p.id, null, 'project_updated', 'wip_limits', before.wip_limits, ordered);
        }
      }
      if (input.wip_mode && input.wip_mode !== before.wip_mode) {
        this.db.prepare('UPDATE projects SET wip_mode = ? WHERE id = ?').run(input.wip_mode, p.id);
        this.event(actor, p.id, null, 'project_updated', 'wip_mode', before.wip_mode, input.wip_mode);
      }
      if (input.require_ready !== undefined && input.require_ready !== before.require_ready) {
        this.db.prepare('UPDATE projects SET require_ready = ? WHERE id = ?').run(input.require_ready ? 1 : 0, p.id);
        this.event(actor, p.id, null, 'project_updated', 'require_ready', String(before.require_ready), String(input.require_ready));
      }
      if (input.knowledge_edits !== undefined && input.knowledge_edits !== p.knowledge_edits) {
        this.knowledge.requirePerson(actor);
        this.db.prepare('UPDATE projects SET knowledge_edits = ? WHERE id = ?').run(input.knowledge_edits, p.id);
        this.event(actor, p.id, null, 'project_updated', 'knowledge_edits', p.knowledge_edits, input.knowledge_edits);
      }
      this.updateQuality(actor, p, input);
      // GitHub repository for the Factory view: "" or null removes it.
      for (const f of ['github_repo', 'github_default_branch'] as const) {
        if (input[f] === undefined) continue;
        const v = input[f] ? input[f] : null;
        if (v === (p[f] ?? null)) continue;
        this.db.prepare(`UPDATE projects SET ${f} = ? WHERE id = ?`).run(v, p.id);
        this.event(actor, p.id, null, 'project_updated', f, p[f] ?? null, v);
      }
      const wa = input.working_agreement;
      if (!wa) return;
      // One event per changed part, carrying the old and new text, so earlier agreements are never lost.
      const changed = (['instructions', 'definition_of_done', 'no_go_areas'] as const).filter((f) => wa[f] !== undefined && wa[f] !== p[f]);
      if (!changed.length) return;
      const now = this.ts();
      for (const f of changed) {
        this.db.prepare(`UPDATE projects SET ${f} = ? WHERE id = ?`).run(wa[f]!, p.id);
        this.event(actor, p.id, null, 'agreement_updated', f, p[f], wa[f]);
      }
      this.db.prepare('UPDATE projects SET agreement_updated_at = ?, agreement_updated_by = ? WHERE id = ?').run(now, actor.id, p.id);
    });
    return this.getProject(actor, key);
  }

  /** A project's flow settings: WIP limits per column, warn or enforce, and the Ready gate. */
  private flowSettings(p: Row): { wip_limits: Record<string, number>; wip_mode: WipMode; require_ready: boolean } {
    let limits: Record<string, number> = {};
    try {
      limits = JSON.parse(p.wip_limits ?? '{}');
    } catch {
      limits = {};
    }
    return { wip_limits: limits, wip_mode: p.wip_mode === 'enforce' ? 'enforce' : 'warn', require_ready: !!p.require_ready };
  }

  /** Open issues per status in one project (the project's own issues, not its subprojects'). */
  private columnCounts(projectId: number): Record<string, number> {
    const rows = this.db.prepare('SELECT status, count(*) AS n FROM issues WHERE project_id = ? GROUP BY status').all(projectId) as Row[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n as number]));
  }

  /** Flow settings plus each open column's count against its limit: what the board shows in its column headers. */
  private flow(p: Row) {
    const settings = this.flowSettings(p);
    const counts = this.columnCounts(p.id);
    return {
      ...settings,
      columns: WIP_STATUSES.map((status) => {
        const count = counts[status] ?? 0;
        const limit = settings.wip_limits[status] ?? null;
        return { status, count, limit, full: limit !== null && count >= limit, over: limit !== null && count > limit };
      }),
    };
  }

  /**
   * Check a move of one issue into a board column against the project's WIP limit. Returns a warning when the move
   * takes the column past its limit. When the project enforces its limits and the actor is an agent, the move is
   * refused instead, unless enforceable is false (moves that must never be trapped, such as review decisions).
   */
  private wipCheck(actor: Actor, project: Row, to: Status, enforceable = true): Warning | null {
    const { wip_limits, wip_mode } = this.flowSettings(project);
    const limit = wip_limits[to];
    if (limit === undefined) return null;
    const count = this.columnCounts(project.id)[to] ?? 0;
    if (count < limit) return null;
    const where = `${project.key} ${to}`;
    if (enforceable && wip_mode === 'enforce' && actor.kind === 'agent')
      throw conflict(
        'WIP_LIMIT',
        `The ${where} column is full (${count} of ${limit}), and ${project.key} enforces its WIP limits for agents`,
        to === 'review'
          ? 'Review or finish work already in review first (next_issue with job "review"), or ask a project manager to raise the limit.'
          : `Finish work already in ${to} first, review someone else's work (next_issue with job "review"), or ask a project manager to raise the limit.`,
        { status: to, count, limit },
      );
    return {
      code: 'WIP_LIMIT_EXCEEDED',
      message: `The ${where} column is now over its WIP limit (${count + 1} of ${limit})`,
      hint: 'Finish or review work in that column before starting more.',
    };
  }

  /** Record a project-level event (no issue), e.g. a skill change. */
  projectEvent(actor: Actor, projectId: number, type: string, field: string | null, oldV: unknown, newV: unknown, data?: unknown) {
    this.event(actor, projectId, null, type, field, oldV, newV, data);
  }

  getProject(actor: Actor, key: string) {
    this.need(actor, 'read');
    const p = this.projectByKey(actor, key);
    const roles = this.roles(actor);
    return {
      key: p.key,
      name: p.name,
      description: p.description,
      archived: !!p.archived,
      parent: p.parent_id ? (this.db.prepare('SELECT key FROM projects WHERE id = ?').get(p.parent_id) as Row).key : null,
      subprojects: (this.db.prepare('SELECT key FROM projects WHERE parent_id = ? ORDER BY key').all(p.id) as Row[]).map((s) => s.key),
      your_role: roleName(roles.get(p.id)!),
      /** Your functions here (lead, web...): skills whose audience names one of them apply to you. */
      your_functions: this.skills.functionsOn(actor.id, p.id),
      categories: (this.db.prepare('SELECT name FROM categories WHERE project_id = ? ORDER BY name').all(p.id) as Row[]).map((c) => c.name),
      versions: (this.db.prepare('SELECT name, description, released, released_at FROM versions WHERE project_id = ? ORDER BY id').all(p.id) as Row[]).map(
        (v) => ({ name: v.name, description: v.description, released: !!v.released, released_at: v.released_at }),
      ),
      members: (
        this.db.prepare('SELECT u.username, u.kind, m.role, m.functions FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.username').all(p.id) as Row[]
      ).map((m) => ({ username: m.username, kind: m.kind, role: roleName(m.role), functions: SkillService.functionsOf(m) })),
      vocabulary: { statuses: Object.keys(WORKFLOW), severities: SEVERITIES, priorities: PRIORITIES },
      flow: this.flow(p),
      working_agreement: {
        instructions: p.instructions as string,
        definition_of_done: p.definition_of_done as string,
        no_go_areas: p.no_go_areas as string,
        updated_at: (p.agreement_updated_at ?? null) as string | null,
        updated_by: p.agreement_updated_by ? ((this.db.prepare('SELECT username FROM users WHERE id = ?').get(p.agreement_updated_by) as Row | undefined)?.username ?? null) : null,
      },
      /** Skills that apply to this project (its own and global ones); fetch one with GET /api/v1/skills/:id. */
      skills: this.skills.summaryFor(actor, p.key),
      /** direct: developers, agents included, change skills and Brain entries at once; review: managers do, and edits to reviewed entries wait. */
      knowledge_edits: this.knowledge.mode(p.id),
      /** Definition of Done checked by the server (the working agreement's definition_of_done is the human description). */
      done: this.qualitySettings(p).done,
      /** Issues with these tags or categories need a person's sign-off before an agent resolves or closes them. */
      signoff: { ...this.qualitySettings(p).signoff, approvers: this.signoffApprovers(p.id).map((u) => u.username as string) },
      /** The GitHub repository the Factory view reads (read-only), if set. */
      github: { repo: (p.github_repo ?? null) as string | null, default_branch: (p.github_default_branch ?? null) as string | null },
    };
  }

  setMember(actor: Actor, key: string, input: In<typeof S.SetMember>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    this.knowledge.requirePersonWhereDirect(actor, p, "members' roles and functions");
    const u = this.userByName(input.username);
    tx(this.db, () => {
      if (input.role !== undefined) {
        const level = ROLES[input.role];
        if (level > this.roleOn(actor, p.id)) throw forbidden("You can't grant a role above your own");
        this.db
          .prepare('INSERT INTO memberships (project_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role')
          .run(p.id, u.id, level);
        this.event(actor, p.id, null, 'member_set', 'role', null, input.role, { username: u.username });
      } else if (!this.db.prepare('SELECT 1 FROM memberships WHERE project_id = ? AND user_id = ?').get(p.id, u.id))
        throw invalid('role', `${u.username} is not a member of ${p.key}`, 'Give a role as well to add them.');
      if (input.functions !== undefined) this.skills.setMemberFunctions(actor, p.id, u, input.functions);
    });
    return this.getProject(actor, key).members;
  }

  addCategory(actor: Actor, key: string, input: In<typeof S.AddCategory>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    this.db.prepare('INSERT INTO categories (project_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING').run(p.id, input.name);
    return this.getProject(actor, key).categories;
  }

  addVersion(actor: Actor, key: string, input: In<typeof S.AddVersion>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    if (this.db.prepare('SELECT 1 FROM versions WHERE project_id = ? AND name = ?').get(p.id, input.name))
      throw conflict('VERSION_EXISTS', `Version ${input.name} already exists in ${p.key}`, 'Update it with PATCH instead.');
    this.db
      .prepare('INSERT INTO versions (project_id, name, description, released, released_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.id, input.name, input.description, input.released ? 1 : 0, input.released ? this.ts() : null, this.ts());
    return this.getProject(actor, key).versions;
  }

  updateVersion(actor: Actor, key: string, name: string, input: In<typeof S.UpdateVersion>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    const v = this.versionId(p, name);
    const cur = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(v) as Row;
    const released = input.released ?? !!cur.released;
    this.db
      .prepare('UPDATE versions SET description = ?, released = ?, released_at = ? WHERE id = ?')
      .run(input.description ?? cur.description, released ? 1 : 0, released ? (cur.released_at ?? this.ts()) : null, v);
    return this.getProject(actor, key).versions;
  }

  private categoryId(p: Row, name: string | null | undefined) {
    if (name == null) return null;
    const c = this.db.prepare('SELECT id FROM categories WHERE project_id = ? AND name = ?').get(p.id, name) as Row | undefined;
    if (!c) {
      const all = (this.db.prepare('SELECT name FROM categories WHERE project_id = ?').all(p.id) as Row[]).map((r) => r.name);
      throw invalid('category', `Category '${name}' doesn't exist in ${p.key}`, all.length ? `Use one of: ${all.join(', ')}` : 'This project has no categories; omit the field.');
    }
    return c.id as number;
  }

  private versionId(p: Row, name: string | null | undefined, field = 'version') {
    if (name == null) return null;
    const v = this.db.prepare('SELECT id FROM versions WHERE project_id = ? AND name = ?').get(p.id, name) as Row | undefined;
    if (!v) {
      const all = (this.db.prepare('SELECT name FROM versions WHERE project_id = ?').all(p.id) as Row[]).map((r) => r.name);
      throw invalid(field, `Version '${name}' doesn't exist in ${p.key}`, all.length ? `Use one of: ${all.join(', ')}` : 'This project has no versions yet.');
    }
    return v.id as number;
  }

  private handlerId(actor: Actor, p: Row, name: string | null | undefined) {
    if (name == null) return null;
    const u = this.userByName(name === 'me' ? actor.username : name);
    const asActor: Actor = { id: u.id, username: u.username, kind: u.kind, isAdmin: !!u.is_admin, scopes: ['read'], via: 'token' };
    if (this.roleOn(asActor, p.id) < ROLES.developer)
      throw invalid('handler', `${u.username} lacks the developer role needed to handle tickets in ${p.key}`, 'Handlers need the developer role on the project.');
    return u.id as number;
  }

  // ---------------------------------------------------------------- events & idempotency

  private event(actor: Actor, projectId: number, issueId: number | null, type: string, field: string | null = null, oldV: unknown = null, newV: unknown = null, data?: unknown) {
    const str = (v: unknown) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));
    this.db
      .prepare('INSERT INTO events (issue_id, project_id, actor_id, type, field, old_value, new_value, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(issueId, projectId, actor.id, type, field, str(oldV), str(newV), data === undefined ? null : JSON.stringify(data), this.ts());
    // Anything that can move an issue's merge gate (reviews, tests, docs, sign-off, fields) refreshes the Dragonfly check.
    if (issueId !== null && !GIT_EVENTS.has(type)) {
      const id = issueId;
      afterCommit(() => this.git.issueChanged(id));
    }
  }

  // ---------------------------------------------------------------- helpers for agent runs (src/runs/service.ts)

  /** An issue row the actor can see (404 otherwise), with the actor's role and the project row. */
  issueFor(actor: Actor, ref: string): { row: Row; role: number; project: Row } {
    return this.issueRow(actor, ref);
  }

  /** An event on an issue (or the project when issueId is null) about an agent run. */
  runEvent(actor: Actor, projectId: number, issueId: number | null, type: string, data: Record<string, unknown>) {
    this.event(actor, projectId, issueId, type, null, null, null, data);
  }

  /** The actor for a user row, with read and write (the server acting as a run's agent user, or for a runner). */
  actorForUser(u: Row): Actor {
    return { id: u.id, username: u.username, kind: u.kind, isAdmin: false, scopes: ['read', 'write'], via: 'token' };
  }

  /** Add a note as the actor, without role checks (the caller has checked). */
  noteAs(actor: Actor, issue: { id: number; project_id: number }, kind: string, body: string) {
    const id = this.insertNote(actor, issue, kind, 'public', body);
    this.touchUpdated(issue.id);
    return id;
  }

  /** Add one tag to an issue as the actor (recorded as tag_added); no role check. */
  /**
   * After an agent run that opened no change: put the issue's status and handler back to what they were before the
   * run claimed it, but only if both are still what the run's claim set (nobody changed them meanwhile).
   * Returns whether it restored anything.
   */
  restoreAfterRun(actor: Actor, issueId: number, prior: { status: string; handler_id: number | null }, set: { status: string; handler_id: number | null }): boolean {
    const row = this.db
      .prepare('SELECT i.*, h.username AS handler FROM issues i LEFT JOIN users h ON h.id = i.handler_id WHERE i.id = ?')
      .get(issueId) as Record<string, any> | undefined;
    if (!row) return false;
    if (row.status !== set.status || (row.handler_id ?? null) !== (set.handler_id ?? null)) return false;
    if (row.claim_user_id && row.claim_expires_at > this.ts()) return false;
    let changed = false;
    if ((prior.handler_id ?? null) !== (row.handler_id ?? null)) {
      const name = prior.handler_id ? ((this.db.prepare('SELECT username FROM users WHERE id = ?').get(prior.handler_id) as { username: string } | undefined)?.username ?? null) : null;
      this.db.prepare('UPDATE issues SET handler_id = ? WHERE id = ?').run(prior.handler_id ?? null, issueId);
      this.event(actor, row.project_id, issueId, 'updated', 'handler', row.handler ?? null, name);
      changed = true;
    }
    if (prior.status !== row.status) {
      this.db.prepare('UPDATE issues SET status = ?, status_changed_at = ? WHERE id = ?').run(prior.status, this.ts(), issueId);
      this.event(actor, row.project_id, issueId, 'status_changed', 'status', row.status, prior.status);
      changed = true;
    }
    if (changed) this.touch(issueId);
    return changed;
  }

  /** The people (never agents) who manage a project: its human managers, else the human administrators. */
  humanManagers(projectId: number): Row[] {
    return this.signoffApprovers(projectId);
  }

  /**
   * Move an issue to a status for an ask (src/asks.ts; the caller has checked the move): status_changed_at, the event,
   * and a new revision. No WIP check: feedback is waiting, not work.
   */
  statusAs(actor: Actor, row: Row, to: Status) {
    this.db.prepare('UPDATE issues SET status = ?, status_changed_at = ? WHERE id = ?').run(to, this.ts(), row.id);
    this.event(actor, row.project_id, row.id, 'status_changed', 'status', row.status, to);
    this.touch(row.id);
  }

  /** Release the actor's own claim on an issue (asking a person hands the ticket over to them). */
  dropClaim(actor: Actor, row: Row) {
    this.db.prepare('UPDATE issues SET claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?').run(row.id);
    this.event(actor, row.project_id, row.id, 'claim_released', null, row.claim_holder ?? actor.username, null);
  }

  /** Bump updated_at (activity) without changing the revision. */
  noteActivity(issueId: number) {
    this.touchUpdated(issueId);
  }

  addTag(actor: Actor, issueId: number, name: string) {
    const row = this.db.prepare('SELECT id, project_id FROM issues WHERE id = ?').get(issueId) as Row;
    const have = (this.db.prepare('SELECT t.name FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = ?').all(issueId) as Row[]).map((t) => String(t.name).toLowerCase());
    if (have.includes(name.toLowerCase())) return false;
    this.setTags(actor, row, [...have, name]);
    this.touch(issueId);
    return true;
  }

  /** The id of an API token (for logging which token asked for a git credential); null for sign-ins. */
  tokenIdFor(token: string | undefined): number | null {
    if (!token || !token.startsWith('dfly_')) return null;
    return ((this.db.prepare('SELECT id FROM api_tokens WHERE hash = ?').get(sha256(token)) as Row | undefined)?.id as number | undefined) ?? null;
  }

  /** An event on an issue (or the project when issueId is null) from version control. */
  gitEvent(actor: Actor, projectId: number, issueId: number | null, type: string, data: Record<string, unknown>) {
    this.event(actor, projectId, issueId, type, null, null, null, data);
  }

  /** The Definition of Done and sign-off state of one issue, by id. */
  issueQuality(issueId: number) {
    const r = this.db.prepare('SELECT project_id, number FROM issues WHERE id = ?').get(issueId) as Row | undefined;
    return r ? (this.qualityOf(r.project_id, [r.number]).get(r.number) ?? null) : null;
  }

  /** A CI check's result as a test run on the issue (source ci), recorded by Dragonfly. */
  recordCiRun(issueId: number, run: { name: string; result: 'pass' | 'fail' | 'skipped'; commit_sha: string; change_id: number; output: string }) {
    const sys = this.git['system']();
    const out = this.recordTest(sys, String(issueId), { name: run.name, result: run.result, kind: 'integration', commit_sha: run.commit_sha, output: run.output || undefined } as In<typeof S.RecordTest>);
    this.db.prepare("UPDATE test_runs SET source = 'ci', change_id = ? WHERE id = ?").run(run.change_id, out.run.id);
    return out;
  }

  /** A change merged: its commit becomes the issue's commit_sha. */
  recordMergeCommit(actor: Actor, issueId: number, sha: string) {
    tx(this.db, () => {
      const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(issueId) as Row;
      if (row.commit_sha === sha) return;
      this.db.prepare('UPDATE issues SET commit_sha = ? WHERE id = ?').run(sha, issueId);
      this.event(actor, row.project_id, issueId, 'updated', 'commit_sha', row.commit_sha, sha);
      this.touch(issueId);
    });
  }

  /**
   * Resolve an issue as fixed because its change merged. The merge already passed the review gate, so this doesn't
   * decide a review; the Definition of Done and sign-off still apply (refusals come back as errors for the caller to report).
   */
  resolveMerged(actor: Actor, ref: string, input: { commit_sha?: string; override_reason?: string }) {
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      if (DONE_STATUSES.includes(row.status)) return this.getIssue(actor, String(row.id));
      if (!WORKFLOW[row.status as Status].includes('resolved'))
        throw conflict('INVALID_TRANSITION', `Can't resolve from ${row.status}`, 'Move it to a status that can be resolved first.');
      const open = this.db.prepare('SELECT id FROM reviews WHERE issue_id = ? AND decided_at IS NULL').get(row.id) as Row | undefined;
      if (open) this.db.prepare("UPDATE reviews SET outcome = 'withdrawn', note = 'Merged', decided_at = ? WHERE id = ?").run(this.ts(), open.id);
      return this.moveStatus(actor, row, project, { status: 'resolved', resolution: 'fixed', commit_sha: input.commit_sha, override_reason: input.override_reason } as any, {
        clearClaim: true,
        chatLine: `${row.project_key}-${row.number} resolved as fixed: its change merged.`,
      });
    });
  }

  /**
   * Replay the stored response if this user sent this key before with the same request (method, route and a hash of
   * the parameters and body); refuse the key with IDEMPOTENCY_KEY_REUSED if it was used for a different request;
   * otherwise run fn and store its result. Rows stored before requests were bound to keys (no hash) count as expired:
   * the key runs afresh and the row is replaced.
   */
  idempotent<T>(actor: Actor, idem: IdemKey | undefined, fn: () => T): T & { idempotent_replay?: boolean } {
    if (!idem) return fn() as T & { idempotent_replay?: boolean };
    const { key } = idem;
    if (key.length > 200) throw invalid('Idempotency-Key', 'Idempotency key is longer than 200 characters');
    return tx(this.db, () => {
      const prev = this.db.prepare('SELECT response, method, route, request_hash FROM idempotency WHERE user_id = ? AND key = ?').get(actor.id, key) as Row | undefined;
      if (prev?.request_hash) {
        if (prev.method === idem.method && prev.route === idem.route && prev.request_hash === idem.hash)
          return { ...JSON.parse(prev.response), idempotent_replay: true };
        throw conflict(
          'IDEMPOTENCY_KEY_REUSED',
          `Idempotency key '${key}' was already used for a different request (${prev.method} ${prev.route})`,
          'Use a new key for each distinct request; reuse a key only to retry exactly the same call.',
          { method: prev.method, route: prev.route },
        );
      }
      const out = fn();
      this.db
        .prepare('INSERT OR REPLACE INTO idempotency (user_id, key, response, created_at, method, route, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(actor.id, key, JSON.stringify(out), this.ts(), idem.method, idem.route, idem.hash);
      return out as T & { idempotent_replay?: boolean };
    });
  }

  // ---------------------------------------------------------------- issues: reading

  private issueSelect = `
    SELECT i.*, p.key AS project_key, p.require_ready AS project_require_ready, r.username AS reporter, h.username AS handler, h.kind AS handler_kind,
      p.done_mode AS project_done_mode, p.done_rules AS project_done_rules, p.signoff_tags AS project_signoff_tags, p.signoff_categories AS project_signoff_categories,
      (SELECT count(*) FROM issue_docs dd WHERE dd.issue_id = i.id) AS doc_count,
      (SELECT ar.decided_at || '|' || au.username || '|' || coalesce(ar.head_sha, '') FROM reviews ar JOIN users au ON au.id = ar.reviewer_id
         WHERE ar.issue_id = i.id AND ar.outcome = 'approved' ORDER BY ar.id DESC LIMIT 1) AS approved_review,
      (SELECT ch.id || '|' || ch.state || '|' || ch.head_sha || '|' || coalesce(ch.merged_at, '') FROM changes ch
         WHERE ch.issue_id = i.id AND ch.state <> 'closed' ORDER BY ch.state = 'merged', ch.id DESC LIMIT 1) AS change_info,
      (SELECT max(cr.run_at) FROM test_runs cr JOIN issue_tests ct ON ct.id = cr.test_id WHERE ct.issue_id = i.id AND cr.commit_sha IS NOT NULL) AS commit_run_at,
      (SELECT max(ln.created_at) FROM notes ln WHERE ln.issue_id = i.id AND ln.kind = 'lesson') AS lesson_at,
      (SELECT nl.stated_at || '|' || nl.reason FROM no_lessons nl WHERE nl.issue_id = i.id ORDER BY nl.id DESC LIMIT 1) AS no_lesson,
      so.id AS signoff_id, so.action AS signoff_action, so.note AS signoff_note, so.requested_at AS signoff_requested_at, sor.username AS signoff_requester,
      so.outcome AS signoff_outcome, sod.username AS signoff_decider, so.decision_note AS signoff_decision_note, so.decided_at AS signoff_decided_at,
      so.implicit AS signoff_implicit,
      cu.username AS claim_holder, c.name AS category, tv.name AS target_version, fv.name AS fixed_version,
      (SELECT json_group_array(t.name) FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id) AS tags_json,
      (SELECT count(*) FROM relationships rl JOIN issues bi ON bi.id = rl.source_id
         WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN ('resolved','closed')) AS open_blockers,
      rv.id AS review_id, rv.requested_by AS review_requested_by, rv.author_handler_id AS review_handler_id, rq.username AS review_requester,
      rv.request_note AS review_note, rv.requested_at AS review_requested_at,
      (SELECT wu.username FROM asks wa JOIN users wu ON wu.id = wa.to_id WHERE wa.issue_id = i.id AND wa.state = 'open') AS waiting_on
    FROM issues i
      JOIN projects p ON p.id = i.project_id
      JOIN users r ON r.id = i.reporter_id
      LEFT JOIN users h ON h.id = i.handler_id
      LEFT JOIN users cu ON cu.id = i.claim_user_id
      LEFT JOIN categories c ON c.id = i.category_id
      LEFT JOIN versions tv ON tv.id = i.target_version_id
      LEFT JOIN versions fv ON fv.id = i.fixed_version_id
      LEFT JOIN reviews rv ON rv.issue_id = i.id AND rv.decided_at IS NULL
      LEFT JOIN users rq ON rq.id = rv.requested_by
      LEFT JOIN signoffs so ON so.id = (SELECT max(x.id) FROM signoffs x WHERE x.issue_id = i.id)
      LEFT JOIN users sor ON sor.id = so.requested_by
      LEFT JOIN users sod ON sod.id = so.decided_by`;

  /** SQL true when issue i is Ready: acceptance criteria present, no open blocker, not waiting on feedback. */
  private readySql = `(trim(i.acceptance_criteria) <> '' AND i.status <> 'feedback' AND NOT EXISTS (SELECT 1 FROM relationships rl JOIN issues bi ON bi.id = rl.source_id
      WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN ('resolved','closed')))`;

  /**
   * Whether an issue is Ready to be worked on, and if not, why. Ready = acceptance criteria present, no open blockers
   * and not in feedback. required says whether the project's next_issue hands out only Ready issues.
   */
  private readiness(row: Row) {
    const reasons: { code: string; message: string }[] = [];
    if (!String(row.acceptance_criteria ?? '').trim()) reasons.push({ code: 'NO_ACCEPTANCE_CRITERIA', message: 'No acceptance criteria yet' });
    if (row.open_blockers > 0)
      reasons.push({ code: 'BLOCKED', message: `Blocked by ${row.open_blockers === 1 ? 'an open ticket' : `${row.open_blockers} open tickets`}` });
    if (row.status === 'feedback') reasons.push({ code: 'WAITING_ON_FEEDBACK', message: 'Waiting on a person (feedback)' });
    return { ready: reasons.length === 0, required: !!row.project_require_ready, reasons };
  }

  /** The open review of an issue in review: who asked, when, and what to look at. Its authors can't approve it. */
  private reviewDto(row: Row) {
    if (!row.review_id) return null;
    return { id: row.review_id as number, requested_by: row.review_requester as string, requested_at: row.review_requested_at as string, note: row.review_note as string };
  }

  /** pre: the issue's tests and fix-cycle start when already loaded (searchIssues loads them for a whole page at once). */
  private issueDto(row: Row, role: number, tests?: Row[], cycle?: { at: string; reopened: boolean }) {
    const now = this.ts();
    const claimed = row.claim_user_id && row.claim_expires_at > now;
    cycle ??= this.cycleStart(row);
    const verification = this.verification(row, tests, cycle);
    return {
      key: `${row.project_key}-${row.number}`,
      id: row.id,
      project: row.project_key,
      summary: row.summary,
      description: row.description,
      steps: row.steps,
      expected: row.expected,
      actual: row.actual,
      acceptance_criteria: (row.acceptance_criteria ?? '') as string,
      environment: row.environment ? JSON.parse(row.environment) : null,
      status: row.status as Status,
      resolution: row.resolution,
      type: (row.type ?? 'bug') as TicketType,
      severity: row.severity,
      priority: row.priority,
      reproducibility: row.reproducibility,
      reporter: row.reporter,
      handler: row.handler ?? null,
      category: row.category ?? null,
      target_version: row.target_version ?? null,
      fixed_version: row.fixed_version ?? null,
      tags: (JSON.parse(row.tags_json ?? '[]') as string[]).sort(),
      fingerprint: row.fingerprint ?? null,
      occurrences: row.occurrences,
      /** How many failure reports it has: reports that carried crash details (an error, the app version). 0 for ordinary tickets. */
      failures: (row.failures ?? 0) as number,
      last_seen_at: row.last_seen_at,
      commit_sha: row.commit_sha ?? null,
      branch: row.branch ?? null,
      claim: claimed ? { holder: row.claim_holder, expires_at: row.claim_expires_at } : null,
      handler_kind: (row.handler_kind ?? null) as 'human' | 'agent' | null,
      /** When the issue entered its current status (its age in a board column). */
      status_changed_at: (row.status_changed_at ?? row.created_at) as string,
      revision: row.revision,
      ready: this.readiness(row),
      /** Set while the issue is in review. */
      review: this.reviewDto(row),
      verification,
      /** The project's Definition of Done checked against this issue (mode off: no rules). */
      done: this.doneCheck(row, verification, cycle),
      /** Whether a person must sign off before an agent resolves or closes it, and where that stands. */
      signoff: this.signoffState(row, cycle),
      /** The person an open ask on it waits on (src/asks.ts), else null. */
      waiting_on: (row.waiting_on ?? null) as string | null,
      allowed_transitions: role >= ROLES.developer ? WORKFLOW[row.status as Status] : [],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** Resolve "YT-12" or a numeric id to a row the actor can see. */
  private issueRow(actor: Actor, ref: string): { row: Row; role: number; project: Row } {
    const m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(ref.trim());
    let row: Row | undefined;
    if (m) row = this.db.prepare(`${this.issueSelect} WHERE p.key = ? COLLATE NOCASE AND i.number = ?`).get(m[1]!, Number(m[2])) as Row | undefined;
    else if (/^\d+$/.test(ref)) row = this.db.prepare(`${this.issueSelect} WHERE i.id = ?`).get(Number(ref)) as Row | undefined;
    else throw invalid('issue', `'${ref}' is not a ticket reference`, 'Use the ticket key, e.g. YT-12.');
    const role = row ? this.roleOn(actor, row.project_id) : 0;
    if (!row || !role) throw notFound('Ticket', ref);
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(row.project_id) as Row;
    return { row, role, project };
  }

  /** An issue's id and key, if the actor can see it (404 otherwise). */
  issueRef(actor: Actor, ref: string): { id: number; key: string } {
    const { row } = this.issueRow(actor, ref);
    return { id: row.id, key: `${row.project_key}-${row.number}` };
  }

  /** seen: false when the server reads it for something else than showing it to the actor (an agent run's brief). */
  getIssue(actor: Actor, ref: string, o: { seen?: boolean } = {}) {
    this.need(actor, 'read');
    const { row, role } = this.issueRow(actor, ref);
    const seePrivate = role >= ROLES.developer;
    const files = this.attachments.forIssue(row.id);
    const notes = (
      this.db
        .prepare('SELECT n.*, u.username AS author, u.kind AS author_kind FROM notes n JOIN users u ON u.id = n.author_id WHERE n.issue_id = ? ORDER BY n.id')
        .all(row.id) as Row[]
    )
      .filter((n) => n.visibility === 'public' || seePrivate || n.author_id === actor.id)
      .map((n) => ({
        id: n.id, author: n.author, author_kind: n.author_kind, kind: n.kind, visibility: n.visibility, body: n.body, created_at: n.created_at, ...lessonFields(n),
        attachments: files.notes.get(n.id) ?? [],
      }));
    const links = this.linksFor(actor, row.id);
    const watchers = (this.db.prepare('SELECT u.username FROM monitors m JOIN users u ON u.id = m.user_id WHERE m.issue_id = ? ORDER BY u.username').all(row.id) as Row[]).map(
      (w) => w.username,
    );
    const history = this.historyFor(actor, row.id, 50);
    const tests = this.testRows(row.id);
    if (o.seen !== false) this.asks.answersSeen(actor, 'issue_id = ?', row.id);
    return {
      ...this.issueDto(row, role, tests), attachments: files.issue, notes, links, watchers, history,
      /** Its failure reports in brief (how many, when, which app versions), or null when it has none. */
      failure: failureSummary(this.db, row.id),
      tests: tests.map((t) => this.testDto(t)),
      docs: this.docRows(row.id).map((d) => this.docDto(d)),
      reviews: this.reviewsFor(row.id),
      signoffs: this.signoffsFor(row.id),
      /** Whether you can approve or decline its sign-off: a person (not an agent) who manages the project. */
      can_sign_off: this.canSignOff(actor, row.project_id),
      /** The open question to a person (null when none), and earlier ones with their answers (src/asks.ts). */
      ...this.asks.forIssue(actor, row.id),
      /** Branches, changes and commits for it, when its project has a repo. */
      code: this.git.issueCode(row.id),
    };
  }

  /**
   * Everything that happened on an issue, in one chronological list: notes the actor can read, field changes and
   * other events, test runs, docs, and the messages of the issue's chat thread (when the actor can see its channel).
   * Notes, test runs and docs appear as themselves, so their own events are left out; an attachment event for a
   * private note the actor can't read is left out too. Paged with an opaque cursor.
   */
  timeline(actor: Actor, ref: string, q: In<typeof S.TimelineQuery>) {
    this.need(actor, 'read');
    const { row, role } = this.issueRow(actor, ref);
    const seePrivate = role >= ROLES.developer;
    type Kind = 'event' | 'note' | 'test_run' | 'doc' | 'message';
    const RANK: Record<Kind, number> = { event: 0, note: 1, test_run: 2, doc: 3, message: 4 };
    const all: { type: Kind; id: number; at: string; key: string }[] = [];
    const add = (type: Kind, id: number, at: string) => all.push({ type, id, at, key: `${at}|${RANK[type]}|${String(id).padStart(12, '0')}` });
    const hiddenNotes = new Set<number>();
    for (const n of this.db.prepare('SELECT id, author_id, visibility, created_at FROM notes WHERE issue_id = ?').all(row.id) as Row[]) {
      if (n.visibility === 'public' || seePrivate || n.author_id === actor.id) add('note', n.id, n.created_at);
      else hiddenNotes.add(n.id);
    }
    for (const e of this.db
      .prepare("SELECT id, data, created_at FROM events WHERE issue_id = ? AND type NOT IN ('note_added', 'test_recorded', 'doc_added')")
      .all(row.id) as Row[]) {
      const noteId = e.data ? (JSON.parse(e.data) as { note_id?: number }).note_id : undefined;
      if (noteId !== undefined && hiddenNotes.has(noteId)) continue;
      add('event', e.id, e.created_at);
    }
    for (const r of this.db.prepare('SELECT r.id, r.run_at FROM test_runs r JOIN issue_tests t ON t.id = r.test_id WHERE t.issue_id = ?').all(row.id) as Row[])
      add('test_run', r.id, r.run_at);
    for (const d of this.db.prepare('SELECT id, added_at FROM issue_docs WHERE issue_id = ?').all(row.id) as Row[]) add('doc', d.id, d.added_at);
    for (const m of this.chat.issueThreadMessages(actor, row.id)) add('message', m.id, m.created_at);

    const desc = q.order === 'desc';
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (desc) all.reverse();
    let cursor: string | undefined;
    if (q.cursor) {
      try {
        cursor = Buffer.from(q.cursor, 'base64url').toString('utf8');
      } catch {
        cursor = undefined;
      }
      if (!cursor || !/^[^|]+\|\d\|\d{12}$/.test(cursor)) throw invalid('cursor', 'Not a timeline cursor', 'Pass next_cursor from the previous page, or omit it for the first page.');
    }
    const rest = cursor ? all.filter((x) => (desc ? x.key < cursor! : x.key > cursor!)) : all;
    const page = rest.slice(0, q.limit);

    const ids = (t: Kind) => page.filter((x) => x.type === t).map((x) => x.id);
    const marks = (a: number[]) => a.map(() => '?').join(',');
    const files = this.attachments.forIssue(row.id);
    const notes = new Map<number, unknown>();
    const noteIds = ids('note');
    if (noteIds.length)
      for (const n of this.db
        .prepare(`SELECT n.*, u.username AS author, u.kind AS author_kind FROM notes n JOIN users u ON u.id = n.author_id WHERE n.id IN (${marks(noteIds)})`)
        .all(...noteIds) as Row[])
        notes.set(n.id, {
          id: n.id, author: n.author, author_kind: n.author_kind, kind: n.kind, visibility: n.visibility, body: n.body, created_at: n.created_at, ...lessonFields(n),
          attachments: files.notes.get(n.id) ?? [],
        });
    const events = new Map<number, unknown>();
    const linked = this.linkedNames(actor);
    const eventIds = ids('event');
    if (eventIds.length)
      for (const e of this.db.prepare(`SELECT e.*, u.username AS actor FROM events e JOIN users u ON u.id = e.actor_id WHERE e.id IN (${marks(eventIds)})`).all(...eventIds) as Row[])
        events.set(e.id, this.eventDto(e, linked));
    const runs = new Map<number, unknown>();
    const runIds = ids('test_run');
    if (runIds.length)
      for (const r of this.db
        .prepare(
          `SELECT r.id, r.result, r.commit_sha, r.environment, r.run_at, t.name AS test, t.kind AS test_kind, u.username AS run_by
           FROM test_runs r JOIN issue_tests t ON t.id = r.test_id JOIN users u ON u.id = r.run_by WHERE r.id IN (${marks(runIds)})`,
        )
        .all(...runIds) as Row[])
        runs.set(r.id, {
          id: r.id, test: r.test, kind: r.test_kind, result: r.result, commit_sha: r.commit_sha ?? null,
          environment: r.environment ? JSON.parse(r.environment) : null, run_by: r.run_by, run_at: r.run_at,
        });
    const docs = new Map<number, unknown>();
    const docIds = ids('doc');
    if (docIds.length)
      for (const d of this.db.prepare(`SELECT d.*, u.username AS added_by_name FROM issue_docs d JOIN users u ON u.id = d.added_by WHERE d.id IN (${marks(docIds)})`).all(...docIds) as Row[])
        docs.set(d.id, this.docDto(d));
    const messages = new Map(this.chat.messagesById(actor, ids('message')).map((m) => [m.id, m]));

    const items = page.map((x) => {
      const body = { note: notes, event: events, test_run: runs, doc: docs, message: messages }[x.type].get(x.id);
      return { type: x.type, at: x.at, [x.type]: body };
    });
    const last = page[page.length - 1];
    return {
      issue: `${row.project_key}-${row.number}`,
      items,
      total: all.length,
      next_cursor: rest.length > page.length && last ? Buffer.from(last.key, 'utf8').toString('base64url') : null,
    };
  }

  private linksFor(actor: Actor, issueId: number) {
    const roles = this.roles(actor);
    const rows = this.db
      .prepare(
        `SELECT r.id, r.type, r.source_id, r.target_id, i.project_id, p.key || '-' || i.number AS other_key, i.summary, i.status
         FROM relationships r JOIN issues i ON i.id = CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END
         JOIN projects p ON p.id = i.project_id
         WHERE r.source_id = ? OR r.target_id = ? ORDER BY r.id`,
      )
      .all(issueId, issueId, issueId) as Row[];
    return rows
      .filter((r) => roles.has(r.project_id))
      .map((r) => ({
        id: r.id,
        type: r.source_id === issueId ? r.type : LINK_INVERSE[r.type as LinkType],
        issue: r.other_key,
        summary: r.summary,
        status: r.status,
      }));
  }

  private historyFor(actor: Actor, issueId: number, limit: number) {
    const linked = this.linkedNames(actor);
    return (
      this.db
        .prepare(`SELECT e.*, u.username AS actor FROM events e JOIN users u ON u.id = e.actor_id WHERE e.issue_id = ? ORDER BY e.id DESC LIMIT ?`)
        .all(issueId, limit) as Row[]
    )
      .reverse()
      .map((e) => this.eventDto(e, linked));
  }

  /**
   * How a 'linked' event names the other issue for this reader: its key when they can see its project, else a
   * placeholder, so an event in a project they can read never reveals an issue in one they can't. Events store the
   * other issue's id (since 0.10.1); older ones only have the text "<type> <KEY>", resolved by key. Cached per call.
   */
  private linkedNames(actor: Actor) {
    let roles: Map<number, number> | undefined;
    const byId = this.db.prepare('SELECT i.project_id, p.key, i.number FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?');
    const byKey = this.db.prepare('SELECT i.project_id, p.key, i.number FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.key = ? AND i.number = ?');
    const seen = new Map<string, string | null>();
    return (e: Row, data: Record<string, unknown> | undefined): { text: string; key: string | null } => {
      const m = /^(\w+) ([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(String(e.new_value ?? ''));
      const type = (data?.link_type as string | undefined) ?? m?.[1] ?? 'linked';
      const id = typeof data?.issue_id === 'number' ? data.issue_id : null;
      const cacheKey = id != null ? `#${id}` : m ? `${m[2]}-${m[3]}` : '';
      if (!seen.has(cacheKey)) {
        const r = (id != null ? byId.get(id) : m ? byKey.get(m[2]!, Number(m[3])) : undefined) as Row | undefined;
        roles ??= this.roles(actor);
        seen.set(cacheKey, r && roles.has(r.project_id) ? `${r.key}-${r.number}` : null);
      }
      const key = seen.get(cacheKey)!;
      return { text: key ? `${type} ${key}` : `${type} a ticket you can't see`, key };
    };
  }

  private eventDto(e: Row, linked: ReturnType<Service['linkedNames']>) {
    let data = e.data ? JSON.parse(e.data) : undefined;
    let newValue = e.new_value ?? undefined;
    if (e.type === 'linked') {
      const { text, key } = linked(e, data);
      newValue = text;
      if (data) {
        const { issue_id: _id, ...rest } = data;
        data = { ...rest, issue: key };
      }
    }
    return {
      id: e.id,
      type: e.type,
      issue: e.issue_key ?? undefined,
      project: e.project_key ?? undefined,
      actor: e.actor,
      field: e.field ?? undefined,
      old: e.old_value ?? undefined,
      new: newValue,
      data,
      at: e.created_at,
    };
  }

  /**
   * `within` limits the search to these project ids (used by nextIssue to search only projects the actor can work in);
   * `extra` adds SQL conditions on i (issues) and p (projects), also for nextIssue.
   */
  searchIssues(actor: Actor, input: S.SearchInput, within?: Set<number>, extra?: { where: string[]; args: unknown[] }) {
    this.need(actor, 'read');
    let raw: S.SearchInput = input;
    if (input.saved) {
      // The saved filters, overridden by what this request gives (defaults are applied after, so they never override).
      const s = this.db.prepare('SELECT query FROM saved_queries WHERE user_id = ? AND name = ?').get(actor.id, input.saved) as Row | undefined;
      if (!s) throw notFound('Saved query', input.saved, 'List them with GET /api/v1/queries.');
      const hint = `Save it again with PUT /api/v1/queries/${input.saved}.`;
      let saved: unknown;
      try {
        saved = JSON.parse(s.query);
      } catch {
        throw invalid('saved', `Saved query '${input.saved}' can't be read`, hint);
      }
      const ok = SearchFilters.omit({ saved: true }).safeParse(saved);
      if (!ok.success) throw invalid('saved', `Saved query '${input.saved}' is no longer valid: ${ok.error.issues[0]?.path.join('.') || 'query'}: ${ok.error.issues[0]?.message}`, hint);
      const given = Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && k !== 'saved'));
      raw = { ...ok.data, ...given };
    }
    const parsed = SearchQuery.safeParse({ ...raw, saved: undefined });
    if (!parsed.success) throw invalid(String(parsed.error.issues[0]?.path[0] ?? 'query'), parsed.error.issues[0]?.message ?? 'Invalid search');
    const q = parsed.data;
    const roles = this.roles(actor);
    let projectIds = [...roles.keys()];
    if (within) projectIds = projectIds.filter((id) => within.has(id));
    if (q.project) {
      const p = this.projectByKey(actor, q.project);
      const ids = new Set([p.id as number]);
      if (q.include_subprojects) {
        const all = this.db.prepare('SELECT id, parent_id FROM projects').all() as Row[];
        let grew = true;
        while (grew) {
          grew = false;
          for (const r of all) if (r.parent_id && ids.has(r.parent_id) && !ids.has(r.id)) (ids.add(r.id), (grew = true));
        }
      }
      projectIds = projectIds.filter((id) => ids.has(id));
    }
    if (!projectIds.length) return { issues: [], total: 0, next_offset: null };

    const where: string[] = [`i.project_id IN (${projectIds.map(() => '?').join(',')})`];
    const args: any[] = [...projectIds];
    const inList = (col: string, vals: readonly string[]) => {
      where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
      args.push(...vals);
    };
    if (q.status?.length) inList('i.status', q.status);
    if (q.open === true) inList('i.status', OPEN_STATUSES);
    if (q.open === false) inList('i.status', DONE_STATUSES);
    const who = (v: string) => (v === 'me' ? actor.username : v);
    if (q.handler === 'none') where.push('i.handler_id IS NULL');
    else if (q.handler) (where.push('h.username = ?'), args.push(who(q.handler)));
    if (q.reporter) (where.push('r.username = ?'), args.push(who(q.reporter)));
    if (q.handler_kind) (where.push('h.kind = ?'), args.push(q.handler_kind));
    if (q.type?.length) inList('i.type', q.type);
    if (q.min_severity) where.push(`${rankSql('i.severity', SEVERITIES)} >= ${SEVERITIES.indexOf(q.min_severity)}`);
    if (q.min_priority) where.push(`${rankSql('i.priority', PRIORITIES)} >= ${PRIORITIES.indexOf(q.min_priority)}`);
    if (q.tag) (where.push('EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id AND t.name = ?)'), args.push(q.tag));
    if (q.exclude_tags?.length) {
      where.push(`NOT EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id AND t.name IN (${q.exclude_tags.map(() => '?').join(',')}))`);
      args.push(...q.exclude_tags);
    }
    if (q.blocked !== undefined) {
      const blockedSql = `EXISTS (SELECT 1 FROM relationships rl JOIN issues bi ON bi.id = rl.source_id WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN (${DONE_STATUSES.map(() => '?').join(',')}))`;
      where.push(q.blocked ? blockedSql : `NOT ${blockedSql}`);
      args.push(...DONE_STATUSES);
    }
    if (q.ready !== undefined) where.push(q.ready ? this.readySql : `NOT ${this.readySql}`);
    if (extra) (where.push(...extra.where), args.push(...extra.args));
    if (q.category) (where.push('c.name = ?'), args.push(q.category));
    if (q.target_version) (where.push('tv.name = ?'), args.push(q.target_version));
    if (q.fingerprint) (where.push('i.fingerprint = ?'), args.push(q.fingerprint));
    if (q.updated_since) (where.push('i.updated_at >= ?'), args.push(new Date(q.updated_since).toISOString()));
    const now = this.ts();
    if (q.claimed === true) (where.push('i.claim_user_id IS NOT NULL AND i.claim_expires_at > ?'), args.push(now));
    if (q.claimed === false) (where.push('(i.claim_user_id IS NULL OR i.claim_expires_at <= ?)'), args.push(now));
    // Full-text search: issue fields and notes the actor can read (public ones, their own, and private ones on projects
    // where they are a developer or higher), ranked with bm25.
    let cte = '';
    const cteArgs: any[] = [];
    let fts: string | null = null;
    if (q.text !== undefined && q.text.trim()) {
      fts = ftsQuery(q.text);
      if (!fts) return { issues: [], total: 0, next_offset: null };
      const dev = projectIds.filter((id) => (roles.get(id) ?? 0) >= ROLES.developer);
      cte = `WITH fm AS (SELECT issue_id, min(score) AS score FROM (
          SELECT rowid AS issue_id, bm25(issue_fts, 8.0, 3.0, 2.0, 1.0, 2.0, 2.0) AS score FROM issue_fts WHERE issue_fts MATCH ?
          UNION ALL
          SELECT n.issue_id, bm25(note_fts) AS score FROM note_fts JOIN notes n ON n.id = note_fts.rowid JOIN issues ni ON ni.id = n.issue_id
            WHERE note_fts MATCH ? AND (n.visibility = 'public' OR n.author_id = ? OR ni.project_id IN (${dev.map(() => '?').join(',') || 'NULL'}))
        ) GROUP BY issue_id) `;
      cteArgs.push(fts, fts, actor.id, ...dev);
    }
    const sort = q.sort ?? (fts ? 'relevance' : 'priority');
    const dir = q.order === 'asc' ? 'ASC' : 'DESC';
    const order = {
      relevance: fts ? 'fm.score ASC' : `${rankSql('i.priority', PRIORITIES)} DESC, ${rankSql('i.severity', SEVERITIES)} DESC, i.created_at ASC`,
      priority: `${rankSql('i.priority', PRIORITIES)} ${dir}, ${rankSql('i.severity', SEVERITIES)} ${dir}, i.created_at ASC`,
      severity: `${rankSql('i.severity', SEVERITIES)} ${dir}, ${rankSql('i.priority', PRIORITIES)} ${dir}, i.created_at ASC`,
      updated: `i.updated_at ${dir}`,
      created: `i.created_at ${dir}`,
      number: `i.id ${dir}`,
    }[sort];
    const join = fts ? ' JOIN fm ON fm.issue_id = i.id' : '';
    const from = this.issueSelect.slice(this.issueSelect.indexOf('FROM issues')) + join;
    const total = (this.db.prepare(`${cte}SELECT count(*) AS n ${from} WHERE ${where.join(' AND ')}`).get(...cteArgs, ...args) as Row).n as number;
    const rows = this.db
      .prepare(`${cte}${this.issueSelect}${join} WHERE ${where.join(' AND ')} ORDER BY ${order}, i.id ASC LIMIT ? OFFSET ?`)
      .all(...cteArgs, ...args, q.limit, q.offset) as Row[];
    // Tests, fix cycles and match snippets for the whole page at once, not a few queries per row.
    const tests = this.testRowsFor(rows.map((r) => r.id as number));
    const cycles = this.cycleStarts(rows);
    const matches = fts ? this.issueMatches(rows, fts, roles, actor.id) : null;
    return {
      issues: rows.map((r) => {
        const dto = this.issueDto(r, roles.get(r.project_id) ?? 0, tests.get(r.id), cycles.get(r.id));
        return matches ? { ...dto, match: matches.get(r.id)! } : dto;
      }),
      total,
      next_offset: q.offset + rows.length < total ? q.offset + rows.length : null,
    };
  }

  /**
   * Where a search matched each issue, for showing it: the best field's snippet with highlight ranges (an issue field,
   * else the best note the actor can read), plus highlight ranges in the summary. One query for the issue fields and
   * one for notes, for the whole page.
   */
  private issueMatches(rows: Row[], fts: string, roles: Map<number, number>, actorId: number) {
    const cols = ['summary', 'description', 'steps', 'expected', 'actual', 'acceptance_criteria'] as const;
    type Match = { field: string; snippet: string; highlights: [number, number][]; summary: [number, number][]; note_id?: number };
    const out = new Map<number, Match>();
    if (!rows.length) return out;
    const ids = JSON.stringify(rows.map((r) => r.id));
    const fields = new Map<number, Row>();
    for (const r of this.db
      .prepare(
        `SELECT rowid AS id, highlight(issue_fts, 0, ?, ?) AS c0, ${cols.slice(1).map((_, k) => `snippet(issue_fts, ${k + 1}, ?, ?, '…', 16) AS c${k + 1}`).join(', ')}
         FROM issue_fts WHERE issue_fts MATCH ? AND rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`, // FTS5 ignores a REAL rowid
      )
      .all(...Array(cols.length).fill([MARK_OPEN, MARK_CLOSE]).flat(), fts, ids) as Row[])
      fields.set(r.id, r);
    const needNote: Row[] = [];
    for (const row of rows) {
      const r = fields.get(row.id);
      const summary = r && hasMark(r.c0) ? parseSnippet(r.c0).highlights : [];
      let found = false;
      for (let k = 1; k < cols.length && !found; k++)
        if (r && hasMark(r[`c${k}`])) (out.set(row.id, { field: cols[k]!, ...parseSnippet(r[`c${k}`]), summary }), (found = true));
      if (!found) {
        out.set(row.id, { field: 'summary', snippet: row.summary as string, highlights: summary, summary });
        needNote.push(row);
      }
    }
    if (needNote.length) {
      const dev = needNote.filter((r) => (roles.get(r.project_id) ?? 0) >= ROLES.developer).map((r) => r.id);
      const best = new Set<number>();
      for (const n of this.db
        .prepare(
          `SELECT n.id, n.issue_id, snippet(note_fts, 0, ?, ?, '…', 16) AS s FROM note_fts JOIN notes n ON n.id = note_fts.rowid
           WHERE note_fts MATCH ? AND n.issue_id IN (SELECT value FROM json_each(?))
             AND (n.visibility = 'public' OR n.author_id = ? OR n.issue_id IN (SELECT value FROM json_each(?)))
           ORDER BY bm25(note_fts), n.id`,
        )
        .all(MARK_OPEN, MARK_CLOSE, fts, JSON.stringify(needNote.map((r) => r.id)), actorId, JSON.stringify(dev)) as Row[]) {
        if (best.has(n.issue_id)) continue;
        best.add(n.issue_id);
        if (hasMark(n.s)) out.set(n.issue_id, { field: 'note', note_id: n.id as number, ...parseSnippet(n.s), summary: out.get(n.issue_id)!.summary });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- issues: writing

  /**
   * The issue's own fields changed (what update_issue and transition_issue edit: status, summary, handler, tags...):
   * bump revision and updated_at. Notes, claims, occurrences, links, tests and docs use touchUpdated instead, so an
   * agent's expected_revision stays valid across them.
   */
  private touch(id: number, extra = '') {
    this.db.prepare(`UPDATE issues SET revision = revision + 1, updated_at = ?${extra} WHERE id = ?`).run(this.ts(), id);
  }

  private checkRevision(row: Row, expected: number | undefined) {
    if (expected !== undefined && expected !== row.revision)
      throw conflict('REVISION_CONFLICT', `Ticket changed since revision ${expected} (now ${row.revision})`, 'Re-read the ticket, merge your change, and retry with the new revision.', {
        current_revision: row.revision,
      });
  }

  private setTags(actor: Actor, row: Row, names: string[]) {
    const want = [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
    const have = (this.db.prepare('SELECT t.name FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = ?').all(row.id) as Row[]).map((t) =>
      String(t.name).toLowerCase(),
    );
    for (const n of want.filter((n) => !have.includes(n))) {
      this.db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT DO NOTHING').run(n);
      const t = this.db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as Row;
      this.db.prepare('INSERT INTO issue_tags (issue_id, tag_id) VALUES (?, ?)').run(row.id, t.id);
      this.event(actor, row.project_id, row.id, 'tag_added', 'tags', null, n);
    }
    for (const n of have.filter((n) => !want.includes(n))) {
      this.db.prepare('DELETE FROM issue_tags WHERE issue_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)').run(row.id, n);
      this.event(actor, row.project_id, row.id, 'tag_removed', 'tags', n, null);
    }
    return want.length !== have.length || want.some((n) => !have.includes(n));
  }

  /**
   * When a ticket that is done was resolved: the first move into resolved or closed since it was last open. Closing a
   * resolved ticket later doesn't move this. Null when no such event exists (the status column is then the best guess).
   */
  private fixedSince(issueId: number): string | null {
    const moves = this.db
      .prepare("SELECT new_value, created_at FROM events WHERE issue_id = ? AND type = 'status_changed' ORDER BY id DESC")
      .all(issueId) as Row[];
    let at: string | null = null;
    for (const m of moves) {
      if (!DONE_STATUSES.includes(m.new_value as any)) break;
      at = m.created_at as string;
    }
    return at ?? ((this.db.prepare('SELECT status_changed_at FROM issues WHERE id = ?').get(issueId) as Row | undefined)?.status_changed_at as string | null) ?? null;
  }

  reportIssue(actor: Actor, input: In<typeof S.ReportIssue>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const p = this.projectByKey(actor, input.project, 'reporter');
        if (p.archived) throw conflict('PROJECT_ARCHIVED', `Project ${p.key} is archived`, 'Report against an active project.');
        const fingerprint = input.fingerprint ?? (input.error ? fingerprintFromError(input.error) : null);
        const now = this.ts();
        // A failure report (DF-15) carries crash details; each is kept, with the app version and what came of it.
        const failure = isFailureReport(input);
        const occurredAt = input.occurred_at ? new Date(input.occurred_at).toISOString() : null;
        const fail = (issueId: number, outcome: FailureOutcome) => {
          if (!failure) return;
          insertFailure(this.db, {
            project_id: p.id, issue_id: issueId, occurrence_key: input.occurrence_key ?? null, app_version: input.app_version ?? null,
            environment: input.environment ?? null, error_type: input.error?.type ?? null, occurred_at: occurredAt, reported_by: actor.id, reported_at: now, outcome,
          });
        };
        // The same occurrence sent again (an export imported twice) is not counted again.
        if (input.occurrence_key) {
          const seen = this.db.prepare('SELECT issue_id FROM failure_reports WHERE project_id = ? AND occurrence_key = ?').get(p.id, input.occurrence_key) as Row | undefined;
          if (seen) {
            const { row, role } = this.issueRow(actor, String(seen.issue_id));
            return { issue: this.issueDto(row, role), created: false, deduplicated: true, regression: false, older_version: false, before_fix: false, already_counted: true };
          }
        }

        if (fingerprint) {
          const dup = this.db
            .prepare('SELECT * FROM issues WHERE project_id = ? AND fingerprint = ? ORDER BY id DESC LIMIT 1')
            .get(p.id, fingerprint) as Row | undefined;
          if (dup) {
            const wasFixed = DONE_STATUSES.includes(dup.status) && dup.resolution === 'fixed';
            // A report from an app version older than the fix doesn't mean the fix failed: it adds an occurrence only.
            const fixedIn = wasFixed && dup.fixed_version_id
              ? ((this.db.prepare('SELECT name FROM versions WHERE id = ?').get(dup.fixed_version_id) as Row | undefined)?.name as string | undefined) ?? null
              : null;
            const older = wasFixed && !!input.app_version && !!fixedIn && compareVersions(input.app_version, fixedIn) === -1;
            // Nor does a failure that happened before the fix was resolved (DF-59): a log exported late, say. This
            // needs no version, so it also holds where versions don't compare (milestone names, one build number).
            const fixedAt = wasFixed && failure && occurredAt && !older ? this.fixedSince(dup.id as number) : null;
            const beforeFix = !!fixedAt && occurredAt! < fixedAt;
            const regression = wasFixed && !older && !beforeFix;
            this.db.prepare('UPDATE issues SET occurrences = occurrences + 1, last_seen_at = ? WHERE id = ?').run(now, dup.id);
            this.event(actor, p.id, dup.id, 'occurrence', 'occurrences', dup.occurrences, dup.occurrences + 1, {
              commit_sha: input.commit_sha, environment: input.environment, app_version: input.app_version, ...(failure ? { failure: true } : {}), ...(older ? { older_version: true } : {}), ...(beforeFix ? { before_fix: true } : {}),
            });
            fail(dup.id, regression ? 'regression' : older || beforeFix ? 'older_version' : 'repeat');
            const bits = [
              regression
                ? `Regression: seen again after being ${dup.status} as fixed.`
                : older
                  ? `Seen again on ${input.app_version}, which is older than the fix in ${fixedIn}: not reopened.`
                  : beforeFix
                    ? `Reported now, but it happened before the fix was resolved (${fixedAt}): not reopened.`
                    : 'Seen again.',
              input.app_version && !older ? `App version ${input.app_version}.` : '',
              occurredAt ? `Happened ${occurredAt}.` : '',
              input.commit_sha ? `Commit ${input.commit_sha}.` : '',
              input.environment ? `Environment: ${JSON.stringify(input.environment)}` : '',
              input.actual ? `\n\n${input.actual}` : '',
            ];
            const noteId = this.insertNote(actor, dup as any, 'occurrence', 'public', bits.filter(Boolean).join(' '));
            // Files sent with a repeat report go on its occurrence note.
            const attached = this.attachments.attach(actor, input.attachment_ids, { issue: dup.id, note: noteId });
            if (attached?.length) this.attachmentsAdded(actor, dup, attached, noteId);
            if (regression) {
              this.db
                .prepare("UPDATE issues SET status = 'confirmed', resolution = 'reopened', claim_user_id = NULL, claim_expires_at = NULL, status_changed_at = ? WHERE id = ?")
                .run(now, dup.id);
              this.event(actor, p.id, dup.id, 'status_changed', 'status', dup.status, 'confirmed', { reason: 'regression' });
              this.chat.postIssueStatus(actor, dup.id, `${p.key}-${dup.number} reopened as a regression: seen again after being ${dup.status} as fixed${input.commit_sha ? ` (commit ${input.commit_sha.slice(0, 12)})` : ''}.`);
            }
            if (regression) this.touch(dup.id);
            else this.touchUpdated(dup.id);
            const { row, role } = this.issueRow(actor, String(dup.id));
            return { issue: this.issueDto(row, role), created: false, deduplicated: true, regression, older_version: older, before_fix: beforeFix, already_counted: false };
          }
        }

        const number = (this.db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS n').get(p.id) as Row).n;
        const handlerId = this.handlerId(actor, p, input.handler);
        const type = input.type ?? defaultTicketType(input.severity, input.tags);
        const r = this.db
          .prepare(
            `INSERT INTO issues (project_id, number, summary, description, steps, expected, actual, acceptance_criteria, environment, status, type, severity, priority,
              reproducibility, resolution, reporter_id, handler_id, category_id, target_version_id, fingerprint, last_seen_at, commit_sha, branch,
              created_at, updated_at, status_changed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            p.id, number, input.summary, input.description, input.steps, input.expected, input.actual, input.acceptance_criteria,
            input.environment || input.app_version ? JSON.stringify({ ...(input.environment ?? {}), ...(input.app_version ? { app_version: input.app_version } : {}) }) : null,
            handlerId ? 'assigned' : 'new', type, input.severity, input.priority, input.reproducibility,
            actor.id, handlerId, this.categoryId(p, input.category), this.versionId(p, input.target_version, 'target_version'),
            fingerprint, now, input.commit_sha ?? null, input.branch ?? null, now, now, now,
          );
        const id = Number(r.lastInsertRowid);
        fail(id, 'created');
        if (input.error)
          this.insertNote(actor, { id, project_id: p.id }, 'analysis', 'public',
            `Error: ${input.error.type}${input.error.message ? `: ${input.error.message}` : ''}${input.error.stack ? `\n\n\`\`\`\n${input.error.stack}\n\`\`\`` : ''}`, false);
        this.setTags(actor, { id, project_id: p.id }, input.tags);
        const attached = this.attachments.attach(actor, input.attachment_ids, { issue: id });
        if (attached?.length) this.attachmentsAdded(actor, { id, project_id: p.id }, attached, null);
        this.db.prepare('INSERT INTO monitors (issue_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, actor.id);
        this.event(actor, p.id, id, 'created', null, null, null, { summary: input.summary, type, severity: input.severity });
        const { row, role } = this.issueRow(actor, String(id));
        return { issue: this.issueDto(row, role), created: true, deduplicated: false, regression: false, older_version: false, before_fix: false, already_counted: false };
      }),
    );
  }

  updateIssue(actor: Actor, ref: string, input: In<typeof S.UpdateIssue>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'updater', 'edit tickets');
      this.checkRevision(row, input.expected_revision);
      const changes: { col: string; field: string; value: unknown; display: unknown; old: unknown }[] = [];
      const set = (field: string, col: string, value: unknown, display: unknown = value) => {
        if (value !== undefined && value !== row[col]) changes.push({ col, field, value, display, old: row[field] ?? null });
      };
      for (const f of ['summary', 'description', 'steps', 'expected', 'actual', 'acceptance_criteria', 'type', 'severity', 'priority', 'reproducibility', 'commit_sha', 'branch'] as const)
        set(f, f, input[f]);
      if (input.environment !== undefined) set('environment', 'environment', input.environment ? JSON.stringify(input.environment) : null);
      if (input.category !== undefined) set('category', 'category_id', this.categoryId(project, input.category), input.category);
      if (input.target_version !== undefined)
        set('target_version', 'target_version_id', this.versionId(project, input.target_version, 'target_version'), input.target_version);
      if (input.handler !== undefined)
        set('handler', 'handler_id', this.handlerId(actor, project, input.handler), input.handler === 'me' ? actor.username : input.handler);
      for (const c of changes) {
        this.db.prepare(`UPDATE issues SET ${c.col} = ? WHERE id = ?`).run(c.value as any, row.id);
        this.event(actor, project.id, row.id, 'updated', c.field, c.old, c.display);
      }
      const tagsChanged = input.tags ? this.setTags(actor, row, input.tags) : false;
      if (changes.length || tagsChanged) this.touch(row.id);
      return this.getIssue(actor, String(row.id));
    });
  }

  private insertNote(actor: Actor, issue: { id: number; project_id: number }, kind: string, visibility: string, body: string, emit = true, readWhen = '') {
    const r = this.db
      .prepare('INSERT INTO notes (issue_id, author_id, kind, visibility, body, read_when, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(issue.id, actor.id, kind, visibility, body, readWhen, this.ts());
    if (emit) this.event(actor, issue.project_id, issue.id, 'note_added', null, null, null, { note_id: Number(r.lastInsertRowid), kind, visibility });
    this.asks.mentionNote(actor, issue, Number(r.lastInsertRowid), visibility, body);
    return Number(r.lastInsertRowid);
  }

  addNote(actor: Actor, ref: string, input: In<typeof S.AddNote>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const { row, role, project } = this.issueRow(actor, ref);
        this.requireRole(actor, project.id, 'reporter', 'add notes');
        if (input.visibility === 'private' && role < ROLES.developer)
          throw forbidden('Private notes need the developer role', 'Post with visibility "public".');
        const id = this.insertNote(actor, row as any, input.kind, input.visibility, input.body, true, input.read_when ?? '');
        if (input.replaces) this.supersedeLesson(actor, row, input.replaces, id, input.visibility, input.reason);
        const advice = input.kind === 'lesson' && input.body ? lessonAdvice({ text: input.body, read_when: input.read_when ?? '' }) : [];
        const attached = this.attachments.attach(actor, input.attachment_ids, { issue: row.id, note: id });
        if (attached?.length) this.attachmentsAdded(actor, row, attached, id);
        this.touchUpdated(row.id);
        return {
          note: {
            id, issue: `${row.project_key}-${row.number}`, author: actor.username, kind: input.kind, visibility: input.visibility, body: input.body,
            ...(input.kind === 'lesson' ? { read_when: input.read_when ?? '', superseded_by: null } : {}),
            attachments: this.attachments.forIssue(row.id).notes.get(id) ?? [],
          },
          revision: row.revision as number,
          ...(advice.length ? { warnings: advice } : {}),
        };
      }),
    );
  }

  transitionIssue(actor: Actor, ref: string, input: In<typeof S.Transition>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      let { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'change status');
      this.checkRevision(row, input.expected_revision);
      const from = row.status as Status;
      const to = input.status;
      if (input.lesson !== undefined && to !== 'review' && !DONE_STATUSES.includes(to))
        throw invalid('lesson', `A lesson goes with resolving, closing or asking for a review, not with moving to ${to}`, 'Add it now with add_note (kind lesson), or send it when you finish.');
      const learned = this.learned(actor, row, input);
      if (learned.recorded) ({ row, project } = this.issueRow(actor, ref));
      if (from === to && !input.resolution) throw conflict('NO_CHANGE', `Ticket is already ${to}`, 'Send a different status.');
      if (from !== to && !WORKFLOW[from].includes(to))
        throw conflict('INVALID_TRANSITION', `Can't move from ${from} to ${to}`, `Allowed from ${from}: ${WORKFLOW[from].join(', ')}.`, { allowed: WORKFLOW[from] });
      // The review stage follows the same rules whichever route is used (request_review, submit_review, a transition
      // or a card dragged on the board): moving in requests a review, moving out decides it.
      if (to === 'review' && from !== 'review') return this.warned(this.startReview(actor, row, project, input.note ?? ''), learned.warnings);
      if (from === 'review' && to !== 'review') {
        if (to === 'assigned' && this.reviewAuthors(row).includes(actor.id)) return this.warned(this.withdrawReview(actor, row, project, input.note ?? ''), learned.warnings);
        const decided = this.decideReview(actor, row, project, to === 'resolved' ? 'approve' : 'request_changes', {
          note: input.note ?? '', resolution: input.resolution, fixed_version: input.fixed_version, commit_sha: input.commit_sha, duplicate_of: input.duplicate_of,
          override_reason: input.override_reason,
        });
        return this.warned(decided, learned.warnings);
      }
      return this.warned(this.moveStatus(actor, row, project, input), learned.warnings);
    });
  }

  /**
   * What the caller says the work taught (DF-57), on the calls that finish it: a lesson becomes a lesson note, "none: why"
   * is kept as the ticket's answer, and the entries that helped or were wrong are marked. recorded: a lesson or a none was
   * written (the ticket's row must then be read again). A mark that can't be saved is a warning: it never stops someone
   * finishing their work. Runs in the caller's transaction, so a refused move records nothing.
   */
  private learned(
    actor: Actor,
    row: Row,
    input: { lesson?: Parameters<typeof parseLesson>[0]; helped?: number[]; wrong?: (number | { id: number; reason?: string })[] },
  ): { recorded: boolean; warnings: Warning[] } {
    const warnings: Warning[] = [];
    const mark = (id: number, kind: 'helped' | 'wrong', reason: string) => {
      try {
        this.brain.recordMark(actor, id, kind, row.id, reason, kind);
      } catch (e) {
        if (!(e instanceof DfError)) throw e;
        warnings.push({ code: 'MARK_NOT_SAVED', message: `${kind} ${id} was not saved: ${e.message}`, hint: e.hint ?? 'Mark it with brain_mark.' });
      }
    };
    for (const id of new Set(input.helped ?? [])) mark(id, 'helped', '');
    for (const w of input.wrong ?? []) typeof w === 'number' ? mark(w, 'wrong', '') : mark(w.id, 'wrong', w.reason ?? '');
    if (input.lesson === undefined) return { recorded: false, warnings };
    const said = parseLesson(input.lesson);
    if ('none' in said) {
      this.db.prepare('INSERT INTO no_lessons (issue_id, reason, stated_by, stated_at) VALUES (?, ?, ?, ?)').run(row.id, said.none, actor.id, this.ts());
      this.event(actor, row.project_id, row.id, 'no_lesson', null, null, said.none);
      return { recorded: true, warnings };
    }
    // Sent again (request_review, then resolve): one note is enough.
    if (this.db.prepare("SELECT 1 FROM notes WHERE issue_id = ? AND kind = 'lesson' AND trim(body) = ? AND created_at >= ?").get(row.id, said.text, this.cycleStart(row).at))
      return { recorded: false, warnings };
    const id = this.insertNote(actor, row as any, 'lesson', 'public', said.text, true, said.read_when);
    if (said.replaces) this.supersedeLesson(actor, row, said.replaces, id, 'public', said.reason);
    return { recorded: true, warnings: [...warnings, ...lessonAdvice(said)] };
  }

  /**
   * A later lesson on the same ticket replaces an earlier one: recall and the index stop handing the old one out, and it
   * stays on the ticket, saying what replaced it. Developers only, with a reason, and never a run (it works from ticket
   * text unattended). An agent doesn't replace what a person wrote, and a private lesson never stands in for a public one,
   * which everyone could read. The old lesson's author is told; the log of changes shows it, and restoreLesson undoes it.
   */
  private supersedeLesson(actor: Actor, row: Row, oldId: number, newId: number, visibility: string, reason = '') {
    this.refuseRunToken(actor, 'replace an earlier lesson');
    this.requireRole(actor, row.project_id, 'developer', 'replace a lesson');
    const key = `${row.project_key}-${row.number}`;
    const old = this.lessonRow(oldId);
    if (!old || old.issue_id !== row.id || oldId === newId) throw invalid('replaces', `Note ${oldId} is not a lesson on ${key}`, 'Give the id of a lesson note on this ticket (get_issue lists them).');
    if (old.superseded_by) throw conflict('LESSON_REPLACED', `Lesson ${oldId} was already replaced by note ${old.superseded_by}`, `Replace that one instead (replaces: ${old.superseded_by}).`);
    if (!reason.trim()) throw invalid('reason', 'Replacing a lesson needs a reason', 'Say what was wrong with it: whoever wrote it is told, and can bring it back.');
    this.refuseRetiring(actor, old);
    if (visibility === 'private' && old.visibility === 'public') throw invalid('visibility', `Lesson ${oldId} is public: a private one can't replace it`, 'Post yours as public, or add it beside the old one without replaces.');
    this.db.prepare('UPDATE notes SET superseded_by = ? WHERE id = ?').run(newId, oldId);
    this.lessonChanged(actor, row, 'replaced', oldId, newId, reason, old, `replaced your lesson on ${key} (note ${oldId}) with note ${newId}`);
  }

  private lessonRow(id: number): Row | undefined {
    return this.db.prepare("SELECT n.id, n.issue_id, n.visibility, n.superseded_by, n.author_id, u.username AS author, u.kind AS author_kind FROM notes n JOIN users u ON u.id = n.author_id WHERE n.id = ? AND n.kind = 'lesson'").get(id) as Row | undefined;
  }

  private refuseRetiring(actor: Actor, note: Row) {
    if (actor.kind === 'agent' && note.author_kind === 'human')
      throw forbidden(`${note.author} wrote lesson ${note.id}, and agents don't replace what a person wrote`, 'Add your lesson beside it (without replaces), or ask them on the ticket (ask_person).');
  }

  /** Log a lesson replaced or brought back, and tell whoever wrote the one that is no longer handed out. */
  private lessonChanged(actor: Actor, row: Row, action: 'replaced' | 'restored', noteId: number, otherId: number, reason: string, retired: Row, told: string) {
    this.db.prepare('INSERT INTO lesson_changes (note_id, other_id, action, reason, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)').run(noteId, otherId, action, reason.trim(), actor.id, this.ts());
    this.event(actor, row.project_id, row.id, `lesson_${action}`, null, null, null, { note_id: noteId, by: otherId });
    // The thread is open to everyone on the project, a private lesson isn't: then only that it happened.
    if (retired.author_id !== actor.id) this.asks.tell(actor, `${row.project_key}-${row.number}`, retired.author, told, retired.visibility === 'public' ? reason : '');
  }

  /** POST /brain/lessons/:id/restore: take a replacement back. The lesson is handed out again, and what replaced it isn't. */
  restoreLesson(actor: Actor, id: number, input: In<typeof S.RestoreLesson>) {
    this.need(actor, 'write');
    this.refuseRunToken(actor, 'bring back a lesson');
    return tx(this.db, () => {
      const missing = () => notFound('Lesson', String(id), 'Give the id of a lesson note (get_issue lists them, brain_changes the ones replaced).');
      const old = Number.isInteger(id) && id > 0 ? this.lessonRow(id) : undefined;
      if (!old) throw missing();
      const { row, role } = this.issueRow(actor, String(old.issue_id));
      if (old.visibility === 'private' && role < ROLES.developer && old.author_id !== actor.id) throw missing();
      this.requireRole(actor, row.project_id, 'developer', 'bring back a lesson');
      if (!old.superseded_by) throw conflict('NO_CHANGE', `Lesson ${id} is not replaced`, 'It is handed out as it is.');
      if (actor.kind === 'agent' && !input.reason?.trim()) throw invalid('reason', "An agent's edit needs a reason", 'Say why the earlier lesson is right after all.');
      const by = this.lessonRow(old.superseded_by)!;
      if (by.superseded_by) throw conflict('LESSON_REPLACED', `Lesson ${by.id}, which replaced it, was replaced by note ${by.superseded_by} itself`, `Bring back lesson ${by.id} first, or add a lesson that replaces note ${by.superseded_by}.`);
      this.refuseRetiring(actor, by);
      this.db.prepare('UPDATE notes SET superseded_by = NULL WHERE id = ?').run(old.id);
      this.db.prepare('UPDATE notes SET superseded_by = ? WHERE id = ?').run(old.id, by.id);
      this.lessonChanged(actor, row as Row, 'restored', old.id, by.id, input.reason ?? '', by, `brought back lesson ${old.id} on ${row.project_key}-${row.number}, which yours (note ${by.id}) had replaced`);
      this.touchUpdated(row.id);
      return { note_id: old.id as number, issue: `${row.project_key}-${row.number}`, replaced: by.id as number };
    });
  }

  /** A result with more warnings in front of its own. */
  private warned<T extends object>(out: T, extra: Warning[]): T {
    return extra.length ? { ...out, warnings: [...extra, ...((out as { warnings?: Warning[] }).warnings ?? [])] } : out;
  }

  /**
   * Change an issue's status (already checked against WORKFLOW and the actor's role) with everything that goes with
   * it: resolution, handler, fixed version, commit, the WIP limit of the column it enters, events, a note and the
   * issue thread's status line. Returns the issue, with warnings when there are any.
   */
  private moveStatus(
    actor: Actor,
    row: Row,
    project: Row,
    input: Omit<In<typeof S.Transition>, 'expected_revision'>,
    opts: { enforceWip?: boolean; clearClaim?: boolean; chatLine?: string | null; noteKind?: string; approving?: boolean } = {},
  ) {
    const from = row.status as Status;
    const to = input.status;
    let resolution: string = row.resolution;
    let handlerId: number | null = row.handler_id;
    const done = DONE_STATUSES.includes(to);
    if (done) {
      resolution = input.resolution ?? (['open', 'reopened'].includes(row.resolution) ? 'fixed' : row.resolution);
      if (resolution === 'open' || resolution === 'reopened')
        throw invalid('resolution', `A ${to} ticket can't have resolution "${resolution}"`, 'Use fixed, duplicate, not_a_bug, wont_fix, unable_to_duplicate, not_fixable or suspended.');
    } else {
      if (input.resolution && input.resolution !== 'open' && input.resolution !== 'reopened')
        throw invalid('resolution', `Resolution "${input.resolution}" only applies to resolved or closed tickets`, 'Omit resolution when reopening or triaging.');
      if (DONE_STATUSES.includes(from)) resolution = 'reopened';
    }
    const warnings: Warning[] = [];
    if (from !== to) {
      const wip = this.wipCheck(actor, project, to, opts.enforceWip ?? true);
      if (wip) warnings.push(wip);
    }
    if (to === 'assigned') handlerId = input.handler ? this.handlerId(actor, project, input.handler) : (row.handler_id ?? actor.id);
    if (resolution === 'duplicate') {
      if (!input.duplicate_of) throw invalid('duplicate_of', 'Resolution "duplicate" needs duplicate_of', 'Give the key of the ticket this one duplicates.');
      this.link(actor, String(row.id), { type: 'duplicate_of', target: input.duplicate_of });
    }
    const fixedVersion = input.fixed_version ? this.versionId(project, input.fixed_version, 'fixed_version') : row.fixed_version_id;
    const clearClaim = done || !!opts.clearClaim;
    // Quality gates on the way into resolved or closed: a person's sign-off where the project asks for one, then the
    // Definition of Done when it is resolved as fixed. Either may refuse the move; nothing has been written yet.
    const entering = done && !DONE_STATUSES.includes(from);
    const signedOff = entering ? this.signoffGate(actor, row, project, to) : null;
    if (entering && resolution === 'fixed')
      warnings.push(...this.doneGate(actor, row, project, { commit_sha: input.commit_sha, override_reason: input.override_reason, approving: opts.approving }));

    this.db
      .prepare(
        `UPDATE issues SET status = ?, resolution = ?, handler_id = ?, fixed_version_id = ?, commit_sha = COALESCE(?, commit_sha)${clearClaim ? ', claim_user_id = NULL, claim_expires_at = NULL' : ''}${from !== to ? ', status_changed_at = ?' : ''} WHERE id = ?`,
      )
      .run(to, resolution, handlerId, fixedVersion, input.commit_sha ?? null, ...(from !== to ? [this.ts()] : []), row.id);
    if (from !== to) this.event(actor, project.id, row.id, 'status_changed', 'status', from, to);
    const statusLine =
      opts.chatLine !== undefined ? opts.chatLine : this.statusLine(`${row.project_key}-${row.number}`, from, to, resolution, input.fixed_version ?? null, input.commit_sha ?? null);
    if (statusLine) this.chat.postIssueStatus(actor, row.id, statusLine);
    if (resolution !== row.resolution) this.event(actor, project.id, row.id, 'updated', 'resolution', row.resolution, resolution);
    if (handlerId !== row.handler_id)
      this.event(actor, project.id, row.id, 'updated', 'handler', row.handler, (this.db.prepare('SELECT username FROM users WHERE id = ?').get(handlerId) as Row).username);
    if (fixedVersion !== row.fixed_version_id) this.event(actor, project.id, row.id, 'updated', 'fixed_version', row.fixed_version, input.fixed_version);
    if (input.commit_sha && input.commit_sha !== row.commit_sha) this.event(actor, project.id, row.id, 'updated', 'commit_sha', row.commit_sha, input.commit_sha);
    if (input.note) this.insertNote(actor, row as any, opts.noteKind ?? (to === 'resolved' ? 'fix' : 'comment'), 'public', input.note);
    if (signedOff) signedOff();
    this.touch(row.id);
    const out = this.getIssue(actor, String(row.id));
    return warnings.length ? { ...out, warnings } : out;
  }

  // ---------------------------------------------------------------- quality gates: Definition of Done and sign-off

  /** A project's Definition of Done (mode and every rule, on or off) and its sign-off tags and categories, from its row. */
  private qualitySettings(p: Row): { done: { mode: DoneMode; rules: Record<DoneRule, DoneRuleSetting> }; signoff: { tags: string[]; categories: string[] } } {
    const json = <T>(v: unknown, fallback: T): T => {
      try {
        return (typeof v === 'string' ? JSON.parse(v) : fallback) ?? fallback;
      } catch {
        return fallback;
      }
    };
    const stored = json<Record<string, { tags?: string[]; categories?: string[] }>>(p.done_rules, {});
    const rules = Object.fromEntries(
      DONE_RULES.map((r) => [r, { enabled: !!stored[r], tags: stored[r]?.tags ?? [], categories: stored[r]?.categories ?? [] }]),
    ) as Record<DoneRule, DoneRuleSetting>;
    const mode: DoneMode = p.done_mode === 'off' || p.done_mode === 'enforce' ? p.done_mode : 'warn';
    return { done: { mode, rules }, signoff: { tags: json<string[]>(p.signoff_tags, []), categories: json<string[]>(p.signoff_categories, []) } };
  }

  /** The project's category names as stored, for each given name (any case); 400 naming the first that doesn't exist. */
  private categoryNames(p: Row, names: string[], field: string): string[] {
    const all = (this.db.prepare('SELECT name FROM categories WHERE project_id = ? ORDER BY name').all(p.id) as Row[]).map((r) => r.name as string);
    return [...new Set(names.map((n) => {
      const hit = all.find((c) => c.toLowerCase() === n.trim().toLowerCase());
      if (!hit) throw invalid(field, `Category '${n}' doesn't exist in ${p.key}`, all.length ? `Use one of: ${all.join(', ')}` : 'This project has no categories yet; add one first.');
      return hit;
    }))];
  }

  private tagNames(names: string[]) {
    return [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))].sort();
  }

  /** Apply the done and signoff parts of a project update; each change is a project event with old and new values. */
  private updateQuality(actor: Actor, p: Row, input: In<typeof S.UpdateProject>) {
    const before = this.qualitySettings(p);
    if (input.done?.mode && input.done.mode !== before.done.mode) {
      this.db.prepare('UPDATE projects SET done_mode = ? WHERE id = ?').run(input.done.mode, p.id);
      this.event(actor, p.id, null, 'project_updated', 'done_mode', before.done.mode, input.done.mode);
    }
    if (input.done?.rules) {
      const next: Record<string, { tags: string[]; categories: string[] }> = {};
      for (const r of DONE_RULES) if (before.done.rules[r].enabled) next[r] = { tags: before.done.rules[r].tags, categories: before.done.rules[r].categories };
      for (const [rule, v] of Object.entries(input.done.rules)) {
        if (v === undefined) continue;
        const on = typeof v === 'boolean' ? v : v.enabled;
        if (!on) delete next[rule];
        else if (typeof v === 'boolean') next[rule] = next[rule] ?? { tags: [], categories: [] };
        else
          next[rule] = {
            tags: v.tags ? this.tagNames(v.tags) : (next[rule]?.tags ?? []),
            categories: v.categories ? this.categoryNames(p, v.categories, `done.rules.${rule}.categories`) : (next[rule]?.categories ?? []),
          };
      }
      const compact = (x: Record<string, { tags: string[]; categories: string[] }>) =>
        Object.fromEntries(DONE_RULES.filter((r) => x[r]).map((r) => [r, Object.fromEntries(Object.entries(x[r]!).filter(([, l]) => l.length))]));
      const was = compact(Object.fromEntries(DONE_RULES.filter((r) => before.done.rules[r].enabled).map((r) => [r, before.done.rules[r]])));
      const now = compact(next);
      if (JSON.stringify(now) !== JSON.stringify(was)) {
        this.db.prepare('UPDATE projects SET done_rules = ? WHERE id = ?').run(JSON.stringify(now), p.id);
        this.event(actor, p.id, null, 'project_updated', 'done_rules', was, now);
      }
    }
    if (input.signoff) {
      const tags = input.signoff.tags ? this.tagNames(input.signoff.tags) : before.signoff.tags;
      const categories = input.signoff.categories ? this.categoryNames(p, input.signoff.categories, 'signoff.categories') : before.signoff.categories;
      if (JSON.stringify(tags) !== JSON.stringify(before.signoff.tags)) {
        this.db.prepare('UPDATE projects SET signoff_tags = ? WHERE id = ?').run(JSON.stringify(tags), p.id);
        this.event(actor, p.id, null, 'project_updated', 'signoff_tags', before.signoff.tags, tags);
      }
      if (JSON.stringify(categories) !== JSON.stringify(before.signoff.categories)) {
        this.db.prepare('UPDATE projects SET signoff_categories = ? WHERE id = ?').run(JSON.stringify(categories), p.id);
        this.event(actor, p.id, null, 'project_updated', 'signoff_categories', before.signoff.categories, categories);
      }
    }
  }

  /** The issue row's project settings (issueSelect carries them as project_* columns). */
  private rowQuality(row: Row) {
    return this.qualitySettings({ done_mode: row.project_done_mode, done_rules: row.project_done_rules, signoff_tags: row.project_signoff_tags, signoff_categories: row.project_signoff_categories });
  }

  /** Whether a rule (or sign-off) scoped to these tags and categories applies to the issue: always when both are empty. */
  private applies(row: Row, scope: { tags: string[]; categories: string[] }) {
    if (!scope.tags.length && !scope.categories.length) return true;
    const tags = (JSON.parse(row.tags_json ?? '[]') as string[]).map((t) => t.toLowerCase());
    const cat = String(row.category ?? '').toLowerCase();
    return scope.tags.some((t) => tags.includes(t)) || (!!cat && scope.categories.some((c) => c.toLowerCase() === cat));
  }

  /**
   * Check an issue against its project's Definition of Done. extra describes a resolve in progress: the commit it
   * records, and whether it is the approval of a review (which is the review the rule asks for).
   */
  private doneCheck(row: Row, verification: Verification, cycle: { at: string }, extra: { commit_sha?: string; approver?: string } = {}): DoneState {
    const { mode, rules } = this.rowQuality(row).done;
    if (mode === 'off') return { mode, rules: [], ok: true };
    const out: DoneCheck[] = [];
    for (const rule of DONE_RULES) {
      const setting = rules[rule];
      if (!setting.enabled || !this.applies(row, setting)) continue;
      if (rule === 'lesson_recorded') {
        if ((row.type ?? 'bug') !== 'bug') continue;
        const [noneAt, ...why] = String(row.no_lesson ?? '').split('|');
        if (row.lesson_at && row.lesson_at >= cycle.at) out.push({ rule, ok: true, detail: 'Lesson recorded' });
        else if (noneAt && noneAt >= cycle.at) out.push({ rule, ok: true, detail: `No lesson: ${why.join('|')}` });
        else out.push({ rule, ok: false, detail: 'No lesson recorded' });
        continue;
      }
      if (rule === 'tests_verified') out.push({ rule, ok: verification.state === 'verified', detail: verification.detail });
      else if (rule === 'commit_recorded') {
        const sha = extra.commit_sha ?? (row.commit_sha as string | null);
        const run = row.commit_run_at && row.commit_run_at >= cycle.at;
        out.push(
          sha
            ? { rule, ok: true, detail: `Commit ${sha.slice(0, 12)}` }
            : run
              ? { rule, ok: true, detail: 'A test run records its commit' }
              : { rule, ok: false, detail: 'No commit recorded' },
        );
      } else if (rule === 'reviewed') {
        const [at, by, head] = String(row.approved_review ?? '||').split('|');
        const [, chState, chHead] = String(row.change_info ?? '').split('|');
        // With a change, the approval must be on its current head (a merged change's last head counts).
        const stale = !!chHead && !!head && head !== chHead && chState !== 'merged';
        if (extra.approver) out.push({ rule, ok: true, detail: `Approved by ${extra.approver}` });
        else if (at && at >= cycle.at && stale) out.push({ rule, ok: false, detail: `Approved by ${by} before the latest commits` });
        else if (at && at >= cycle.at) out.push({ rule, ok: true, detail: `Approved by ${by}` });
        else out.push({ rule, ok: false, detail: 'Not reviewed by someone else yet' });
      } else if (rule === 'change_merged') {
        const merged = this.db.prepare("SELECT external_id, merged_at FROM changes WHERE issue_id = ? AND state = 'merged' AND coalesce(merged_at, updated_at) >= ? ORDER BY id DESC").get(row.id, cycle.at) as Row | undefined;
        out.push(merged ? { rule, ok: true, detail: `Change #${merged.external_id} merged` } : { rule, ok: false, detail: row.change_info ? 'Its change is not merged yet' : 'No change for it yet' });
      } else if (rule === 'checks_passing') {
        const [chId, , chHead] = String(row.change_info ?? '').split('|');
        if (!chId) out.push({ rule, ok: false, detail: 'No change, so no checks' });
        else {
          const checks = this.db.prepare("SELECT name, status, conclusion FROM change_checks WHERE change_id = ? AND head_sha = ? AND source <> 'dragonfly'").all(Number(chId), chHead ?? "") as Row[];
          const bad = checks.filter((c) => c.status === 'completed' && !['success', 'neutral', 'skipped'].includes(c.conclusion));
          const running = checks.filter((c) => c.status !== 'completed');
          out.push(
            bad.length ? { rule, ok: false, detail: `Failing: ${bad.map((c) => c.name).join(', ')}` }
            : running.length ? { rule, ok: false, detail: `Still running: ${running.map((c) => c.name).join(', ')}` }
            : checks.length ? { rule, ok: true, detail: `${checks.length} ${checks.length === 1 ? 'check' : 'checks'} passed` }
            : { rule, ok: false, detail: 'No checks reported' },
          );
        }
      } else {
        const n = Number(row.doc_count ?? 0);
        out.push(n ? { rule, ok: true, detail: `${n} ${n === 1 ? 'doc' : 'docs'} linked` } : { rule, ok: false, detail: 'No documentation linked' });
      }
    }
    return { mode, rules: out, ok: out.every((r) => r.ok) };
  }

  /** How to make a failing rule pass, naming the REST route (MCP rewrites hints it knows to tool names). */
  private doneHint(key: string, c: DoneCheck) {
    switch (c.rule) {
      case 'tests_verified':
        return `Record the test that proves the fix with POST /api/v1/issues/${key}/tests (name, result, commit_sha).`;
      case 'commit_recorded':
        return 'Give commit_sha when resolving, or record a test run with commit_sha.';
      case 'reviewed':
        return 'Ask for a review with request_review; someone who did not do the work approves it.';
      case 'change_merged':
        return 'Open a change for the ticket branch (open_change), get it reviewed, then merge it (merge_change).';
      case 'lesson_recorded':
        return 'Pass lesson: what the next agent on something similar should know, in a sentence or two, or "none: <why>". Once the ticket has moved, add_note with kind lesson does the same.';
      case 'checks_passing':
        return "Fix what the change's failing checks report and push again; get_change lists them.";
      default:
        return 'Link the docs you wrote or updated with add_doc.';
    }
  }

  /**
   * The Definition of Done on resolving as fixed. warn: a warning per failing rule (tests keep their 0.4 codes). enforce:
   * refused with 409 DONE_RULES_FAILING, unless a person who manages the project gives override_reason, which is
   * recorded as a done_overridden event. Agents can never override, whatever their role.
   */
  private doneGate(actor: Actor, row: Row, project: Row, input: { commit_sha?: string; override_reason?: string; approving?: boolean }): Warning[] {
    const key = `${row.project_key}-${row.number}`;
    const cycle = this.cycleStart(row);
    const verification = this.verification(row, undefined, cycle);
    const check = this.doneCheck(row, verification, cycle, { commit_sha: input.commit_sha, approver: input.approving ? actor.username : undefined });
    const failing = check.rules.filter((r) => !r.ok);
    if (!failing.length) return [];
    if (check.mode === 'warn')
      return failing.map((c) => {
        if (c.rule === 'tests_verified') return this.unverifiedWarning(key, verification);
        const code = { commit_recorded: 'NO_COMMIT', reviewed: 'NOT_REVIEWED', docs_linked: 'NO_DOCS', change_merged: 'NOT_MERGED', checks_passing: 'CHECKS_FAILING', lesson_recorded: 'NO_LESSON' }[c.rule as Exclude<DoneRule, 'tests_verified'>];
        return { code, message: `Resolved as fixed, but the Definition of Done isn't met: ${c.detail.toLowerCase()}`, hint: this.doneHint(key, c) };
      });
    const mayOverride = this.canSignOff(actor, project.id);
    const reason = input.override_reason?.trim();
    if (reason) {
      if (!mayOverride)
        throw forbidden(
          actor.kind === 'agent'
            ? "Agents can't override the Definition of Done"
            : 'Only a project manager or administrator can override the Definition of Done',
          'Make the failing rules pass instead: ' + failing.map((c) => this.doneHint(key, c)).join(' '),
        );
      this.event(actor, project.id, row.id, 'done_overridden', 'done', null, failing.map((c) => c.rule).join(', '), { reason, failing });
      return [{ code: 'DONE_OVERRIDDEN', message: `Resolved although ${failing.length === 1 ? 'a rule fails' : `${failing.length} rules fail`} (${failing.map((c) => c.rule).join(', ')}); your reason is recorded`, hint: 'The override is in the ticket history.' }];
    }
    throw conflict(
      'DONE_RULES_FAILING',
      `${key} can't be resolved as fixed: ${project.key} enforces its Definition of Done and ${failing.length} of ${check.rules.length} rules fail (${failing.map((c) => `${c.rule}: ${c.detail}`).join('; ')})`,
      failing.map((c) => this.doneHint(key, c)).join(' ') + (mayOverride ? ' As a project manager you can resolve anyway with override_reason, which is recorded.' : ''),
      { rules: check.rules, failing: failing.map((c) => c.rule) },
    );
  }

  /** Whether this issue needs a person's sign-off (its tags or category are on the project's list), and why. */
  private signoffReason(row: Row): string | null {
    const { tags, categories } = this.rowQuality(row).signoff;
    if (!tags.length && !categories.length) return null;
    const mine = (JSON.parse(row.tags_json ?? '[]') as string[]).map((t) => t.toLowerCase());
    const tag = tags.find((t) => mine.includes(t));
    if (tag) return `tag ${tag}`;
    const cat = categories.find((c) => c.toLowerCase() === String(row.category ?? '').toLowerCase());
    return cat ? `category ${cat}` : null;
  }

  /** Sign-off as the issue shows it. Approvals count until the issue is next reopened. */
  private signoffState(row: Row, cycle: { at: string }) {
    const reason = this.signoffReason(row);
    const latest = row.signoff_id
      ? {
          id: row.signoff_id as number, action: row.signoff_action as 'resolve' | 'close', requested_by: row.signoff_requester as string,
          requested_at: row.signoff_requested_at as string, note: row.signoff_note as string,
          outcome: (row.signoff_outcome ?? null) as 'approved' | 'declined' | null, decided_by: (row.signoff_decider ?? null) as string | null,
          decision_note: (row.signoff_decision_note ?? '') as string, decided_at: (row.signoff_decided_at ?? null) as string | null, implicit: !!row.signoff_implicit,
        }
      : null;
    const current = latest && (!latest.decided_at || latest.decided_at >= cycle.at) ? latest : null;
    const state: 'not_required' | 'needed' | 'pending' | 'approved' | 'declined' = !reason
      ? current?.outcome === 'approved' ? 'approved' : 'not_required'
      : !current ? 'needed' : !current.decided_at ? 'pending' : current.outcome === 'approved' ? 'approved' : 'declined';
    return { required: !!reason, reason, state, latest: current };
  }

  /** People who can approve sign-offs on a project: humans with the manager role there (or above it); else its human admins. */
  private signoffApprovers(projectId: number): Row[] {
    const humans = this.db.prepare("SELECT * FROM users WHERE kind = 'human' AND disabled = 0 ORDER BY username").all() as Row[];
    const managers = humans.filter((u) => !u.is_admin && (this.roles(this.asActor(u)).get(projectId) ?? 0) >= ROLES.manager);
    return managers.length ? managers : humans.filter((u) => u.is_admin);
  }

  private asActor(u: Row): Actor {
    return { id: u.id, username: u.username, kind: u.kind, isAdmin: !!u.is_admin, scopes: ['read'], via: 'token' };
  }

  /** A person (never an agent, whatever its role) with the manager role on the project, or an administrator. */
  canSignOff(actor: Actor, projectId: number) {
    return actor.kind === 'human' && (actor.isAdmin || this.roleOn(actor, projectId) >= ROLES.manager);
  }

  /**
   * Sign-off on the way into resolved or closed. Not needed, or already approved: nothing to do. A person who can sign
   * off: allowed, and their move is recorded as the sign-off (the returned step runs once the move is written).
   * Anyone else (agents, and people who don't manage the project): refused with 409 SIGNOFF_REQUIRED.
   */
  private signoffGate(actor: Actor, row: Row, project: Row, to: Status): (() => void) | null {
    const st = this.signoffState(row, this.cycleStart(row));
    if (!st.required || st.state === 'approved') return null;
    const key = `${row.project_key}-${row.number}`;
    if (this.canSignOff(actor, project.id))
      return () => {
        const now = this.ts();
        const note = `Signed off by ${to === 'closed' ? 'closing' : 'resolving'} it`;
        let id: number;
        if (st.state === 'pending') {
          id = st.latest!.id;
          this.db.prepare("UPDATE signoffs SET decided_by = ?, outcome = 'approved', decision_note = ?, decided_at = ?, implicit = 1 WHERE id = ?").run(actor.id, note, now, id);
        } else
          id = Number(
            this.db
              .prepare("INSERT INTO signoffs (issue_id, requested_by, action, requested_at, decided_by, outcome, decision_note, decided_at, implicit) VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, 1)")
              .run(row.id, actor.id, to === 'closed' ? 'close' : 'resolve', now, actor.id, note, now).lastInsertRowid,
          );
        this.event(actor, project.id, row.id, 'signoff_decided', 'signoff', null, 'approved', { signoff_id: id, verdict: 'approve', note, implicit: true });
      };
    const why = st.reason!;
    const hint =
      st.state === 'pending'
        ? `${st.latest!.requested_by} asked for sign-off ${st.latest!.requested_at}; wait until a person approves it (it shows in their Waiting on you), then try again.`
        : st.state === 'declined'
          ? `${st.latest!.decided_by} declined the sign-off: "${st.latest!.decision_note}". Address that, then ask again with request_signoff.`
          : actor.kind === 'agent'
            ? 'Ask a person to approve it with request_signoff (a note saying what to check). An agent can never sign off, whatever its role.'
            : 'Ask a project manager to approve it with request_signoff, or ask them to resolve it.';
    throw conflict('SIGNOFF_REQUIRED', `${key} needs a person's sign-off before it can be ${to} (${project.key} asks for one on ${why})`, hint, {
      reason: why, state: st.state,
    });
  }

  /** Every sign-off of an issue, oldest first. */
  private signoffsFor(issueId: number) {
    return (
      this.db
        .prepare(
          `SELECT s.*, rq.username AS requester, dd.username AS decider FROM signoffs s JOIN users rq ON rq.id = s.requested_by
           LEFT JOIN users dd ON dd.id = s.decided_by WHERE s.issue_id = ? ORDER BY s.id`,
        )
        .all(issueId) as Row[]
    ).map((s) => ({
      id: s.id as number, action: s.action as string, requested_by: s.requester as string, requested_at: s.requested_at as string, note: s.note as string,
      outcome: (s.outcome ?? null) as 'approved' | 'declined' | null, decided_by: (s.decider ?? null) as string | null, decision_note: s.decision_note as string,
      decided_at: (s.decided_at ?? null) as string | null, implicit: !!s.implicit,
    }));
  }

  /**
   * Tell people about a sign-off in the issue's chat thread (started if needed), as the actor. Best effort: a project
   * whose channel is archived, or an actor who can't post there, just gets no message.
   */
  private signoffNotice(actor: Actor, key: string, body: string) {
    try {
      const t = this.chat.issueThread(actor, key, true, 1);
      if (t.thread) this.chat.postMessage(actor, t.thread.channel.slug, { body, parent_id: t.thread.root.id } as any);
    } catch {
      // nothing to tell, or nowhere to tell it
    }
  }

  /** Ask a person to approve resolving or closing an issue that needs sign-off. */
  requestSignoff(actor: Actor, ref: string, input: In<typeof S.RequestSignoff>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'request sign-off');
      const key = `${row.project_key}-${row.number}`;
      if (row.status === 'closed') throw conflict('ISSUE_CLOSED', `${key} is closed`, 'Reopen it first if there is more to do.');
      const st = this.signoffState(row, this.cycleStart(row));
      if (!st.required)
        throw conflict('SIGNOFF_NOT_REQUIRED', `${key} doesn't need sign-off`, `${project.key} asks for sign-off only on tickets with certain tags or categories (get_project: signoff). Resolve it as usual.`);
      if (st.state === 'approved') throw conflict('ALREADY_SIGNED_OFF', `${st.latest!.decided_by} already signed off ${key}`, 'Go ahead and resolve or close it.');
      if (st.state === 'pending')
        throw conflict('SIGNOFF_PENDING', `${st.latest!.requested_by} already asked for sign-off on ${key}`, 'Wait for a person to decide it; it shows in their Waiting on you.', {
          requested_by: st.latest!.requested_by, requested_at: st.latest!.requested_at,
        });
      const now = this.ts();
      const id = Number(
        this.db.prepare('INSERT INTO signoffs (issue_id, requested_by, action, note, requested_at) VALUES (?, ?, ?, ?, ?)').run(row.id, actor.id, input.action, input.note, now).lastInsertRowid,
      );
      this.event(actor, project.id, row.id, 'signoff_requested', 'signoff', null, actor.username, { signoff_id: id, action: input.action, note: input.note });
      const who = this.signoffApprovers(project.id).filter((u) => u.id !== actor.id).map((u) => `@${u.username}`);
      const note = input.note.trim() ? ` "${oneLine(input.note, 280)}"` : '';
      this.signoffNotice(actor, key, `Sign-off needed to ${input.action} ${key} (${st.reason}), asked by ${actor.username}.${note}${who.length ? ` ${who.join(' ')}: approve or decline it on the ticket page.` : ''}`);
      this.touchUpdated(row.id);
      return this.getIssue(actor, String(row.id));
    });
  }

  /** A person approves or declines an issue's sign-off. Approving needs no request first; declining needs one. */
  decideSignoff(actor: Actor, ref: string, input: In<typeof S.DecideSignoff>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      const key = `${row.project_key}-${row.number}`;
      if (!this.canSignOff(actor, project.id))
        throw forbidden(
          actor.kind === 'agent' ? "Agents can't sign off, whatever their role: a person has to" : `Only a project manager or administrator can sign off ${project.key} tickets`,
          actor.kind === 'agent' ? 'Ask for it with request_signoff; it shows in the approvers\' Waiting on you.' : 'Ask a project manager.',
        );
      const st = this.signoffState(row, this.cycleStart(row));
      if (!st.required) throw conflict('SIGNOFF_NOT_REQUIRED', `${key} doesn't need sign-off`, `${project.key} asks for sign-off only on tickets with certain tags or categories.`);
      if (st.state === 'approved') throw conflict('ALREADY_SIGNED_OFF', `${st.latest!.decided_by} already signed off ${key}`, 'Nothing to decide.');
      if (st.state !== 'pending' && input.verdict === 'decline')
        throw conflict('NO_SIGNOFF_REQUEST', `Nobody has asked for sign-off on ${key}`, 'Decline a request once someone asks; to stop the work, comment or change its status instead.');
      const now = this.ts();
      const outcome = input.verdict === 'approve' ? 'approved' : 'declined';
      let id: number;
      let requester: number;
      if (st.state === 'pending') {
        id = st.latest!.id;
        requester = (this.db.prepare('SELECT requested_by FROM signoffs WHERE id = ?').get(id) as Row).requested_by;
        this.db.prepare('UPDATE signoffs SET decided_by = ?, outcome = ?, decision_note = ?, decided_at = ? WHERE id = ?').run(actor.id, outcome, input.note, now, id);
      } else {
        requester = actor.id;
        id = Number(
          this.db
            .prepare('INSERT INTO signoffs (issue_id, requested_by, action, requested_at, decided_by, outcome, decision_note, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(row.id, actor.id, 'resolve', now, actor.id, outcome, input.note, now).lastInsertRowid,
        );
      }
      this.event(actor, project.id, row.id, 'signoff_decided', 'signoff', null, outcome, { signoff_id: id, verdict: input.verdict, note: input.note });
      if (requester !== actor.id) {
        const asker = (this.db.prepare('SELECT username FROM users WHERE id = ?').get(requester) as Row).username;
        const note = input.note.trim() ? `: "${oneLine(input.note, 280)}"` : '.';
        this.signoffNotice(actor, key, `@${asker} sign-off on ${key} ${outcome} by ${actor.username}${note}`);
      }
      this.touchUpdated(row.id);
      return this.getIssue(actor, String(row.id));
    });
  }

  /**
   * What waits on the actor, across the projects they can see: sign-offs they can approve, issues in feedback they
   * reported or handle or that are tagged for them (owner-<username>; needs-hands or needs-human where they manage),
   * reviews they could do in projects they manage, and unread @mentions. Never anything they can't see.
   */
  waitingOnMe(actor: Actor, q: In<typeof S.WaitingQuery>) {
    this.need(actor, 'read');
    const roles = this.roles(actor);
    let ids = [...roles.keys()];
    if (q.project) ids = [this.projectByKey(actor, q.project).id];
    const marks = (a: unknown[]) => a.map(() => '?').join(',') || 'NULL';
    const brief = (r: Row) => ({ key: `${r.project_key}-${r.number}`, project: r.project_key as string, summary: r.summary as string, status: r.status as Status });

    const canApprove = ids.filter((id) => this.canSignOff(actor, id));
    const signoffs = (
      this.db
        .prepare(
          `SELECT i.id, i.number, i.summary, i.status, p.key AS project_key, s.id AS signoff_id, s.action, s.note, s.requested_at, u.username AS requested_by
           FROM signoffs s JOIN issues i ON i.id = s.issue_id JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = s.requested_by
           WHERE s.decided_at IS NULL AND i.project_id IN (${marks(canApprove)}) ORDER BY s.requested_at LIMIT ?`,
        )
        .all(...canApprove, q.limit) as Row[]
    ).map((r) => ({ ...brief(r), signoff_id: r.signoff_id as number, action: r.action as string, note: r.note as string, requested_by: r.requested_by as string, requested_at: r.requested_at as string }));

    // Open asks to the actor (src/asks.ts), not snoozed: most unblocking first, then oldest.
    const asks = this.asks.waiting(actor, ids, q.limit);

    // Feedback tickets wait on a person when they reported or handle it, when it is tagged owner-<username> (a decision,
    // account or purchase for them), and, for managers, when it is tagged needs-hands or needs-human (someone must do
    // something physical). One row per ticket; `as` names the first rule that matched, in that order. A ticket with an
    // open ask to the actor is in asks instead; one with an open ask to someone else waits on them, so the tag rules
    // (kept for agents that still only tag) apply only to tickets with no open ask.
    const managed = ids.filter((id) => (roles.get(id) ?? 0) >= ROLES.manager);
    const hasTag = (names: string) => `EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id AND t.name IN (${names}))`;
    const ownerTag = `owner-${actor.username}`;
    const feedback = (
      this.db
        .prepare(
          `SELECT i.id, i.number, i.summary, i.status, i.reporter_id, i.handler_id, COALESCE(i.status_changed_at, i.created_at) AS since, p.key AS project_key,
             ${hasTag('?')} AS owner_tag,
             (SELECT json_group_array(t.name) FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id) AS tags_json
           FROM issues i JOIN projects p ON p.id = i.project_id
           WHERE i.status = 'feedback' AND i.project_id IN (${marks(ids)})
             AND NOT EXISTS (SELECT 1 FROM asks oa WHERE oa.issue_id = i.id AND oa.state = 'open' AND oa.to_id = ?)
             AND (i.reporter_id = ? OR i.handler_id = ?
               OR (NOT EXISTS (SELECT 1 FROM asks oa WHERE oa.issue_id = i.id AND oa.state = 'open')
                 AND (${hasTag('?')} OR (i.project_id IN (${marks(managed)}) AND ${hasTag("'needs-hands','needs-human'")}))))
           ORDER BY since LIMIT ?`,
        )
        .all(ownerTag, ...ids, actor.id, actor.id, actor.id, ownerTag, ...managed, q.limit) as Row[]
    ).map((r) => ({
      ...brief(r),
      as: r.handler_id === actor.id ? ('handler' as const) : r.reporter_id === actor.id ? ('reporter' as const) : r.owner_tag ? ('owner' as const) : ('hands' as const),
      tags: (JSON.parse((r.tags_json as string) ?? '[]') as string[]).sort(),
      since: r.since as string,
    }));

    const reviews = (
      this.db
        .prepare(
          `SELECT i.id, i.number, i.summary, i.status, p.key AS project_key, rv.request_note, rv.requested_at, u.username AS requested_by
           FROM issues i JOIN projects p ON p.id = i.project_id JOIN reviews rv ON rv.issue_id = i.id AND rv.decided_at IS NULL JOIN users u ON u.id = rv.requested_by
           WHERE i.status = 'review' AND i.project_id IN (${marks(managed)}) AND rv.requested_by <> ? AND COALESCE(rv.author_handler_id, 0) <> ?
             AND (i.claim_user_id IS NULL OR i.claim_user_id = ? OR i.claim_expires_at <= ?)
           ORDER BY rv.requested_at LIMIT ?`,
        )
        .all(...managed, actor.id, actor.id, actor.id, this.ts(), q.limit) as Row[]
    ).map((r) => ({ ...brief(r), note: r.request_note as string, requested_by: r.requested_by as string, requested_at: r.requested_at as string }));

    // Unread @mentions: in chat (source chat) and in ticket notes (source note: issue and note_id say where), newest first.
    // An ask's notice in the ticket's thread (the message that @mentioned the person) is the ask itself: listed above
    // while open, and done with once it is answered, so it is never repeated as a mention.
    const notices = new Set(
      (this.db.prepare('SELECT notice_id FROM asks WHERE to_id = ? AND notice_id IS NOT NULL').all(actor.id) as Row[]).map((r) => r.notice_id as number),
    );
    // With ?project=, only chat mentions in that project's channels (a workspace channel or a DM belongs to no project).
    const projectChannels = q.project ? new Set((this.db.prepare('SELECT slug FROM chat_channels WHERE project_id = ?').all(ids[0]!) as Row[]).map((r) => r.slug as string)) : null;
    const chatMentions = this.chat
      .inbox(actor, { limit: 100 })
      .mentions.filter((m) => m.unread && !notices.has(m.id) && (!projectChannels || projectChannels.has(m.channel as string)))
      .map((m) => ({
        source: 'chat' as const, id: m.id, channel: m.channel as string | null, parent_id: m.parent_id as number | null, author: m.author.username,
        body: m.body.length > 280 ? m.body.slice(0, 280) + '…' : m.body, created_at: m.created_at as string,
      }));
    const noteMentions = this.asks
      .noteMentions(actor, { unreadOnly: true, limit: q.limit, projectIds: ids })
      .map(({ unread: _u, ...m }) => ({ ...m, id: m.note_id, channel: null, parent_id: null }));
    const mentions = [...chatMentions, ...noteMentions].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)).slice(0, q.limit);

    const runs = this.runs.waiting(actor, ids, q.limit);
    const counts = { asks: asks.length, signoffs: signoffs.length, feedback: feedback.length, reviews: reviews.length, mentions: mentions.length, runs: runs.length };
    const out = { asks, signoffs, feedback, reviews, mentions, runs, counts, total: counts.asks + counts.signoffs + counts.feedback + counts.reviews + counts.mentions + counts.runs };
    // Skill change proposals the actor may decide (DF-45): people who may write the scope; global ones without a project filter.
    const skill_proposals = this.proposals.waiting(actor, ids, !q.project, q.limit);
    const top = this.waitingTop(ids, { asks, signoffs, feedback, reviews, runs });
    return { ...out, top, skill_proposals, counts: { ...out.counts, skill_proposals: skill_proposals.length }, total: out.total + skill_proposals.length };
  }

  /**
   * The few things to do first, ranked across the sections that wait on a ticket (DF-47): by the ticket's priority and
   * severity, how many tickets an ask unblocks, and how long it has waited. Each entry says why it ranks (`reasons`);
   * one with no reason is left out, and so is the whole list when there is too little waiting to need an order.
   */
  private waitingTop(
    projectIds: number[],
    w: {
      asks: { key: string; ask_id: number; asked_at: string; unblocks: { count: number } }[];
      signoffs: { key: string; signoff_id: number; requested_at: string }[];
      feedback: { key: string; since: string }[];
      reviews: { key: string; requested_at: string }[];
      runs: { key: string; run: number; finished_at: string }[];
    },
  ) {
    type Section = 'asks' | 'signoffs' | 'feedback' | 'reviews' | 'runs';
    const items: { section: Section; key: string; id: number | null; since: string; unblocks: number }[] = [
      ...w.asks.map((a) => ({ section: 'asks' as const, key: a.key, id: a.ask_id, since: a.asked_at, unblocks: a.unblocks.count })),
      ...w.signoffs.map((x) => ({ section: 'signoffs' as const, key: x.key, id: x.signoff_id, since: x.requested_at, unblocks: 0 })),
      ...w.feedback.map((x) => ({ section: 'feedback' as const, key: x.key, id: null, since: x.since, unblocks: 0 })),
      ...w.reviews.map((x) => ({ section: 'reviews' as const, key: x.key, id: null, since: x.requested_at, unblocks: 0 })),
      ...w.runs.map((x) => ({ section: 'runs' as const, key: x.key, id: x.run, since: x.finished_at, unblocks: 0 })),
    ];
    if (items.length < WAITING_TOP_MIN) return [];
    const fields = new Map(
      (
        this.db
          .prepare(
            `SELECT p.key || '-' || i.number AS k, i.priority, i.severity FROM issues i JOIN projects p ON p.id = i.project_id
             WHERE i.project_id IN (SELECT value FROM json_each(?)) AND p.key || '-' || i.number IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(projectIds), JSON.stringify([...new Set(items.map((x) => x.key))])) as Row[]
      ).map((r) => [r.k as string, { priority: r.priority as Priority, severity: r.severity as Severity }]),
    );
    const nowMs = Date.parse(this.ts());
    return items
      .map((x) => {
        const f = fields.get(x.key) ?? { priority: 'normal' as Priority, severity: 'minor' as Severity };
        const days = Math.max(0, Math.floor((nowMs - Date.parse(x.since)) / 86_400_000));
        const reasons: string[] = [];
        if (WAITING_PRIORITY_TEXT[f.priority]) reasons.push(WAITING_PRIORITY_TEXT[f.priority]!);
        if (WAITING_SEVERITY_TEXT[f.severity]) reasons.push(WAITING_SEVERITY_TEXT[f.severity]!);
        if (x.unblocks > 0) reasons.push(`Unblocks ${x.unblocks} ${x.unblocks === 1 ? 'ticket' : 'tickets'}`);
        if (days >= 7) reasons.push(`Waiting ${days} days`);
        const score = (WAITING_PRIORITY_SCORE[f.priority] ?? 0) + (WAITING_SEVERITY_SCORE[f.severity] ?? 0) + 12 * Math.min(x.unblocks, 5) + Math.min(days, 20);
        return { section: x.section, key: x.key, id: x.id, priority: f.priority, severity: f.severity, score, reasons, since: x.since };
      })
      .filter((x) => x.reasons.length > 0)
      .sort((a, b) => b.score - a.score || (a.since < b.since ? -1 : a.since > b.since ? 1 : a.key.localeCompare(b.key)))
      .slice(0, WAITING_TOP_MAX)
      .map(({ since: _s, ...x }) => x);
  }

  // ---------------------------------------------------------------- review

  /** The principals who did the work under review: whoever asked for the review, and the issue's handler then. */
  private reviewAuthors(row: Row): number[] {
    const r = this.db.prepare('SELECT requested_by, author_handler_id FROM reviews WHERE issue_id = ? AND decided_at IS NULL').get(row.id) as Row | undefined;
    if (!r) return row.handler_id ? [row.handler_id] : [];
    return [r.requested_by, r.author_handler_id].filter((x): x is number => typeof x === 'number');
  }

  private ownWork(key: string, hint: string) {
    return new DfError(403, 'OWN_WORK', `You did the work on ${key}, so you can't approve or review it`, hint);
  }

  /** Every review of an issue, oldest first. */
  private reviewsFor(issueId: number) {
    return (
      this.db
        .prepare(
          `SELECT rv.*, rq.username AS requester, rr.username AS reviewer FROM reviews rv JOIN users rq ON rq.id = rv.requested_by
           LEFT JOIN users rr ON rr.id = rv.reviewer_id WHERE rv.issue_id = ? ORDER BY rv.id`,
        )
        .all(issueId) as Row[]
    ).map((r) => ({
      id: r.id as number,
      requested_by: r.requester as string,
      requested_at: r.requested_at as string,
      request_note: r.request_note as string,
      outcome: (r.outcome ?? null) as 'approved' | 'changes_requested' | 'withdrawn' | null,
      reviewer: (r.reviewer ?? null) as string | null,
      note: r.note as string,
      decided_at: (r.decided_at ?? null) as string | null,
    }));
  }

  /** Ask for a review of the work on an assigned issue: it moves to review and the requester's claim is released. */
  requestReview(actor: Actor, ref: string, input: In<typeof S.RequestReview>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      let { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'request reviews');
      this.checkRevision(row, input.expected_revision);
      const learned = this.learned(actor, row, input);
      if (learned.recorded) ({ row, project } = this.issueRow(actor, ref));
      const key = `${row.project_key}-${row.number}`;
      if (row.status === 'review') throw conflict('ALREADY_IN_REVIEW', `${key} is already waiting for review`, 'Wait for a reviewer, or withdraw it with transition_issue status=assigned.');
      if (!WORKFLOW[row.status as Status].includes('review'))
        throw conflict('INVALID_TRANSITION', `Only assigned tickets go to review; ${key} is ${row.status}`, 'Claim it first (claiming assigns it to you), do the work, then request review.', {
          allowed: WORKFLOW[row.status as Status],
        });
      return this.warned(this.startReview(actor, row, project, input.note), learned.warnings);
    });
  }

  /** Point a review at the issue's active change and its current head; returns that change, if any. */
  private bindReview(reviewId: number, issueId: number): Row | null {
    const ch = this.db.prepare("SELECT * FROM changes WHERE issue_id = ? AND state IN ('draft','open','queued','merged') ORDER BY state = 'merged', id DESC LIMIT 1").get(issueId) as Row | undefined;
    if (!ch) return null;
    this.db.prepare('UPDATE reviews SET change_id = ?, head_sha = ? WHERE id = ?').run(ch.id, ch.head_sha, reviewId);
    return ch;
  }

  private startReview(actor: Actor, row: Row, project: Row, note: string) {
    const key = `${row.project_key}-${row.number}`;
    const now = this.ts();
    if (row.claim_user_id && row.claim_user_id !== actor.id && row.claim_expires_at > now)
      throw conflict('CLAIMED', `Claimed by ${row.claim_holder} until ${row.claim_expires_at}`, 'Only the claim holder (or someone after the claim lapses) can send it to review.', {
        holder: row.claim_holder, expires_at: row.claim_expires_at,
      });
    const warnings: Warning[] = [];
    const wip = this.wipCheck(actor, project, 'review');
    if (wip) warnings.push(wip);
    const r = this.db
      .prepare('INSERT INTO reviews (issue_id, requested_by, author_handler_id, request_note, requested_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, actor.id, row.handler_id ?? null, note, now);
    const reviewId = Number(r.lastInsertRowid);
    this.bindReview(reviewId, row.id);
    this.db.prepare("UPDATE issues SET status = 'review', status_changed_at = ?, claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?").run(now, row.id);
    this.event(actor, project.id, row.id, 'status_changed', 'status', row.status, 'review');
    const released = row.claim_user_id && row.claim_expires_at > now ? row.claim_holder : null;
    this.event(actor, project.id, row.id, 'review_requested', 'review', null, actor.username, { review_id: reviewId, note, ...(released ? { claim_released: released } : {}) });
    this.chat.postIssueStatus(actor, row.id, `${key} is ready for review (asked by ${actor.username}).`);
    this.touch(row.id);
    const out = this.getIssue(actor, String(row.id));
    // Asking for a review is the author's last call on the ticket, so a missing lesson is said now, not when it resolves.
    const lesson = out.done.rules.find((r) => r.rule === 'lesson_recorded' && !r.ok);
    if (lesson)
      warnings.push({
        code: 'NO_LESSON',
        message: `${key} went to review without a lesson${out.done.mode === 'enforce' ? ', and it will not resolve without one' : ''}`,
        hint: 'Say what the next agent on something similar should know: add_note with kind lesson, now while you remember. Next time pass lesson with request_review ("none: <why>" when there is nothing).',
      });
    return warnings.length ? { ...out, warnings } : out;
  }

  /** Approve the work (the issue is resolved) or request changes (it goes back to assigned, to its handler). */
  submitReview(actor: Actor, ref: string, input: In<typeof S.SubmitReview>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      let { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'review work');
      this.checkRevision(row, input.expected_revision);
      if (input.lesson !== undefined && input.verdict !== 'approve') throw invalid('lesson', 'A lesson goes with approving', 'Say what must change in note; the lesson comes when the work is finished.');
      const learned = this.learned(actor, row, input);
      if (learned.recorded) ({ row, project } = this.issueRow(actor, ref));
      if (row.status !== 'review')
        throw conflict('NOT_IN_REVIEW', `${row.project_key}-${row.number} is ${row.status}, not waiting for review`, 'Only tickets in review can be reviewed; the handler asks with request_review.');
      return this.warned(this.decideReview(actor, row, project, input.verdict, input), learned.warnings);
    });
  }

  private decideReview(
    actor: Actor,
    row: Row,
    project: Row,
    verdict: 'approve' | 'request_changes',
    input: { note: string; resolution?: In<typeof S.Transition>['resolution']; fixed_version?: string; commit_sha?: string; duplicate_of?: string; override_reason?: string },
  ) {
    const key = `${row.project_key}-${row.number}`;
    const authors = this.reviewAuthors(row);
    if (authors.includes(actor.id))
      throw this.ownWork(
        key,
        verdict === 'approve'
          ? 'Someone else on the project has to review it: next_issue hands review jobs to developers who did not do the work.'
          : 'To change it yourself, withdraw the review request with transition_issue status=assigned.',
      );
    const now = this.ts();
    if (row.claim_user_id && row.claim_user_id !== actor.id && row.claim_expires_at > now)
      throw conflict('CLAIMED', `${row.claim_holder} is reviewing ${key} (claimed until ${row.claim_expires_at})`, 'Pick another review job, or wait for the claim to lapse.', {
        holder: row.claim_holder, expires_at: row.claim_expires_at,
      });
    const open = this.db.prepare('SELECT * FROM reviews WHERE issue_id = ? AND decided_at IS NULL').get(row.id) as Row | undefined;
    let reviewId: number;
    let requester: number | null;
    if (open) {
      reviewId = open.id;
      requester = open.requested_by;
    } else {
      // In review with no open request (not expected): record one on the handler's behalf so the decision has a row.
      requester = row.handler_id ?? actor.id;
      reviewId = Number(this.db.prepare('INSERT INTO reviews (issue_id, requested_by, author_handler_id, requested_at) VALUES (?, ?, ?, ?)').run(row.id, requester, row.handler_id ?? null, now).lastInsertRowid);
    }
    const outcome = verdict === 'approve' ? 'approved' : 'changes_requested';
    this.db.prepare('UPDATE reviews SET reviewer_id = ?, outcome = ?, note = ?, decided_at = ? WHERE id = ?').run(actor.id, outcome, input.note, now, reviewId);
    const change = this.bindReview(reviewId, row.id);
    this.event(actor, project.id, row.id, 'review_submitted', 'review', null, outcome, { review_id: reviewId, verdict, note: input.note, ...(change ? { change_id: change.id, head_sha: change.head_sha } : {}) });
    // Approving work whose change isn't merged yet: the issue stays in review, approved at this head, until the merge
    // resolves it (a new push makes the approval stale and asks for another review).
    const fixing = !input.resolution || input.resolution === 'fixed';
    if (verdict === 'approve' && change && change.state !== 'merged' && fixing) {
      this.db.prepare('UPDATE issues SET claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?').run(row.id);
      this.chat.postIssueStatus(actor, row.id, `${key} approved by ${actor.username} at ${String(change.head_sha).slice(0, 12)}; it resolves when change #${change.external_id} merges.`);
      this.touchUpdated(row.id);
      return {
        ...this.getIssue(actor, String(row.id)),
        next_step: `Approved. Merge change #${change.external_id} (merge_change with change ${change.id}); merging resolves ${key}.`,
      };
    }
    if (verdict === 'approve') {
      const resolution = input.resolution ?? (['open', 'reopened'].includes(row.resolution) ? 'fixed' : row.resolution);
      return this.moveStatus(actor, row, project, {
        status: 'resolved', resolution: input.resolution, fixed_version: input.fixed_version, commit_sha: input.commit_sha, duplicate_of: input.duplicate_of,
        override_reason: input.override_reason,
      }, {
        clearClaim: true,
        approving: true,
        chatLine: `${key} approved by ${actor.username} and resolved as ${String(resolution).replace(/_/g, ' ')}.`,
      });
    }
    const handler = row.handler ?? (this.db.prepare('SELECT username FROM users WHERE id = ?').get(requester) as Row | undefined)?.username;
    return this.moveStatus(actor, row, project, { status: 'assigned', handler }, {
      enforceWip: false, clearClaim: true, chatLine: `${key}: changes requested by ${actor.username}.`,
    });
  }

  /** The author takes the work back out of review before anyone has decided. */
  private withdrawReview(actor: Actor, row: Row, project: Row, note: string) {
    const now = this.ts();
    const open = this.db.prepare('SELECT id FROM reviews WHERE issue_id = ? AND decided_at IS NULL').get(row.id) as Row | undefined;
    if (open) this.db.prepare("UPDATE reviews SET reviewer_id = ?, outcome = 'withdrawn', note = ?, decided_at = ? WHERE id = ?").run(actor.id, note, now, open.id);
    this.event(actor, project.id, row.id, 'review_withdrawn', 'review', null, 'withdrawn', { review_id: open?.id ?? null, note });
    return this.moveStatus(actor, row, project, { status: 'assigned' }, { enforceWip: false, chatLine: null });
  }

  /** What an issue's chat thread is told about a status change: resolving, closing and reopening only. */
  private statusLine(key: string, from: Status, to: Status, resolution: string, fixedVersion: string | null, commit: string | null): string | null {
    if (from === to) return null;
    const extra = [fixedVersion ? `in ${fixedVersion}` : '', commit ? `commit ${commit.slice(0, 12)}` : ''].filter(Boolean).join(', ');
    const tail = extra ? ` (${extra})` : '';
    if (to === 'resolved') return `${key} resolved as ${resolution.replace(/_/g, ' ')}${tail}.`;
    if (to === 'closed') return `${key} closed as ${resolution.replace(/_/g, ' ')}${from === 'resolved' ? '' : tail}.`;
    if (DONE_STATUSES.includes(from)) return `${key} reopened (now ${to}).`;
    return null;
  }

  private unverifiedWarning(key: string, v: Verification) {
    const message =
      v.state === 'untested'
        ? 'Resolved as fixed with no test run recorded'
        : v.state === 'failing'
          ? `Resolved as fixed while a test is failing (${v.detail})`
          : `Resolved as fixed, but its tests don't verify the fix yet (${v.detail})`;
    const code = v.state === 'untested' ? 'NO_TEST_RUN' : v.state === 'failing' ? 'TESTS_FAILING' : 'TESTS_NOT_VERIFIED';
    return { code, message, hint: `Record the test that proves the fix with POST /api/v1/issues/${key}/tests (name, result, commit_sha).` };
  }

  // ---------------------------------------------------------------- tests (verification) and documentation

  /** Start of the current fix attempt: the last time the issue was reopened (or came back as a regression), else its creation. */
  private cycleStart(row: Row): { at: string; reopened: boolean } {
    return this.cycleStarts([row]).get(row.id)!;
  }

  /** cycleStart for many issues in one query. */
  private cycleStarts(rows: Row[]): Map<number, { at: string; reopened: boolean }> {
    const reopened = new Map<number, string>();
    if (rows.length)
      for (const r of this.db
        .prepare(
          `SELECT issue_id, max(created_at) AS at FROM events WHERE issue_id IN (SELECT value FROM json_each(?)) AND type = 'status_changed'
             AND old_value IN ('resolved','closed') AND new_value NOT IN ('resolved','closed') GROUP BY issue_id`,
        )
        .all(JSON.stringify(rows.map((r) => r.id))) as Row[])
        reopened.set(r.issue_id, r.at);
    return new Map(rows.map((r) => [r.id as number, reopened.has(r.id) ? { at: reopened.get(r.id)!, reopened: true } : { at: r.created_at as string, reopened: false }]));
  }

  /** Each test of an issue with its latest run. */
  private testRows(issueId: number): Row[] {
    return this.testRowsFor([issueId]).get(issueId) ?? [];
  }

  /** testRows for many issues in one query. */
  private testRowsFor(issueIds: number[]): Map<number, Row[]> {
    const out = new Map<number, Row[]>(issueIds.map((id) => [id, []]));
    if (!issueIds.length) return out;
    const rows = this.db
      .prepare(
        `SELECT t.*, r.result, r.commit_sha AS run_commit, r.run_at, u.username AS run_by,
           (SELECT count(*) FROM test_runs x WHERE x.test_id = t.id) AS run_count
         FROM issue_tests t
           LEFT JOIN test_runs r ON r.id = (SELECT max(x.id) FROM test_runs x WHERE x.test_id = t.id)
           LEFT JOIN users u ON u.id = r.run_by
         WHERE t.issue_id IN (SELECT value FROM json_each(?)) ORDER BY t.issue_id, t.id`,
      )
      .all(JSON.stringify(issueIds)) as Row[];
    for (const t of rows) out.get(t.issue_id)?.push(t);
    return out;
  }

  private testDto(t: Row) {
    return {
      name: t.name as string,
      kind: t.kind as string,
      location: (t.location ?? null) as string | null,
      command: (t.command ?? null) as string | null,
      retired: t.retired_at ? { at: t.retired_at as string, reason: (t.retired_reason ?? '') as string } : null,
      latest: t.result ? { result: t.result as string, commit_sha: (t.run_commit ?? null) as string | null, run_by: t.run_by as string, run_at: t.run_at as string } : null,
      run_count: t.run_count as number,
      created_at: t.created_at as string,
    };
  }

  /**
   * Whether an issue's fix is verified by its tests. Retired tests don't count.
   * - untested: no test runs recorded.
   * - failing: some test's latest run failed.
   * - verified: every test's latest run passed, and passed since the issue was last reopened (a reopen or regression
   *   means earlier passes didn't prove the fix).
   * - pending: otherwise (a skipped latest run, or passes from before the last reopen).
   */
  verification(row: Row, tests: Row[] = this.testRows(row.id), cycle = this.cycleStart(row)): Verification {
    const active = tests.filter((t) => !t.retired_at && t.result);
    const failing = active.filter((t) => t.result === 'fail').length;
    const passing = active.filter((t) => t.result === 'pass').length;
    const skipped = active.filter((t) => t.result === 'skipped').length;
    const stale = active.filter((t) => t.result === 'pass' && t.run_at < cycle.at).length;
    const last = active.reduce<string | null>((m, t) => (!m || t.run_at > m ? t.run_at : m), null);
    const n = active.length;
    let state: Verification['state'];
    let detail: string;
    if (!n) (state = 'untested'), (detail = 'No test runs recorded');
    else if (failing) (state = 'failing'), (detail = `${failing} of ${n} ${n === 1 ? 'test' : 'tests'} failing`);
    else if (passing === n && !stale) (state = 'verified'), (detail = n === 1 ? 'The test passes' : `All ${n} tests pass`);
    else {
      state = 'pending';
      const bits = [];
      if (skipped) bits.push(`${skipped} skipped`);
      if (stale) bits.push(`${stale} passed only before the ticket was reopened`);
      detail = `${bits.join(', ')}: run ${skipped + stale === 1 ? 'it' : 'them'} again`;
    }
    return { state, detail, tests: n, passing: passing - stale, failing, last_run_at: last, reopened_at: cycle.reopened ? cycle.at : null };
  }

  /** Notes, claims, occurrences, links, tests and docs change what the issue shows but not its fields: updated_at moves, revision doesn't. */
  private touchUpdated(id: number) {
    this.db.prepare('UPDATE issues SET updated_at = ? WHERE id = ?').run(this.ts(), id);
  }

  private verificationEvent(actor: Actor, row: Row, before: Verification) {
    const after = this.verification(row);
    if (after.state !== before.state) this.event(actor, row.project_id, row.id, 'verification_changed', 'verification', before.state, after.state, { detail: after.detail });
    return after;
  }

  /** Record one run of a test that verifies the issue's fix. The first run of a name creates the test. */
  recordTest(actor: Actor, ref: string, input: In<typeof S.RecordTest>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const { row, project } = this.issueRow(actor, ref);
        this.requireRole(actor, project.id, 'developer', 'record tests');
        const before = this.verification(row);
        const now = this.ts();
        let t = this.db.prepare('SELECT * FROM issue_tests WHERE issue_id = ? AND name = ?').get(row.id, input.name) as Row | undefined;
        const newTest = !t;
        if (!t) {
          this.db
            .prepare('INSERT INTO issue_tests (issue_id, name, kind, location, command, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(row.id, input.name, input.kind ?? 'unit', input.location ?? null, input.command ?? null, actor.id, now);
        } else {
          this.db
            .prepare('UPDATE issue_tests SET kind = COALESCE(?, kind), location = COALESCE(?, location), command = COALESCE(?, command), retired_at = NULL, retired_reason = NULL WHERE id = ?')
            .run(input.kind ?? null, input.location ?? null, input.command ?? null, t.id);
          if (t.retired_at) this.event(actor, project.id, row.id, 'test_restored', 'tests', null, input.name, { reason: 'new run recorded' });
        }
        t = this.db.prepare('SELECT * FROM issue_tests WHERE issue_id = ? AND name = ?').get(row.id, input.name) as Row;
        let output: string | null = input.output ?? null;
        if (output && output.length > TEST_OUTPUT_KEEP)
          output = `[${(output.length - TEST_OUTPUT_KEEP).toLocaleString('en')} earlier characters not kept]\n` + output.slice(-TEST_OUTPUT_KEEP);
        const env = input.environment === undefined ? null : JSON.stringify(input.environment);
        const r = this.db
          .prepare('INSERT INTO test_runs (test_id, result, commit_sha, environment, output, run_by, run_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(t.id, input.result, input.commit_sha ?? null, env, output, actor.id, now);
        const runId = Number(r.lastInsertRowid);
        this.event(actor, project.id, row.id, 'test_recorded', 'tests', null, input.result, {
          test: input.name, kind: t.kind, result: input.result, commit_sha: input.commit_sha, run_id: runId, new_test: newTest,
        });
        const verification = this.verificationEvent(actor, row, before);
        this.touchUpdated(row.id);
        const test = this.testRows(row.id).find((x) => x.id === t!.id)!;
        return {
          issue: `${row.project_key}-${row.number}`,
          new_test: newTest,
          test: this.testDto(test),
          run: this.runDto({ id: runId, result: input.result, commit_sha: input.commit_sha ?? null, environment: env, output, run_by: actor.username, run_at: now }),
          verification,
        };
      }),
    );
  }

  /** Retire a test (it stops counting toward verification) or restore it. Nothing is removed. */
  retireTest(actor: Actor, ref: string, input: In<typeof S.RetireTest>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'retire tests');
      const t = this.db.prepare('SELECT * FROM issue_tests WHERE issue_id = ? AND name = ?').get(row.id, input.name) as Row | undefined;
      if (!t) {
        const names = (this.db.prepare('SELECT name FROM issue_tests WHERE issue_id = ? ORDER BY id').all(row.id) as Row[]).map((x) => `"${x.name}"`);
        throw notFound('Test', input.name, names.length ? `This ticket's tests: ${names.join(', ')}.` : 'This ticket has no tests yet.');
      }
      const before = this.verification(row);
      if (!!t.retired_at !== input.retired) {
        this.db
          .prepare('UPDATE issue_tests SET retired_at = ?, retired_reason = ? WHERE id = ?')
          .run(input.retired ? this.ts() : null, input.retired ? (input.reason ?? '') : null, t.id);
        this.event(actor, project.id, row.id, input.retired ? 'test_retired' : 'test_restored', 'tests', null, input.name, input.reason ? { reason: input.reason } : undefined);
        this.touchUpdated(row.id);
      }
      const verification = this.verificationEvent(actor, row, before);
      const test = this.testRows(row.id).find((x) => x.id === t.id)!;
      return { issue: `${row.project_key}-${row.number}`, test: this.testDto(test), verification };
    });
  }

  private runDto(r: Row) {
    return {
      id: r.id as number,
      result: r.result as string,
      commit_sha: (r.commit_sha ?? null) as string | null,
      environment: r.environment ? JSON.parse(r.environment) : null,
      output: (r.output ?? null) as string | null,
      run_by: r.run_by as string,
      run_at: r.run_at as string,
    };
  }

  /** Every test of an issue with its full run history, newest run first. */
  listTests(actor: Actor, ref: string) {
    this.need(actor, 'read');
    const { row } = this.issueRow(actor, ref);
    const tests = this.testRows(row.id);
    const runs = this.db
      .prepare(
        `SELECT r.*, u.username AS run_by FROM test_runs r JOIN issue_tests t ON t.id = r.test_id JOIN users u ON u.id = r.run_by
         WHERE t.issue_id = ? ORDER BY r.id DESC`,
      )
      .all(row.id) as Row[];
    return {
      issue: `${row.project_key}-${row.number}`,
      verification: this.verification(row, tests),
      tests: tests.map((t) => ({ ...this.testDto(t), runs: runs.filter((r) => r.test_id === t.id).map((r) => this.runDto(r)) })),
    };
  }

  private docRows(issueId: number): Row[] {
    return this.db
      .prepare('SELECT d.*, u.username AS added_by_name FROM issue_docs d JOIN users u ON u.id = d.added_by WHERE d.issue_id = ? ORDER BY d.id')
      .all(issueId) as Row[];
  }

  private docDto(d: Row) {
    return {
      id: d.id as number, title: d.title as string, url: (d.url ?? null) as string | null, path: (d.path ?? null) as string | null,
      kind: d.kind as string, note: d.note as string, added_by: d.added_by_name as string, added_at: d.added_at as string,
    };
  }

  /** Link documentation written or updated for the issue. */
  addDoc(actor: Actor, ref: string, input: In<typeof S.AddDoc>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const { row, project } = this.issueRow(actor, ref);
        this.requireRole(actor, project.id, 'reporter', 'add documentation');
        const r = this.db
          .prepare('INSERT INTO issue_docs (issue_id, title, url, path, kind, note, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(row.id, input.title, input.url ?? null, input.path ?? null, input.kind, input.note, actor.id, this.ts());
        const id = Number(r.lastInsertRowid);
        this.event(actor, project.id, row.id, 'doc_added', 'docs', null, input.title, { doc_id: id, kind: input.kind, url: input.url, path: input.path });
        this.touchUpdated(row.id);
        const doc = this.docRows(row.id).find((d) => d.id === id)!;
        return { issue: `${row.project_key}-${row.number}`, doc: this.docDto(doc) };
      }),
    );
  }

  // ---------------------------------------------------------------- attachments

  private attachmentsAdded(actor: Actor, row: Row, ids: string[], noteId: number | null) {
    const names = ids.map((id) => ({ id, filename: (this.db.prepare('SELECT filename FROM attachments WHERE public_id = ?').get(id) as Row).filename as string }));
    this.event(actor, row.project_id, row.id, 'attachment_added', 'attachments', null, names.map((n) => n.filename).join(', '), {
      attachments: names, ...(noteId != null ? { note_id: noteId } : {}),
    });
  }

  /** Called when an issue's attachment is hidden or restored: record it and move updated_at. */
  attachmentChanged(actor: Actor, issueId: number, type: 'attachment_hidden' | 'attachment_restored', filename: string, id: string) {
    const row = this.db.prepare('SELECT id, project_id FROM issues WHERE id = ?').get(issueId) as Row;
    this.event(actor, row.project_id, row.id, type, 'attachments', type === 'attachment_hidden' ? filename : null, type === 'attachment_hidden' ? null : filename, { attachment: id });
    this.touchUpdated(row.id);
  }

  /** Attach uploads to the issue itself (not to a note). Same role as adding a note: reporter or higher. */
  attachToIssue(actor: Actor, ref: string, input: In<typeof S.AttachFiles>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const { row, project } = this.issueRow(actor, ref);
        this.requireRole(actor, project.id, 'reporter', 'attach files');
        const attached = this.attachments.attach(actor, input.attachment_ids, { issue: row.id })!;
        this.attachmentsAdded(actor, row, attached, null);
        this.touchUpdated(row.id);
        const all = this.attachments.forIssue(row.id).issue;
        return { issue: `${row.project_key}-${row.number}`, attached, attachments: all };
      }),
    );
  }

  // ---------------------------------------------------------------- claims

  /** recall: false when the server claims for a run, whose brief carries (and logs) what is known instead. */
  claim(actor: Actor, ref: string, input: In<typeof S.Claim>, o: { recall?: boolean } = {}) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      if (actor.run && actor.run.issueId !== row.id)
        throw forbidden("A run's token can claim only the run's own ticket", 'Finish this ticket, or release it with a handoff note.');
      this.requireRole(actor, project.id, 'developer', 'claim tickets');
      const key = `${row.project_key}-${row.number}`;
      if (!OPEN_STATUSES.includes(row.status))
        throw conflict('ISSUE_NOT_OPEN', `${key} is ${row.status}`, 'Reopen it first with a transition.');
      const now = this.ts();
      if (row.claim_user_id && row.claim_user_id !== actor.id && row.claim_expires_at > now)
        throw conflict('CLAIMED', `Claimed by ${row.claim_holder} until ${row.claim_expires_at}`, 'Pick another issue (POST /api/v1/issues/next) or wait for the claim to lapse.', {
          holder: row.claim_holder, expires_at: row.claim_expires_at,
        });
      // Claiming an issue in review claims the review job: the handler and status stay, and its authors can't take it.
      const review = row.status === 'review';
      if (review && this.reviewAuthors(row).includes(actor.id))
        throw this.ownWork(key, 'Someone else has to review it. To keep working on it yourself, withdraw the review request with transition_issue status=assigned.');
      const moves = !review && input.assign && row.status !== 'assigned' && WORKFLOW[row.status as Status].includes('assigned');
      const warnings: Warning[] = [];
      if (moves) {
        const wip = this.wipCheck(actor, project, 'assigned');
        if (wip) warnings.push(wip);
      }
      const renew = row.claim_user_id === actor.id && row.claim_expires_at > now;
      const expires = new Date(this.now().getTime() + input.ttl_seconds * 1000).toISOString();
      this.db.prepare('UPDATE issues SET claim_user_id = ?, claim_expires_at = ? WHERE id = ?').run(actor.id, expires, row.id);
      this.event(actor, project.id, row.id, renew ? 'claim_renewed' : 'claimed', null, null, null, { expires_at: expires, ...(review ? { job: 'review' } : {}) });
      let fieldsChanged = false;
      if (input.assign && !review) {
        if (row.handler_id !== actor.id) {
          this.db.prepare('UPDATE issues SET handler_id = ? WHERE id = ?').run(this.handlerId(actor, project, actor.username), row.id);
          this.event(actor, project.id, row.id, 'updated', 'handler', row.handler, actor.username);
          fieldsChanged = true;
        }
        if (moves) {
          this.db.prepare("UPDATE issues SET status = 'assigned', status_changed_at = ? WHERE id = ?").run(this.ts(), row.id);
          this.event(actor, project.id, row.id, 'status_changed', 'status', row.status, 'assigned');
          fieldsChanged = true;
        }
      }
      // A claim or renewal alone doesn't change the issue's fields, so revision stays; assigning does.
      if (fieldsChanged) this.touch(row.id);
      else this.touchUpdated(row.id);
      const out = this.getIssue(actor, String(row.id), { seen: o.recall !== false });
      // A fresh claim on work comes with what the project already learned about it (src/recall.ts), when there is any.
      const recalled = renew || review || o.recall === false ? null : this.recall.forIssue(actor, String(row.id));
      const recall = recalled && hasRecall(recalled) ? { note: recalled.note, entries: recalled.entries, tickets: recalled.tickets, lessons: recalled.lessons, index: recalled.index } : null;
      if (recalled) this.brain.recordDelivery(actor, row.id, 'claim', recalled);
      // What is known comes before the ticket's history and notes: a reader who stops early has seen it.
      const { key: k, id, project: pk, summary, status, ...rest } = out;
      return { key: k, id, project: pk, summary, status, ...(recall ? { recall } : {}), ...(warnings.length ? { warnings } : {}), ...rest };
    });
  }

  /** Whether the claim holder wrote a handoff note on the issue since their latest claim. */
  private handoffSinceClaim(issueId: number, holderId: number): boolean {
    const claimed = this.db
      .prepare("SELECT max(created_at) AS at FROM events WHERE issue_id = ? AND actor_id = ? AND type = 'claimed'")
      .get(issueId, holderId) as Row | undefined;
    return !!this.db
      .prepare("SELECT 1 FROM notes WHERE issue_id = ? AND author_id = ? AND kind = 'handoff' AND created_at >= ? LIMIT 1")
      .get(issueId, holderId, claimed?.at ?? '');
  }

  release(actor: Actor, ref: string, input: In<typeof S.Release>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      const key = `${row.project_key}-${row.number}`;
      const active = row.claim_user_id && row.claim_expires_at > this.ts();
      if (!active) {
        if (!input.note) throw conflict('NOT_CLAIMED', `${key} has no active claim`, 'Nothing to release.');
        // The lease lapsed before the agent stopped: still keep its handoff note, and say the claim was already gone.
        this.requireRole(actor, project.id, 'reporter', 'add notes');
        this.insertNote(actor, row as any, 'handoff', 'public', input.note);
        this.touchUpdated(row.id);
        return {
          ...this.getIssue(actor, String(row.id)),
          warnings: [{ code: 'NOT_CLAIMED', message: `${key} had no active claim (it lapsed or was released); the handoff note was saved`, hint: 'Renew claims before expires_at while you work.' }],
        };
      }
      if (row.claim_user_id !== actor.id) this.requireRole(actor, project.id, 'manager', "release someone else's claim");
      // A release with no handoff note (in the call, or added by the holder since they claimed it) is allowed, but
      // warned about and counted (events data.handoff = false; the Factory's Communication tile shows them).
      const handoff = !!input.note || DONE_STATUSES.includes(row.status) || this.handoffSinceClaim(row.id, row.claim_user_id);
      this.db.prepare('UPDATE issues SET claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?').run(row.id);
      this.event(actor, project.id, row.id, 'claim_released', null, row.claim_holder, null, { handoff });
      if (input.note) this.insertNote(actor, row as any, 'handoff', 'public', input.note);
      this.touchUpdated(row.id);
      const out = this.getIssue(actor, String(row.id));
      if (handoff) return out;
      return {
        ...out,
        warnings: [{
          code: 'NO_HANDOFF',
          message: `${key} was released without a handoff note`,
          hint: 'Add one now with add_note kind handoff (dfly note KEY "..." --kind handoff): what you did, what is left, what you learned. Next time pass note to release_claim.',
        }],
      };
    });
  }

  /**
   * Claim the most urgent open, unclaimed job matching the filter: an issue to work on, or (job "review") an issue in
   * review that the actor didn't work on. Work skips "feedback" (waiting on someone) unless include_feedback, issues
   * blocked by an open issue unless include_blocked, and, in projects that require it, issues that aren't Ready.
   * Where a project's review column is full (at or over its WIP limit), its review jobs come before any work. Where
   * a project enforces its limits and its assigned column is full, an agent gets no new work there.
   * Returns { issue: null } when there is nothing to hand out.
   */
  nextIssue(actor: Actor, input: In<typeof S.NextIssue>) {
    this.need(actor, 'write');
    this.refuseRunToken(actor, 'take other work (next_issue)');
    return tx(this.db, () => {
      const { ttl_seconds, include_feedback, include_blocked, job, ...filter } = input;
      // Search only active projects where the actor can claim (developer or above), so a busy project where the actor is
      // only a reporter can't crowd out its own work, and `remaining` counts only issues it could claim.
      const roles = this.roles(actor);
      const workable = (this.db.prepare('SELECT * FROM projects WHERE archived = 0').all() as Row[]).filter((p) => (roles.get(p.id) ?? 0) >= ROLES.developer);
      const flows = new Map(workable.map((p) => [p.id as number, this.flow(p)]));
      const col = (id: number, st: Status) => flows.get(id)!.columns.find((c) => c.status === st)!;
      const reviewFull = new Set(workable.filter((p) => col(p.id, 'review').full).map((p) => p.id as number));
      const assignedFull = workable.filter((p) => actor.kind === 'agent' && flows.get(p.id)!.wip_mode === 'enforce' && col(p.id, 'assigned').full);
      const marks = (n: number) => Array(n).fill('?').join(',');

      const blocked = `EXISTS (SELECT 1 FROM relationships rl JOIN issues bi ON bi.id = rl.source_id WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN ('resolved','closed'))`;
      const work = [
        `i.status <> 'review'`,
        include_blocked ? '1' : `NOT ${blocked}`,
        `(p.require_ready = 0 OR ${this.readySql})`,
        assignedFull.length ? `(i.status = 'assigned' OR i.project_id NOT IN (${marks(assignedFull.length)}))` : '1',
      ].join(' AND ');
      const awaitingMerge = `EXISTS (SELECT 1 FROM reviews ra JOIN changes ch ON ch.id = ra.change_id WHERE ra.id = (SELECT max(id) FROM reviews WHERE issue_id = i.id) AND ra.outcome = 'approved' AND ch.state IN ('draft','open','queued'))`;
      const reviewJob = `i.status = 'review' AND NOT ${awaitingMerge} AND NOT EXISTS (SELECT 1 FROM reviews rv2 WHERE rv2.issue_id = i.id AND rv2.decided_at IS NULL AND (rv2.requested_by = ? OR rv2.author_handler_id = ?))`;
      const workArgs = assignedFull.map((p) => p.id);
      const reviewArgs = [actor.id, actor.id];

      const open = include_feedback ? OPEN_STATUSES : OPEN_STATUSES.filter((st) => st !== 'feedback');
      const search = (status: Status[], within: Set<number>, where: string, args: unknown[]) =>
        this.searchIssues(actor, { ...filter, status, claimed: false, sort: 'priority', order: 'desc', limit: 1, offset: 0 } as S.SearchQueryT, within, { where: [where], args });

      let found: ReturnType<Service['searchIssues']> | null = null;
      if (job !== 'work' && reviewFull.size) {
        const first = search(['review'], reviewFull, reviewJob, reviewArgs);
        if (first.issues.length) found = first;
      }
      if (!found) {
        const all = new Set(workable.map((p) => p.id as number));
        if (job === 'review') found = search(['review'], all, reviewJob, reviewArgs);
        else if (job === 'work') found = search(open.filter((st) => st !== 'review'), all, work, workArgs);
        else found = search(open, all, `((${work}) OR (${reviewJob}))`, [...workArgs, ...reviewArgs]);
      }
      const pick = found.issues[0];
      const fullNote: Warning[] = job === 'review' ? [] : assignedFull.map((p) => {
        const c = col(p.id, 'assigned');
        return {
          code: 'WIP_LIMIT',
          message: `No new work handed out in ${p.key}: its assigned column is full (${c.count} of ${c.limit}) and ${p.key} enforces its WIP limits`,
          hint: `Finish work in progress, or review someone else's work (next_issue with job "review").`,
        };
      });
      if (!pick) return { issue: null, job: null, remaining: 0, ...(fullNote.length ? { warnings: fullNote } : {}) };
      const isReview = pick.status === 'review';
      const { warnings, ...issue } = this.claim(actor, pick.key, { ttl_seconds, assign: true }) as ReturnType<Service['getIssue']> & { warnings?: Warning[] };
      return {
        job: isReview ? ('review' as const) : ('work' as const),
        issue,
        remaining: found.total - 1,
        ...(isReview
          ? { next_step: `This is a review job: ${issue.review?.requested_by ?? 'someone'} asked for review of the work on ${issue.key} (see issue.review.note, its notes and tests). Check it, then submit_review with verdict approve or request_changes and a note, or release_claim if you stop.` }
          : {}),
        ...(warnings?.length ? { warnings } : {}),
      };
    });
  }

  // ---------------------------------------------------------------- links, watching

  link(actor: Actor, ref: string, input: In<typeof S.Link>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const a = this.issueRow(actor, ref);
      const b = this.issueRow(actor, input.target);
      // A link changes both issues (each lists it, and blocks/blocked_by decides what next_issue hands out).
      this.requireRole(actor, a.project.id, 'updater', 'link tickets');
      if (b.project.id !== a.project.id) this.requireRole(actor, b.project.id, 'updater', `link tickets to ${b.row.project_key} tickets`);
      if (a.row.id === b.row.id) throw invalid('target', "A ticket can't be linked to itself");
      let [src, dst, type] = [a.row, b.row, input.type as LinkType];
      if (!CANONICAL_LINKS.includes(type)) [src, dst, type] = [b.row, a.row, LINK_INVERSE[type]];
      if (type === 'related_to' && src.id > dst.id) [src, dst] = [dst, src];
      const exists = this.db.prepare('SELECT id FROM relationships WHERE source_id = ? AND target_id = ? AND type = ?').get(src.id, dst.id, type);
      if (!exists) {
        if (type === 'blocks') this.refuseBlockingCycle(actor, src, dst);
        this.db.prepare('INSERT INTO relationships (source_id, target_id, type, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(src.id, dst.id, type, actor.id, this.ts());
        const aKey = `${a.row.project_key}-${a.row.number}`;
        const bKey = `${b.row.project_key}-${b.row.number}`;
        // The other issue is kept by id and named when the event is read, only to readers who can see it.
        this.event(actor, a.project.id, a.row.id, 'linked', 'links', null, `${input.type} ${bKey}`, { link_type: input.type, issue_id: b.row.id });
        this.event(actor, b.project.id, b.row.id, 'linked', 'links', null, `${LINK_INVERSE[input.type]} ${aKey}`, { link_type: LINK_INVERSE[input.type], issue_id: a.row.id });
        this.touchUpdated(a.row.id);
        this.touchUpdated(b.row.id);
      }
      return { links: this.linksFor(actor, a.row.id) };
    });
  }

  /**
   * Refuse src blocks dst when dst already blocks src, directly or through other issues: every issue in such a loop
   * would wait on another forever, and next_issue would never hand any of them out. Follows links in every project,
   * since a loop is a loop whoever can see it; issues the actor can't see are not named.
   */
  private refuseBlockingCycle(actor: Actor, src: Row, dst: Row) {
    const path = this.db
      .prepare(
        `WITH RECURSIVE walk(id, path, depth) AS (
           SELECT CAST(? AS INTEGER), ',' || ? || ',', 0
           UNION
           SELECT rl.target_id, walk.path || rl.target_id || ',', walk.depth + 1 FROM walk JOIN relationships rl ON rl.source_id = walk.id AND rl.type = 'blocks'
           WHERE walk.depth < 10000 AND instr(walk.path, ',' || rl.target_id || ',') = 0
         )
         SELECT path FROM walk WHERE id = CAST(? AS INTEGER) ORDER BY depth LIMIT 1`,
      )
      .get(dst.id, dst.id, src.id) as Row | undefined;
    if (!path) return;
    const ids = String(path.path).split(',').filter(Boolean).map(Number);
    const roles = this.roles(actor);
    const keyOf = this.db.prepare('SELECT i.project_id, p.key, i.number FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?');
    const names = ids.map((id) => {
      const r = keyOf.get(id) as Row;
      return roles.has(r.project_id) ? `${r.key}-${r.number}` : 'a ticket you can’t see';
    });
    const srcKey = `${src.project_key}-${src.number}`;
    throw conflict(
      'LINK_CYCLE',
      `${srcKey} can't block ${dst.project_key}-${dst.number}: that would make a blocking cycle (${srcKey} → ${names.join(' → ')})`,
      'Tickets in a blocking cycle wait on each other forever, and next_issue never hands them out. Remove the loop: link only the real dependency, or use related_to.',
      { cycle: [srcKey, ...names] },
    );
  }

  watch(actor: Actor, ref: string, on: boolean) {
    this.need(actor, 'write');
    const { row } = this.issueRow(actor, ref);
    if (on) this.db.prepare('INSERT INTO monitors (issue_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(row.id, actor.id);
    else this.db.prepare('DELETE FROM monitors WHERE issue_id = ? AND user_id = ?').run(row.id, actor.id);
    return { issue: `${row.project_key}-${row.number}`, watching: on };
  }

  // ---------------------------------------------------------------- feeds and reports

  events(actor: Actor, q: In<typeof S.EventsQuery>) {
    this.need(actor, 'read');
    let ids = [...this.roles(actor).keys()];
    const where: string[] = [];
    const args: any[] = [];
    if (q.project) {
      const p = this.projectByKey(actor, q.project);
      ids = [p.id];
    }
    if (q.issue) (where.push('e.issue_id = ?'), args.push(this.issueRow(actor, q.issue).row.id));
    if (!ids.length) return { events: [], next_after: q.after, ...(q.order === 'desc' ? { next_before: null } : {}) };
    where.push(`e.project_id IN (${ids.map(() => '?').join(',')})`, 'e.id > ?');
    args.push(...ids, q.after);
    if (q.before) (where.push('e.id < ?'), args.push(q.before));
    const desc = q.order === 'desc';
    const rows = this.db
      .prepare(
        `SELECT e.*, u.username AS actor, p.key AS project_key, CASE WHEN i.id IS NULL THEN NULL ELSE p2.key || '-' || i.number END AS issue_key
         FROM events e JOIN users u ON u.id = e.actor_id JOIN projects p ON p.id = e.project_id
         LEFT JOIN issues i ON i.id = e.issue_id LEFT JOIN projects p2 ON p2.id = i.project_id
         WHERE ${where.join(' AND ')} ORDER BY e.id ${desc ? 'DESC' : 'ASC'} LIMIT ?`,
      )
      .all(...args, q.limit) as Row[];
    const linked = this.linkedNames(actor);
    const events = rows.map((e) => this.eventDto(e, linked));
    if (desc)
      return {
        events,
        next_after: rows.length ? rows[0]!.id : q.after,
        next_before: rows.length === q.limit ? rows[rows.length - 1]!.id : null,
      };
    return { events, next_after: rows.length ? rows[rows.length - 1]!.id : q.after };
  }

  roadmap(actor: Actor, key: string) {
    this.need(actor, 'read');
    const p = this.projectByKey(actor, key);
    return this.versionReport(actor, p, false, 'target_version_id');
  }

  changelog(actor: Actor, key: string) {
    this.need(actor, 'read');
    const p = this.projectByKey(actor, key);
    return this.versionReport(actor, p, true, 'fixed_version_id');
  }

  private versionReport(actor: Actor, p: Row, released: boolean, col: string) {
    const versions = this.db.prepare('SELECT * FROM versions WHERE project_id = ? AND released = ? ORDER BY id').all(p.id, released ? 1 : 0) as Row[];
    return {
      project: p.key,
      versions: versions.map((v) => {
        const issues = this.db
          .prepare(`SELECT number, summary, status, resolution, type, severity FROM issues WHERE ${col} = ? ${released ? `AND status IN ('resolved','closed')` : ''} ORDER BY number`)
          .all(v.id) as Row[];
        const done = issues.filter((i) => DONE_STATUSES.includes(i.status)).length;
        return {
          name: v.name, description: v.description, released_at: v.released_at, total: issues.length, done,
          issues: issues.map((i) => ({ key: `${p.key}-${i.number}`, summary: i.summary, status: i.status, resolution: i.resolution, type: i.type, severity: i.severity })),
        };
      }),
    };
  }

  summary(actor: Actor, project?: string) {
    this.need(actor, 'read');
    let ids = [...this.roles(actor).keys()];
    if (project) ids = [this.projectByKey(actor, project).id];
    if (!ids.length) return { by_status: {}, open_by_type: {}, open_by_severity: {}, open_by_handler: {}, open_by_project: {}, unclaimed_open: 0 };
    const inIds = `project_id IN (${ids.map(() => '?').join(',')})`;
    const open = `status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(',')})`;
    const group = (sql: string) => Object.fromEntries((this.db.prepare(sql).all(...ids) as Row[]).map((r) => [r.k ?? 'none', r.n]));
    return {
      by_status: group(`SELECT status AS k, count(*) AS n FROM issues WHERE ${inIds} GROUP BY status`),
      open_by_type: group(`SELECT type AS k, count(*) AS n FROM issues WHERE ${inIds} AND ${open} GROUP BY type`),
      open_by_severity: group(`SELECT severity AS k, count(*) AS n FROM issues WHERE ${inIds} AND ${open} GROUP BY severity`),
      open_by_handler: group(`SELECT u.username AS k, count(*) AS n FROM issues i LEFT JOIN users u ON u.id = i.handler_id WHERE i.${inIds} AND i.${open} GROUP BY u.username`),
      open_by_project: group(`SELECT p.key AS k, count(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.${inIds} AND i.${open} GROUP BY p.key`),
      unclaimed_open: (this.db.prepare(`SELECT count(*) AS n FROM issues WHERE ${inIds} AND ${open} AND (claim_user_id IS NULL OR claim_expires_at <= ?)`).get(...ids, this.ts()) as Row).n,
    };
  }

  // ---------------------------------------------------------------- saved queries

  listQueries(actor: Actor) {
    this.need(actor, 'read');
    return (this.db.prepare('SELECT name, query, updated_at FROM saved_queries WHERE user_id = ? ORDER BY name').all(actor.id) as Row[]).map((q) => {
      let query: unknown = null;
      try {
        query = JSON.parse(q.query);
      } catch {
        // stored by hand or damaged: listed with query null, so it can be seen and saved again
      }
      return { ...q, query };
    });
  }

  saveQuery(actor: Actor, name: string, query: In<typeof S.SavedSearch>) {
    this.need(actor, 'write');
    if (!/^[\w.-]{1,64}$/.test(name)) throw invalid('name', 'Query names are 1-64 letters, digits, dot, dash or underscore');
    this.db
      .prepare('INSERT INTO saved_queries (user_id, name, query, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, name) DO UPDATE SET query = excluded.query, updated_at = excluded.updated_at')
      .run(actor.id, name, JSON.stringify(query), this.ts());
    return { name, query };
  }
}
