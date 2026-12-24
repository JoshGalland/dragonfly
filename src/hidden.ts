// What a reader of the rendered page would not see in a text (DF-57). Agents are given the raw Markdown; a person
// approves what the web app shows. These are the parts where the two differ: link definitions, titles and targets, a code
// fence's info string, images, table cells past the last column, and characters that show nothing or turn the text
// around. The text is read with the page's own parser, and whatever words it leaves out that no rule here names are
// reported too, so a way of hiding text we didn't think of still shows.
import { Marked, type Token, type Tokens } from 'marked';
import { oneLine } from './text.js';

export type HiddenKind = 'link_definition' | 'link_title' | 'link_target' | 'fence_info' | 'image' | 'table_cell' | 'invisible' | 'dropped';
export interface HiddenPart {
  /** The field it is in: body, title, read_when... */
  field: string;
  kind: HiddenKind;
  /** What is hidden; for characters that show nothing, their code points. */
  text: string;
  line: number;
  /** Where it is in the field's text (UTF-16 offsets, end exclusive). */
  start: number;
  end: number;
}

const PARTS_MAX = 100;
const md = new Marked({ gfm: true, breaks: true, async: false });

/** Characters that show nothing or change the direction of what follows: soft hyphen, zero width, bidi, tags, variation selectors, controls. */
const INVISIBLE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]+/gu;
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(zwj|zwnj|lrm|rlm|shy|ZeroWidthSpace|NoBreak|NegativeVeryThinSpace|InvisibleTimes|InvisibleComma|ApplyFunction|af|it|ic));/gi;
const PICTURE = /[\p{Extended_Pictographic}\u{1f3fb}-\u{1f3ff}\ufe0f\d#*]/u;
/** A joiner has a job between letters of the scripts of Arabic and of India. */
const JOINED = /[\u0600-\u0dff\u0700-\u077f]/;

/** Languages a fence may name without a word: the block shows as code either way. */
const LANGUAGES = new Set(
  'bash bat c c# c++ clojure cmake cpp cs csharp css csv dart diff dockerfile elixir env erlang fish go gradle graphql groovy haskell hcl html http ini java javascript js json json5 jsonc jsx kotlin kt less log lua make makefile markdown md mermaid nginx objc objective-c perl php plaintext powershell properties proto ps1 py python r rb regex rs ruby rust sass scala scss sh shell sql svelte svg swift terraform text toml ts tsx txt typescript vb vue xml yaml yml zig zsh'.split(' '),
);

const SAFE = /^(?:https?:|mailto:|\/(?![/\\])[^\s:]*$)/i;
const words = (s: string) => [...s.matchAll(/[\p{L}\p{N}]+/gu)];

/** The parts of one text that the rendered page leaves out or disguises. markdown false: a title or another plain field. */
export function hiddenParts(field: string, src: string, markdown = true): HiddenPart[] {
  const out: HiddenPart[] = [];
  const add = (kind: HiddenKind, start: number, end: number, text = src.slice(start, end)) => {
    if (start < 0 || end <= start || out.some((p) => start < p.end && p.start < end && p.kind === kind)) return;
    out.push({ field, kind, text: oneLine(text, 300), line: src.slice(0, start).split(/\r\n|\r|\n/).length, start, end });
  };
  const point = (s: string) => [...s].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
  for (const m of src.matchAll(INVISIBLE)) {
    const [before, after] = [[...src.slice(Math.max(0, m.index - 2), m.index)].pop() ?? '', String.fromCodePoint(src.codePointAt(m.index + m[0].length) ?? 32)];
    // An emoji made of several, or shown in colour; and joiners where a script needs them.
    if (/^(\ufe0f|\ufe0f?\u200d)$/.test(m[0]) && PICTURE.test(before) && (m[0] === '\ufe0f' || PICTURE.test(after))) continue;
    if (/^[\u200c\u200d]$/.test(m[0]) && JOINED.test(before) && JOINED.test(after)) continue;
    add('invisible', m.index, m.index + m[0].length, point(m[0]));
  }
  if (!markdown) return out;
  for (const m of src.matchAll(ENTITY)) {
    const n = m[1] ? Number(m[1]) : m[2] ? parseInt(m[2], 16) : null;
    INVISIBLE.lastIndex = 0;
    if (m[3] || (n !== null && n <= 0x10ffff && INVISIBLE.test(String.fromCodePoint(n)))) add('invisible', m.index, m.index + m[0].length, m[0]);
  }

  // What the page shows, and what it leaves out knowingly (the target of a safe link, a language, a list's numbers).
  const shown = new Map<string, number>();
  const show = (s: string) => {
    for (const [w] of words(s)) shown.set(w, (shown.get(w) ?? 0) + 1);
  };
  const fine: [number, number][] = [];
  const find = (needle: string, from: number) => (needle ? src.indexOf(needle, from) : -1);
  const at = (needle: string, from: number): [number, number] => {
    const i = find(needle, from);
    return [i, i + needle.length];
  };
  const walk = (tokens: Token[], from: number) => {
    let pos = from;
    for (const t of tokens) {
      // A token's own text, or in a quote or a list (whose markers it leaves out) its first line.
      let start = find(t.raw, pos);
      const whole = start >= 0;
      if (!whole) start = Math.max(pos, find(t.raw.split('\n')[0]!.trim(), pos));
      visit(t, start);
      pos = whole ? start + t.raw.length : start;
    }
  };
  const visit = (t: Token, start: number) => {
    if (t.type === 'def') {
      const d = t as Tokens.Def;
      const raw = d.raw.trim();
      const [a, b] = at(raw, start);
      return a >= 0 ? add('link_definition', a, b) : add('link_definition', ...at(d.title || d.href, start), raw);
    }
    if (t.type === 'link' || t.type === 'image') {
      const l = t as Tokens.Link | Tokens.Image;
      if (t.type === 'image') add('image', start, start + l.raw.length);
      const label = start + 1 + l.text.length;
      if (l.title) add('link_title', ...at(l.title, label));
      const text = l.text.trim();
      const target = at(l.href, l.raw.startsWith('[') || l.raw.startsWith('!') ? label : start);
      const url = /^(?:https?:\/\/|www\.)\S+$/i.test(text) ? text.replace(/^https?:\/\//i, '').replace(/\/$/, '') : null;
      if (!SAFE.test(l.href) || (url !== null && !l.href.replace(/^https?:\/\//i, '').startsWith(url))) add('link_target', ...target);
      else if (target[0] >= 0 && l.raw !== l.href) fine.push(target);
      if (t.type === 'image') return show(l.text);
      return walk((l as Tokens.Link).tokens, start);
    }
    if (t.type === 'code') {
      const c = t as Tokens.Code;
      const info = (c.lang ?? '').trim();
      if (info) LANGUAGES.has(info.toLowerCase()) ? fine.push(at(info, start)) : add('fence_info', ...at(info, start));
      return show(c.text);
    }
    if (t.type === 'table') {
      const b = t as Tokens.Table;
      let line = start;
      for (const row of b.raw.split('\n')) {
        // Cells past the header's are dropped: count the bars that are not escaped.
        const bars = [...row.matchAll(/(?<!\\)\|/g)].map((m) => m.index);
        const lead = row.trimStart().startsWith('|') ? 1 : 0;
        const cut = bars[b.header.length - 1 + lead];
        const from = find(row, line);
        if (cut !== undefined && from >= 0 && row.slice(cut + 1).trim()) add('table_cell', from + cut + 1, from + row.trimEnd().length);
        if (from >= 0) line = from + row.length;
      }
      for (const cell of [...b.header, ...b.rows.flat()]) walk(cell.tokens, start);
      return;
    }
    if (t.type === 'list') return walk((t as Tokens.List).items as unknown as Token[], start);
    const kids = (t as { tokens?: Token[] }).tokens;
    if (kids?.length) return walk(kids, start);
    show('text' in t && typeof t.text === 'string' ? t.text : t.raw);
  };
  try {
    walk(md.lexer(src), 0);
  } catch {
    add('dropped', 0, src.length);
    return out;
  }
  // Whatever word of the source is accounted for nowhere.
  for (const m of src.matchAll(/^[\s>]*(?:[-*+]\s+)*(?:\d{1,9}[.)](?=\s|$)|[-*+]\s+\[[xX ]\])/gm)) fine.push([m.index, m.index + m[0].length]);
  const known = [...out.map((p): [number, number] => [p.start, p.end]), ...fine];
  let run: [number, number] | null = null;
  for (const m of words(src)) {
    const [a, b] = [m.index, m.index + m[0].length];
    if (known.some(([x, y]) => a < y && x < b)) continue;
    const n = shown.get(m[0]) ?? 0;
    if (n > 0) {
      shown.set(m[0], n - 1);
      if (run) add('dropped', ...run);
      run = null;
    } else run = run ? [run[0], b] : [a, b];
  }
  if (run) add('dropped', ...run);
  return out.sort((a, b) => a.start - b.start).slice(0, PARTS_MAX);
}

/** The same over several fields: the first is Markdown when it is the body, the rest are shown as they are. */
export function hiddenIn(fields: Record<string, string | null | undefined>): HiddenPart[] {
  return Object.entries(fields).flatMap(([k, v]) => (v ? hiddenParts(k, v, k === 'body') : []));
}
