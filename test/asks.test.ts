// Asks (0.17.0): one question to one person on a ticket; @mentions in ticket notes; migration 24.
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from '../src/db.js';
import { withoutCode } from '../src/asks.js';
import { UNDO_0170, setup } from './helpers.js';

async function askSetup() {
  const s = await setup();
  const bot = await s.member('bot', 'developer');
  const sam = await s.member('sam', 'developer', 'human');
  const report = async (summary: string, extra: Record<string, unknown> = {}) => (await s.asAdmin('POST', '/issues', { project: 'YT', summary, ...extra })).body.issue;
  return { ...s, bot, sam, report };
}

describe('asking a person', () => {
  it('moves the ticket to feedback, releases the claim, tells the person in the thread, and shows in their Waiting on you', async () => {
    const { bot, sam, report, asAdmin } = await askSetup();
    await report('Pick a payment provider');
    await bot('POST', '/issues/YT-1/claim', {});
    expect((await bot('GET', '/issues/YT-1')).body.status).toBe('assigned');
    const res = await bot('POST', '/issues/YT-1/asks', {
      to: 'sam', kind: 'decision', question: 'Stripe or **Paddle**?', options: ['Stripe', 'Paddle'], recommended: 'Stripe',
    });
    expect(res.status).toBe(201);
    expect(res.body.ask).toMatchObject({
      issue: 'YT-1', to: 'sam', kind: 'decision', state: 'open', prev_status: 'assigned', asked_by: 'bot', options: ['Stripe', 'Paddle'], recommended: 'Stripe',
      can_answer: false, can_withdraw: true, can_snooze: false,
    });
    const t = (await bot('GET', '/issues/YT-1')).body;
    expect(t.status).toBe('feedback');
    expect(t.claim).toBeNull();
    expect(t.waiting_on).toBe('sam');
    expect(t.ask).toMatchObject({ id: res.body.ask.id, to: 'sam' });
    expect(t.asks).toEqual([]);
    expect((await asAdmin('GET', '/issues?status=feedback')).body.issues[0].waiting_on).toBe('sam');
    expect(t.history.map((e: any) => e.type)).toEqual(expect.arrayContaining(['ask_created', 'claim_released', 'status_changed']));

    // sam: in the thread (a chat mention) and in Waiting on you, with what sam may do.
    const inbox = (await sam('GET', '/chat/inbox')).body;
    expect(inbox.mentions[0]).toMatchObject({ source: 'chat', unread: true, body: expect.stringContaining('@sam bot needs a decision from you on YT-1') });
    const w = (await sam('GET', '/waiting')).body;
    expect(w.asks).toEqual([expect.objectContaining({ ask_id: res.body.ask.id, key: 'YT-1', kind: 'decision', question: 'Stripe or **Paddle**?', asked_by: 'bot', unblocks: { count: 0, keys: [] } })]);
    expect(w.feedback).toEqual([]);
    expect(w.mentions).toEqual([]); // the ask's notice in the thread isn't listed again as a mention
    expect(w.counts.asks).toBe(1);
    expect(w.total).toBe(w.counts.asks + w.counts.mentions);
    expect((await sam('GET', '/issues/YT-1')).body.ask).toMatchObject({ can_answer: true, can_snooze: true, can_withdraw: false });
  });

  it('allows one open ask per ticket, and checks who and what can be asked', async () => {
    const { bot, sam, report, member, asAdmin } = await askSetup();
    await report('One');
    expect((await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'First?' })).status).toBe(201);
    const again = await bot('POST', '/issues/YT-1/asks', { to: 'josh', question: 'Second?' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'ASK_OPEN' });
    expect(again.body.error.hint).toContain('withdraw_ask');

    await report('Two');
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'bot2', question: 'x' })).body.error.field).toBe('to'); // nobody called bot2
    await member('helper', 'developer');
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'helper', question: 'x' })).body.error.message).toContain('is an agent');
    await asAdmin('POST', '/users', { username: 'outsider', kind: 'human' });
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'outsider', question: 'x' })).body.error.message).toContain("can't see YT-2");
    expect((await sam('POST', '/issues/YT-2/asks', { to: 'sam', question: 'x' })).body.error.message).toContain("can't ask yourself");
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'x', options: ['a'], recommended: 'b' })).status).toBe(400);
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'x', options: Array.from({ length: 9 }, (_, i) => `o${i}`) })).status).toBe(400);
    const viewer = await member('viewer', 'reporter', 'human');
    expect((await viewer('POST', '/issues/YT-2/asks', { to: 'sam', question: 'x' })).status).toBe(403);
    // Done tickets aren't asked about; reopen first.
    await asAdmin('POST', '/issues/YT-2/transition', { status: 'closed', resolution: 'wont_fix' });
    expect((await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'x' })).body.error.code).toBe('ISSUE_NOT_OPEN');
  });

  it("defaults to the project's one person who manages it, and needs `to` when there are several", async () => {
    const { bot, report, member } = await askSetup();
    await report('Default');
    // No human managers on YT: the one human administrator (josh).
    expect((await bot('POST', '/issues/YT-1/asks', { question: 'Who?' })).body.ask.to).toBe('josh');
    await member('mgr1', 'manager', 'human');
    await report('One manager');
    expect((await bot('POST', '/issues/YT-2/asks', { question: 'Who?' })).body.ask.to).toBe('mgr1');
    await member('mgr2', 'manager', 'human');
    await report('Two managers');
    const two = await bot('POST', '/issues/YT-3/asks', { question: 'Who?' });
    expect(two.status).toBe(400);
    expect(two.body.error).toMatchObject({ field: 'to', message: expect.stringContaining('mgr1, mgr2') });
  });

  it('only a person answers: the answer is a note, the ticket goes back, and the asker hears about it', async () => {
    const { bot, sam, report, member } = await askSetup();
    await report('Choose');
    await bot('POST', '/issues/YT-1/claim', {});
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'A or B?', options: ['A', 'B'] })).body.ask.id;
    // Agents never answer, even with the manager role; the asker (an agent) can't either.
    const agentMgr = await member('agentmgr', 'manager');
    expect((await agentMgr('POST', `/asks/${id}/answer`, { choice: 'A' })).status).toBe(403);
    const refused = await bot('POST', `/asks/${id}/answer`, { choice: 'A' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.hint).toContain('list_asks');
    // A human developer who isn't the one asked can't; neither can a bad choice or an empty answer.
    const dev = await member('dev', 'developer', 'human');
    expect((await dev('POST', `/asks/${id}/answer`, { choice: 'A' })).status).toBe(403);
    expect((await sam('POST', `/asks/${id}/answer`, { choice: 'C' })).body.error).toMatchObject({ field: 'choice', hint: expect.stringContaining('A, B') });
    expect((await sam('POST', `/asks/${id}/answer`, {})).status).toBe(400);

    const before = (await sam('GET', '/issues/YT-1')).body.revision;
    const ok = await sam('POST', `/asks/${id}/answer`, { choice: 'b', answer: 'B is cheaper.' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ restored: true, issue: { key: 'YT-1', status: 'assigned' }, ask: { state: 'answered', choice: 'B', answer: 'B is cheaper.', answered_by: 'sam' } });
    expect(ok.body.issue.revision).toBeGreaterThan(before);
    const t = (await bot('GET', '/issues/YT-1')).body;
    expect(t.status).toBe('assigned');
    expect(t.ask).toBeNull();
    expect(t.waiting_on).toBeNull();
    expect(t.asks).toEqual([expect.objectContaining({ id, state: 'answered', choice: 'B', note_id: expect.any(Number) })]);
    const note = t.notes.find((n: any) => n.id === t.asks[0].note_id);
    expect(note).toMatchObject({ author: 'sam', kind: 'comment', body: expect.stringContaining('**B**') });
    expect(note.body).toContain('B is cheaper.');
    // The asker sees it in chat_inbox (a mention in the ticket's thread) and in list_asks.
    const inbox = (await bot('GET', '/chat/inbox')).body;
    expect(inbox.mentions[0]).toMatchObject({ unread: true, body: expect.stringContaining('@bot sam answered your question on YT-1: B: B is cheaper.') });
    expect((await bot('GET', '/asks?asked_by=me&state=answered')).body.asks).toEqual([expect.objectContaining({ id, choice: 'B' })]);
    expect((await bot('GET', '/asks?asked_by=me')).body.asks).toEqual([]);
    expect((await sam('GET', '/waiting')).body.counts.asks).toBe(0);
    // Closed asks can't be answered again.
    expect((await sam('POST', `/asks/${id}/answer`, { choice: 'A' })).body.error.code).toBe('ASK_CLOSED');
  });

  it("answering doesn't mark the answerer's other unread messages in the channel read", async () => {
    const { bot, sam, report, asAdmin } = await askSetup();
    await report('One'); // YT-1
    await report('Two'); // YT-2
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'first?' })).body.ask.id;
    await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'second?' });
    await asAdmin('POST', '/chat/channels/yt/messages', { body: 'hey @sam, unrelated' });
    const unread = async () => (await sam('GET', '/chat/inbox')).body.mentions.filter((m: any) => m.unread).length;
    expect(await unread()).toBe(3);
    await sam('POST', `/asks/${id}/answer`, { answer: 'yes' });
    expect(await unread()).toBe(3);
    const w = (await sam('GET', '/waiting')).body;
    expect(w.asks.map((a: any) => a.key)).toEqual(['YT-2']);
    // YT-1's notice shows again now its ask is answered (still unread); YT-2's is folded into its ask; josh's stays.
    expect(w.mentions.map((m: any) => m.author)).toEqual(['josh', 'bot']);
  });

  it('a person who manages the project may answer for the one asked', async () => {
    const { bot, report, member } = await askSetup();
    const mgr = await member('mgr', 'manager', 'human');
    await report('Manager answers');
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'Go?' })).body.ask.id;
    expect((await mgr('POST', `/asks/${id}/answer`, { answer: 'Yes, go.' })).body.ask).toMatchObject({ state: 'answered', answered_by: 'mgr' });
  });

  it('leaves the status alone when the ticket moved meanwhile, and says so', async () => {
    const { bot, sam, report, asAdmin } = await askSetup();
    await report('Moved meanwhile');
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: '?' })).body.ask.id;
    expect((await bot('GET', '/issues/YT-1')).body.ask.prev_status).toBe('new');
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'acknowledged' });
    const res = await sam('POST', `/asks/${id}/answer`, { answer: 'done' });
    expect(res.body.restored).toBe(false);
    expect(res.body.issue.status).toBe('acknowledged');
    expect(res.body.warnings).toEqual([expect.objectContaining({ code: 'STATUS_NOT_RESTORED' })]);
  });

  it('a ticket already in feedback goes back to where it was before that', async () => {
    const { bot, sam, report, asAdmin } = await askSetup();
    await report('Already waiting');
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'acknowledged' });
    await asAdmin('POST', '/issues/YT-1/transition', { status: 'feedback' });
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: '?' })).body.ask.id;
    expect((await bot('GET', '/issues/YT-1')).body.ask.prev_status).toBe('acknowledged');
    expect((await sam('POST', `/asks/${id}/answer`, { answer: 'ok' })).body.issue.status).toBe('acknowledged');
  });

  it('withdraw: the asker or a project manager; the status comes back', async () => {
    const { bot, sam, report, member } = await askSetup();
    await report('Withdraw me');
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: '?' })).body.ask.id;
    const other = await member('other', 'developer');
    expect((await other('POST', `/asks/${id}/withdraw`, {})).status).toBe(403);
    expect((await sam('POST', `/asks/${id}/withdraw`, {})).body.error.hint).toContain('decline');
    const res = await bot('POST', `/asks/${id}/withdraw`, { reason: 'Found it in the docs' });
    expect(res.body).toMatchObject({ restored: true, issue: { status: 'new' }, ask: { state: 'withdrawn', withdrawn_by: 'bot', reason: 'Found it in the docs' } });
    expect((await sam('GET', '/waiting')).body.asks).toEqual([]);

    await report('Manager withdraws');
    const id2 = (await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: '?' })).body.ask.id;
    const mgr = await member('mgr', 'manager', 'human');
    expect((await mgr('POST', `/asks/${id2}/withdraw`, {})).body.ask.state).toBe('withdrawn');
  });

  it('not now: snoozed asks hide from Waiting on you until the time, and stay open', async () => {
    const { bot, sam, report, clock } = await askSetup();
    await report('Later');
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', kind: 'hands', question: 'Try it on the phone' })).body.ask.id;
    expect((await bot('POST', `/asks/${id}/snooze`, { until: '2026-12-16T00:00:00Z' })).status).toBe(403);
    expect((await sam('POST', `/asks/${id}/snooze`, { until: '2026-12-14T00:00:00Z' })).body.error.field).toBe('until');
    const res = await sam('POST', `/asks/${id}/snooze`, { until: '2026-12-16T09:00:00+11:00' });
    expect(res.body.ask).toMatchObject({ state: 'open', snoozed_until: '2026-12-15T22:00:00.000Z' });
    expect((await sam('GET', '/waiting')).body.asks).toEqual([]);
    expect((await sam('GET', '/asks')).body.asks).toHaveLength(1); // still open
    expect((await bot('GET', '/issues/YT-1')).body.status).toBe('feedback');
    clock.t = new Date('2026-12-15T22:00:00Z').getTime();
    expect((await sam('GET', '/waiting')).body.asks.map((a: any) => a.ask_id)).toEqual([id]);
    // Snoozed again, then shown again at once with null.
    await sam('POST', `/asks/${id}/snooze`, { until: '2026-12-20T00:00:00Z' });
    expect((await sam('GET', '/waiting')).body.asks).toEqual([]);
    await sam('POST', `/asks/${id}/snooze`, { until: null });
    expect((await sam('GET', '/waiting')).body.asks).toHaveLength(1);
  });

  it('not mine: the person asked sends it back with a reason; the ticket goes back and the asker is told', async () => {
    const { bot, sam, report } = await askSetup();
    await report('Not for sam');
    await bot('POST', '/issues/YT-1/claim', {});
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', kind: 'account', question: 'Buy the domain?' })).body.ask.id;
    expect((await bot('POST', `/asks/${id}/decline`, { reason: 'x' })).status).toBe(403);
    expect((await sam('POST', `/asks/${id}/decline`, {})).status).toBe(400);
    const res = await sam('POST', `/asks/${id}/decline`, { reason: 'Ask josh, he holds the card' });
    expect(res.body).toMatchObject({ restored: true, issue: { status: 'assigned' }, ask: { state: 'declined', answered_by: 'sam', reason: 'Ask josh, he holds the card' } });
    const t = (await bot('GET', '/issues/YT-1')).body;
    expect(t.notes.at(-1).body).toContain('Not mine');
    expect((await bot('GET', '/chat/inbox')).body.mentions[0].body).toContain("@bot sam says your question on YT-1 isn't theirs");
    expect((await bot('GET', '/asks?asked_by=me&state=closed')).body.asks[0].state).toBe('declined');
    // Now another ask can be made.
    expect((await bot('POST', '/issues/YT-1/asks', { to: 'josh', kind: 'account', question: 'Buy the domain?' })).status).toBe(201);
  });

  it('counts the open tickets each ask unblocks, and sorts the most unblocking first', async () => {
    const { bot, sam, report, asAdmin, clock } = await askSetup();
    await report('Small'); // YT-1
    await report('Blocker'); // YT-2
    await report('Waits A'); // YT-3
    await report('Waits B'); // YT-4
    await report('Done already'); // YT-5
    await asAdmin('POST', '/issues/YT-3/links', { type: 'blocked_by', target: 'YT-2' });
    await asAdmin('POST', '/issues/YT-4/links', { type: 'blocked_by', target: 'YT-2' });
    await asAdmin('POST', '/issues/YT-5/links', { type: 'blocked_by', target: 'YT-2' });
    await asAdmin('POST', '/issues/YT-5/transition', { status: 'closed', resolution: 'wont_fix' });
    await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'older' });
    clock.t += 60_000;
    await bot('POST', '/issues/YT-2/asks', { to: 'sam', question: 'newer but unblocks two' });
    const w = (await sam('GET', '/waiting')).body;
    expect(w.asks.map((a: any) => [a.key, a.unblocks])).toEqual([
      ['YT-2', { count: 2, keys: ['YT-3', 'YT-4'] }],
      ['YT-1', { count: 0, keys: [] }],
    ]);
  });

  it('lists a ticket\'s asks, and asks by state, asker and person', async () => {
    const { bot, sam, report } = await askSetup();
    await report('History');
    const a = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'one' })).body.ask.id;
    await bot('POST', `/asks/${a}/withdraw`, {});
    await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'two' });
    const list = (await sam('GET', '/issues/YT-1/asks')).body;
    expect(list.asks.map((x: any) => [x.question, x.state])).toEqual([['one', 'withdrawn'], ['two', 'open']]);
    expect((await sam('GET', '/asks')).body.asks.map((x: any) => x.question)).toEqual(['two']);
    expect((await sam('GET', '/asks?to=me&state=all')).body.asks).toHaveLength(2);
    expect((await bot('GET', '/asks?asked_by=bot&state=all')).body.asks).toHaveLength(2);
    expect((await sam('GET', '/asks/9999/answer')).status).toBe(404);
    expect((await sam('POST', '/asks/9999/answer', { answer: 'x' })).body.error.code).toBe('NOT_FOUND');
  });
});

