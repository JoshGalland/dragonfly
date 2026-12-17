// Full-text search helpers (SQLite FTS5): turn what a person or agent typed into a safe MATCH expression, and turn
// FTS5 snippets into plain text plus highlight ranges, so no client ever has to render markup from the server.

/** Snippet markers: private-use characters that never reach a client (parseSnippet strips them). */
export const MARK_OPEN = '';
export const MARK_CLOSE = '';
const MAX_TERMS = 20;
const SEARCHABLE = /[\p{L}\p{N}]/u;

/**
 * Build an FTS5 MATCH expression from free text, or null when nothing in it is searchable.
 * - Words are matched as whole tokens, all of them required (AND), case- and accent-insensitive.
 * - "quoted phrases" match those words in order.
 * - A trailing * makes a word or phrase a prefix match (crash* finds crashes); the last bare word is always a prefix
 *   match, so results follow what is being typed.
 * Every term is passed as an FTS5 string, so operators (AND, OR, NOT, NEAR), column filters, parentheses and other
 * syntax in the input are ordinary text and can never cause a syntax error.
 */
export function ftsQuery(input: string): string | null {
  const terms: { text: string; prefix: boolean; quoted: boolean }[] = [];
  for (const m of input.matchAll(/"([^"]*)("?)(\*?)|(\S+)/g)) {
    if (m[4] !== undefined) {
      let word = m[4];
      const prefix = word.endsWith('*');
      word = word.replace(/\*+$/, '').replace(/^\*+/, '');
      if (SEARCHABLE.test(word)) terms.push({ text: word, prefix, quoted: false });
    } else {
      const phrase = m[1]!.trim();
      if (SEARCHABLE.test(phrase)) terms.push({ text: phrase, prefix: m[3] === '*', quoted: true });
    }
  }
  if (!terms.length) return null;
  const used = terms.slice(0, MAX_TERMS);
  const last = used[used.length - 1]!;
  if (!last.quoted) last.prefix = true;
  return used.map((t) => `"${t.text.replace(/"/g, '""')}"${t.prefix ? '*' : ''}`).join(' ');
}

export interface Snippet {
  /** Plain text around the match ("…" where it was cut). */
  snippet: string;
  /** [start, end) UTF-16 offsets into snippet of each matched term. */
  highlights: [number, number][];
}

/** Split an FTS5 snippet()/highlight() result made with MARK_OPEN/MARK_CLOSE into text and ranges. */
export function parseSnippet(marked: string): Snippet {
  let snippet = '';
  const highlights: [number, number][] = [];
  let start = -1;
  for (const ch of marked) {
    if (ch === MARK_OPEN) start = snippet.length;
    else if (ch === MARK_CLOSE) {
      if (start >= 0 && snippet.length > start) highlights.push([start, snippet.length]);
      start = -1;
    } else snippet += ch;
  }
  return { snippet, highlights };
}

/** True when an FTS5 snippet/highlight result contains a match. */
export const hasMark = (s: string | null | undefined) => !!s && s.includes(MARK_OPEN);
