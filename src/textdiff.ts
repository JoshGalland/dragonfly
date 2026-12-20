// A small line diff for skill proposals (DF-45): the hunks of a unified diff ("@@ -a,b +c,d @@" then " ", "-" and "+"
// lines), the format the web app's diff viewer already reads (web/src/lib/diff.ts). No file headers. The longest common
// subsequence is found by dynamic programming after trimming the shared head and tail; when what is left is too big for
// that, the middle is shown as all removed then all added, which is still a correct diff, only a coarse one.

/** Above this many cells (old lines × new lines, after trimming) the middle is not diffed line by line. */
const MAX_CELLS = 4_000_000;

type Op = { t: ' ' | '-' | '+'; s: string };

function lines(s: string): string[] {
  if (s === '') return [];
  const out = s.split('\n');
  if (out[out.length - 1] === '') out.pop();
  return out;
}

function ops(a: string[], b: string[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const A = a.slice(head, a.length - tail);
  const B = b.slice(head, b.length - tail);
  const mid: Op[] = [];
  if (A.length * B.length > MAX_CELLS) {
    for (const s of A) mid.push({ t: '-', s });
    for (const s of B) mid.push({ t: '+', s });
  } else {
    const n = A.length;
    const m = B.length;
    // lcs[i][j]: the LCS length of A[i..] and B[j..], in one flat array.
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = A[i] === B[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) mid.push({ t: ' ', s: A[i++]! }), j++;
      else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) mid.push({ t: '-', s: A[i++]! });
      else mid.push({ t: '+', s: B[j++]! });
    }
    while (i < n) mid.push({ t: '-', s: A[i++]! });
    while (j < m) mid.push({ t: '+', s: B[j++]! });
  }
  return [...a.slice(0, head).map((s) => ({ t: ' ' as const, s })), ...mid, ...a.slice(a.length - tail).map((s) => ({ t: ' ' as const, s }))];
}

export interface TextDiff {
  /** Unified diff hunks, '' when the texts are the same. */
  patch: string;
  additions: number;
  deletions: number;
}

/** The unified diff of two texts, by line, with `context` unchanged lines around each change. */
export function unifiedDiff(before: string, after: string, context = 3): TextDiff {
  if (before === after) return { patch: '', additions: 0, deletions: 0 };
  const all = ops(lines(before), lines(after));
  // Each op's line number in the old and new text (1-based, the next line for an op that has none on that side).
  const at: { o: number; n: number }[] = [];
  let o = 1;
  let n = 1;
  for (const op of all) {
    at.push({ o, n });
    if (op.t !== '+') o++;
    if (op.t !== '-') n++;
  }
  const changed = all.map((op, i) => (op.t === ' ' ? -1 : i)).filter((i) => i >= 0);
  const out: string[] = [];
  let additions = 0;
  let deletions = 0;
  let k = 0;
  while (k < changed.length) {
    const start = Math.max(0, changed[k]! - context);
    let end = Math.min(all.length - 1, changed[k]! + context);
    while (k + 1 < changed.length && changed[k + 1]! - context <= end + 1) end = Math.min(all.length - 1, changed[++k]! + context);
    k++;
    const slice = all.slice(start, end + 1);
    const oldLen = slice.filter((x) => x.t !== '+').length;
    const newLen = slice.filter((x) => x.t !== '-').length;
    // An empty side starts at the line before (as diff -u writes it: "-0,0" for an empty old text).
    const oStart = oldLen ? at[start]!.o : at[start]!.o - 1;
    const nStart = newLen ? at[start]!.n : at[start]!.n - 1;
    out.push(`@@ -${oStart}${oldLen === 1 ? '' : `,${oldLen}`} +${nStart}${newLen === 1 ? '' : `,${newLen}`} @@`);
    for (const x of slice) {
      out.push(x.t + x.s);
      if (x.t === '+') additions++;
      if (x.t === '-') deletions++;
    }
  }
  return { patch: out.join('\n') + '\n', additions, deletions };
}
