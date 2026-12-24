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

/** SQL that undoes the DF-57 migration (lessons on resolve, decisions from asks, deliveries and marks). */
export const UNDO_FLOW =
  'DROP TABLE lesson_changes; DROP TABLE brain_marks; DROP TABLE knowledge_deliveries; DROP TABLE no_lessons; DROP INDEX asks_entry; ALTER TABLE asks DROP COLUMN entry_id; ALTER TABLE asks DROP COLUMN answer_seen_at; ' +
  'DROP TRIGGER note_fts_ai; DROP TRIGGER note_fts_au; DROP TRIGGER note_fts_ad; DROP TABLE note_fts; ALTER TABLE notes DROP COLUMN superseded_by; ALTER TABLE notes DROP COLUMN read_when; ' +
  "CREATE VIRTUAL TABLE note_fts USING fts5(body, content = 'notes', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'); " +
  'CREATE TRIGGER note_fts_ai AFTER INSERT ON notes BEGIN INSERT INTO note_fts (rowid, body) VALUES (new.id, new.body); END; ' +
  "CREATE TRIGGER note_fts_au AFTER UPDATE OF body ON notes BEGIN INSERT INTO note_fts (note_fts, rowid, body) VALUES ('delete', old.id, old.body); INSERT INTO note_fts (rowid, body) VALUES (new.id, new.body); END; " +
  "CREATE TRIGGER note_fts_ad AFTER DELETE ON notes BEGIN INSERT INTO note_fts (note_fts, rowid, body) VALUES ('delete', old.id, old.body); END; INSERT INTO note_fts (note_fts) VALUES ('rebuild'); ";

/** SQL that undoes the DF-56 migration (knowledge_edits, tags on skills, what a revision records), and the later ones. The Brain's own tables go with UNDO_BRAIN. */
export const UNDO_KNOWLEDGE =
  UNDO_FLOW +
  'DROP INDEX skill_revisions_at; ALTER TABLE skill_revisions DROP COLUMN reverted_from; ALTER TABLE skill_revisions DROP COLUMN issue_id; ALTER TABLE skill_revisions DROP COLUMN note; ' +
  "ALTER TABLE skill_revisions DROP COLUMN tags; ALTER TABLE skills DROP COLUMN tags; ALTER TABLE projects DROP COLUMN knowledge_edits; DELETE FROM settings WHERE key = 'company_knowledge_edits'; ";

/** SQL that undoes the DF-55 migration (the Brain: entries, revisions, proposals, and the new full-text indexes). */
export const UNDO_BRAIN =
  UNDO_KNOWLEDGE +
  ['brain_fts_ai', 'brain_fts_au', 'brain_fts_ad', 'skill_fts_ai', 'skill_fts_au', 'skill_fts_ad', 'ask_fts_ai', 'ask_fts_au', 'ask_fts_ad', 'agreement_fts_ai', 'agreement_fts_au', 'agreement_fts_ad']
    .map((t) => `DROP TRIGGER ${t}; `)
    .join('') +
  'DROP TABLE brain_fts; DROP TABLE skill_fts; DROP TABLE ask_fts; DROP TABLE agreement_fts; ' +
  'DROP TABLE brain_revisions; DROP TABLE brain_proposals; DROP TABLE brain_entry_issues; DROP TABLE brain_entries; ';

/** SQL that undoes the DF-15 migration (failure reports), and the later ones. */
export const UNDO_FAILURES =
  UNDO_BRAIN +
  'DROP INDEX failure_reports_project; DROP INDEX failure_reports_issue; DROP INDEX failure_reports_key; DROP TABLE failure_reports; ALTER TABLE issues DROP COLUMN failures; ';

/** SQL that undoes the DF-45 migration (skill change proposals), and the later ones. */
export const UNDO_PROPOSALS =
  UNDO_FAILURES +
  'ALTER TABLE skill_revisions DROP COLUMN proposal_id; DROP INDEX skill_proposals_proposer; DROP INDEX skill_proposals_state; DROP TABLE skill_proposals; ';

/** SQL that undoes the asks migration (DF-39, DF-40: asks, and @mentions in ticket notes), and the later ones. */
export const UNDO_0170 = UNDO_PROPOSALS + 'DROP TABLE note_mentions; DROP TABLE asks; ';

/** SQL that undoes the DF-44 migration (scheduled runs) and the later ones. */
export const UNDO_SCHEDULES =
  UNDO_0170 +
  'DROP INDEX runs_one_scheduled; DROP INDEX runs_schedule; ALTER TABLE runs DROP COLUMN schedule_id; DROP TABLE run_schedule_slots; DROP TABLE run_schedules; ';

