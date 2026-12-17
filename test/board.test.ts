import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

const keys = (r: any) => r.body.issues.map((i: any) => i.key);

describe('board: age in column (status_changed_at)', () => {
  it('is set on create, moves on status changes only, and comes back in search results', async () => {
    const { asAdmin, clock } = await setup();
    const created = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'Age test' })).body.issue;
    expect(created.status_changed_at).toBe('2026-12-15T00:00:00.000Z');
    clock.t += 3600_000;
    await asAdmin('PATCH', '/issues/YT-1', { priority: 'high' });
    await asAdmin('POST', '/issues/YT-1/notes', { body: 'note' });
    expect((await asAdmin('GET', '/issues/YT-1')).body.status_changed_at).toBe('2026-12-15T00:00:00.000Z');
    clock.t += 3600_000;
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'confirmed' });
    expect((await asAdmin('GET', '/issues/YT-1')).body.status_changed_at).toBe('2026-12-15T02:00:00.000Z');
    // Resolution-only transitions keep the age.
    clock.t += 3600_000;
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    clock.t += 3600_000;
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved', resolution: 'wont_fix' });
    expect((await asAdmin('GET', '/issues/YT-1')).body.status_changed_at).toBe('2026-12-15T03:00:00.000Z');
    const listed = await asAdmin('GET', '/issues?status=resolved');
    expect(listed.body.issues[0].status_changed_at).toBe('2026-12-15T03:00:00.000Z');
  });

  it('moves when a claim assigns the issue and when a regression reopens it', async () => {
    const { asAdmin, clock } = await setup();
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Flaky', fingerprint: 'fp-1' });
    clock.t += 60_000;
    await asAdmin('POST', '/issues/YT-1/claim', {});
    const claimed = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(claimed.status).toBe('assigned');
    expect(claimed.status_changed_at).toBe('2026-12-15T00:01:00.000Z');
    clock.t += 60_000;
    await asAdmin('POST', '/issues/YT-1/claim', {}); // a renewal changes nothing
    expect((await asAdmin('GET', '/issues/YT-1')).body.status_changed_at).toBe('2026-12-15T00:01:00.000Z');
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'resolved' });
    clock.t += 60_000;
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Flaky', fingerprint: 'fp-1' });
    const back = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(back.status).toBe('confirmed');
    expect(back.status_changed_at).toBe('2026-12-15T00:03:00.000Z');
  });
});

describe('board filters', () => {
  it('filters by handler kind (people or agents), blocked and waiting on a person', async () => {
    const { asAdmin, member } = await setup();
    await member('bot', 'developer', 'agent');
    await member('ann', 'developer', 'human');
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Agent work', handler: 'bot' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Person work', handler: 'ann' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Nobody yet' });
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Blocker' });
    await asAdmin('POST', '/issues/YT-3/links', { type: 'blocked_by', target: 'YT-4' });
    await asAdmin('POST', '/issues/YT-2/transition', { status: 'feedback' });
    expect(keys(await asAdmin('GET', '/issues?handler_kind=agent'))).toEqual(['YT-1']);
    expect(keys(await asAdmin('GET', '/issues?handler_kind=human'))).toEqual(['YT-2']);
    expect((await asAdmin('GET', '/issues?handler_kind=robot')).status).toBe(400);
    expect(keys(await asAdmin('GET', '/issues?blocked=true'))).toEqual(['YT-3']);
    expect(keys(await asAdmin('GET', '/issues?status=feedback'))).toEqual(['YT-2']);
    const agentIssue = (await asAdmin('GET', '/issues/YT-1')).body;
    expect(agentIssue.handler_kind).toBe('agent');
    expect((await asAdmin('GET', '/issues/YT-3')).body.handler_kind).toBeNull();
  });
});
