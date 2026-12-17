// Types for GET /api/v1/factory (the Factory view) and small helpers the page shares with its table version.

export type PartStatus = 'live' | 'offline' | 'not_built';
export interface Part {
  status: PartStatus;
  reason?: string;
}
export type Phase = 'context' | 'act' | 'verify' | 'review';
export const PHASES: Phase[] = ['context', 'act', 'verify', 'review'];
export type ShipStage = 'ready_to_push' | 'in_pr' | 'merged' | 'shipped';
export type CheckState = 'success' | 'failure' | 'pending' | 'none';
export type ReviewState = 'approved' | 'changes_requested' | 'commented' | 'none';

export interface QueueItem {
  key: string;
  summary: string;
  severity: string;
  priority: string;
  status: string;
  ready: boolean;
  blocked: boolean;
  waiting: boolean;
  created_at: string;
}
export interface Loop {
  issue: { key: string; summary: string; severity: string; priority: string; status: string };
  holder: string;
  holder_kind: 'human' | 'agent';
  job: 'work' | 'review';
  claimed_at: string | null;
  expires_at: string;
  seconds_left: number;
  phase: Phase;
  progress: number;
  signals: { notes: number; code: boolean; test_runs: number };
  last_activity_at: string | null;
  stale: boolean;
}
/** An issue's Definition of Done check in brief (null when the project's Definition of Done is off). */
export interface DoneBrief {
  mode: 'warn' | 'enforce';
  ok: boolean;
  rules: number;
  failing: { rule: string; detail: string }[];
}

export type SignoffStateName = 'needed' | 'pending' | 'approved' | 'declined';

export interface SignoffPart extends Part {
  tags: string[];
  categories: string[];
  approvers: string[];
  can_decide: boolean;
  pending: { key: string; summary: string; status: string; action: string; note: string; requested_by: string; requested_by_kind: 'human' | 'agent'; requested_at: string; required_by: string | null }[];
  recent: { key: string; summary: string; outcome: 'approved' | 'declined'; decided_by: string | null; decided_at: string; decision_note: string; requested_by: string; implicit: boolean }[];
}

export interface ShipItem {
  key: string;
  summary: string;
  status: string;
  handler: string | null;
  resolved_at: string;
  commit_sha: string | null;
  branch: string | null;
  fixed_version: string | null;
  version_released: boolean;
  stage: ShipStage | 'unknown';
  detail: string;
  source: 'github' | 'version' | 'none';
  done?: DoneBrief | null;
  pr?: { number: number; title: string; url: string; draft: boolean; merged: boolean; checks: CheckState; review: ReviewState };
  tag?: string;
  stale?: boolean;
}
export interface FactoryState {
  project: { key: string; name: string };
  generated_at: string;
  days: number;
  people: Part & {
    managers: { username: string; kind: 'human' | 'agent' }[];
    admins: number;
    members: { humans: number; agents: number };
    working_agreement: { exists: boolean; has_definition_of_done: boolean; updated_at: string | null; updated_by: string | null };
  };
  context: Part & {
    total: number;
    ready: number;
    not_ready: number;
    waiting_on_people: number;
    blocked: number;
    by_severity: { severity: string; count: number }[];
    require_ready: boolean;
    items: QueueItem[];
    more: number;
  };
  act: Part & {
    loops: Loop[];
    lapsed: { issue: { key: string; summary: string }; holder: string; holder_kind: string; expired_at: string }[];
    wip: { status: string; count: number; limit: number; full: boolean; over: boolean }[];
    wip_mode: 'warn' | 'enforce';
    runner: Part;
  };
  review: Part & {
    items: {
      key: string; summary: string; handler: string | null; requested_by: string | null; requested_at: string | null; reviewer: string | null;
      done: DoneBrief | null; signoff: SignoffStateName | null;
    }[];
    signoff: SignoffPart;
    done_mode: 'off' | 'warn' | 'enforce';
    ready_to_push: number;
  };
  production: Part & {
    github: {
      repo: string | null;
      connected: boolean;
      authenticated: boolean;
      url?: string;
      private?: boolean;
      default_branch?: string;
      latest_release?: { tag: string; name: string; url: string; published_at: string | null } | null;
      rate_limit?: { limit: number; remaining: number; reset_at: string } | null;
      backed_off_until?: string | null;
      stale?: boolean;
      pending?: number;
    };
    groups: Record<ShipStage | 'untracked', ShipItem[]>;
    counts: Record<ShipStage | 'untracked', number>;
    examined: number;
    per_day: Part & { measure: 'resolved'; tz: string; days: { date: string; count: number }[]; total: number };
    deploys: Part;
  };
  learn: Part & {
    lessons: Part;
    notes: { analysis: number; fix: number; recent: number };
    skills: { count: number; last_updated_at: string | null };
    working_agreement_updated_at: string | null;
  };
  self_healing: Part & {
    regressions: { key: string; summary: string; status: string; at: string }[];
    regression_count: number;
    occurrences: number;
    fingerprinted_open: number;
    intake: Part;
  };
}

