// @vitest-environment jsdom
// The web UI's Markdown renderer (notes and issue text): untrusted input must come out inert.
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../web/src/lib/markdown';

const dom = (src: string) => {
  const d = document.createElement('div');
  d.innerHTML = renderMarkdown(src);
  return d;
};

describe('renderMarkdown', () => {
  it('renders the common Markdown', () => {
    const d = dom('# Title\n\nSome *em* and **strong** and `code`.\n\n- one\n- two\n\n> quoted\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(d.querySelector('h4')?.textContent).toBe('Title');
    expect(d.querySelector('h1, h2, h3')).toBeNull();
    expect(d.querySelector('em')?.textContent).toBe('em');
    expect(d.querySelector('strong')?.textContent).toBe('strong');
    expect(d.querySelector('p code')?.textContent).toBe('code');
    expect(d.querySelectorAll('ul li')).toHaveLength(2);
    expect(d.querySelector('blockquote')?.textContent?.trim()).toBe('quoted');
    expect(d.querySelector('table td')?.textContent).toBe('1');
  });

  it('keeps fenced code blocks verbatim', () => {
    const stack = 'Error: boom\n    at f (a.ts:1:2)\n    at <anonymous>';
    const d = dom('Error: boom\n\n```\n' + stack + '\n```');
    const pre = d.querySelector('pre code');
    expect(pre?.textContent).toBe(stack + '\n');
    expect(d.querySelector('anonymous')).toBeNull();
  });

  it('escapes <script> and raw HTML instead of passing it through', () => {
    const html = renderMarkdown('hi <script>alert(1)</script>\n\n<div onclick="x()">block</div>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<div');
    expect(html).toContain('&lt;script&gt;');
    expect(dom('<script>alert(1)</script>').querySelector('script')).toBeNull();
  });

  it('strips event handlers such as onerror', () => {
    const d = dom('<img src=x onerror="alert(1)">\n\n<a href="https://x.test" onmouseover="alert(1)">x</a>');
    expect(d.querySelector('img')).toBeNull();
    expect(d.querySelector('[onerror], [onmouseover]')).toBeNull();
    expect(d.innerHTML).not.toMatch(/<[^>]+\son\w+=/i);
  });

  it('drops javascript:, data: and off-site relative links, keeps http(s), mailto and Dragonfly paths', () => {
    const d = dom('[a](javascript:alert(1)) [b](data:text/html,hi) [c](/issues/YT-1) [d](https://example.com/x) [e](mailto:a@b.test) <JAVASCRIPT:alert(1)> [f](//evil.test/x) [g](/\\\\evil.test) [h](../x) [i](/x:alert(1))');
    const hrefs = [...d.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'));
    // Marked percent-encodes the backslash, so /\\evil.test stays a path on this site, not another host.
    expect(hrefs).toEqual(['/issues/YT-1', 'https://example.com/x', 'mailto:a@b.test', '/%5Cevil.test']);
    for (const h of hrefs) expect(new URL(h!, 'https://dragonfly.example').origin).toMatch(/^(https:\/\/(dragonfly|example)\.(example|com)|null)$/);
    const local = d.querySelector('a[href="/issues/YT-1"]')!;
    expect(local.getAttribute('target')).toBeNull();
    expect(d.innerHTML.toLowerCase()).not.toContain('href="javascript');
    const a = d.querySelector('a[href^="https"]')!;
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
  });

  it('never loads images: they become links (or text if the URL is unsafe)', () => {
    const d = dom('![shot](https://example.com/a.png) ![bad](javascript:alert(1))');
    expect(d.querySelector('img')).toBeNull();
    expect(d.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a.png');
    expect(d.querySelector('a')?.textContent).toBe('shot');
    expect(d.textContent).toContain('bad');
  });

  it('allows no class, style or id attributes', () => {
    const d = dom('```js\nx\n```\n\n[a](https://x.test "t")');
    expect(d.querySelector('[class], [style], [id]')).toBeNull();
    expect(d.querySelector('a')?.getAttribute('title')).toBe('t');
  });
});
