// Markdown for notes and issue text. Input comes from agents and any project member, so it is untrusted:
// raw HTML is escaped (never passed through), the output is sanitised with an allowlist, links are limited to
// http(s), mailto and paths within Dragonfly (e.g. /issues/YT-12), and images are never loaded (they become links). Nothing here needs inline styles or scripts.
import { Marked } from 'marked';
import DOMPurify from 'dompurify';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const EXTERNAL_URL = /^(?:https?:|mailto:)/i;
/** A path on this site: one leading slash, then no slash or backslash (so not //host or /\\host), no scheme. */
const LOCAL_PATH = /^\/(?![/\\])[^\s:]*$/;
const SAFE_URL = /^(?:https?:|mailto:|\/(?![/\\]))/i;
const safeHref = (href: string) => EXTERNAL_URL.test(href) || LOCAL_PATH.test(href);

const md = new Marked({
  gfm: true,
  breaks: true, // a single newline is a line break, as people (and agents) expect in a comment box
  async: false,
  renderer: {
    // Raw HTML, block or inline, shows as text.
    html: ({ text }) => esc(text),
    // Headings sit under the page's h1 (title), h2 (Notes) and h3 (Description), so start at h4.
    heading({ tokens, depth }) {
      const level = Math.min(depth + 3, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>\n`;
    },
    // Never load images: a safe URL becomes a link to it, anything else is just the alt text.
    image: ({ href, text }) => (EXTERNAL_URL.test(href) ? `<a href="${esc(href)}">${esc(text || href)}</a>` : esc(text)),
    checkbox: ({ checked }) => (checked ? '☑ ' : '☐ '),
  },
});

const purify = DOMPurify;
const CONFIG = {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
  ALLOWED_ATTR: ['href', 'title', 'align', 'start'],
  ALLOWED_URI_REGEXP: SAFE_URL,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.hasAttribute('href')) {
    const href = node.getAttribute('href') ?? '';
    if (!safeHref(href)) node.removeAttribute('href');
    else if (EXTERNAL_URL.test(href)) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    } // links within Dragonfly open in the same tab
  }
});

/** Markdown source to sanitised HTML, safe to assign to innerHTML. */
export function renderMarkdown(src: string): string {
  const html = md.parse(src) as string;
  return purify.sanitize(html, CONFIG) as string;
}
