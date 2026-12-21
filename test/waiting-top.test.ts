// Waiting on you's "most important" list (DF-47): GET /waiting returns `top`, ranked across the sections.
import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

async function topSetup() {
  const s = await setup();
  const bot = await s.member('bot', 'developer');
  const sam = await s.member('sam', 'developer', 'human');
  const ask = async (summary: string, extra: Record<string, unknown> = {}) => {
    const key = (await s.asAdmin('POST', '/issues', { project: 'YT', summary, ...extra })).body.issue.key as string;
    const id = (await bot('POST', `/issues/${key}/asks`, { to: 'sam', question: `About: ${summary}` })).body.ask.id as number;
    return { key, id };
  };
  return { ...s, bot, sam, ask };
}

describe('GET /waiting top', () => {
  it('is empty while fewer than four things wait', async () => {
    const { sam, ask } = await topSetup();
    await ask('One', { priority: 'urgent' });
    await ask('Two', { priority: 'high' });
    await ask('Three', { severity: 'crash' });
    expect((await sam('GET', '/waiting')).body.top).toEqual([]);
  });

  it('ranks by priority, severity and what an ask unblocks, says why, and leaves out rows with no reason', async () => {
    const { sam, ask, asAdmin } = await topSetup();
    const plain = await ask('Plain', {});
    const high = await ask('High priority', { priority: 'high' });
    const crash = await ask('A crash', { severity: 'crash', priority: 'normal' });
    const blocker = await ask('Blocks three', { priority: 'low' });
    const urgent = await ask('Urgent and major', { priority: 'urgent', severity: 'major' });
    for (const n of ['a', 'b', 'c']) {
      const k = (await asAdmin('POST', '/issues', { project: 'YT', summary: `Blocked ${n}` })).body.issue.key;
      await asAdmin('POST', `/issues/${k}/links`, { type: 'blocked_by', target: blocker.key });
    }
    const w = (await sam('GET', '/waiting')).body;
    expect(w.counts.asks).toBe(5);
    expect(w.top.map((t: any) => [t.key, t.reasons])).toEqual([
      [urgent.key, ['Urgent priority', 'Major']], // 70 + 15
      [crash.key, ['Crash']], // 15 + 30
      [blocker.key, ['Unblocks 3 tickets']], // 5 + 36
      [high.key, ['High priority']], // 40
    ]);
    expect(w.top[0]).toMatchObject({ section: 'asks', id: urgent.id, priority: 'urgent', severity: 'major', score: 85 });
    expect(w.top.some((t: any) => t.key === plain.key)).toBe(false);
  });

  it('holds at most five, and an answered ask leaves it', async () => {
    const { sam, ask } = await topSetup();
    const asks = [];
    for (let i = 1; i <= 7; i++) asks.push(await ask(`High ${i}`, { priority: 'high' }));
    let w = (await sam('GET', '/waiting')).body;
    expect(w.top.map((t: any) => t.key)).toEqual(asks.slice(0, 5).map((a) => a.key)); // equal scores: oldest first
    expect((await sam('POST', `/asks/${asks[0]!.id}/answer`, { answer: 'Yes' })).status).toBe(200);
    w = (await sam('GET', '/waiting')).body;
    expect(w.top.map((t: any) => t.key)).toEqual(asks.slice(1, 6).map((a) => a.key));
  });

  it('includes a tagged feedback ticket with no ask', async () => {
    const { sam, ask, asAdmin } = await topSetup();
    for (let i = 1; i <= 3; i++) await ask(`Low ${i}`, { priority: 'low' });
    const k = (await asAdmin('POST', '/issues', { project: 'YT', summary: 'Tagged for sam', priority: 'immediate', tags: ['owner-sam'] })).body.issue.key;
    await asAdmin('POST', `/issues/${k}/transition`, { status: 'feedback' });
    const w = (await sam('GET', '/waiting')).body;
    expect(w.top).toEqual([expect.objectContaining({ section: 'feedback', key: k, id: null, reasons: ['Immediate priority'] })]);
  });
});

describe('GET /waiting?project=', () => {
  it('keeps chat mentions to that project\'s channels', async () => {
    const { sam, asAdmin, bot } = await topSetup();
    await asAdmin('POST', '/projects', { key: 'OT', name: 'Other' });
    await asAdmin('PUT', '/projects/OT/members', { username: 'sam', role: 'developer' });
    await asAdmin('PUT', '/projects/OT/members', { username: 'bot', role: 'developer' });
    expect((await bot('POST', '/chat/channels/yt/messages', { body: '@sam about YT' })).status).toBe(201);
    expect((await bot('POST', '/chat/channels/ot/messages', { body: '@sam about OT' })).status).toBe(201);
    expect((await bot('POST', '/chat/channels/general/messages', { body: '@sam about everything' })).status).toBe(201);
    const bodies = async (q: string) => (await sam('GET', `/waiting${q}`)).body.mentions.map((m: any) => m.body).sort();
    expect(await bodies('')).toEqual(['@sam about OT', '@sam about YT', '@sam about everything']);
    expect(await bodies('?project=YT')).toEqual(['@sam about YT']);
    expect(await bodies('?project=OT')).toEqual(['@sam about OT']);
  });
});
