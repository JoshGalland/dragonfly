// Text one user wrote, put on a line or into a document of ours (a run brief, a decision entry, an index).

/** Everything that ends a line somewhere: JavaScript's \s leaves out U+0085, and Markdown readers differ on the rest. */
const BREAK = /\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/;
const SPACE = /[\s\u001c-\u001f\u0085]+/g;

/** Text as one line: breaks and runs of spaces become single spaces; at most max characters, an ellipsis included. */
export function oneLine(s: unknown, max = Infinity): string {
  const t = String(s ?? '').replace(SPACE, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

/** The lines of a text, whatever they end with. */
export const linesOf = (s: string): string[] => s.split(BREAK);

/** Every line quoted, so the text's headings and lists stay its own and can't open a section of the document it is in. */
export const quote = (s: string, indent = ''): string =>
  linesOf(s)
    .map((l) => `${indent}> ${l}`.trimEnd())
    .join('\n');

/** At most max bytes of UTF-8, cut at the end of a line where there is one and never inside a character. */
export function cutBytes(s: string, max: number, note = '…(cut)'): string {
  if (Buffer.byteLength(s) <= max) return s;
  const room = max - Buffer.byteLength(note) - 1;
  if (room <= 0) return '';
  const t = Buffer.from(s).subarray(0, room).toString('utf8').replace(/\ufffd+$/, '');
  const nl = t.lastIndexOf('\n');
  return `${nl > t.length / 2 ? t.slice(0, nl) : t}\n${note}`;
}