describe('Waiting on you with asks', () => {
  it('shows a ticket once: asked tickets leave feedback, and tag rules apply only to tickets with no open ask', async () => {
    const { bot, sam, report, asAdmin } = await askSetup();
    // YT-1: tagged owner-sam, then an ask to sam: only in sam's asks.
    await report('Asked of sam');
    await asAdmin('PATCH', '/issues/YT-1', { tags: ['owner-sam'] });
    await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: 'q1' });
    // YT-2: tagged owner-sam and needs-hands, but asked of josh: not sam's, and josh sees it as an ask, not as hands.
    await report('Asked of josh', { tags: ['owner-sam', 'needs-hands'] });
    await bot('POST', '/issues/YT-2/asks', { to: 'josh', question: 'q2' });
    // YT-3: tagged owner-sam in feedback, no ask: the 0.16.2 rule still puts it in sam's feedback.
    await report('Old-style tag', { tags: ['owner-sam'] });
    await asAdmin('POST', '/issues/YT-3/transition', { status: 'feedback' });
    // YT-4: needs-hands in feedback, no ask: in josh's feedback (manager rule).
    await report('Old-style hands', { tags: ['needs-hands'] });
    await asAdmin('POST', '/issues/YT-4/transition', { status: 'feedback' });

    const s = (await sam('GET', '/waiting')).body;
    expect(s.asks.map((a: any) => a.key)).toEqual(['YT-1']);
    expect(s.asks[0].tags).toEqual(['owner-sam']);
    expect(s.feedback.map((f: any) => [f.key, f.as])).toEqual([['YT-3', 'owner']]);
    const j = (await asAdmin('GET', '/waiting')).body;
    expect(j.asks.map((a: any) => a.key)).toEqual(['YT-2']);
    // josh reported YT-1 (asked of sam): it still shows as his question as reporter; YT-2 is in asks only.
    expect(j.feedback.map((f: any) => [f.key, f.as])).toEqual([['YT-1', 'reporter'], ['YT-3', 'reporter'], ['YT-4', 'reporter']]);
    expect(j.counts).toMatchObject({ asks: 1, feedback: 3 });
  });

  it('next_issue still skips tickets waiting on a person', async () => {
    const { bot, report } = await askSetup();
    await report('Waiting', { priority: 'immediate' });
    await report('Workable');
    await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: '?' });
    expect((await bot('POST', '/issues/next', {})).body.issue.key).toBe('YT-2');
  });
});

