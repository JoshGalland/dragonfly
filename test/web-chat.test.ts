// @vitest-environment jsdom
// Pure helpers behind the web Chat UI: the SSE parser, message grouping, mention parsing and issue-key links.
import { describe, expect, it } from 'vitest';
import { SseParser, type SseEvent } from '../web/src/lib/sse';
import { aroundMatch, decorateChatHtml, excerpt, insertionIndex, messageLink, issueQuery, mentionQuery, mentionsMe, sortChannels, startsGroup, type IssueRef } from '../web/src/lib/chat';
import { renderMarkdown } from '../web/src/lib/markdown';

const parse = (...chunks: string[]) => {
  const out: SseEvent[] = [];
  const p = new SseParser((e) => out.push(e));
  for (const c of chunks) p.push(c);
  return out;
};

describe('SseParser', () => {
  it('parses named events, comments and multi-line data', () => {
    const out = parse(': ping\n\nevent: ready\ndata: {"user":"a"}\n\nevent: message\ndata: line1\ndata: line2\n\n');
    expect(out).toEqual([
      { event: 'ready', data: '{"user":"a"}' },
      { event: 'message', data: 'line1\nline2' },
    ]);
  });

  it('handles any chunk boundary, including a CRLF split in two', () => {
    const src = 'event: read\r\ndata: {"channel":"general","last_read_id":7}\r\n\r\nevent: channel\rdata:x\r\r\n'; // a lone CR at the very end waits for the next byte
    const whole = parse(src);
    expect(whole).toHaveLength(2);
    for (let i = 1; i < src.length; i++) expect(parse(src.slice(0, i), src.slice(i))).toEqual(whole);
    expect(parse(...src.split(''))).toEqual(whole);
    expect(whole[1]).toEqual({ event: 'channel', data: 'x' });
  });

  it('defaults the event name, drops events without data, strips one leading space only', () => {
    expect(parse('event: x\n\ndata:  two spaces\n\n')).toEqual([{ event: 'message', data: ' two spaces' }]);
  });

  it('waits for the blank line before dispatching', () => {
    expect(parse('event: message\ndata: {}\n')).toEqual([]);
  });
});

const msg = (author: string, at: string) => ({ author: { username: author, display_name: author, kind: 'human' as const }, created_at: at });

describe('grouping', () => {
  it('groups one author within five minutes on the same day', () => {
    expect(startsGroup(undefined, msg('a', '2026-12-16T01:00:00Z'))).toBe(true);
    expect(startsGroup(msg('a', '2026-12-16T01:00:00Z'), msg('a', '2026-12-16T01:04:59Z'))).toBe(false);
    expect(startsGroup(msg('a', '2026-12-16T01:00:00Z'), msg('a', '2026-12-16T01:05:01Z'))).toBe(true);
    expect(startsGroup(msg('a', '2026-12-16T01:00:00Z'), msg('b', '2026-12-16T01:00:30Z'))).toBe(true);
  });

  it('keeps confirmed messages in id order ahead of unsent ones', () => {
    const list = [{ id: 1 }, { id: 3 }, { id: -5, pending: 'sending' }];
    expect(insertionIndex(list, 4)).toBe(2);
    expect(insertionIndex(list, 2)).toBe(1);
    expect(insertionIndex([], 9)).toBe(0);
  });

  it('sorts channels by latest activity', () => {
    const c = (slug: string, at: string | null) => ({ slug, name: slug, kind: 'channel' as const, last_message_at: at });
    expect(sortChannels([c('b', null), c('a', null), c('x', '2026-01-01T00:00:00Z'), c('y', '2026-02-01T00:00:00Z')]).map((x) => x.slug)).toEqual(['y', 'x', 'a', 'b']);
  });
});

describe('mentions', () => {
  it('finds the @word before the caret', () => {
    expect(mentionQuery('hi @jo')).toEqual({ query: 'jo', start: 3 });
    expect(mentionQuery('@')).toEqual({ query: '', start: 0 });
    expect(mentionQuery('mail a@b')).toBeNull();
    expect(mentionQuery('hi @jo ')).toBeNull();
  });

  it('knows when a message is addressed to me', () => {
    expect(mentionsMe({ mentions: ['Josh'], body: '' }, 'josh')).toBe(true);
    expect(mentionsMe({ mentions: [], body: 'hey @channel' }, 'josh')).toBe(true);
    expect(mentionsMe({ mentions: ['sam'], body: '' }, 'josh')).toBe(false);
  });
});

