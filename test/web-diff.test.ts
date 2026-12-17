// The change page's diff viewer: unified diff hunks parsed into rows with old and new line numbers (web/src/lib/diff.ts).
import { describe, expect, it } from 'vitest';
import { codeLines, parsePatch } from '../web/src/lib/diff';

describe('diff viewer: parsing a file patch', () => {
  it('numbers context, removed and added lines from each hunk header', () => {
    const rows = parsePatch(['@@ -3,3 +3,4 @@ function main() {', ' a', '-b', '+B', '+C', ' d', '@@ -40 +41 @@', '-x', '+y'].join('\n'));
    expect(rows.map((r) => [r.kind, r.old, r.new, r.text])).toEqual([
      ['hunk', null, null, '@@ -3,3 +3,4 @@ function main() {'],
      ['ctx', 3, 3, 'a'],
      ['del', 4, null, 'b'],
      ['add', null, 4, 'B'],
      ['add', null, 5, 'C'],
      ['ctx', 5, 6, 'd'],
      ['hunk', null, null, '@@ -40 +41 @@'],
      ['del', 40, null, 'x'],
      ['add', null, 41, 'y'],
    ]);
    expect(codeLines(rows)).toBe(7);
  });

  it('keeps "no newline at end of file" as a note and ignores the trailing newline', () => {
    const rows = parsePatch('@@ -0,0 +1 @@\n+only\n\\ No newline at end of file\n');
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'add', 'note']);
    expect(rows[2]!.text).toBe('No newline at end of file');
  });

  it('reads an empty context line as a blank line, not a missing one', () => {
    const rows = parsePatch('@@ -1,3 +1,3 @@\n a\n\n-c\n+C');
    expect(rows[2]).toMatchObject({ kind: 'ctx', old: 2, new: 2, text: '' });
  });
});
