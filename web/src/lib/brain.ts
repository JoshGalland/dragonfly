// The Brain (DF-55): types for /api/v1/brain and small helpers shared by its pages.
import { api, enc } from './api';
import type { KnowledgeEdits } from './knowledge';

export const ENTRY_TYPES = ['page', 'decision', 'lesson', 'finding', 'memory'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];
export const COMPANY = 'company';

export const TYPE_LABEL: Record<EntryType, { one: string; many: string; hint: string }> = {
  page: { one: 'Page', many: 'Pages', hint: 'How something works, or how we do it' },
  decision: { one: 'Decision', many: 'Decisions', hint: 'What was decided, by whom, and why' },
  lesson: { one: 'Lesson', many: 'Lessons', hint: 'What went wrong, and what to do now' },
  finding: { one: 'Finding', many: 'Findings', hint: 'Something discovered, and where it came from' },
  memory: { one: 'Memory', many: 'Memories', hint: 'What one agent keeps for itself on this project' },
};

/** Types a person can write: a memory is an agent's own. */
export const WRITTEN_TYPES: readonly EntryType[] = ENTRY_TYPES.filter((t) => t !== 'memory');

/** A starting body for a new entry of each type: headings the type's shape calls for. */
export const TEMPLATES: Record<EntryType, string> = {
  page: '',
  decision: '## Context\n\n\n## Decision\n\n\n## Why\n\n',
  lesson: '## What happened\n\n\n## Why\n\n\n## Do this now\n\n',
  finding: '## Finding\n\n\n## How we know\n\n',
  memory: '',
};

export interface BrainEntry {
  id: number;
  space: string;
  space_name: string;
  type: EntryType;
  title: string;
  folder: string;
  read_when: string;
  source: string;
  tags: string[];
  /** Member functions it is for; empty means everyone. */
  audience: string[];
  owner: { user: string | null; function: string | null };
  issues: { key: string; summary: string; status: string }[];
  revision: number;
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_at: string | null;
  /** The last revision a reviewer approved, kept when a later edit makes the entry unreviewed. */
  last_reviewed: { revision: number; by: string | null; at: string | null } | null;
  checked_by: string;
  checked_at: string;
  archived: boolean;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  can_edit: boolean;
  can_write: boolean;
  can_review: boolean;
  /** What a person answered on a ticket: agents' wrong marks don't stop it. */
  from_ask: boolean;
  open_proposals: number;
  /** Times handed to agents, their marks, and whether two "wrong" marks stopped it being handed out. */
  use: { delivered: number; helped: number; wrong: number; stopped: boolean };
  body?: string;
}

/** Something agents are given that the rendered page leaves out or disguises (offsets into the field's text). */
export interface HiddenPart {
  field: string;
  kind: 'link_definition' | 'link_title' | 'link_target' | 'fence_info' | 'image' | 'table_cell' | 'invisible' | 'dropped';
  text: string;
  line: number;
  start: number;
  end: number;
}

export interface BrainProposal {
  id: number;
  entry: number;
  entry_title: string;
  space: string;
  state: string;
  base_revision: number;
  reverted_from: number | null;
  stale: boolean;
  note: string;
  proposed_by: string;
  proposed_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string;
  changes: Record<string, unknown>;
  body: { proposed: string; diff: { patch: string; additions: number; deletions: number } } | null;
  can_decide?: boolean;
  /** What the page would not show of the entry as approving would leave it. */
  hidden: HiddenPart[];
}

export interface BrainEntryDetail extends BrainEntry {
  body: string;
  proposals: BrainProposal[];
  hidden?: HiddenPart[];
  /** Open "wrong" marks, newest first; editing or checking the entry clears them. */
  wrong_marks: { by: string; at: string; reason: string; issue: string | null; revision: number; from_run: boolean; counts: boolean }[];
}