/** SQL that undoes the skills-by-function migration and the later ones (DF-42: member functions, skill audience, briefs, files, usage). */
export const UNDO_SKILL_FUNCTIONS =
  UNDO_SCHEDULES +
  'DROP INDEX skill_usage_skill; DROP TABLE skill_usage; DROP TABLE skill_revision_files; DROP TABLE skill_blobs; ' +
  'ALTER TABLE skill_revisions DROP COLUMN always_load; ALTER TABLE skill_revisions DROP COLUMN audience; ' +
  'ALTER TABLE skills DROP COLUMN always_load; ALTER TABLE skills DROP COLUMN audience; ALTER TABLE memberships DROP COLUMN functions; ';

/** SQL that undoes the 0.16.0 migration (ticket types), and the later ones. */
export const UNDO_0160 = UNDO_SKILL_FUNCTIONS + 'DROP INDEX issues_type; ALTER TABLE issues DROP COLUMN type; ';

/** SQL that undoes the 0.15.0 migration (agent runs: runners, runs, run tokens, runner settings), and the later ones. */
export const UNDO_0150 =
  UNDO_0160 +
  "DROP INDEX runs_one_dispatch; DROP INDEX runs_one_live; DROP INDEX runs_project; DROP INDEX runs_issue; DROP INDEX runs_state; " +
  "ALTER TABLE api_tokens DROP COLUMN run_id; ALTER TABLE projects DROP COLUMN runner_settings; DROP TABLE runs; DROP TABLE runners; " +
  "DELETE FROM settings WHERE key LIKE 'runner_%'; ";

/** SQL that undoes the 0.14.0 migration (version control), and the later ones. */
export const UNDO_0140 =
  UNDO_0150 +
  'ALTER TABLE test_runs DROP COLUMN source; ALTER TABLE test_runs DROP COLUMN change_id; ALTER TABLE reviews DROP COLUMN head_sha; ALTER TABLE reviews DROP COLUMN change_id; ' +
  'DROP TABLE provider_deliveries; DROP TABLE git_credentials; DROP TABLE merge_jobs; DROP TABLE commit_issue_refs; DROP TABLE change_checks; ' +
  'DROP TABLE change_comments; DROP TABLE change_heads; DROP TABLE changes; DROP TABLE issue_branches; DROP TABLE repos; DROP TABLE git_connections; ';

/** SQL that undoes the 0.13.0 migration (the project's GitHub repository and default branch). */
export const UNDO_0130 =
  UNDO_0140 + 'ALTER TABLE projects DROP COLUMN github_repo; ALTER TABLE projects DROP COLUMN github_default_branch; ';

/** SQL that undoes the 0.12.0 migration (and the later ones) (Definition of Done settings, sign-off settings and sign-offs). */
export const UNDO_0120 =
  UNDO_0130 +
  'DROP TABLE signoffs; ALTER TABLE projects DROP COLUMN done_mode; ALTER TABLE projects DROP COLUMN done_rules; ' +
  'ALTER TABLE projects DROP COLUMN signoff_tags; ALTER TABLE projects DROP COLUMN signoff_categories; ';

/** SQL that undoes the 0.10.1 migrations (and the later ones): the relationships target index, and the issue index back to 0.8.0's columns. */
export const UNDO_0101 =
  UNDO_0120 +
  'DROP INDEX relationships_target; DROP TRIGGER issue_fts_ai; DROP TRIGGER issue_fts_au; DROP TRIGGER issue_fts_ad; DROP TABLE issue_fts; ' +
  "CREATE VIRTUAL TABLE issue_fts USING fts5(summary, description, steps, expected, actual, content = 'issues', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'); " +
  'CREATE TRIGGER issue_fts_ai AFTER INSERT ON issues BEGIN INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual) VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual); END; ' +
  'CREATE TRIGGER issue_fts_au AFTER UPDATE OF summary, description, steps, expected, actual ON issues BEGIN ' +
  "INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual) VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual); " +
  'INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual) VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual); END; ' +
  'CREATE TRIGGER issue_fts_ad AFTER DELETE ON issues BEGIN ' +
  "INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual) VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual); END; " +
  "INSERT INTO issue_fts (issue_fts) VALUES ('rebuild'); ";

/** SQL that undoes the 0.10.0 migrations (and the later ones) (skills and their revisions, project working agreement). */
export const UNDO_0100 =
  UNDO_0101 +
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