describe('@mentions in ticket notes', () => {
  it('mentions people who can see the note, never inside code or the author, and shows them until read', async () => {
    const { bot, sam, report, member, asAdmin } = await askSetup();
    const rep = await member('rep', 'reporter', 'human');
    await asAdmin('POST', '/users', { username: 'outsider', kind: 'human' });
    await report('Notes');
    await bot('POST', '/issues/YT-1/notes', { body: 'Hey @sam and @rep, see `@bot` and @outsider and @bot.\n\n```\n@josh in code\n```' });
    // A private note reaches only those who can read private notes (developer or above).
    await bot('POST', '/issues/YT-1/notes', { body: 'Private for @sam and @rep', visibility: 'private' });

    const ws = (await sam('GET', '/waiting')).body;
    const noteMentions = ws.mentions.filter((m: any) => m.source === 'note');
    expect(noteMentions).toHaveLength(2);
    expect(noteMentions[0]).toMatchObject({ source: 'note', issue: 'YT-1', author: 'bot', channel: null, body: 'Private for @sam and @rep' });
    const wr = (await rep('GET', '/waiting')).body;
    expect(wr.mentions.map((m: any) => m.body)).toEqual([expect.stringContaining('Hey @sam')]);
    expect((await asAdmin('GET', '/waiting')).body.mentions.filter((m: any) => m.source === 'note')).toEqual([]); // only in code
    expect((await bot('GET', '/waiting')).body.mentions).toEqual([]); // the author
    expect(asAdmin).toBeTruthy();

    // chat_inbox carries them separately; marking read by ticket clears them.
    const inbox = (await sam('GET', '/chat/inbox')).body;
    expect(inbox.note_mentions).toHaveLength(2);
    expect(inbox.unread_note_mentions).toBe(2);
    expect(inbox.mentions.every((m: any) => m.source === 'chat')).toBe(true);
    expect((await sam('POST', '/mentions/read', { issue: 'YT-1' })).body).toEqual({ marked: 2, unread: 0 });
    expect((await sam('GET', '/waiting')).body.mentions).toEqual([]);
    const after = (await sam('GET', '/chat/inbox')).body;
    expect(after.note_mentions.map((m: any) => m.unread)).toEqual([false, false]);

    // By note id.
    const n = (await bot('POST', '/issues/YT-1/notes', { body: '@rep one more' })).body.note.id;
    expect((await rep('POST', '/mentions/read', { note_ids: [n] })).body.marked).toBe(1);
    expect((await rep('POST', '/mentions/read', {})).status).toBe(400);
  });

  it('an answer that mentions someone mentions them; a removed role hides the mention', async () => {
    const { bot, sam, report, member, asAdmin } = await askSetup();
    const dev = await member('dev', 'developer', 'human');
    await report('Answer mentions');
    const id = (await bot('POST', '/issues/YT-1/asks', { to: 'sam', question: '?' })).body.ask.id;
    await sam('POST', `/asks/${id}/answer`, { answer: '@dev knows the details' });
    expect((await dev('GET', '/waiting')).body.mentions).toEqual([expect.objectContaining({ source: 'note', issue: 'YT-1', author: 'sam' })]);
    await asAdmin('PUT', '/projects/YT/members', { username: 'dev', role: 'viewer' });
    await bot('POST', '/issues/YT-1/notes', { body: 'private @dev', visibility: 'private' });
    expect((await dev('GET', '/waiting')).body.mentions).toHaveLength(1); // the private one never reached a viewer
  });

  it('withoutCode blanks fenced blocks and inline code', () => {
    expect(withoutCode('a `@x` b\n```js\n@y\n```\nc @z')).not.toMatch(/@x|@y/);
    expect(withoutCode('c @z ~~~\n@q\n~~~')).toContain('@z');
    expect(withoutCode('unclosed ```\n@w')).not.toContain('@w');
  });
});