export interface TicketLesson {
  note_id: number;
  issue: string;
  issue_summary: string;
  space: string;
  author: string;
  created_at: string;
  private: boolean;
  read_when: string;
  body: string;
}

export interface EntryList {
  entries: BrainEntry[];
  total: number;
  next_offset: number | null;
  can_write?: boolean;
  can_review?: boolean;
  ticket_lessons?: TicketLesson[];
}

export interface BrainSpace {
  space: string;
  name: string;
  counts: Record<EntryType, number>;
  ticket_lessons: number;
  unreviewed: number;
  open_proposals: number;
  can_write: boolean;
  can_review: boolean;
  knowledge_edits: KnowledgeEdits;
}

export interface BrainRevision {
  revision: number;
  title: string;
  folder: string;
  body: string;
  read_when: string;
  source: string;
  tags: string[];
  issues: string[];
  owner: { user: string | null; function: string | null };
  archived: boolean;
  reviewed: boolean;
  reason: string;
  issue: string | null;
  reverted_from: number | null;
  edited_by: string;
  edited_at: string;
  proposal: { id: number; proposed_by: string | null } | null;
}

export type SearchKind = 'entry' | 'skill' | 'agreement' | 'ask' | 'ticket' | 'note' | 'chat';
export interface BrainHit {
  kind: SearchKind;
  subtype: string | null;
  title: string;
  space: string | null;
  trust: 'reviewed' | 'unreviewed' | 'curated' | 'record';
  source: { label: string; url: string };
  match: { snippet: string; highlights: [number, number][] };
  at: string | null;
  ref: Record<string, unknown>;
  /** An entry agents are no longer given on tickets: it was marked wrong. */
  stopped?: boolean;
}

export const KIND_LABEL: Record<SearchKind, string> = {
  entry: 'Brain',
  skill: 'Skill',
  agreement: 'Agreement',
  ask: 'Ask',
  ticket: 'Ticket',
  note: 'Note',
  chat: 'Chat',
};

export const spaceLabel = (space: string, name?: string) => (space === COMPANY ? 'Company' : name ? `${name} · ${space}` : space);

export const brain = {
  overview: () => api.get<{ spaces: BrainSpace[] }>('/brain'),
  list: (q: Record<string, string | number | boolean | undefined>) => api.get<EntryList>('/brain/entries', { ...q, full: true }),
  get: (id: number | string) => api.get<BrainEntryDetail>(`/brain/entries/${enc(String(id))}`, { track: false }),
  revisions: (id: number) => api.get<{ revisions: BrainRevision[] }>(`/brain/entries/${id}/revisions`),
  create: (body: Record<string, unknown>) => api.post<BrainEntry>('/brain/entries', body),
  update: (id: number, body: Record<string, unknown>) => api.patch<BrainEntry & { applied: boolean; proposal?: BrainProposal; hint?: string }>(`/brain/entries/${id}`, body),
  /** Approve the text at `revision` (the one shown), or a proposal; over: the entry changed since it was proposed, and the reviewer has seen that. */
  approve: (id: number, revision: number, proposal?: number, over = false) =>
    api.post<BrainEntry & { approved: boolean }>(`/brain/entries/${id}/approve`, { revision, ...(proposal ? { proposal } : {}), ...(over ? { current_revision: revision } : {}) }),
  reject: (proposal: number, reason: string) => api.post<BrainEntryDetail>(`/brain/proposals/${proposal}/reject`, { reason }),
  withdraw: (proposal: number) => api.post<BrainEntryDetail>(`/brain/proposals/${proposal}/withdraw`, {}),
  proposals: (space?: string) => api.get<{ proposals: BrainProposal[] }>('/brain/proposals', { space }),
  search: (q: string, space?: string, only: { tag?: string; function?: string } = {}) =>
    api.get<{ query: string; results: BrainHit[]; counts: Partial<Record<SearchKind, number>> }>('/brain/search', { q, space, ...only, limit: 40 }),
};
