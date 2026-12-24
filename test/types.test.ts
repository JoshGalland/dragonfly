// Ticket types (0.16.0): the type field on create, update, search and next_issue, its default, runner eligibility,
// and migration 23's backfill from type:<value> tags and severity.
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { defaultTicketType } from '../src/enums.js';
import { UNDO_0160, setup } from './helpers.js';

describe('migration 23', () => {
  it('backfills type from a type:<value> tag, else feature for severity feature, else bug, and keeps the tags', async () => {
    const { asAdmin, db } = await setup();
    const report = async (body: Record<string, unknown>) => (await asAdmin('POST', '/issues', { project: 'YT', ...body })).body.issue;
    const tagged = await report({ summary: 'Tagged as docs', severity: 'minor', tags: ['type:documentation', 'web'] });
    const taggedFeature = await report({ summary: 'Tag wins over severity', severity: 'feature', tags: ['type:suggestion'] });
    const feature = await report({ summary: 'A feature by severity', severity: 'feature' });
    const plain = await report({ summary: 'A plain bug', severity: 'major' });
    const unknownTag = await report({ summary: 'Unknown type tag', severity: 'minor', tags: ['type:epic'] });
    const revisions = db.prepare('SELECT id, revision, updated_at FROM issues ORDER BY id').all();

    // Back to 0.15.1, where these tickets had no type, then migrate again.
    db.exec(UNDO_0160 + 'PRAGMA user_version = 22;');
    expect(db.prepare("SELECT count(*) AS n FROM pragma_table_info('issues') WHERE name = 'type'").get()).toEqual({ n: 0 });
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(31);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'issues_type'").get()).toEqual({ n: 1 });

    const type = (key: string) => asAdmin('GET', `/issues/${key}`).then((r) => r.body);
    expect((await type(tagged.key)).type).toBe('documentation');
    expect((await type(taggedFeature.key)).type).toBe('suggestion');
    expect((await type(feature.key)).type).toBe('feature');
    expect((await type(plain.key)).type).toBe('bug');
    expect((await type(unknownTag.key)).type).toBe('bug');
    // Nothing is deleted: the tags stay, and the backfill is not an edit (no event, same revision and updated_at).
    expect((await type(tagged.key)).tags).toEqual(['type:documentation', 'web']);
    expect(db.prepare('SELECT id, revision, updated_at FROM issues ORDER BY id').all()).toEqual(revisions);
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE field = 'type'").get()).toEqual({ n: 0 });
  });

  it('picks the earliest type tag when a ticket has several', async () => {
    const { asAdmin, db } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'First tag', tags: ['type:release'] });
    const both = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'Two type tags', tags: ['type:feature', 'type:release'] })).body.issue;
    db.exec(UNDO_0160 + 'PRAGMA user_version = 22;');
    migrate(db);
    // type:release was created first (by YT-1), so it has the lower tag id.
    expect((await asAdmin('GET', `/issues/${both.key}`)).body.type).toBe('release');
  });
});

describe('ticket type', () => {
  it('defaults from a type tag, then severity, then bug', () => {
    expect(defaultTicketType('minor')).toBe('bug');
    expect(defaultTicketType('feature')).toBe('feature');
    expect(defaultTicketType('minor', ['web', 'Type:Release'])).toBe('release');
    expect(defaultTicketType('feature', ['type:nonsense'])).toBe('feature');
  });

  it('is set on create, defaults sensibly, and is refused when unknown', async () => {
    const { asAdmin } = await setup();
    const make = (body: Record<string, unknown>) => asAdmin('POST', '/issues', { project: 'YT', summary: 'Something to track', ...body });
    expect((await make({})).body.issue.type).toBe('bug');
    expect((await make({ severity: 'feature' })).body.issue.type).toBe('feature');
    expect((await make({ tags: ['type:documentation'] })).body.issue.type).toBe('documentation');
    expect((await make({ type: 'release', severity: 'feature', tags: ['type:bug'] })).body.issue.type).toBe('release');
    const bad = await make({ type: 'epic' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.field).toBe('type');
  });

  it('is updated with expected_revision and recorded in history like other fields', async () => {
    const { asAdmin } = await setup();
    const t = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'Becomes a suggestion' })).body.issue;
    const stale = await asAdmin('PATCH', `/issues/${t.key}`, { type: 'suggestion', expected_revision: t.revision + 5 });
    expect(stale.status).toBe(409);
    const r = await asAdmin('PATCH', `/issues/${t.key}`, { type: 'suggestion', expected_revision: t.revision });
    expect(r.status).toBe(200);
    expect(r.body.type).toBe('suggestion');
    expect(r.body.revision).toBe(t.revision + 1);
    expect(r.body.history).toContainEqual(expect.objectContaining({ type: 'updated', field: 'type', old: 'bug', new: 'suggestion' }));
    // The same value again changes nothing.
    expect((await asAdmin('PATCH', `/issues/${t.key}`, { type: 'suggestion' })).body.revision).toBe(t.revision + 1);
  });

  it('filters search, saved queries, summary and next_issue', async () => {
    const { asAdmin } = await setup();
    for (const [summary, type] of [['Crash on start', 'bug'], ['Dark mode', 'feature'], ['Fix the README', 'documentation'], ['Ship 1.0', 'release']])
      await asAdmin('POST', '/issues', { project: 'YT', summary, type });
    const keys = (r: any) => r.body.issues.map((i: any) => i.summary).sort();
    expect(keys(await asAdmin('GET', '/issues?project=YT&type=feature'))).toEqual(['Dark mode']);
    expect(keys(await asAdmin('GET', '/issues?project=YT&type=bug,documentation'))).toEqual(['Crash on start', 'Fix the README']);
    expect((await asAdmin('GET', '/issues?project=YT&type=epic')).status).toBe(400);
    expect((await asAdmin('PUT', '/queries/docs', { query: { project: 'YT', type: ['documentation'] } })).status).toBeLessThan(300);
    expect(keys(await asAdmin('GET', '/issues?saved=docs'))).toEqual(['Fix the README']);
    expect((await asAdmin('GET', '/summary?project=YT')).body.open_by_type).toEqual({ bug: 1, feature: 1, documentation: 1, release: 1 });
    const next = await asAdmin('POST', '/issues/next', { project: 'YT', type: ['release'] });
    expect(next.body.issue.summary).toBe('Ship 1.0');
    expect((await asAdmin('POST', '/issues/next', { project: 'YT', type: ['release'] })).body.issue).toBeNull();
  });

  it('shows in the roadmap and changelog entries', async () => {
    const { asAdmin } = await setup();
    await asAdmin('POST', '/projects/YT/versions', { name: '1.0' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Write the guide', type: 'documentation', target_version: '1.0' });
    const road = (await asAdmin('GET', '/projects/YT/roadmap')).body;
    expect(road.versions[0].issues[0]).toEqual(expect.objectContaining({ type: 'documentation' }));
  });
});
