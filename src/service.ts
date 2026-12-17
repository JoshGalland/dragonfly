import { createHash, randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { tx, type DB } from './db.js';
import {
  ADMIN_LEVEL, CANONICAL_LINKS, DONE_STATUSES, LINK_INVERSE, OPEN_STATUSES, PRIORITIES, ROLES, SEVERITIES, WORKFLOW,
  rankSql, roleName, type LinkType, type RoleName, type Scope, type Status, type VERIFICATION_STATES,
} from './enums.js';
import { DfError, conflict, forbidden, invalid, notFound } from './errors.js';
import type * as S from './schemas.js';
import { TEST_OUTPUT_KEEP, TOKEN_MAX_DAYS } from './schemas.js';
import { parseCidr } from './ratelimit.js';
import type { OidcIdentity } from './oidc.js';
import { ChatService } from './chat.js';
import { ChatHub } from './chathub.js';
import { AttachmentService } from './attachments.js';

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
}

type Row = Record<string, any>;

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

export class Service {
  /** Chat: channels, DMs, threads (src/chat.ts). */
  readonly chat: ChatService;
  /** Files and photos on messages, issues and notes (src/attachments.ts). */
  readonly attachments: AttachmentService;

  constructor(
    private db: DB,
    private now: () => Date = () => new Date(),
    hub: ChatHub = new ChatHub(),
  ) {
    this.chat = new ChatService(db, now, this, hub);
    this.attachments = new AttachmentService(db, now, this);
  }

  private ts() {
    return this.now().toISOString();
  }

  // ---------------------------------------------------------------- auth

