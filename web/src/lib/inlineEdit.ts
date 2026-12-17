// Rules behind editing an issue's fields in place: each field saves on its own with expected_revision, and a revision
// conflict only stops the save when someone else changed that same field. No Solid here, so it is unit-tested.

/** A field's value as the page compares it: missing, null and '' are all "empty". */
export type FieldValue = string | null | undefined;
const norm = (v: FieldValue) => v ?? '';
export const same = (a: FieldValue, b: FieldValue) => norm(a) === norm(b);

/**
 * Before sending a draft. `base` is the value when editing started, `current` what the page holds now.
 * - unchanged: the field already holds the draft; nothing to send.
 * - conflict: the field moved under the editor (the page saw someone else's change); ask before overwriting it.
 * - save: send it.
 */
export function beforeSave(base: FieldValue, current: FieldValue, draft: FieldValue): 'unchanged' | 'conflict' | 'save' {
  if (same(current, draft)) return 'unchanged';
  if (!same(current, base)) return 'conflict';
  return 'save';
}

/**
 * After a 409 REVISION_CONFLICT, with the server's value of this field in hand.
 * - done: the server already holds the draft.
 * - retry: someone changed other fields, not this one; save again on the new revision.
 * - conflict: someone changed this field too; show theirs next to the draft.
 */
export function afterConflict(base: FieldValue, server: FieldValue, draft: FieldValue): 'done' | 'retry' | 'conflict' {
  if (same(server, draft)) return 'done';
  if (same(server, base)) return 'retry';
  return 'conflict';
}

/** A tag as the server stores it: trimmed, lower case, no leading #. */
export const normalizeTag = (t: string) => t.trim().replace(/^#+/, '').trim().toLowerCase();

/**
 * Tags change by adding or removing one, applied to whatever the server holds, so two people's tag edits merge
 * instead of conflicting. Returns null when the operation changes nothing.
 */
export function applyTagOp(tags: readonly string[], op: { add?: string; remove?: string }): string[] | null {
  if (op.add !== undefined) {
    const t = normalizeTag(op.add);
    if (!t || tags.includes(t)) return null;
    return [...tags, t];
  }
  if (op.remove !== undefined) {
    if (!tags.includes(op.remove)) return null;
    return tags.filter((t) => t !== op.remove);
  }
  return null;
}

/** Keyboard in a multi-line editor: Ctrl/Cmd+Enter saves, Escape cancels. */
export function editorKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; isComposing?: boolean }, multiline: boolean): 'save' | 'cancel' | null {
  if (e.isComposing) return null;
  if (e.key === 'Escape') return 'cancel';
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || !multiline)) return 'save';
  return null;
}
