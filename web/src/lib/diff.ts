// Unified diff hunks (a file's `patch` from the host) parsed into rows with old and new line numbers.

export type DiffRowKind = 'hunk' | 'add' | 'del' | 'ctx' | 'note';
export interface DiffRow {
  kind: DiffRowKind;
  /** Line number in the old file (context and removed lines). */
  old: number | null;
  /** Line number in the new file (context and added lines). */
  new: number | null;
  text: string;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let o = 0;
  let n = 0;
  const lines = patch.split('\n');
  // A trailing newline leaves an empty last element that is not a line of the diff.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    const h = HUNK.exec(line);
    if (h) {
      o = Number(h[1]);
      n = Number(h[3]);
      rows.push({ kind: 'hunk', old: null, new: null, text: line });
      continue;
    }
    const c = line[0];
    if (c === '+') rows.push({ kind: 'add', old: null, new: n++, text: line.slice(1) });
    else if (c === '-') rows.push({ kind: 'del', old: o++, new: null, text: line.slice(1) });
    else if (c === '\\') rows.push({ kind: 'note', old: null, new: null, text: line.slice(1).trim() });
    else rows.push({ kind: 'ctx', old: o++, new: n++, text: line.startsWith(' ') ? line.slice(1) : line });
  }
  return rows;
}

/** Rows that are code lines (not hunk headers or notes). */
export const codeLines = (rows: DiffRow[]) => rows.filter((r) => r.kind === 'add' || r.kind === 'del' || r.kind === 'ctx').length;