describe('migration 24', () => {
  it('turns tagged feedback tickets into asks, without touching the tickets', async () => {
    const { db, asAdmin, member, clock } = await setup();
    const bot = await member('bot', 'developer');
    await member('sam', 'developer', 'human');
    await member('helper', 'developer'); // an agent: owner-helper is not a person
    const report = async (summary: string, extra: Record<string, unknown> = {}) => (await bot('POST', '/issues', { project: 'YT', summary, ...extra })).body.issue.key;
    const feedback = async (key: string, from?: string) => {
      if (from) await asAdmin('POST', `/issues/${key}/transition`, { status: from });
      clock.t += 60_000;
      await asAdmin('POST', `/issues/${key}/transition`, { status: 'feedback' });
    };
    const owner = await report('Owner decision', { tags: ['owner-sam'], description: 'The description' }); // YT-1
    await feedback(owner, 'acknowledged');
    await bot('POST', `/issues/${owner}/notes`, { body: 'Older handoff', kind: 'handoff' });
    await bot('POST', `/issues/${owner}/notes`, { body: 'Latest handoff: pick a plan', kind: 'handoff' });
    await bot('POST', `/issues/${owner}/notes`, { body: 'Private handoff', kind: 'handoff', visibility: 'private' });
    const business = await report('Owner purchase', { tags: ['owner-SAM', 'business', 'needs-hands'] }); // YT-2
    await feedback(business);
    const hands = await report('Hands', { tags: ['needs-human'], description: 'x'.repeat(5000) }); // YT-3
    await feedback(hands, 'confirmed');
    const agentOwner = await report('Agent owner, no hands', { tags: ['owner-helper'] }); // YT-4: skipped
    await feedback(agentOwner);
    const notFeedback = await report('Not in feedback', { tags: ['owner-sam'] }); // YT-5: skipped
    const fromResolved = await report('Reopened into feedback', { tags: ['owner-sam'] }); // YT-6
    await asAdmin('POST', `/issues/${fromResolved}/transition`, { status: 'resolved', resolution: 'fixed' });
    await feedback(fromResolved);
    void notFeedback;

    const SEC = await asAdmin('POST', '/projects', { key: 'SEC', name: 'Two managers' });
    expect(SEC.status).toBe(201);
    await member('m1', 'manager', 'human', 'SEC');
    await member('m2', 'manager', 'human', 'SEC');
    await asAdmin('PUT', '/projects/SEC/members', { username: 'bot', role: 'developer' });
    const secHands = (await bot('POST', '/issues', { project: 'SEC', summary: 'Two candidates', tags: ['needs-hands'] })).body.issue.key; // skipped
    await feedback(secHands);

    const before = db.prepare('SELECT id, status, revision, updated_at FROM issues ORDER BY id').all();
    const tagsBefore = db.prepare('SELECT * FROM issue_tags ORDER BY issue_id, tag_id').all();
    const messages = (db.prepare('SELECT count(*) AS n FROM chat_messages').get() as any).n;
    const events = (db.prepare('SELECT count(*) AS n FROM events').get() as any).n;

    db.exec(UNDO_0170 + 'PRAGMA user_version = 23;');
    migrate(db);
    expect((db.prepare('PRAGMA user_version').get() as any).user_version).toBe(24);

    const asks = db
      .prepare(
        `SELECT p.key || '-' || i.number AS key, u.username AS "to", a.kind, a.question, b.username AS asked_by, a.asked_at, a.prev_status, a.state, a.migrated, i.status_changed_at
         FROM asks a JOIN issues i ON i.id = a.issue_id JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = a.to_id JOIN users b ON b.id = a.asked_by ORDER BY a.issue_id`,
      )
      .all() as any[];
    expect(asks.map((a) => [a.key, a.to, a.kind, a.prev_status])).toEqual([
      [owner, 'sam', 'decision', 'acknowledged'],
      [business, 'sam', 'account', 'new'],
      [hands, 'josh', 'hands', 'confirmed'],
      [fromResolved, 'sam', 'decision', 'confirmed'], // resolved isn't somewhere to go back to: confirmed
    ]);
    expect(asks[0]).toMatchObject({ question: 'Latest handoff: pick a plan', asked_by: 'bot', state: 'open', migrated: 1 });
    expect(asks[0].asked_at).toBe(asks[0].status_changed_at);
    expect(asks[1].question).toBe('Owner purchase'); // no handoff, no description: the summary
    expect(asks[2].question).toHaveLength(4000);
    expect(asks[2].question.endsWith('…')).toBe(true);

    // Tickets, tags, chat and events untouched.
    expect(db.prepare('SELECT id, status, revision, updated_at FROM issues ORDER BY id').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM issue_tags ORDER BY issue_id, tag_id').all()).toEqual(tagsBefore);
    expect((db.prepare('SELECT count(*) AS n FROM chat_messages').get() as any).n).toBe(messages);
    expect((db.prepare('SELECT count(*) AS n FROM events').get() as any).n).toBe(events);

    // And they behave like any ask: sam answers, the ticket goes back.
    const w = (await asAdmin('GET', '/waiting')).body;
    expect(w.asks.map((a: any) => a.key)).toEqual([hands]);
    const id = (await asAdmin('GET', `/issues/${owner}`)).body.ask.id;
    expect((await asAdmin('POST', `/asks/${id}/answer`, { answer: 'Plan B' })).body.issue.status).toBe('acknowledged');
  });
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('asks over MCP', () => {
  it('ask_person, list_asks, answer_ask (refused for agents), withdraw_ask and mark_mentions_read', async () => {
    const { app, asAdmin } = await setup();
    const tok = async (username: string, kind: string) => {
      await asAdmin('POST', '/users', { username, kind });
      await asAdmin('PUT', '/projects/YT/members', { username, role: 'developer' });
      return (await asAdmin('POST', '/tokens', { username, name: 't', scopes: ['read', 'write'] })).body.token as string;
    };
    const botToken = await tok('bot', 'agent');
    await tok('sam', 'human');
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${botToken}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, json: JSON.parse(r.content[0].text) };
    };
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    for (const n of ['ask_person', 'answer_ask', 'withdraw_ask', 'mark_mentions_read']) expect(tools[n]?.annotations?.readOnlyHint).toBe(false);
    expect(tools.list_asks?.annotations?.readOnlyHint).toBe(true);
    await asAdmin('POST', '/issues', { project: 'YT', summary: 'Over MCP' });
    const asked = await call('ask_person', { issue: 'YT-1', to: 'sam', kind: 'hands', question: 'Try it on an iPhone', options: ['Works', 'Broken'], recommended: 'Works' });
    expect(asked.error).toBe(false);
    expect(asked.json.ask).toMatchObject({ to: 'sam', kind: 'hands' });
    const again = await call('ask_person', { issue: 'YT-1', to: 'sam', question: 'again' });
    expect(again.json.error.code).toBe('ASK_OPEN');
    expect((await call('list_asks', { asked_by: 'me' })).json.asks).toHaveLength(1);
    const refused = await call('answer_ask', { ask_id: asked.json.ask.id, choice: 'Works' });
    expect(refused.error).toBe(true);
    expect(refused.json.error.message).toContain("Agents can't answer asks");
    expect((await call('withdraw_ask', { ask_id: asked.json.ask.id, reason: 'not needed' })).json.ask.state).toBe('withdrawn');
    await asAdmin('POST', '/issues/YT-1/notes', { body: '@bot have a look' });
    expect((await call('mark_mentions_read', { issue: 'YT-1' })).json).toEqual({ marked: 1, unread: 0 });
    await client.close();
  });
});
