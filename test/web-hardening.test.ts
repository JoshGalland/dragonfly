// @vitest-environment jsdom
// 0.10.1 web fixes, through the pure helpers behind them: the Activity poller, chat unread counts and optimistic
// sends, and board moves.
import { describe, expect, it } from 'vitest';
import { createFeedPoller, prependNew, type FeedPage } from '../web/src/lib/feed';
import { countsAfterMessage, countsAfterRead, pendingIndex } from '../web/src/lib/chat';
import { movesFor, patchCard } from '../web/src/lib/board';

type Ev = { id: number; project: string };
const ev = (id: number, project = 'YT'): Ev => ({ id, project });

/** A server with events 1..n; fetchPage answers like GET /events?order=asc&after=&limit=, after the test releases it. */
function server(n: number, project = 'YT') {
  const all = Array.from({ length: n }, (_, i) => ev(i + 1, project));
  const waiting: (() => void)[] = [];
  let calls = 0;
  const fetchPage = (after: number, limit: number) =>
    new Promise<FeedPage<Ev>>((resolve) => {
      calls++;
      waiting.push(() => {
        const events = all.filter((e) => e.id > after).slice(0, limit);
        resolve({ events, next_after: events.length ? events[events.length - 1]!.id : after });
      });
    });
  const release = async () => {
    while (waiting.length) {
      waiting.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  return { all, fetchPage, release, calls: () => calls };
}

describe('Activity feed polling', () => {
  it('pages until caught up instead of skipping what a single page missed', async () => {
    const s = server(450);
    let feed: Ev[] = [];
    const p = createFeedPoller<Ev>({ fetchPage: s.fetchPage, onNew: (n) => (feed = prependNew(feed, n)), limit: 200 });
    p.begin();
    p.caughtUp(0);
    const done = p.poll();
    await s.release();
    await done;
    expect(feed.map((e) => e.id)).toEqual(s.all.map((e) => e.id).reverse());
    expect(s.calls()).toBe(3);
  });

  it('runs one poll at a time, so the visibility handler and the timer cannot add the same events twice', async () => {
    const s = server(5);
    let feed: Ev[] = [];
    const p = createFeedPoller<Ev>({ fetchPage: s.fetchPage, onNew: (n) => (feed = prependNew(feed, n)) });
    p.begin();
    p.caughtUp(2);
    const a = p.poll();
    const b = p.poll();
    await s.release();
    await Promise.all([a, b]);
    expect(feed.map((e) => e.id)).toEqual([5, 4, 3]);
    expect(s.calls()).toBe(1);
  });

  it('drops a poll that answers after the feed was reloaded for another project', async () => {
    const yt = server(3, 'YT');
    let feed: Ev[] = [];
    let fetch = yt.fetchPage;
    const p = createFeedPoller<Ev>({ fetchPage: (a, l) => fetch(a, l), onNew: (n) => (feed = prependNew(feed, n)) });
    p.begin();
    p.caughtUp(0);
    const inFlight = p.poll();
    // The user picks project BB: a fresh load starts and finishes before the YT poll answers.
    const bb = server(2, 'BB');
    fetch = bb.fetchPage;
    p.begin();
    feed = [ev(2, 'BB'), ev(1, 'BB')];
    p.caughtUp(2);
    await yt.release();
    await inFlight;
    expect(feed.every((e) => e.project === 'BB')).toBe(true);
    const older = p.token();
    p.begin();
    expect(p.current(older)).toBe(false);
  });

  it('prependNew skips events the feed already has', () => {
    expect(prependNew([ev(3), ev(2)], [ev(4), ev(3)]).map((e) => e.id)).toEqual([4, 3, 2]);
  });
});

const me = 'josh';
const msg = (id: number, author = 'rep', extra: object = {}) => ({
  id, kind: 'message' as const, author: { username: author, display_name: author, kind: 'agent' as const }, mentions: [] as string[], body: 'hi', created_at: '2026-12-17T00:00:00Z', ...extra,
});
const chan = (o: object = {}) => ({ member: true, unread: 0, mentions: 0, last_read_id: 5, last_message_id: 5, ...o });

describe('chat unread counts', () => {
  it('a message counts once: a repeat or one already in last_message_id is not counted again', () => {
    let c = chan();
    c = { ...c, ...countsAfterMessage(c, msg(6), me) };
    expect(c).toMatchObject({ unread: 1, last_message_id: 6 });
    c = { ...c, ...countsAfterMessage(c, msg(6), me) };
    expect(c.unread).toBe(1);
    // The channel list already counted message 9 (last_message_id 9): its live event arriving late doesn't add it.
    c = { ...c, unread: 3, last_message_id: 9 };
    expect(countsAfterMessage(c, msg(9), me).unread).toBeUndefined();
    expect(countsAfterMessage(c, msg(10, 'rep', { mentions: ['josh'] }), me)).toMatchObject({ unread: 4, mentions: 1 });
    expect(countsAfterMessage(c, msg(10, 'josh'), me)).toMatchObject({ unread: 0, last_read_id: 10 });
    expect(countsAfterMessage(c, msg(10, 'rep', { kind: 'system' }), me).unread).toBeUndefined();
  });

  it('a read response does not wipe messages that arrived while it was in flight', () => {
    // Read up to 9 was sent; message 10 arrived meanwhile and was counted.
    const c = chan({ unread: 1, last_read_id: 5, last_message_id: 10 });
    const r = countsAfterRead(c, { last_read_id: 9, unread: 0 });
    expect(r.refresh).toBe(true);
    expect(r.patch).toEqual({ last_read_id: 9 });
    const caughtUp = countsAfterRead(chan({ unread: 2, mentions: 1, last_message_id: 9 }), { last_read_id: 9, unread: 0 });
    expect(caughtUp).toEqual({ patch: { last_read_id: 9, unread: 0, mentions: 0 }, refresh: false });
  });
});

describe('optimistic chat sends', () => {
  it('match the confirmed message by client key, never by identical text from another tab', () => {
    const list = [
      { id: 1, body: 'same', pending: undefined },
      { id: -1, body: 'same', pending: 'sending', client_key: 'tab-a' },
    ];
    expect(pendingIndex(list, { client_key: undefined })).toBe(-1); // another tab's copy, or a polled page
    expect(pendingIndex(list, { client_key: 'tab-b' })).toBe(-1);
    expect(pendingIndex(list, { client_key: 'tab-a' })).toBe(1);
    // Once confirmed, the row keeps its key but is no longer a pending copy.
    expect(pendingIndex([{ id: 7, client_key: 'tab-a' }], { client_key: 'tab-a' })).toBe(-1);
  });
});

describe('board moves', () => {
  const card = (o: object = {}) => ({ key: 'YT-1', status: 'assigned' as const, allowed_transitions: ['confirmed', 'review', 'resolved'] as any, review: null, handler: 'josh', ...o });

  it('a failed move puts back only its own card', () => {
    const list = [card({ key: 'YT-1', status: 'review' }), card({ key: 'YT-2', status: 'review' })];
    // Both moved optimistically; YT-1's move fails and goes back to assigned, YT-2 keeps its move.
    expect(patchCard(list, 'YT-1', { status: 'assigned' as const }).map((i) => [i.key, i.status])).toEqual([
      ['YT-1', 'assigned'],
      ['YT-2', 'review'],
    ]);
  });

  it('offers only moves the user can make: none without a role, and no approving their own work', () => {
    expect(movesFor(card({ allowed_transitions: [] }), 'viewer1')).toEqual([]);
    const inReview = card({ status: 'review', allowed_transitions: ['assigned', 'resolved'], review: { id: 1, requested_by: 'agent1', requested_at: '', note: '' }, handler: 'agent1' });
    expect(movesFor(inReview, 'agent1')).toEqual(['assigned']);
    expect(movesFor(inReview, 'josh')).toEqual(['assigned', 'resolved']);
  });
});