  authenticate(token: string | undefined): Actor {
    if (!token) throw new DfError(401, 'UNAUTHENTICATED', 'Missing bearer token', 'Send "Authorization: Bearer dfly_..." with an API token.');
    const row = this.db
      .prepare(
        `SELECT t.id AS token_id, t.scopes, t.expires_at, t.revoked_at, u.* FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?`,
      )
      .get(sha256(token)) as Row | undefined;
    const now = this.ts();
    if (!row || row.revoked_at || row.disabled || (row.expires_at && row.expires_at < now))
      throw new DfError(401, 'UNAUTHENTICATED', 'Token is invalid, expired or revoked', 'Ask an admin for a new token.');
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.token_id);
    return { id: row.id, username: row.username, kind: row.kind, isAdmin: !!row.is_admin, scopes: JSON.parse(row.scopes), via: 'token' };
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
        .prepare('SELECT t.scopes, t.expires_at, t.revoked_at, u.id, u.is_admin, u.disabled FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?')
        .get(sha256(token)) as Row | undefined;
      if (!row || row.id !== actor.id || row.revoked_at || row.disabled || (row.expires_at && row.expires_at < now)) return null;
      return { ...actor, isAdmin: !!row.is_admin, scopes: JSON.parse(row.scopes) };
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
      projects: projects.filter((p) => roles.has(p.id)).map((p) => ({ key: p.key, role: roleName(roles.get(p.id)!) })),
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
      if (actor.via === 'token' && !(actor.isAdmin && actor.scopes.includes('admin')))
        throw forbidden(
          'API tokens can only be created from a web sign-in or with an admin token',
          'Sign in to the Dragonfly web app and create the token on your Account page, or ask an administrator. On the server, `dragonfly token` also works.',
        );
      this.need(actor, 'write');
      user = input.username ? this.userByName(input.username) : (this.db.prepare('SELECT * FROM users WHERE id = ?').get(actor.id) as Row);
      if (user.id !== actor.id) this.needAdmin(actor);
      if (input.scopes.includes('admin') && !actor.isAdmin) throw forbidden('Only administrators can grant the admin scope');
      const over = input.scopes.filter((s) => !actor.scopes.includes(s));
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
    return { id, revoked: true };
  }

  // ---------------------------------------------------------------- projects

  private projectByKey(actor: Actor, key: string, min: RoleName = 'viewer'): Row {
    const p = this.db.prepare('SELECT * FROM projects WHERE key = ? COLLATE NOCASE').get(key) as Row | undefined;
    if (!p || !this.roles(actor).has(p.id)) throw notFound('Project', key, 'List your projects with GET /api/v1/projects.');
    this.requireRole(actor, p.id, min, 'do this');
    return p;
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
        .prepare('INSERT INTO projects (key, name, description, parent_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(input.key, input.name, input.description, parent?.id ?? null, this.ts());
      this.chat.createProjectChannel(Number(r.lastInsertRowid), input.key, input.name);
    });
    return this.getProject(actor, input.key);
  }

  updateProject(actor: Actor, key: string, input: In<typeof S.UpdateProject>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    this.db
      .prepare('UPDATE projects SET name = COALESCE(?, name), description = COALESCE(?, description), archived = COALESCE(?, archived) WHERE id = ?')
      .run(input.name ?? null, input.description ?? null, input.archived === undefined ? null : input.archived ? 1 : 0, p.id);
    return this.getProject(actor, key);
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
      categories: (this.db.prepare('SELECT name FROM categories WHERE project_id = ? ORDER BY name').all(p.id) as Row[]).map((c) => c.name),
      versions: (this.db.prepare('SELECT name, description, released, released_at FROM versions WHERE project_id = ? ORDER BY id').all(p.id) as Row[]).map(
        (v) => ({ name: v.name, description: v.description, released: !!v.released, released_at: v.released_at }),
      ),
      members: (
        this.db.prepare('SELECT u.username, u.kind, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.username').all(p.id) as Row[]
      ).map((m) => ({ username: m.username, kind: m.kind, role: roleName(m.role) })),
      vocabulary: { statuses: Object.keys(WORKFLOW), severities: SEVERITIES, priorities: PRIORITIES },
    };
  }

  setMember(actor: Actor, key: string, input: In<typeof S.SetMember>) {
    this.need(actor, 'write');
    const p = this.projectByKey(actor, key, 'manager');
    const u = this.userByName(input.username);
    const level = ROLES[input.role];
    if (level > this.roleOn(actor, p.id)) throw forbidden("You can't grant a role above your own");
    this.db
      .prepare('INSERT INTO memberships (project_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role')
      .run(p.id, u.id, level);
    this.event(actor, p.id, null, 'member_set', 'role', null, input.role, { username: u.username });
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
      throw invalid('handler', `${u.username} lacks the developer role needed to handle issues in ${p.key}`, 'Handlers need the developer role on the project.');
    return u.id as number;
  }

  // ---------------------------------------------------------------- events & idempotency

  private event(actor: Actor, projectId: number, issueId: number | null, type: string, field: string | null = null, oldV: unknown = null, newV: unknown = null, data?: unknown) {
    const str = (v: unknown) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));
    this.db
      .prepare('INSERT INTO events (issue_id, project_id, actor_id, type, field, old_value, new_value, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(issueId, projectId, actor.id, type, field, str(oldV), str(newV), data === undefined ? null : JSON.stringify(data), this.ts());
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
    SELECT i.*, p.key AS project_key, r.username AS reporter, h.username AS handler, cu.username AS claim_holder,
      c.name AS category, tv.name AS target_version, fv.name AS fixed_version,
      (SELECT json_group_array(t.name) FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id) AS tags_json
    FROM issues i
      JOIN projects p ON p.id = i.project_id
      JOIN users r ON r.id = i.reporter_id
      LEFT JOIN users h ON h.id = i.handler_id
      LEFT JOIN users cu ON cu.id = i.claim_user_id
      LEFT JOIN categories c ON c.id = i.category_id
      LEFT JOIN versions tv ON tv.id = i.target_version_id
      LEFT JOIN versions fv ON fv.id = i.fixed_version_id`;

  private issueDto(row: Row, role: number, tests?: Row[]) {
    const now = this.ts();
    const claimed = row.claim_user_id && row.claim_expires_at > now;
    return {
      key: `${row.project_key}-${row.number}`,
      id: row.id,
      project: row.project_key,
      summary: row.summary,
      description: row.description,
      steps: row.steps,
      expected: row.expected,
      actual: row.actual,
      environment: row.environment ? JSON.parse(row.environment) : null,
      status: row.status as Status,
      resolution: row.resolution,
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
      last_seen_at: row.last_seen_at,
      commit_sha: row.commit_sha ?? null,
      branch: row.branch ?? null,
      claim: claimed ? { holder: row.claim_holder, expires_at: row.claim_expires_at } : null,
      revision: row.revision,
      verification: this.verification(row, tests),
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
    else throw invalid('issue', `'${ref}' is not an issue reference`, 'Use the issue key, e.g. YT-12.');
    const role = row ? this.roleOn(actor, row.project_id) : 0;
    if (!row || !role) throw notFound('Issue', ref);
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(row.project_id) as Row;
    return { row, role, project };
  }

  /** An issue's id and key, if the actor can see it (404 otherwise). */
  issueRef(actor: Actor, ref: string): { id: number; key: string } {
    const { row } = this.issueRow(actor, ref);
    return { id: row.id, key: `${row.project_key}-${row.number}` };
  }

  getIssue(actor: Actor, ref: string) {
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
        id: n.id, author: n.author, author_kind: n.author_kind, kind: n.kind, visibility: n.visibility, body: n.body, created_at: n.created_at,
        attachments: files.notes.get(n.id) ?? [],
      }));
    const links = this.linksFor(actor, row.id);
    const watchers = (this.db.prepare('SELECT u.username FROM monitors m JOIN users u ON u.id = m.user_id WHERE m.issue_id = ? ORDER BY u.username').all(row.id) as Row[]).map(
      (w) => w.username,
    );
    const history = this.historyFor(row.id, 50);
    const tests = this.testRows(row.id);
    return {
      ...this.issueDto(row, role, tests), attachments: files.issue, notes, links, watchers, history,
      tests: tests.map((t) => this.testDto(t)),
      docs: this.docRows(row.id).map((d) => this.docDto(d)),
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

  private historyFor(issueId: number, limit: number) {
    return (
      this.db
        .prepare(`SELECT e.*, u.username AS actor FROM events e JOIN users u ON u.id = e.actor_id WHERE e.issue_id = ? ORDER BY e.id DESC LIMIT ?`)
        .all(issueId, limit) as Row[]
    )
      .reverse()
      .map((e) => this.eventDto(e));
  }

  private eventDto(e: Row) {
    return {
      id: e.id,
      type: e.type,
      issue: e.issue_key ?? undefined,
      project: e.project_key ?? undefined,
      actor: e.actor,
      field: e.field ?? undefined,
      old: e.old_value ?? undefined,
      new: e.new_value ?? undefined,
      data: e.data ? JSON.parse(e.data) : undefined,
      at: e.created_at,
    };
  }

  /** `within` limits the search to these project ids (used by nextIssue to search only projects the actor can work in). */
  searchIssues(actor: Actor, q: S.SearchQueryT, within?: Set<number>) {
    this.need(actor, 'read');
    if (q.saved) {
      const s = this.db.prepare('SELECT query FROM saved_queries WHERE user_id = ? AND name = ?').get(actor.id, q.saved) as Row | undefined;
      if (!s) throw notFound('Saved query', q.saved, 'List them with GET /api/v1/queries.');
      const explicit = Object.fromEntries(Object.entries(q).filter(([k, v]) => v !== undefined && k !== 'saved'));
      q = { ...(JSON.parse(s.query) as S.SearchQueryT), ...explicit, saved: undefined } as S.SearchQueryT;
    }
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
    if (q.category) (where.push('c.name = ?'), args.push(q.category));
    if (q.target_version) (where.push('tv.name = ?'), args.push(q.target_version));
    if (q.fingerprint) (where.push('i.fingerprint = ?'), args.push(q.fingerprint));
    if (q.updated_since) (where.push('i.updated_at >= ?'), args.push(new Date(q.updated_since).toISOString()));
    const now = this.ts();
    if (q.claimed === true) (where.push('i.claim_user_id IS NOT NULL AND i.claim_expires_at > ?'), args.push(now));
    if (q.claimed === false) (where.push('(i.claim_user_id IS NULL OR i.claim_expires_at <= ?)'), args.push(now));
    if (q.text) {
      const like = `%${q.text.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
      where.push(
        `(i.summary LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\' OR i.steps LIKE ? ESCAPE '\\' OR i.actual LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM notes n WHERE n.issue_id = i.id AND n.visibility = 'public' AND n.body LIKE ? ESCAPE '\\'))`,
      );
      args.push(like, like, like, like, like);
    }
    const dir = q.order === 'asc' ? 'ASC' : 'DESC';
    const order = {
      priority: `${rankSql('i.priority', PRIORITIES)} ${dir}, ${rankSql('i.severity', SEVERITIES)} ${dir}, i.created_at ASC`,
      severity: `${rankSql('i.severity', SEVERITIES)} ${dir}, ${rankSql('i.priority', PRIORITIES)} ${dir}, i.created_at ASC`,
      updated: `i.updated_at ${dir}`,
      created: `i.created_at ${dir}`,
      number: `i.id ${dir}`,
    }[q.sort];
    const from = this.issueSelect.slice(this.issueSelect.indexOf('FROM issues'));
    const total = (this.db.prepare(`SELECT count(*) AS n ${from} WHERE ${where.join(' AND ')}`).get(...args) as Row).n as number;
    const rows = this.db
      .prepare(`${this.issueSelect} WHERE ${where.join(' AND ')} ORDER BY ${order}, i.id ASC LIMIT ? OFFSET ?`)
      .all(...args, q.limit, q.offset) as Row[];
    return {
      issues: rows.map((r) => this.issueDto(r, roles.get(r.project_id) ?? 0)),
      total,
      next_offset: q.offset + rows.length < total ? q.offset + rows.length : null,
    };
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
      throw conflict('REVISION_CONFLICT', `Issue changed since revision ${expected} (now ${row.revision})`, 'Re-read the issue, merge your change, and retry with the new revision.', {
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

  reportIssue(actor: Actor, input: In<typeof S.ReportIssue>, idempotencyKey?: IdemKey) {
    this.need(actor, 'write');
    return this.idempotent(actor, idempotencyKey, () =>
      tx(this.db, () => {
        const p = this.projectByKey(actor, input.project, 'reporter');
        if (p.archived) throw conflict('PROJECT_ARCHIVED', `Project ${p.key} is archived`, 'Report against an active project.');
        const fingerprint = input.fingerprint ?? (input.error ? fingerprintFromError(input.error) : null);
        const now = this.ts();

        if (fingerprint) {
          const dup = this.db
            .prepare('SELECT * FROM issues WHERE project_id = ? AND fingerprint = ? ORDER BY id DESC LIMIT 1')
            .get(p.id, fingerprint) as Row | undefined;
          if (dup) {
            const regression = DONE_STATUSES.includes(dup.status) && dup.resolution === 'fixed';
            this.db.prepare('UPDATE issues SET occurrences = occurrences + 1, last_seen_at = ? WHERE id = ?').run(now, dup.id);
            this.event(actor, p.id, dup.id, 'occurrence', 'occurrences', dup.occurrences, dup.occurrences + 1, {
              commit_sha: input.commit_sha, environment: input.environment,
            });
            const bits = [
              regression ? `Regression: seen again after being ${dup.status} as fixed.` : 'Seen again.',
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
                .prepare("UPDATE issues SET status = 'confirmed', resolution = 'reopened', claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?")
                .run(dup.id);
              this.event(actor, p.id, dup.id, 'status_changed', 'status', dup.status, 'confirmed', { reason: 'regression' });
            }
            if (regression) this.touch(dup.id);
            else this.touchUpdated(dup.id);
            const { row, role } = this.issueRow(actor, String(dup.id));
            return { issue: this.issueDto(row, role), created: false, deduplicated: true, regression };
          }
        }

        const number = (this.db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS n').get(p.id) as Row).n;
        const handlerId = this.handlerId(actor, p, input.handler);
        const r = this.db
          .prepare(
            `INSERT INTO issues (project_id, number, summary, description, steps, expected, actual, environment, status, severity, priority,
              reproducibility, resolution, reporter_id, handler_id, category_id, target_version_id, fingerprint, last_seen_at, commit_sha, branch,
              created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            p.id, number, input.summary, input.description, input.steps, input.expected, input.actual,
            input.environment ? JSON.stringify(input.environment) : null,
            handlerId ? 'assigned' : 'new', input.severity, input.priority, input.reproducibility,
            actor.id, handlerId, this.categoryId(p, input.category), this.versionId(p, input.target_version, 'target_version'),
            fingerprint, now, input.commit_sha ?? null, input.branch ?? null, now, now,
          );
        const id = Number(r.lastInsertRowid);
        if (input.error)
          this.insertNote(actor, { id, project_id: p.id }, 'analysis', 'public',
            `Error: ${input.error.type}${input.error.message ? `: ${input.error.message}` : ''}${input.error.stack ? `\n\n\`\`\`\n${input.error.stack}\n\`\`\`` : ''}`, false);
        this.setTags(actor, { id, project_id: p.id }, input.tags);
        const attached = this.attachments.attach(actor, input.attachment_ids, { issue: id });
        if (attached?.length) this.attachmentsAdded(actor, { id, project_id: p.id }, attached, null);
        this.db.prepare('INSERT INTO monitors (issue_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, actor.id);
        this.event(actor, p.id, id, 'created', null, null, null, { summary: input.summary, severity: input.severity });
        const { row, role } = this.issueRow(actor, String(id));
        return { issue: this.issueDto(row, role), created: true, deduplicated: false, regression: false };
      }),
    );
  }

  updateIssue(actor: Actor, ref: string, input: In<typeof S.UpdateIssue>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'updater', 'edit issues');
      this.checkRevision(row, input.expected_revision);
      const changes: { col: string; field: string; value: unknown; display: unknown; old: unknown }[] = [];
      const set = (field: string, col: string, value: unknown, display: unknown = value) => {
        if (value !== undefined && value !== row[col]) changes.push({ col, field, value, display, old: row[field] ?? null });
      };
      for (const f of ['summary', 'description', 'steps', 'expected', 'actual', 'severity', 'priority', 'reproducibility', 'commit_sha', 'branch'] as const)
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

  private insertNote(actor: Actor, issue: { id: number; project_id: number }, kind: string, visibility: string, body: string, emit = true) {
    const r = this.db
      .prepare('INSERT INTO notes (issue_id, author_id, kind, visibility, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(issue.id, actor.id, kind, visibility, body, this.ts());
    if (emit) this.event(actor, issue.project_id, issue.id, 'note_added', null, null, null, { note_id: Number(r.lastInsertRowid), kind, visibility });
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
        const id = this.insertNote(actor, row as any, input.kind, input.visibility, input.body);
        const attached = this.attachments.attach(actor, input.attachment_ids, { issue: row.id, note: id });
        if (attached?.length) this.attachmentsAdded(actor, row, attached, id);
        this.touchUpdated(row.id);
        return {
          note: {
            id, issue: `${row.project_key}-${row.number}`, author: actor.username, kind: input.kind, visibility: input.visibility, body: input.body,
            attachments: this.attachments.forIssue(row.id).notes.get(id) ?? [],
          },
          revision: row.revision as number,
        };
      }),
    );
  }

  transitionIssue(actor: Actor, ref: string, input: In<typeof S.Transition>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'change status');
      this.checkRevision(row, input.expected_revision);
      const from = row.status as Status;
      const to = input.status;
      if (from === to && !input.resolution) throw conflict('NO_CHANGE', `Issue is already ${to}`, 'Send a different status.');
      if (from !== to && !WORKFLOW[from].includes(to))
        throw conflict('INVALID_TRANSITION', `Can't move from ${from} to ${to}`, `Allowed from ${from}: ${WORKFLOW[from].join(', ')}.`, { allowed: WORKFLOW[from] });

      let resolution: string = row.resolution;
      let handlerId: number | null = row.handler_id;
      const done = DONE_STATUSES.includes(to);
      if (done) {
        resolution = input.resolution ?? (['open', 'reopened'].includes(row.resolution) ? 'fixed' : row.resolution);
        if (resolution === 'open' || resolution === 'reopened')
          throw invalid('resolution', `A ${to} issue can't have resolution "${resolution}"`, 'Use fixed, duplicate, not_a_bug, wont_fix, unable_to_duplicate, not_fixable or suspended.');
      } else {
        if (input.resolution && input.resolution !== 'open' && input.resolution !== 'reopened')
          throw invalid('resolution', `Resolution "${input.resolution}" only applies to resolved or closed issues`, 'Omit resolution when reopening or triaging.');
        if (DONE_STATUSES.includes(from)) resolution = 'reopened';
      }
      if (to === 'assigned') handlerId = input.handler ? this.handlerId(actor, project, input.handler) : (row.handler_id ?? actor.id);
      if (resolution === 'duplicate') {
        if (!input.duplicate_of) throw invalid('duplicate_of', 'Resolution "duplicate" needs duplicate_of', 'Give the key of the issue this one duplicates.');
        this.link(actor, String(row.id), { type: 'duplicate_of', target: input.duplicate_of });
      }
      const fixedVersion = input.fixed_version ? this.versionId(project, input.fixed_version, 'fixed_version') : row.fixed_version_id;

      this.db
        .prepare(
          `UPDATE issues SET status = ?, resolution = ?, handler_id = ?, fixed_version_id = ?, commit_sha = COALESCE(?, commit_sha)${done ? ', claim_user_id = NULL, claim_expires_at = NULL' : ''} WHERE id = ?`,
        )
        .run(to, resolution, handlerId, fixedVersion, input.commit_sha ?? null, row.id);
      if (from !== to) this.event(actor, project.id, row.id, 'status_changed', 'status', from, to);
      if (resolution !== row.resolution) this.event(actor, project.id, row.id, 'updated', 'resolution', row.resolution, resolution);
      if (handlerId !== row.handler_id)
        this.event(actor, project.id, row.id, 'updated', 'handler', row.handler, (this.db.prepare('SELECT username FROM users WHERE id = ?').get(handlerId) as Row).username);
      if (fixedVersion !== row.fixed_version_id) this.event(actor, project.id, row.id, 'updated', 'fixed_version', row.fixed_version, input.fixed_version);
      if (input.commit_sha && input.commit_sha !== row.commit_sha) this.event(actor, project.id, row.id, 'updated', 'commit_sha', row.commit_sha, input.commit_sha);
      if (input.note) this.insertNote(actor, row as any, to === 'resolved' ? 'fix' : 'comment', 'public', input.note);
      this.touch(row.id);
      const out = this.getIssue(actor, String(row.id));
      // A nudge, not a gate: resolving as fixed without verified tests succeeds, with a warning that says what to do.
      if (to === 'resolved' && from !== 'resolved' && resolution === 'fixed' && out.verification.state !== 'verified')
        return { ...out, warnings: [this.unverifiedWarning(out.key, out.verification)] };
      return out;
    });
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
    const r = this.db
      .prepare(
        `SELECT max(created_at) AS at FROM events WHERE issue_id = ? AND type = 'status_changed'
           AND old_value IN ('resolved','closed') AND new_value NOT IN ('resolved','closed')`,
      )
      .get(row.id) as Row;
    return r.at ? { at: r.at, reopened: true } : { at: row.created_at, reopened: false };
  }

  /** Each test of an issue with its latest run. */
  private testRows(issueId: number): Row[] {
    return this.db
      .prepare(
        `SELECT t.*, r.result, r.commit_sha AS run_commit, r.run_at, u.username AS run_by,
           (SELECT count(*) FROM test_runs x WHERE x.test_id = t.id) AS run_count
         FROM issue_tests t
           LEFT JOIN test_runs r ON r.id = (SELECT max(x.id) FROM test_runs x WHERE x.test_id = t.id)
           LEFT JOIN users u ON u.id = r.run_by
         WHERE t.issue_id = ? ORDER BY t.id`,
      )
      .all(issueId) as Row[];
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
  verification(row: Row, tests: Row[] = this.testRows(row.id)): Verification {
    const active = tests.filter((t) => !t.retired_at && t.result);
    const cycle = this.cycleStart(row);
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
      if (stale) bits.push(`${stale} passed only before the issue was reopened`);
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
        throw notFound('Test', input.name, names.length ? `This issue's tests: ${names.join(', ')}.` : 'This issue has no tests yet.');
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

  claim(actor: Actor, ref: string, input: In<typeof S.Claim>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { row, project } = this.issueRow(actor, ref);
      this.requireRole(actor, project.id, 'developer', 'claim issues');
      if (!OPEN_STATUSES.includes(row.status))
        throw conflict('ISSUE_NOT_OPEN', `${row.project_key}-${row.number} is ${row.status}`, 'Reopen it first with a transition.');
      const now = this.ts();
      if (row.claim_user_id && row.claim_user_id !== actor.id && row.claim_expires_at > now)
        throw conflict('CLAIMED', `Claimed by ${row.claim_holder} until ${row.claim_expires_at}`, 'Pick another issue (POST /api/v1/issues/next) or wait for the claim to lapse.', {
          holder: row.claim_holder, expires_at: row.claim_expires_at,
        });
      const renew = row.claim_user_id === actor.id && row.claim_expires_at > now;
      const expires = new Date(this.now().getTime() + input.ttl_seconds * 1000).toISOString();
      this.db.prepare('UPDATE issues SET claim_user_id = ?, claim_expires_at = ? WHERE id = ?').run(actor.id, expires, row.id);
      this.event(actor, project.id, row.id, renew ? 'claim_renewed' : 'claimed', null, null, null, { expires_at: expires });
      let fieldsChanged = false;
      if (input.assign) {
        if (row.handler_id !== actor.id) {
          this.db.prepare('UPDATE issues SET handler_id = ? WHERE id = ?').run(this.handlerId(actor, project, actor.username), row.id);
          this.event(actor, project.id, row.id, 'updated', 'handler', row.handler, actor.username);
          fieldsChanged = true;
        }
        if (row.status !== 'assigned' && WORKFLOW[row.status as Status].includes('assigned')) {
          this.db.prepare("UPDATE issues SET status = 'assigned' WHERE id = ?").run(row.id);
          this.event(actor, project.id, row.id, 'status_changed', 'status', row.status, 'assigned');
          fieldsChanged = true;
        }
      }
      // A claim or renewal alone doesn't change the issue's fields, so revision stays; assigning does.
      if (fieldsChanged) this.touch(row.id);
      else this.touchUpdated(row.id);
      return this.getIssue(actor, String(row.id));
    });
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
      this.db.prepare('UPDATE issues SET claim_user_id = NULL, claim_expires_at = NULL WHERE id = ?').run(row.id);
      this.event(actor, project.id, row.id, 'claim_released', null, row.claim_holder, null);
      if (input.note) this.insertNote(actor, row as any, 'handoff', 'public', input.note);
      this.touchUpdated(row.id);
      return this.getIssue(actor, String(row.id));
    });
  }

  /** Claim the most urgent open, unclaimed issue matching the filter; skips "feedback" (waiting on someone) unless include_feedback, and issues blocked by an open issue unless include_blocked. Returns { issue: null } when the queue is empty. */
  nextIssue(actor: Actor, input: In<typeof S.NextIssue>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const { ttl_seconds, include_feedback, include_blocked, ...filter } = input;
      // Search only active projects where the actor can claim (developer or above), so a busy project where the actor is
      // only a reporter can't crowd out its own work, and `remaining` counts only issues it could claim.
      const archived = new Set((this.db.prepare('SELECT id FROM projects WHERE archived = 1').all() as Row[]).map((r) => r.id as number));
      const workable = new Set([...this.roles(actor)].filter(([id, role]) => role >= ROLES.developer && !archived.has(id)).map(([id]) => id));
      const status = include_feedback ? OPEN_STATUSES : OPEN_STATUSES.filter((st) => st !== 'feedback');
      const found = this.searchIssues(
        actor,
        { ...filter, status, claimed: false, blocked: include_blocked ? undefined : false, sort: 'priority', order: 'desc', limit: 1, offset: 0 } as S.SearchQueryT,
        workable,
      );
      const pick = found.issues[0];
      if (!pick) return { issue: null, remaining: 0 };
      return { issue: this.claim(actor, pick.key, { ttl_seconds, assign: true }), remaining: found.total - 1 };
    });
  }

  // ---------------------------------------------------------------- links, watching

  link(actor: Actor, ref: string, input: In<typeof S.Link>) {
    this.need(actor, 'write');
    return tx(this.db, () => {
      const a = this.issueRow(actor, ref);
      const b = this.issueRow(actor, input.target);
      this.requireRole(actor, a.project.id, 'updater', 'link issues');
      if (a.row.id === b.row.id) throw invalid('target', "An issue can't be linked to itself");
      let [src, dst, type] = [a.row, b.row, input.type as LinkType];
      if (!CANONICAL_LINKS.includes(type)) [src, dst, type] = [b.row, a.row, LINK_INVERSE[type]];
      if (type === 'related_to' && src.id > dst.id) [src, dst] = [dst, src];
      const exists = this.db.prepare('SELECT id FROM relationships WHERE source_id = ? AND target_id = ? AND type = ?').get(src.id, dst.id, type);
      if (!exists) {
        this.db.prepare('INSERT INTO relationships (source_id, target_id, type, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(src.id, dst.id, type, actor.id, this.ts());
        const aKey = `${a.row.project_key}-${a.row.number}`;
        const bKey = `${b.row.project_key}-${b.row.number}`;
        this.event(actor, a.project.id, a.row.id, 'linked', 'links', null, `${input.type} ${bKey}`);
        this.event(actor, b.project.id, b.row.id, 'linked', 'links', null, `${LINK_INVERSE[input.type]} ${aKey}`);
        this.touchUpdated(a.row.id);
        this.touchUpdated(b.row.id);
      }
      return { links: this.linksFor(actor, a.row.id) };
    });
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
    const events = rows.map((e) => this.eventDto(e));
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
          .prepare(`SELECT number, summary, status, resolution, severity FROM issues WHERE ${col} = ? ${released ? `AND status IN ('resolved','closed')` : ''} ORDER BY number`)
          .all(v.id) as Row[];
        const done = issues.filter((i) => DONE_STATUSES.includes(i.status)).length;
        return {
          name: v.name, description: v.description, released_at: v.released_at, total: issues.length, done,
          issues: issues.map((i) => ({ key: `${p.key}-${i.number}`, summary: i.summary, status: i.status, resolution: i.resolution, severity: i.severity })),
        };
      }),
    };
  }

  summary(actor: Actor, project?: string) {
    this.need(actor, 'read');
    let ids = [...this.roles(actor).keys()];
    if (project) ids = [this.projectByKey(actor, project).id];
    if (!ids.length) return { by_status: {}, open_by_severity: {}, open_by_handler: {}, open_by_project: {}, unclaimed_open: 0 };
    const inIds = `project_id IN (${ids.map(() => '?').join(',')})`;
    const open = `status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(',')})`;
    const group = (sql: string) => Object.fromEntries((this.db.prepare(sql).all(...ids) as Row[]).map((r) => [r.k ?? 'none', r.n]));
    return {
      by_status: group(`SELECT status AS k, count(*) AS n FROM issues WHERE ${inIds} GROUP BY status`),
      open_by_severity: group(`SELECT severity AS k, count(*) AS n FROM issues WHERE ${inIds} AND ${open} GROUP BY severity`),
      open_by_handler: group(`SELECT u.username AS k, count(*) AS n FROM issues i LEFT JOIN users u ON u.id = i.handler_id WHERE i.${inIds} AND i.${open} GROUP BY u.username`),
      open_by_project: group(`SELECT p.key AS k, count(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.${inIds} AND i.${open} GROUP BY p.key`),
      unclaimed_open: (this.db.prepare(`SELECT count(*) AS n FROM issues WHERE ${inIds} AND ${open} AND (claim_user_id IS NULL OR claim_expires_at <= ?)`).get(...ids, this.ts()) as Row).n,
    };
  }

  // ---------------------------------------------------------------- saved queries

  listQueries(actor: Actor) {
    this.need(actor, 'read');
    return (this.db.prepare('SELECT name, query, updated_at FROM saved_queries WHERE user_id = ? ORDER BY name').all(actor.id) as Row[]).map((q) => ({
      ...q, query: JSON.parse(q.query),
    }));
  }

  saveQuery(actor: Actor, name: string, query: Record<string, unknown>) {
    this.need(actor, 'write');
    if (!/^[\w.-]{1,64}$/.test(name)) throw invalid('name', 'Query names are 1-64 letters, digits, dot, dash or underscore');
    this.db
      .prepare('INSERT INTO saved_queries (user_id, name, query, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, name) DO UPDATE SET query = excluded.query, updated_at = excluded.updated_at')
      .run(actor.id, name, JSON.stringify(query), this.ts());
    return { name, query };
  }
}
