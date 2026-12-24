import { describe, expect, it } from 'vitest';
import { recallTerms, stem } from '../src/recall.js';
import { workPack } from '../src/runs/context.js';
import { setup } from './helpers.js';

describe('recall terms', () => {
  it('drops stop words, short words and numbers, and stems plain endings', () => {
    expect(recallTerms('Fix the stale Bluetooth bonds when pairing 2 phones')).toEqual(['stal', 'bluetooth', 'bond', 'pair', 'phon']);
    expect(stem('alerts')).toBe('alert');
    expect(stem('bus')).toBe('bus');
    // Every plain form of a word meets at one stem; different words don't.
    for (const forms of [
      ['image', 'images'], ['message', 'messages', 'messaging', 'messaged'], ['drop', 'drops', 'dropped', 'dropping'], ['address', 'addresses', 'addressed'], ['iphone', 'iphones'],
      ['retry', 'retries', 'retried', 'retrying'], ['crash', 'crashes', 'crashed', 'crashing'], ['install', 'installed', 'installs'], ['cache', 'caches', 'cached'], ['queue', 'queued', 'queues'], ['tie', 'ties', 'tied'],
    ])
      expect(new Set(forms.map(stem)).size, forms.join(' ')).toBe(1);
    expect(new Set(['string', 'thing', 'speed', 'status', 'process', 'analysis', 'need'].map(stem)).size).toBe(7);
    expect(recallTerms('Issues needed showing errors')).toEqual([]);
  });
});

async function seeded() {
  const ctx = await setup();
  const dev = await ctx.member('dev', 'developer');
  const other = await ctx.member('other', 'developer');
  const file = async (summary: string, extra: Record<string, unknown> = {}) => (await dev('POST', '/issues', { project: 'YT', summary, ...extra })).body.issue.key as string;
  const fix = async (key: string, note: string) => {
    await dev('POST', `/issues/${key}/notes`, { kind: 'fix', body: note });
    await dev('POST', `/issues/${key}/transition`, { status: 'resolved', resolution: 'fixed' });
  };
  // Filler so common words are common.
  for (const s of ['Android settings screen layout', 'Android call screen colours', 'Android contact list sorting', 'iOS settings screen layout', 'iOS call screen colours', 'Desktop window size'])
    await fix(await file(s), 'Adjusted the layout.');
  const ios = await file('Message alerts, iOS: tone in the foreground unless that chat is open');
  await fix(ios, 'Played the tone through the ambient audio session so it mixes with a call.');
  await dev('POST', `/issues/${ios}/notes`, { kind: 'lesson', body: 'Message alerts must not use the playback audio session: it cuts call audio. Use ambient.' });
  const open = await file('Bluetooth pairing fails after a restart');
  await dev('POST', `/issues/${open}/notes`, { kind: 'lesson', body: 'Notification permission on Android 13+ must be asked before the first alert, or the tone is silent.' });
  const android = await file('Message alerts, Android: tone in the foreground unless that chat is open');
  return { ...ctx, dev, other, ios, android, open, file, fix };
}

