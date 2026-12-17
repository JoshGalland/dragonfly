import { describe, expect, it } from 'vitest';
import { ROUTES } from '../src/http.js';
import { UNDO_080, setup } from './helpers.js';
import { migrate, openDb } from '../src/db.js';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';

describe('auth and access', () => {
  it('rejects missing and bad tokens with a hint', async () => {
    const { client } = await setup();
    const r = await client()('GET', '/me');
    expect(r.status).toBe(401);
    expect(r.body.error.hint).toMatch(/Bearer/);
    expect((await client('dfly_nope')('GET', '/me')).status).toBe(401);
  });

  it('exposes no DELETE routes', () => {
    expect(ROUTES.some((r) => (r.method as string) === 'DELETE')).toBe(false);
  });

  it('hides projects from non-members and enforces roles', async () => {
    const { member, asAdmin } = await setup();
    const outsider = await member('outsider', '');
    expect((await outsider('GET', '/projects')).body.projects).toEqual([]);
    expect((await outsider('POST', '/issues', { project: 'YT', summary: 'nope nope' })).status).toBe(404);

    const viewer = await member('viewer1', 'viewer');
    const r = await viewer('POST', '/issues', { project: 'YT', summary: 'Crash on send' });
    expect(r.status).toBe(403);
    expect(r.body.error.hint).toMatch(/viewer/);

    const reporter = await member('reporter1', 'reporter');
    const created = await reporter('POST', '/issues', { project: 'YT', summary: 'Crash on send' });
    expect(created.status).toBe(201);
    expect(created.body.issue.allowed_transitions).toEqual([]);
    expect((await reporter('POST', `/issues/YT-1/transition`, { status: 'confirmed' })).status).toBe(403);
    expect((await asAdmin('GET', '/issues/YT-1')).body.allowed_transitions).toContain('confirmed');
  });

  it('a revoked token stops working', async () => {
    const { asAdmin, client } = await setup();
    const t = await asAdmin('POST', '/tokens', { name: 'short', scopes: ['read'] });
    expect((await client(t.body.token)('GET', '/me')).status).toBe(200);
    await asAdmin('POST', `/tokens/${t.body.id}/revoke`);
    expect((await client(t.body.token)('GET', '/me')).status).toBe(401);
  });

  it('every token expires within 12 months', async () => {
    const { asAdmin, client, clock } = await setup();
    const t = await asAdmin('POST', '/tokens', { name: 'default', scopes: ['read'] });
    expect(t.body.expires_at).toBe('2027-12-15T00:00:00.000Z');
    expect((await asAdmin('POST', '/tokens', { name: 'short', scopes: ['read'], expires_in_days: 30 })).body.expires_at).toBe('2027-01-14T00:00:00.000Z');
    const long = await asAdmin('POST', '/tokens', { name: 'long', scopes: ['read'], expires_in_days: 366 });
    expect(long.status).toBe(400);
    expect(long.body.error.field).toBe('expires_in_days');
    expect((await client(t.body.token)('GET', '/me')).status).toBe(200);
    clock.t = new Date('2027-12-15T00:00:01Z').getTime();
    expect((await client(t.body.token)('GET', '/me')).status).toBe(401);
  });

  it('the CLI path caps expiry too', async () => {
    const { svc } = await setup();
    expect(() => svc.createToken(null, { username: 'josh', name: 'x', scopes: ['read'], expires_in_days: 3650 })).toThrow(/1 to 365 days/);
  });

  it('migration gives tokens without an expiry one 12 months after creation', () => {
    const db = openDb(':memory:');
    db.exec(UNDO_080 + 'DROP TABLE attachments; DROP TABLE settings; ALTER TABLE idempotency DROP COLUMN method; ALTER TABLE idempotency DROP COLUMN route; ALTER TABLE idempotency DROP COLUMN request_hash; DROP TABLE chat_issue_refs; DROP TABLE chat_mentions; DROP TABLE chat_reactions; DROP TABLE chat_message_edits; DROP TABLE chat_messages; DROP TABLE chat_members; DROP TABLE chat_channels; ' +
      'DROP TABLE issue_docs; DROP TABLE test_runs; DROP TABLE issue_tests; DROP TABLE ip_blocks; PRAGMA user_version = 2'); // pretend the backfill hasn't run
    db.prepare("INSERT INTO users (username, display_name, kind, created_at) VALUES ('old', 'old', 'agent', '2026-12-01T03:04:05.678Z')").run();
    db.prepare("INSERT INTO api_tokens (user_id, name, hash, scopes, created_at) VALUES (1, 'legacy', 'h', '[\"read\"]', '2026-12-01T03:04:05.678Z')").run();
    db.prepare("INSERT INTO api_tokens (user_id, name, hash, scopes, expires_at, created_at) VALUES (1, 'set', 'h2', '[\"read\"]', '2027-01-01T00:00:00.000Z', '2026-12-01T03:04:05.678Z')").run();
    migrate(db);
    const rows = db.prepare('SELECT name, expires_at FROM api_tokens ORDER BY id').all() as any[];
    expect(rows).toEqual([
      { name: 'legacy', expires_at: '2027-12-01T03:04:05.678Z' },
      { name: 'set', expires_at: '2027-01-01T00:00:00.000Z' },
    ]);
  });

  it('a write token cannot mint tokens, not even for itself', async () => {
    const { member } = await setup();
    const agent = await member('agent1', 'developer');
    const r = await agent('POST', '/tokens', { name: 'sibling', scopes: ['read'] });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    expect(r.body.error.hint).toMatch(/sign in/i);
    expect(r.body.error.hint).toMatch(/dragonfly token/);
    // Listing and revoking its own tokens still work.
    const list = await agent('GET', '/tokens');
    expect(list.status).toBe(200);
    expect((await agent('POST', `/tokens/${list.body.tokens[0].id}/revoke`)).status).toBe(200);
    expect((await agent('GET', '/me')).status).toBe(401);
  });

  it('an admin without the admin scope on its token cannot mint tokens', async () => {
    const { svc, client } = await setup();
    const t = svc.createToken(null, { username: 'josh', name: 'rw', scopes: ['read', 'write'] }).token;
    expect((await client(t)('POST', '/tokens', { name: 'x', scopes: ['read'] })).status).toBe(403);
  });

  it('an admin token can mint tokens for itself and others', async () => {
    const { asAdmin, client } = await setup();
    await asAdmin('POST', '/users', { username: 'bot', kind: 'agent' });
    const own = await asAdmin('POST', '/tokens', { name: 'mine', scopes: ['read', 'write', 'admin'] });
    expect(own.status).toBe(201);
    const other = await asAdmin('POST', '/tokens', { username: 'bot', name: 'bot', scopes: ['read'] });
    expect(other.status).toBe(201);
    expect((await client(other.body.token)('GET', '/me')).body.username).toBe('bot');
  });

  it('a Keycloak sign-in can mint tokens for itself, within its scopes', async () => {
    const ISSUER = 'https://auth.example.test/realms/test';
    const CLIENT = 'dragonfly-test';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    const { client } = await setup({ oidc: { issuer: ISSUER, clientId: CLIENT }, oidcKeys: keys });
    const jwt = await new SignJWT({ azp: CLIENT, typ: 'Bearer', sub: 'kc-1', preferred_username: 'kc.user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setIssuedAt(new Date('2026-12-15T00:00:00Z'))
      .setExpirationTime(new Date('2026-12-15T00:05:00Z'))
      .sign(privateKey);
    const web = client(jwt);
    const t = await web('POST', '/tokens', { name: 'laptop agent', scopes: ['read', 'write'] });
    expect(t.status).toBe(201);
    expect(t.body.username).toBe('kc.user');
    expect((await client(t.body.token)('GET', '/me')).body.username).toBe('kc.user');
    // Not beyond its own scopes, and not for other users.
    expect((await web('POST', '/tokens', { name: 'x', scopes: ['read', 'admin'] })).status).toBe(403);
    expect((await web('POST', '/tokens', { username: 'josh', name: 'x', scopes: ['read'] })).status).toBe(403);
    // The token it minted can't mint more.
    expect((await client(t.body.token)('POST', '/tokens', { name: 'y', scopes: ['read'] })).status).toBe(403);
  });

  it('the CLI path can always mint tokens', async () => {
    const { svc, client } = await setup();
    svc.createUser(null, { username: 'cli-bot', kind: 'agent' });
    const t = svc.createToken(null, { username: 'cli-bot', name: 'cli', scopes: ['read', 'write'] });
    expect((await client(t.token)('GET', '/me')).body.username).toBe('cli-bot');
  });

  it('read-only tokens cannot write', async () => {
    const { asAdmin, client } = await setup();
    const t = await asAdmin('POST', '/tokens', { name: 'ro', scopes: ['read'] });
    const r = await client(t.body.token)('POST', '/issues', { project: 'YT', summary: 'Something broke' });
    expect(r.status).toBe(403);
    expect(r.body.error.message).toMatch(/write/);
  });

  it('subproject inherits membership from parent', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'YTA', name: 'Yall Talk Android', parent: 'YT' });
    const dev = await member('dev1', 'developer');
    const r = await dev('POST', '/issues', { project: 'YTA', summary: 'BLE scan stalls' });
    expect(r.status).toBe(201);
    expect(r.body.issue.key).toBe('YTA-1');
    const s = await dev('GET', '/issues?project=YT');
    expect(s.body.issues.map((i: any) => i.key)).toEqual(['YTA-1']);
  });
});

