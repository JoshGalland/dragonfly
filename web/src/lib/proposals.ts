// Skill change proposals (DF-45): types and calls. Anyone who can read a scope proposes; a person who may write it
// approves (optionally with edits) or rejects with a reason. Paths follow the server's route table (src/http.ts).
import { api, type SkillFileInfo } from './api';

export type ProposalKind = 'create' | 'edit' | 'archive' | 'merge';
export type ProposalState = 'open' | 'approved' | 'rejected' | 'withdrawn' | 'superseded';

export interface TextDiff {
  /** Unified diff hunks, as web/src/lib/diff.ts parses them. */
  patch: string;
  additions: number;
  deletions: number;
}

export interface SkillProposal {
  id: number;
  kind: ProposalKind;
  scope: 'global' | 'project';
  project: string | null;
  name: string;
  skill: { id: number; name: string; revision: number; archived: boolean } | null;
  base_revision: number | null;
  changes: { description?: string; body?: string; audience?: string[]; always_load?: boolean; files?: { path: string; size: number | null }[] };
  merge_from: { id: number; name: string; revision: number; current_revision: number; archived: boolean; description: string; /** Its text now, when it changed since the proposal. */ body?: string }[];
  reason: string;
  evidence: string[];
  state: ProposalState;
  proposed_by: string;
  proposed_at: string;
  from_run: { id: number; schedule: { id: number; name: string } | null } | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string;
  superseded_by: number | null;
  applied: { skill_id: number; name: string; revision: number }[] | null;
  stale: boolean;
  can_decide: boolean;
  can_withdraw: boolean;
}

export interface SkillText {
  description: string;
  body: string;
  audience: string[];
  always_load: boolean;
}

export interface SkillProposalDetail extends SkillProposal {
  current: (SkillText & { revision: number; archived: boolean }) | null;
  proposed: SkillText;
  diff: {
    description: TextDiff | null;
    body: TextDiff | null;
    audience: { from: string[]; to: string[] } | null;
    always_load: { from: boolean; to: boolean } | null;
    files: { path: string; status: 'added' | 'removed' | 'modified'; additions: number; deletions: number; patch: string }[];
  };
  files_proposed: { path: string; content: string | null }[];
}

export interface ApproveInput {
  note?: string;
  current_revision?: number;
  /** merge: skills it archives that changed since, by id, at the revision read. */
  merge_revisions?: Record<string, number>;
  description?: string;
  body?: string;
  audience?: string[];
  always_load?: boolean;
  files?: { path: string; content: string | null }[];
}

export const KIND_TEXT: Record<ProposalKind, string> = { create: 'New skill', edit: 'Edit', archive: 'Archive', merge: 'Merge' };

export const proposals = {
  list: (q: { project?: string; state?: ProposalState | 'all'; skill?: number; scope?: 'global' | 'project' } = {}) =>
    api.get<{ proposals: SkillProposal[]; total: number }>('/skills/proposals', { ...q }),
  get: (id: number | string) => api.get<SkillProposalDetail>(`/skills/proposals/${id}`),
  approve: (id: number, body: ApproveInput) => api.post<SkillProposalDetail>(`/skills/proposals/${id}/approve`, body),
  reject: (id: number, reason: string) => api.post<SkillProposalDetail>(`/skills/proposals/${id}/reject`, { reason }),
  withdraw: (id: number) => api.post<SkillProposalDetail>(`/skills/proposals/${id}/withdraw`, {}),
};

export type { SkillFileInfo };