describe('issueQuery', () => {
  const keys = ['YT', 'DF'];
  it('opens on #text, on #KEY-, and on a known project key and dash', () => {
    expect(issueQuery('see #upl', keys)).toEqual({ kind: 'search', text: 'upl', start: 4 });
    expect(issueQuery('#', keys)).toEqual({ kind: 'search', text: '', start: 0 });
    expect(issueQuery('see #yt-1', keys)).toEqual({ kind: 'key', project: 'YT', number: '1', start: 4 });
    expect(issueQuery('see YT-', keys)).toEqual({ kind: 'key', project: 'YT', number: '', start: 4 });
    expect(issueQuery('(DF-12', keys)).toEqual({ kind: 'key', project: 'DF', number: '12', start: 1 });
  });
  it('stays closed for unknown keys, mid-word and after a space', () => {
    expect(issueQuery('COVID-', keys)).toBeNull();
    expect(issueQuery('aYT-1', keys)).toBeNull();
    expect(issueQuery('YT-1 ', keys)).toBeNull();
    expect(issueQuery('a#b', keys)).toBeNull();
  });
});

const issue = (key: string, status: IssueRef['status'] = 'new'): IssueRef => ({ key, summary: `Summary of ${key}`, status, resolution: 'open', severity: 'minor', priority: 'normal' });

describe('decorateChatHtml', () => {
  const dom = (body: string, o: Parameters<typeof decorateChatHtml>[1]) => {
    const d = document.createElement('div');
    d.innerHTML = decorateChatHtml(renderMarkdown(body), o);
    return d;
  };

  it('turns visible issue keys into chips with a status dot, leaving others and code alone', () => {
    const d = dom('See YT-12 and AB-3, not `YT-12`. Done: YT-9.', { issues: [issue('YT-12'), issue('YT-9', 'resolved')], mentions: [], dotClass: (s) => `dot-${s}` });
    const chips = [...d.querySelectorAll('a.issue-chip')];
    expect(chips.map((a) => [a.getAttribute('href'), a.textContent, a.classList.contains('issue-done')])).toEqual([
      ['/issues/YT-12', 'YT-12', false],
      ['/issues/YT-9', 'YT-9', true],
    ]);
    expect(chips[0]!.getAttribute('title')).toBe('YT-12: Summary of YT-12 (New)');
    expect(chips[0]!.querySelector('.issue-dot')?.classList.contains('dot-new')).toBe(true);
    expect(d.querySelector('code a')).toBeNull();
    expect(d.textContent).toContain('AB-3');
  });

  it('renders pasted issue links (full URL, autolinked, or a bare path) as chips; custom link text stays a link', () => {
    const d = dom('a https://dragonfly.example.com/issues/YT-12 b /issues/YT-12 c [the bug](/issues/YT-12)', { issues: [issue('YT-12')], mentions: [] });
    expect(d.querySelectorAll('a.issue-chip')).toHaveLength(2);
    expect([...d.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['YT-12', 'YT-12', 'the bug']);
    expect(d.textContent).not.toContain('example.com');
  });

  it('falls back to plain links from issue_refs when the server sends no issues', () => {
    const d = dom('See YT-12.', { issueRefs: ['YT-12'], mentions: [] });
    expect(d.querySelector('a.issue-ref')?.getAttribute('href')).toBe('/issues/YT-12');
  });

  it('marks mentions, and mine specially, without injecting markup', () => {
    const d = dom('@sam and @josh <b>x</b> @nobody', { mentions: ['sam', 'josh'], me: 'josh' });
    const spans = [...d.querySelectorAll('span.mention')].map((s) => [s.textContent, s.classList.contains('mention-me')]);
    expect(spans).toEqual([
      ['@sam', false],
      ['@josh', true],
    ]);
    expect(d.querySelector('b')).toBeNull();
  });
});

describe('search and mention results', () => {
  it('links to the message, through its thread for a reply', () => {
    expect(messageLink({ id: 9, channel: 'general', parent_id: null })).toBe('/chat/general?msg=9');
    expect(messageLink({ id: 12, channel: 'yt', parent_id: 4 })).toBe('/chat/yt?thread=4&msg=12');
  });
  it('makes a one-line excerpt from Markdown', () => {
    expect(excerpt('**Fix** in `a.ts`:\n\n```\ncode\n```\n[docs](https://x.y)')).toBe('Fix in a.ts: docs');
  });
  it('splits around the first match, case-insensitively, keeping it near the start', () => {
    expect(aroundMatch('Release train leaves Friday', 'TRAIN')).toEqual(['Release ', 'train', ' leaves Friday']);
    expect(aroundMatch('no hit here', 'zzz')).toEqual(['no hit here', '', '']);
    const long = 'word '.repeat(30) + 'needle after';
    const [before, hit, after] = aroundMatch(long, 'needle');
    expect(before.startsWith('…')).toBe(true);
    expect(before.length).toBeLessThanOrEqual(42);
    expect([hit, after]).toEqual(['needle', ' after']);
  });
});
