import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { buildApp, type AppOptions } from '../src/http.js';
import { Service } from '../src/service.js';

export async function setup(opts: Partial<AppOptions> = {}) {
  const db = openDb(':memory:');
  const clock = { t: new Date('2026-12-15T00:00:00Z').getTime() };
  const now = () => new Date(clock.t);
  const filesDir = mkdtempSync(join(tmpdir(), 'dfly-files-'));
  const app = buildApp({ db, now, oidc: null, webRoot: null, docsRoot: null, clientIp: 'cf-connecting-ip', filesDir, sweep: false, ...opts });
  await app.ready();
  const svc = new Service(db, now);
  svc.createUser(null, { username: 'josh', kind: 'human', is_admin: true });
  const admin = svc.createToken(null, { username: 'josh', name: 'test', scopes: ['read', 'write', 'admin'] }).token;

  const client = (token?: string) => async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({
      method: method as any,
      url: '/api/v1' + url,
      payload: body as any,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return { status: res.statusCode, body: res.json() as any };
  };
  const asAdmin = client(admin);

  /** Create a user with a role on project YT and return a client for them. */
  async function member(username: string, role: string, kind = 'agent', project = 'YT') {
    await asAdmin('POST', '/users', { username, kind });
    const tok = await asAdmin('POST', '/tokens', { username, name: 't', scopes: ['read', 'write'] });
    if (role) await asAdmin('PUT', `/projects/${project}/members`, { username, role });
    return client(tok.body.token);
  }

  const yt = await asAdmin('POST', '/projects', { key: 'YT', name: 'Yall Talk' });
  if (yt.status !== 201) throw new Error(JSON.stringify(yt.body));
  return { app, db, clock, svc, admin, asAdmin, client, member, filesDir };
}

/** SQL that undoes the 0.10.0 migrations (skills and their revisions, project working agreement). */
export const UNDO_0100 =
  'DROP TABLE skill_revisions; DROP TABLE skills; ALTER TABLE projects DROP COLUMN instructions; ALTER TABLE projects DROP COLUMN definition_of_done; ' +
  'ALTER TABLE projects DROP COLUMN no_go_areas; ALTER TABLE projects DROP COLUMN agreement_updated_at; ALTER TABLE projects DROP COLUMN agreement_updated_by; ';

/** SQL that undoes the 0.9.0 migration (and the later ones) (flow: WIP limits, Ready gate, reviews). */
export const UNDO_090 =
  UNDO_0100 +
  'DROP TABLE reviews; ALTER TABLE issues DROP COLUMN acceptance_criteria; ALTER TABLE projects DROP COLUMN require_ready; ' +
  'ALTER TABLE projects DROP COLUMN wip_mode; ALTER TABLE projects DROP COLUMN wip_limits; ';

/** SQL that undoes the 0.8.0 migrations (and the later ones) (status_changed_at, full-text indexes, issue threads), for tests that roll a database back. */
export const UNDO_080 =
  UNDO_090 +
  'DROP TABLE issue_threads; ALTER TABLE chat_messages DROP COLUMN kind; ' +
  'DROP TRIGGER issue_fts_ai; DROP TRIGGER issue_fts_au; DROP TRIGGER issue_fts_ad; DROP TRIGGER note_fts_ai; DROP TRIGGER note_fts_au; DROP TRIGGER note_fts_ad; ' +
  'DROP TRIGGER chat_fts_ai; DROP TRIGGER chat_fts_au; DROP TRIGGER chat_fts_ad; DROP TABLE issue_fts; DROP TABLE note_fts; DROP TABLE chat_fts; ' +
  'ALTER TABLE issues DROP COLUMN status_changed_at; ';
