// Self-maintained knowledge (DF-56): comparing and reverting revisions, the log of changes, and tags, shared by the
// Brain and Skills pages.
import { api, enc } from './api';

export type KnowledgeEdits = 'direct' | 'review';
export type ItemKind = 'entry' | 'skill';
export const CHANGE_TYPES = ['page', 'decision', 'lesson', 'finding', 'memory', 'skill', 'brief'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export interface TextDiff {
  patch: string;
  additions: number;
  deletions: number;
}
export interface RevisionDiff {
  changed: string[];
  fields: Record<string, { from: unknown; to: unknown }>;
  body: TextDiff | null;
  files: (TextDiff & { path: string; status: 'added' | 'removed' | 'modified' })[];
}
export interface Comparison extends RevisionDiff {
  current_revision: number;
  from: { revision: number; edited_by: string; edited_at: string; reason: string } | null;
  to: { revision: number; edited_by: string; edited_at: string; reason: string };
}
export interface KnowledgeChange {
  /** lesson: a lesson note on a ticket, replaced by another or brought back. */
  kind: ItemKind | 'lesson';
  type: ChangeType;
  id: number;
  title: string;
  space: string;
  url: string;
  revision: number;
  current: boolean;
  action: 'created' | 'edited' | 'archived' | 'restored' | 'reverted' | 'checked' | 'replaced';
  /** kind lesson: the note that replaced it, or that it was brought back in place of. */
  note?: { by: number };
  reverted_from: number | null;
  by: string;
  by_kind: 'human' | 'agent';
  at: string;
  reason: string;
  issue: string | null;
  proposal: { id: number; proposed_by: string | null } | null;
  reviewed: boolean | null;
  tags: string[];
  audience: string[];
  changed: string[];
}
export interface TagUse {
  tag: string;
  entries: number;
  skills: number;
  tickets: number;
}

const base = (kind: ItemKind, id: number) => (kind === 'entry' ? `/brain/entries/${id}` : `/skills/${id}`);

export const knowledge = {
  compare: (kind: ItemKind, id: number, from: number, to: number) => api.get<Comparison>(`${base(kind, id)}/compare`, { from, to }),
  revert: (kind: ItemKind, id: number, revision: number, reason: string, expected: number) =>
    api.post<{ revision: number; applied?: boolean }>(`${base(kind, id)}/revert`, { revision, reason: reason || undefined, expected_revision: expected }),
  restoreLesson: (id: number, reason: string) => api.post<{ note_id: number; issue: string }>(`/brain/lessons/${id}/restore`, { reason: reason || undefined }),
  /** A ticket's lesson notes, to show one beside the one that replaced it. */
  lessonsOn: async (issue: string) => (await api.get<{ notes: { id: number; author: string; body: string; read_when?: string }[] }>(`/issues/${enc(issue)}`)).notes,
  changes: (q: Record<string, string | number | undefined>) => api.get<{ changes: KnowledgeChange[]; next_cursor: string | null }>('/brain/changes', q),
  tags: (space?: string) => api.get<{ tags: TagUse[]; total: number }>('/brain/tags', { space }),
  setEdits: (space: string, value: KnowledgeEdits) =>
    space === 'company' ? api.patch<{ knowledge_edits: KnowledgeEdits }>('/brain/settings', { knowledge_edits: value }) : api.patch<{ knowledge_edits: KnowledgeEdits }>(`/projects/${enc(space)}`, { knowledge_edits: value }),
};

/** Field names of a comparison, in words. */
export const CHANGED_LABEL: Record<string, string> = {
  title: 'title', body: 'text', folder: 'folder', read_when: 'read when', source: 'source', tags: 'tags', audience: 'who it is for', issues: 'tickets', owner: 'owner', archived: 'archived',
  description: 'description', always_load: 'always load', files: 'files',
};
export const changedText = (names: string[]) => names.map((n) => CHANGED_LABEL[n] ?? n).join(', ');

/** The word being typed in a comma-separated tag field, and the field with it replaced by a chosen tag. */
export function tagSuggestions(text: string, all: readonly string[], max = 6): string[] {
  const parts = text.split(',');
  const typing = (parts.pop() ?? '').trim().toLowerCase();
  const have = new Set(parts.map((p) => p.trim().toLowerCase()).filter(Boolean));
  const free = all.filter((t) => !have.has(t) && t !== typing);
  if (!typing) return free.slice(0, max);
  return [...free.filter((t) => t.startsWith(typing)), ...free.filter((t) => !t.startsWith(typing) && t.includes(typing))].slice(0, max);
}
export function pickTag(text: string, tag: string): string {
  const parts = text.split(',').slice(0, -1).map((p) => p.trim()).filter(Boolean);
  return [...parts, tag].join(', ') + ', ';
}
