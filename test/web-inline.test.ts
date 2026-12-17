// Rules behind editing issue fields in place on the issue page (web/src/lib/inlineEdit.ts).
import { describe, expect, it } from 'vitest';
import { afterConflict, applyTagOp, beforeSave, editorKey, normalizeTag, same } from '../web/src/lib/inlineEdit';

describe('inline edit: saving one field', () => {
  it('treats null, undefined and empty text as the same empty value', () => {
    expect(same(null, '')).toBe(true);
    expect(same(undefined, null)).toBe(true);
    expect(same('a', 'a')).toBe(true);
    expect(same('a', 'b')).toBe(false);
  });

  it('sends a changed draft, skips an unchanged one, and stops when the page saw someone else change the field', () => {
    expect(beforeSave('old', 'old', 'new')).toBe('save');
    expect(beforeSave('old', 'old', 'old')).toBe('unchanged');
    expect(beforeSave(null, '', '')).toBe('unchanged');
    // Someone else made the same change already: nothing to do.
    expect(beforeSave('old', 'new', 'new')).toBe('unchanged');
    // The field moved under the editor: ask before overwriting.
    expect(beforeSave('old', 'theirs', 'mine')).toBe('conflict');
  });

  it('after a revision conflict, retries when only other fields changed and asks when this one did', () => {
    expect(afterConflict('old', 'old', 'mine')).toBe('retry');
    expect(afterConflict('old', 'mine', 'mine')).toBe('done');
    expect(afterConflict('old', 'theirs', 'mine')).toBe('conflict');
    expect(afterConflict(null, '', 'mine')).toBe('retry');
    // Clearing a field someone else filled in is still a conflict.
    expect(afterConflict(null, 'theirs', '')).toBe('conflict');
  });
});

describe('inline edit: tags', () => {
  it('normalises a typed tag', () => {
    expect(normalizeTag('  #Android ')).toBe('android');
    expect(normalizeTag('##')).toBe('');
  });

  it('adds or removes one tag from the current set, and reports no-ops', () => {
    expect(applyTagOp(['ios'], { add: '#BLE' })).toEqual(['ios', 'ble']);
    expect(applyTagOp(['ios'], { add: 'ios' })).toBeNull();
    expect(applyTagOp(['ios'], { add: '  ' })).toBeNull();
    expect(applyTagOp(['ios', 'ble'], { remove: 'ios' })).toEqual(['ble']);
    expect(applyTagOp(['ble'], { remove: 'ios' })).toBeNull();
    // Applied to the server's set after a conflict, someone else's new tag survives.
    expect(applyTagOp(['ios', 'theirs'], { add: 'mine' })).toEqual(['ios', 'theirs', 'mine']);
  });
});

describe('inline edit: keyboard', () => {
  const k = (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean } = {}) => ({ key, ctrlKey: false, metaKey: false, ...mods });
  it('Ctrl/Cmd+Enter saves a multi-line field, plain Enter is a new line, Escape cancels', () => {
    expect(editorKey(k('Enter', { ctrlKey: true }), true)).toBe('save');
    expect(editorKey(k('Enter', { metaKey: true }), true)).toBe('save');
    expect(editorKey(k('Enter'), true)).toBeNull();
    expect(editorKey(k('Escape'), true)).toBe('cancel');
    expect(editorKey(k('a'), true)).toBeNull();
  });
  it('Enter saves a one-line field; nothing fires while an IME is composing', () => {
    expect(editorKey(k('Enter'), false)).toBe('save');
    expect(editorKey(k('Enter', { ctrlKey: true, isComposing: true }), true)).toBeNull();
  });
});