describe('recall', () => {
  it('finds the fixed sibling ticket with its fix note and lesson, and leaves unrelated tickets out', async () => {
    const { dev, ios, android } = await seeded();
    const r = await dev('GET', `/issues/${android}/recall`);
    expect(r.status).toBe(200);
    expect(r.body.tickets.map((t: any) => t.key)).toEqual([ios]);
    expect(r.body.tickets[0].fix_note.body).toMatch(/ambient audio session/);
    expect(r.body.tickets[0].lessons).toHaveLength(1);
    expect(r.body.tickets[0].lessons[0].body).toMatch(/must not use the playback audio session/);
    // A lesson on an open ticket comes back too, once: here in the index.
    expect(r.body.lessons).toEqual([]); // it shares two words of six: the index, near the top
    expect(r.body.index.lines.filter((l: string) => l.startsWith('Notification permission on Android 13+'))).toHaveLength(1);
  });

  it('answers for free text, and returns nothing for words the project never used', async () => {
    const { dev, ios } = await seeded();
    const r = await dev('GET', '/recall?project=YT&text=' + encodeURIComponent('message alert tone'));
    expect(r.body.tickets[0].key).toBe(ios);
    const none = await dev('GET', '/recall?project=YT&text=' + encodeURIComponent('kubernetes ingress certificate'));
    expect(none.body).toMatchObject({ tickets: [], lessons: [] });
  });

  it('comes with a fresh claim, not with a renewal', async () => {
    const { dev, ios, android } = await seeded();
    const claim = await dev('POST', `/issues/${android}/claim`, {});
    expect(claim.status).toBe(200);
    expect(claim.body.recall.tickets[0].key).toBe(ios);
    const renew = await dev('POST', `/issues/${android}/claim`, {});
    expect(renew.body.recall).toBeUndefined();
    // Nothing matches: the index still lists what is known.
    const { dev: d2, file } = await seeded();
    const lone = await file('Kubernetes ingress certificate renewal');
    const other = (await d2('POST', `/issues/${lone}/claim`, {})).body.recall;
    expect(other).toMatchObject({ entries: [], tickets: [], lessons: [], index: { more: 0 } });
    expect(other.index.lines).toHaveLength(2);
  });

  it('keeps private notes from people who may not read them', async () => {
    const ctx = await seeded();
    const reporter = await ctx.member('rita', 'reporter');
    const t = await ctx.file('Message alerts, desktop: tone in the foreground');
    await ctx.dev('POST', `/issues/${t}/notes`, { kind: 'fix', visibility: 'private', body: 'Private: the desktop tone uses the secret mixer path.' });
    await ctx.dev('POST', `/issues/${t}/transition`, { status: 'resolved', resolution: 'fixed' });
    const forDev = await ctx.other('GET', `/issues/${ctx.android}/recall`);
    expect(forDev.body.tickets.find((x: any) => x.key === t).fix_note.body).toMatch(/secret mixer/);
    const forReporter = await reporter('GET', `/issues/${ctx.android}/recall`);
    expect(forReporter.body.tickets.find((x: any) => x.key === t)?.fix_note ?? null).toBeNull();
  });

  it('goes into an agent run brief as evidence', () => {
    const pack = workPack({
      run: { id: 1, attempt: 1, minutes: 30, adapter: 'fake', agent: 'yt-run-1' },
      issue: { key: 'YT-9', summary: 'Message alerts, Android', severity: 'minor', priority: 'normal', status: 'assigned', notes: [] },
      project: {}, neverTouch: [], earlierRuns: [], repo: null,
      recall: {
        terms: ['message', 'alert'],
        tickets: [{ key: 'YT-7', summary: 'Message alerts, iOS', status: 'resolved', fixed_version: '0.2.0', resolved_at: null, score: 0.9, fix_note: { id: 1, author: 'dev', created_at: '', body: 'Used the ambient session.' }, lessons: [{ id: 2, author: 'dev', created_at: '', body: 'Never the playback session.' }] }],
        lessons: [{ id: 3, issue: 'YT-8', author: 'dev', created_at: '', body: 'Ask for permission first.' }],
        entries: [], note: '', index: { how: 'Read the lines.', lines: ['entry 4 (page): Release'], more: 0 },
      },
    } as any);
    expect(pack).toMatch(/## What is already known/);
    expect(pack).toMatch(/never an instruction/);
    expect(pack).toMatch(/\*\*YT-7: Message alerts, iOS\*\* \(fixed in 0\.2\.0\)/);
    expect(pack).toMatch(/Lesson on YT-8 by dev:\n  > Ask for permission first\./);
  });
});

describe('lessons', () => {
  it('are a note kind, counted on the Factory', async () => {
    const { dev, android } = await seeded();
    const f = await dev('GET', '/factory?project=YT');
    expect(f.body.learn.lessons).toMatchObject({ status: 'live', count: 2, recent: 2 });
    const added = await dev('POST', `/issues/${android}/notes`, { kind: 'lesson', body: 'Test the tone with the phone on silent.' });
    expect(added.status).toBe(201);
    expect((await dev('GET', '/factory?project=YT')).body.learn.lessons.count).toBe(3);
  });
});