describe('reporting', () => {
  it('validates input with field and allowed values', async () => {
    const { asAdmin } = await setup();
    const r = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Bad severity', severity: 'huge' });
    expect(r.status).toBe(400);
    expect(r.body.error.field).toBe('severity');
    expect(r.body.error.hint).toMatch(/crash/);
    const c = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Bad category', category: 'nope' });
    expect(c.body.error.field).toBe('category');
  });

  it('deduplicates by fingerprint and reopens a fixed issue as a regression', async () => {
    const { asAdmin } = await setup();
    const stack = 'java.lang.IllegalStateException: boom\n    at com.yall.mesh.Router.send(Router.kt:120)\n    at com.yall.ui.Chat.onSend(Chat.kt:44)';
    const first = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash when sending', error: { type: 'IllegalStateException', stack } });
    expect(first.status).toBe(201);
    const fp = first.body.issue.fingerprint;
    expect(fp).toMatch(/^err:/);

    const moved = stack.replace(':120', ':133').replace(':44', ':47');
    const again = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash again', error: { type: 'IllegalStateException', stack: moved } });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, deduplicated: true, regression: false });
    expect(again.body.issue.key).toBe('YT-1');
    expect(again.body.issue.occurrences).toBe(2);

    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved', commit_sha: 'abc1234' });
    const regress = await asAdmin('POST', '/issues', { project: 'YT', summary: 'x again', fingerprint: fp });
    expect(regress.body).toMatchObject({ deduplicated: true, regression: true });
    expect(regress.body.issue.status).toBe('confirmed');
    expect(regress.body.issue.resolution).toBe('reopened');
  });

  it('replays an idempotent create', async () => {
    const { asAdmin } = await setup();
    const body = { project: 'YT', summary: 'Retry me' };
    const a = await asAdmin('POST', '/issues', body, { 'idempotency-key': 'k1' });
    const b = await asAdmin('POST', '/issues', body, { 'idempotency-key': 'k1' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.idempotent_replay).toBe(true);
    expect(b.body.issue.key).toBe(a.body.issue.key);
    expect((await asAdmin('GET', '/issues?project=YT')).body.total).toBe(1);
  });

  it('refuses an Idempotency-Key reused for a different request instead of replaying the old response', async () => {
    const { asAdmin, member, db } = await setup();
    const k = { 'idempotency-key': 'k-shared' };
    const first = await asAdmin('POST', '/issues', { project: 'YT', summary: 'First issue' }, k);
    expect(first.status).toBe(201);
    // Same key, same endpoint, different body.
    const body = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Second issue' }, k);
    expect(body.status).toBe(409);
    expect(body.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(body.body.error.hint).toMatch(/new key/);
    // Same key on another endpoint (a chat post, a note).
    const chat = await asAdmin('POST', '/chat/channels/yt/messages', { body: 'Hello' }, k);
    expect(chat.status).toBe(409);
    expect(chat.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await asAdmin('POST', '/issues/YT-1/notes', { body: 'A note' }, k)).status).toBe(409);
    expect((await asAdmin('GET', '/issues?project=YT')).body.total).toBe(1);
    // Key order and defaults don't matter: the same request still replays.
    const again = await asAdmin('POST', '/issues', { summary: 'First issue', project: 'YT', severity: 'minor' }, k);
    expect(again.status).toBe(200);
    expect(again.body.idempotent_replay).toBe(true);
    // Same body on a different issue is a different request.
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Other' });
    const n1 = await asAdmin('POST', '/issues/YT-1/notes', { body: 'Same words' }, { 'idempotency-key': 'n' });
    const n2 = await asAdmin('POST', '/issues/YT-2/notes', { body: 'Same words' }, { 'idempotency-key': 'n' });
    expect([n1.status, n2.status]).toEqual([201, 409]);
    // Keys are per user.
    const other = await member('agent-a', 'developer');
    expect((await other('POST', '/issues', { project: 'YT', summary: 'Second issue' }, k)).status).toBe(201);
    // A row stored before keys were bound to requests (no hash) counts as expired.
    db.prepare("INSERT INTO idempotency (user_id, key, response, created_at) VALUES (1, 'legacy', '{\"note\":{}}', '2026-12-01T00:00:00Z')").run();
    const legacy = await asAdmin('POST', '/issues', { project: 'YT', summary: 'After upgrade' }, { 'idempotency-key': 'legacy' });
    expect(legacy.status).toBe(201);
    expect(legacy.body.issue.summary).toBe('After upgrade');
    expect((await asAdmin('POST', '/issues', { project: 'YT', summary: 'After upgrade' }, { 'idempotency-key': 'legacy' })).body.idempotent_replay).toBe(true);
  });
});

describe('workflow', () => {
  it('enforces transitions, resolution and duplicates', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'First issue' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Second issue' });

    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    const bad = await asAdmin('POST', '/issues/YT-1/transition', { status: 'assigned' });
    expect(bad.status).toBe(200); // resolved -> assigned is a reopen
    expect(bad.body.resolution).toBe('reopened');

    await asAdmin('POST', '/issues/YT-1/transition', { status: 'closed', resolution: 'not_a_bug' });
    const invalidT = await asAdmin('POST', '/issues/YT-1/transition', { status: 'assigned' });
    expect(invalidT.status).toBe(409);
    expect(invalidT.body.error.code).toBe('INVALID_TRANSITION');
    expect(invalidT.body.error.hint).toMatch(/feedback, confirmed/);

    const noDup = await asAdmin('POST', '/issues/YT-2/transition', { status: 'resolved', resolution: 'duplicate' });
    expect(noDup.body.error.field).toBe('duplicate_of');
    const dup = await asAdmin('POST', '/issues/YT-2/transition', { status: 'resolved', resolution: 'duplicate', duplicate_of: 'YT-1' });
    expect(dup.body.links).toEqual([expect.objectContaining({ type: 'duplicate_of', issue: 'YT-1' })]);
    const one = await asAdmin('GET', '/issues/YT-1');
    expect(one.body.links).toEqual([expect.objectContaining({ type: 'has_duplicate', issue: 'YT-2' })]);
  });

  it('rejects stale revisions', async () => {
    const { asAdmin } = await setup();
    const c = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Edit race' });
    const rev = c.body.issue.revision;
    expect((await asAdmin('PATCH', '/issues/YT-1', { priority: 'high', expected_revision: rev })).status).toBe(200);
    const stale = await asAdmin('PATCH', '/issues/YT-1', { priority: 'low', expected_revision: rev });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('REVISION_CONFLICT');
  });

  it('notes, claims, renewals, releases, links and repeat occurrences keep the revision; field changes bump it', async () => {
    const { asAdmin, member, clock } = await setup();
    const a = await member('agent-a', 'developer');
    const c = await asAdmin('POST', '/issues', { project: 'YT', summary: 'Crash on send', fingerprint: 'fp-send' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Other' });
    const rev = c.body.issue.revision;
    const updated0 = c.body.issue.updated_at;
    clock.t += 1000;

    const note = await a('POST', '/issues/YT-1/notes', { kind: 'analysis', body: 'Looked at the stack trace' });
    expect(note.status).toBe(201);
    expect(note.body.revision).toBe(rev);
    expect((await a('POST', '/issues/YT-1/claim', { ttl_seconds: 600, assign: false })).body.revision).toBe(rev);
    expect((await a('POST', '/issues/YT-1/claim', { ttl_seconds: 600, assign: false })).body.revision).toBe(rev); // renewal
    const occ = await a('POST', '/issues', { project: 'YT', summary: 'Crash on send', fingerprint: 'fp-send' });
    expect(occ.body).toMatchObject({ deduplicated: true, regression: false });
    expect(occ.body.issue.revision).toBe(rev);
    expect(occ.body.issue.occurrences).toBe(2);
    await asAdmin('POST', '/issues/YT-1/links', { type: 'related_to', target: 'YT-2' });
    const now = (await a('GET', '/issues/YT-1')).body;
    expect(now.revision).toBe(rev);
    expect(now.updated_at > updated0).toBe(true); // the UI still sees it changed

    // The documented sequence: add_note, then update_issue with the revision read before it.
    const up = await a('PATCH', '/issues/YT-1', { priority: 'high', expected_revision: rev });
    expect(up.status).toBe(200);
    expect(up.body.revision).toBe(rev + 1);
    // Claiming with assign (the default) makes the agent handler and moves the status, so that bumps it once...
    const assigned = await a('POST', '/issues/YT-1/claim', { ttl_seconds: 600 });
    expect(assigned.body).toMatchObject({ status: 'assigned', handler: 'agent-a', revision: rev + 2 });
    // ...but renewing it, adding notes and releasing don't.
    expect((await a('POST', '/issues/YT-1/claim', { ttl_seconds: 600 })).body.revision).toBe(rev + 2);
    const rel = await a('POST', '/issues/YT-1/release', { note: 'Handing off' });
    expect(rel.body.revision).toBe(rev + 2);
    expect((await a('PATCH', '/issues/YT-1', { priority: 'low', expected_revision: rev + 2 })).status).toBe(200);
  });

  it('release after the lease lapsed still saves the handoff note', async () => {
    const { asAdmin, member, clock } = await setup();
    const a = await member('agent-a', 'developer');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Slow work' });
    await a('POST', '/issues/YT-1/claim', { ttl_seconds: 60 });
    clock.t += 61_000;
    const r = await a('POST', '/issues/YT-1/release', { note: 'Got as far as Router.send' });
    expect(r.status).toBe(200);
    expect(r.body.warnings[0].code).toBe('NOT_CLAIMED');
    expect(r.body.notes.at(-1)).toMatchObject({ kind: 'handoff', author: 'agent-a', body: 'Got as far as Router.send' });
    const bare = await a('POST', '/issues/YT-1/release', {});
    expect(bare.status).toBe(409);
    expect(bare.body.error.code).toBe('NOT_CLAIMED');
  });

  it('refuses status changes through PATCH with a hint', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Patch status' });
    const r = await asAdmin('PATCH', '/issues/YT-1', { status: 'closed' });
    expect(r.status).toBe(400);
  });

  it('records history and tags', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'History', tags: ['ios'] });
    await asAdmin('PATCH', '/issues/YT-1', { tags: ['android', 'ble'], severity: 'crash' });
    const i = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(i.tags).toEqual(['android', 'ble']);
    const types = i.history.map((h: any) => `${h.type}:${h.field ?? ''}`);
    expect(types).toEqual(expect.arrayContaining(['created:', 'tag_added:tags', 'tag_removed:tags', 'updated:severity']));
  });
});