export const PHASE_TEXT: Record<Phase, string> = {
  context: 'context',
  act: 'act',
  verify: 'verify',
  review: 'review',
};
export const PHASE_HELP: Record<Phase, string> = {
  context: 'Claimed; reading the issue (no analysis, fix, commit or test yet)',
  act: 'Working: analysis or fix notes, or a commit or branch recorded',
  verify: 'Verifying: test runs recorded',
  review: 'Reviewing someone else’s work',
};
export const STAGE_TEXT: Record<ShipStage | 'untracked', string> = {
  ready_to_push: 'Ready to push',
  in_pr: 'In a pull request',
  merged: 'Merged, not released',
  shipped: 'Shipped',
  untracked: 'Not tracked',
};
export const DETAIL_TEXT: Record<string, string> = {
  local_only: 'not on GitHub yet',
  pushed: 'pushed, no pull request',
  open: 'open',
  draft: 'draft',
  on_default_branch: 'on the default branch',
  in_release: 'in a release',
  no_commit: 'no commit or branch recorded',
  not_a_sha: 'commit field is not a SHA',
  checking: 'checking GitHub…',
  github_offline: 'GitHub offline',
};
export const CHECK_TEXT: Record<CheckState, string> = { success: 'checks pass', failure: 'checks fail', pending: 'checks running', none: 'no checks' };
export const REVIEW_TEXT: Record<ReviewState, string> = { approved: 'approved', changes_requested: 'changes requested', commented: 'commented', none: 'no review yet' };
/** Definition of Done rule names, short. */
export const DONE_RULE_TEXT: Record<string, string> = {
  tests_verified: 'tests verified',
  commit_recorded: 'commit recorded',
  reviewed: 'reviewed',
  docs_linked: 'docs linked',
  change_merged: 'change merged',
  checks_passing: 'checks passing',
};

/** "DoD ok" or the failing rules, for a title or the table. */
export function doneText(d: DoneBrief): string {
  return d.ok ? `Definition of Done met (${d.rules} ${d.rules === 1 ? 'rule' : 'rules'})` : `Definition of Done: ${d.failing.map((f) => f.detail.toLowerCase()).join('; ')}`;
}

export const PART_LABEL: Record<PartStatus, string> = { live: 'Live', offline: 'Offline', not_built: 'Not built yet' };

/** Tailwind width class for a share (0..1) of a bar, in quarters (no inline styles under the CSP). */
export function widthClass(share: number): string {
  if (share >= 1) return 'w-full';
  if (share >= 0.75) return 'w-3/4';
  if (share >= 0.5) return 'w-1/2';
  if (share > 0) return 'w-1/4';
  return 'w-0';
}

/** "12 min left", "2 h left" from seconds. */
export function leaseLeft(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return 'under a minute left';
  if (m < 90) return `${m} min left`;
  return `${Math.round(m / 60)} h left`;
}