describe('agents', () => {
  it('claims are exclusive leases; next_issue picks the most urgent', async () => {
    const { asAdmin, member, clock } = await setup();
    const a = await member('agent-a', 'developer');
    const b = await member('agent-b', 'developer');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Low thing', priority: 'low' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Urgent thing', priority: 'urgent' });

    const na = await a('POST', '/issues/next', { project: 'YT', ttl_seconds: 600 });
    expect(na.body.issue.key).toBe('YT-2');
    expect(na.body.issue.status).toBe('assigned');
    expect(na.body.issue.handler).toBe('agent-a');

    const blocked = await b('POST', '/issues/YT-2/claim', {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.holder).toBe('agent-a');

    const nb = await b('POST', '/issues/next', { project: 'YT' });
    expect(nb.body.issue.key).toBe('YT-1');
    expect((await a('POST', '/issues/next', { project: 'YT' })).body.issue).toBeNull();

    clock.t += 601_000; // agent-a's lease lapses
    const taken = await b('POST', '/issues/YT-2/claim', {});
    expect(taken.status).toBe(200);
    expect(taken.body.claim.holder).toBe('agent-b');

    const rel = await b('POST', '/issues/YT-2/release', { note: 'Narrowed to Router.send; needs a device' });
    expect(rel.body.claim).toBeNull();
    expect(rel.body.notes.at(-1)).toMatchObject({ kind: 'handoff', author: 'agent-b' });
  });

  it('next_issue skips feedback (waiting on a person) unless include_feedback; exclude_tags filters next and search', async () => {
    const { asAdmin, member } = await setup();
    const a = await member('agent-a', 'developer');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Waiting on Josh', priority: 'urgent', tags: ['lane-web'] });
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'feedback', note: 'Needs a decision' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Needs hands', priority: 'high', tags: ['lane-web', 'needs-hands'] });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Plain work', priority: 'normal', tags: ['lane-web'] });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Other lane', priority: 'immediate', tags: ['lane-ios'] });

    const search = await a('GET', '/issues?project=YT&tag=lane-web&exclude_tags=needs-hands,owner-josh');
    expect(search.body.issues.map((i: any) => i.key)).toEqual(['YT-1', 'YT-3']);
    expect((await a('GET', '/issues?project=YT&exclude_tags=lane-web')).body.issues.map((i: any) => i.key)).toEqual(['YT-4']);

    const n1 = await a('POST', '/issues/next', { project: 'YT', tag: 'lane-web', exclude_tags: ['needs-hands', 'owner-josh'] });
    expect(n1.body.issue.key).toBe('YT-3');
    expect(n1.body.remaining).toBe(0);
    expect((await a('POST', '/issues/next', { project: 'YT', tag: 'lane-web', exclude_tags: ['needs-hands'] })).body.issue).toBeNull();
    const n2 = await a('POST', '/issues/next', { project: 'YT', tag: 'lane-web' });
    expect(n2.body.issue.key).toBe('YT-2');
    const n3 = await a('POST', '/issues/next', { project: 'YT', tag: 'lane-web', include_feedback: true });
    expect(n3.body.issue.key).toBe('YT-1');
    expect((await a('POST', '/issues/next', { project: 'YT', exclude_tags: 'needs-hands' })).status).toBe(400);
  });

  it('next_issue skips issues blocked by an open issue unless include_blocked; search filters on blocked', async () => {
    const { asAdmin, member } = await setup();
    const a = await member('agent-a', 'developer');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Blocked work', priority: 'urgent' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Blocker', priority: 'low' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Free work', priority: 'normal' });
    await asAdmin('POST', '/issues/YT-1/links', { type: 'blocked_by', target: 'YT-2' });
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'acknowledged' });

    expect((await a('GET', '/issues?project=YT&blocked=true')).body.issues.map((i: any) => i.key)).toEqual(['YT-1']);
    expect((await a('GET', '/issues?project=YT&blocked=false')).body.issues.map((i: any) => i.key)).toEqual(['YT-3', 'YT-2']);

    expect((await a('POST', '/issues/next', { project: 'YT' })).body.issue.key).toBe('YT-3');
    expect((await a('POST', '/issues/next', { project: 'YT', include_blocked: true })).body.issue.key).toBe('YT-1');
    await a('POST', '/issues/YT-1/release', {});
    const b2 = await a('POST', '/issues/next', { project: 'YT' });
    expect(b2.body.issue.key).toBe('YT-2');
    await a('POST', '/issues/YT-2/transition', { status: 'resolved', commit_sha: 'abc1234' });
    // Blocker resolved: YT-1 is free again.
    expect((await a('POST', '/issues/next', { project: 'YT' })).body.issue.key).toBe('YT-1');
  });

  it('next_issue searches only active projects where the agent is a developer, so a busy project it only reports on cannot starve it', async () => {
    const { asAdmin, member } = await setup();
    await asAdmin('POST', '/projects', { key: 'WEB', name: 'Web' });
    await asAdmin('POST', '/projects', { key: 'OLD', name: 'Old' });
    const a = await member('agent-a', 'reporter'); // reporter on YT
    await asAdmin('PUT', '/projects/WEB/members', { username: 'agent-a', role: 'developer' });
    await asAdmin('PUT', '/projects/OLD/members', { username: 'agent-a', role: 'developer' });
    for (let i = 0; i < 55; i++) await asAdmin('POST', '/issues', { project: 'YT', summary: `Urgent YT work ${i}`, priority: 'urgent' });
    await asAdmin('POST', '/issues', { project: 'OLD', summary: 'Archived project work', priority: 'immediate' });
    await asAdmin('PATCH', '/projects/OLD', { archived: true });
    await asAdmin('POST', '/issues', { project: 'WEB', summary: 'Low web work', priority: 'low' });
    await asAdmin('POST', '/issues', { project: 'WEB', summary: 'Normal web work', priority: 'normal' });

    const n = await a('POST', '/issues/next', {});
    expect(n.status).toBe(200);
    expect(n.body.issue.key).toBe('WEB-2');
    expect(n.body.remaining).toBe(1); // only WEB-1 is left that agent-a could claim
    expect((await a('POST', '/issues/next', {})).body.issue.key).toBe('WEB-1');
    expect((await a('POST', '/issues/next', {})).body).toEqual({ issue: null, job: null, remaining: 0 });
  });

  it('resolving clears the claim', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Fix me' });
    await asAdmin('POST', '/issues/YT-1/claim', {});
    const r = await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved', note: 'Fixed in Router', commit_sha: 'deadbeef' });
    expect(r.body).toMatchObject({ status: 'resolved', resolution: 'fixed', claim: null, commit_sha: 'deadbeef' });
    expect(r.body.notes.at(-1).kind).toBe('fix');
  });

  it('private notes are hidden from reporters', async () => {
    const { asAdmin, member } = await setup();
    const rep = await member('rep', 'reporter');
    await rep('POST', '/issues', { project: 'YT', summary: 'Note visibility' });
    await asAdmin('POST', '/issues/YT-1/notes', { body: 'internal detail', visibility: 'private' });
    await asAdmin('POST', '/issues/YT-1/notes', { body: 'public detail' });
    expect((await rep('GET', '/issues/YT-1')).body.notes.map((n: any) => n.body)).toEqual(['public detail']);
    expect((await rep('POST', '/issues/YT-1/notes', { body: 'x', visibility: 'private' })).status).toBe(403);
  });

  it('event feed pages with a cursor', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Feed one' });
    const e1 = await asAdmin('GET', '/events');
    const cursor = e1.body.next_after;
    await asAdmin('POST', '/issues/YT-1/notes', { body: 'hello' });
    const e2 = await asAdmin('GET', `/events?after=${cursor}`);
    expect(e2.body.events.map((e: any) => e.type)).toEqual(['note_added']);
    expect(e2.body.events[0].issue).toBe('YT-1');
  });

  it('event feed reads newest first and pages back with before', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Feed one' });
    for (const body of ['a', 'b', 'c']) await asAdmin('POST', '/issues/YT-1/notes', { body });
    const all = (await asAdmin('GET', '/events')).body.events.map((e: any) => e.id);
    const p1 = await asAdmin('GET', '/events?order=desc&limit=2');
    expect(p1.body.events.map((e: any) => e.id)).toEqual(all.slice(-2).reverse());
    expect(p1.body.next_after).toBe(all.at(-1));
    const p2 = await asAdmin('GET', `/events?order=desc&limit=2&before=${p1.body.next_before}`);
    expect(p2.body.events.map((e: any) => e.id)).toEqual(all.slice(-4, -2).reverse());
    const rest = await asAdmin('GET', `/events?order=desc&limit=50&before=${p2.body.next_before}`);
    expect(rest.body.next_before).toBeNull();
  });

  it('search filters and saved queries', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Bluetooth drops', severity: 'major', tags: ['ble'] });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Typo in settings', severity: 'text' });
    await asAdmin('POST', '/issues/YT-2/transition', { status: 'closed' });
    expect((await asAdmin('GET', '/issues?open=true')).body.total).toBe(1);
    expect((await asAdmin('GET', '/issues?text=bluetooth')).body.issues[0].key).toBe('YT-1');
    expect((await asAdmin('GET', '/issues?min_severity=minor')).body.total).toBe(1);
    expect((await asAdmin('GET', '/issues?status=closed,resolved')).body.total).toBe(1);
    await asAdmin('PUT', '/queries/ble', { query: { tag: 'ble' } });
    expect((await asAdmin('GET', '/issues?saved=ble')).body.issues.map((i: any) => i.key)).toEqual(['YT-1']);
  });

  it('roadmap and changelog follow versions', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/projects/YT/versions', { name: '0.4.0' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'For 0.4', target_version: '0.4.0' });
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved', fixed_version: '0.4.0' });
    const road = await asAdmin('GET', '/projects/YT/roadmap');
    expect(road.body.versions[0]).toMatchObject({ name: '0.4.0', total: 1, done: 1 });
    await asAdmin('PATCH', '/projects/YT/versions/0.4.0', { released: true });
    const log = await asAdmin('GET', '/projects/YT/changelog');
    expect(log.body.versions[0].issues[0].key).toBe('YT-1');
  });

  it('serves an OpenAPI document', async () => {
    const { app } = await setup();
    const r = await app.inject({ url: '/api/v1/openapi.json' });
    const doc = r.json();
    expect(doc.paths['/api/v1/issues'].post.requestBody).toBeTruthy();
    expect(Object.values(doc.paths).every((p: any) => !('delete' in p))).toBe(true);
  });
});
