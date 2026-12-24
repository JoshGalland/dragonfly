// Typed client for the Dragonfly REST API (/api/v1). Every call carries the current session's bearer token.
import { currentToken, handleUnauthorized } from './auth';
import type { Attachment } from './attachments';

export const STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review', 'resolved', 'closed'] as const;
export const OPEN_STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review'] as const;
export const BOARD_STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review', 'resolved', 'closed'] as const;
/** Before work starts: where an issue's readiness matters. */
export const PRE_WORK_STATUSES: readonly string[] = ['new', 'feedback', 'acknowledged', 'confirmed'];
/** What kind of ticket it is (the API's type field). */
export const TICKET_TYPES = ['bug', 'feature', 'suggestion', 'documentation', 'release'] as const;
export const SEVERITIES = ['feature', 'trivial', 'text', 'tweak', 'minor', 'major', 'crash', 'block'] as const;
export const PRIORITIES = ['none', 'low', 'normal', 'high', 'urgent', 'immediate'] as const;
export const REPRODUCIBILITY = ['always', 'sometimes', 'random', 'have_not_tried', 'unable_to_duplicate', 'not_applicable'] as const;
export const RESOLUTIONS = ['fixed', 'duplicate', 'not_a_bug', 'wont_fix', 'unable_to_duplicate', 'not_fixable', 'suspended'] as const;
export const NOTE_KINDS = ['comment', 'analysis', 'fix', 'handoff', 'lesson'] as const;
export const LINK_TYPES = ['related_to', 'duplicate_of', 'has_duplicate', 'parent_of', 'child_of', 'blocks', 'blocked_by'] as const;
export const ROLE_NAMES = ['viewer', 'reporter', 'updater', 'developer', 'manager'] as const;
export const SCOPES = ['read', 'write', 'admin'] as const;

export type Status = (typeof STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];
export type TicketType = (typeof TICKET_TYPES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type RoleName = (typeof ROLE_NAMES)[number] | 'admin';
export const ROLE_LEVEL: Record<RoleName, number> = { viewer: 10, reporter: 25, updater: 40, developer: 55, manager: 70, admin: 90 };

export interface Me {
  username: string;
  display_name: string;
  kind: 'human' | 'agent';
  is_admin: boolean;
  scopes: string[];
  projects: { key: string; role: RoleName }[];
}
export interface User {
  username: string;
  display_name: string;
  kind: 'human' | 'agent';
  is_admin: boolean;
}
export interface Issue {
  key: string;
  id: number;
  project: string;
  summary: string;
  description: string;
  steps: string;
  expected: string;
  actual: string;
  /** Markdown checklist of what must be true for the issue to be done. */
  acceptance_criteria: string;
  environment: Record<string, unknown> | null;
  status: Status;
  resolution: string;
  type: TicketType;
  severity: Severity;
  priority: Priority;
  reproducibility: string;
  reporter: string;
  handler: string | null;
  category: string | null;
  target_version: string | null;
  fixed_version: string | null;
  tags: string[];
  fingerprint: string | null;
  occurrences: number;
  /** Failure reports on it: reports that carried crash details. 0 for ordinary tickets. */
  failures?: number;
  last_seen_at: string;
  commit_sha: string | null;
  branch: string | null;
  claim: { holder: string; expires_at: string } | null;
  /** Whether the handler is a person or an agent (null when unassigned). */
  handler_kind?: 'human' | 'agent' | null;
  /** When the issue entered its current status. */
  status_changed_at?: string;
  revision: number;
  /** Ready = acceptance criteria present, no open blockers, not in feedback; required when the project gates next_issue on it. */
  ready: { ready: boolean; required: boolean; reasons: { code: string; message: string }[] };
  /** Set while the issue is in review. */
  review: { id: number; requested_by: string; requested_at: string; note: string } | null;
  verification: Verification;
  /** The project's Definition of Done checked against this issue; mode off has no rules. */
  done: DoneState;
  /** Whether a person must approve before an agent resolves or closes it, and where that stands. */
  signoff: SignoffState;
  /** The person an open ask on it waits on (0.18.0). */
  waiting_on?: string | null;
  allowed_transitions: Status[];
  created_at: string;
  updated_at: string;
}
export const DONE_RULES = ['tests_verified', 'commit_recorded', 'reviewed', 'docs_linked', 'change_merged', 'checks_passing', 'lesson_recorded'] as const;
export type DoneRule = (typeof DONE_RULES)[number];
export type DoneMode = 'off' | 'warn' | 'enforce';
export interface DoneState {
  mode: DoneMode;
  rules: { rule: DoneRule; ok: boolean; detail: string }[];
  ok: boolean;
}
export interface Signoff {
  id: number;
  action: 'resolve' | 'close' | string;
  requested_by: string;
  requested_at: string;
  note: string;
  outcome: 'approved' | 'declined' | null;
  decided_by: string | null;
  decision_note: string;
  decided_at: string | null;
  implicit: boolean;
}
export interface SignoffState {
  required: boolean;
  /** e.g. "tag security" or "category Migration". */
  reason: string | null;
  state: 'not_required' | 'needed' | 'pending' | 'approved' | 'declined';
  /** The latest sign-off since the issue was last reopened. */
  latest: Signoff | null;
}
export const ASK_KINDS = ['decision', 'account', 'hands', 'info'] as const;
export type AskKind = (typeof ASK_KINDS)[number];
/** One question from someone (usually an agent) to one person, on a ticket (0.18.0). */
export interface Ask {
  id: number;
  issue: string;
  project: string;
  summary: string;
  to: string;
  kind: AskKind;
  question: string;
  options: string[];
  recommended: string | null;
  asked_by: string;
  asked_at: string;
  state: 'open' | 'answered' | 'withdrawn' | 'declined';
  prev_status: Status;
  answer: string;
  choice: string | null;
  answered_by: string | null;
  /** The decision entry the answer was saved as in the Brain. */
  entry_id?: number | null;
  answered_at: string | null;
  note_id: number | null;
  withdrawn_by: string | null;
  withdrawn_at: string | null;
  reason: string;
  snoozed_until: string | null;
  migrated: boolean;
  can_answer: boolean;
  can_withdraw: boolean;
  can_snooze: boolean;
}
/** An open ask to me, as Waiting on you lists it. */
export interface WaitingAsk {
  ask_id: number;
  key: string;
  project: string;
  summary: string;
  status: Status;
  kind: AskKind;
  question: string;
  options: string[];
  recommended: string | null;
  asked_by: string;
  asked_at: string;
  unblocks: { count: number; keys: string[] };
  tags: string[];
}
/** An unread @mention: in chat (channel, parent_id) or in a ticket note (issue, note_id). */
export interface WaitingMention {
  source?: 'chat' | 'note';
  id: number;
  channel: string | null;
  parent_id: number | null;
  author: string;
  body: string;
  created_at: string;
  issue?: string;
  /** The ticket's project, for a note mention. */
  project?: string;
  note_id?: number;
  summary?: string;
}
/** What answering, withdrawing or declining an ask returns. */
export interface AskResult {
  ask: Ask;
  issue: { key: string; status: Status; revision: number };
  restored: boolean;
  warnings?: { code: string; message: string; hint: string }[];
}
export interface Waiting {
  /** Open asks to me, not snoozed: most unblocking first, then oldest. */
  asks?: WaitingAsk[];
  signoffs: { key: string; project: string; summary: string; status: Status; signoff_id: number; action: string; note: string; requested_by: string; requested_at: string }[];
  /** Tickets in feedback: as says why (reporter or handler; owner = tagged owner-<you>; hands = needs-hands or needs-human, for managers). */
  feedback: { key: string; project: string; summary: string; status: Status; as: 'reporter' | 'handler' | 'owner' | 'hands'; tags?: string[]; since: string }[];
  reviews: { key: string; project: string; summary: string; status: Status; note: string; requested_by: string; requested_at: string }[];
  mentions: WaitingMention[];
  /** Failed agent runs that need a person (0.15.0). */
  runs?: WaitingRun[];
  /** Skill change proposals you may decide (DF-45). */
  skill_proposals?: WaitingProposal[];
  /** What to do first, ranked across asks, sign-offs, feedback, reviews and runs; empty when little is waiting (DF-47). */
  top?: WaitingTop[];
  counts: { asks?: number; signoffs: number; feedback: number; reviews: number; mentions: number; runs?: number; skill_proposals?: number };
  total: number;
}
/** One entry of the "most important" list: which row it is (section, key, id) and why it ranks. */
export interface WaitingTop {
  section: 'asks' | 'signoffs' | 'feedback' | 'reviews' | 'runs';
  key: string;
  /** The ask, sign-off or run id; null for feedback and reviews. */
  id: number | null;
  priority: string;
  severity: string;
  score: number;
  reasons: string[];
}
export interface WaitingProposal {
  id: number;
  kind: 'create' | 'edit' | 'archive' | 'merge';
  name: string;
  scope: 'global' | 'project';
  project: string | null;
  proposed_by: string;
  proposed_at: string;
  /** Clamped to 280 characters. */
  reason: string;
  evidence: string[];
  stale: boolean;
  from_run: { id: number; schedule: { id: number; name: string } | null } | null;
}
export interface WaitingRun {
  key: string;
  project: string;
  summary: string;
  status: Status;
  run: number;
  state: RunState;
  reason: string | null;
  detail: string | null;
  finished_at: string;
}
export interface Note {
  id: number;
  author: string;
  author_kind: 'human' | 'agent';
  kind: string;
  visibility: 'public' | 'private';
  body: string;
  created_at: string;
  /** Lessons: the symptom it is about, and the later lesson that replaced it. */
  read_when?: string;
  superseded_by?: number | null;
  /** Files on this note (a private note's files are as private as the note). */
  attachments?: Attachment[];
}
export interface IssueLink {
  id: number;
  type: string;
  issue: string;
  summary: string;
  status: Status;
}
export interface DfEvent {
  id: number;
  type: string;
  issue?: string;
  project?: string;
  actor: string;
  field?: string;
  old?: string;
  new?: string;
  data?: Record<string, any>;
  at: string;
}
export type VerificationState = 'untested' | 'failing' | 'pending' | 'verified';
export interface Verification {
  state: VerificationState;
  detail: string;
  tests: number;
  passing: number;
  failing: number;
  last_run_at: string | null;
  reopened_at: string | null;
}
export type TestResult = 'pass' | 'fail' | 'skipped';
export interface IssueTest {
  name: string;
  kind: 'unit' | 'integration' | 'e2e' | 'manual';
  location: string | null;
  command: string | null;
  retired: { at: string; reason: string } | null;
  latest: { result: TestResult; commit_sha: string | null; run_by: string; run_at: string } | null;
  run_count: number;
  created_at: string;
}
export interface TestRun {
  id: number;
  result: TestResult;
  commit_sha: string | null;
  environment: string | Record<string, unknown> | null;
  output: string | null;
  run_by: string;
  run_at: string;
}
export interface TestHistory {
  issue: string;
  verification: Verification;
  tests: (IssueTest & { runs: TestRun[] })[];
}
export interface IssueDoc {
  id: number;
  title: string;
  url: string | null;
  path: string | null;
  kind: 'user' | 'api' | 'runbook' | 'changelog' | 'design' | 'other';
  note: string;
  added_by: string;
  added_at: string;
}
export interface IssueDetail extends Issue {
  /** Present on a transition response when the change went through but deserves attention, e.g. resolved without a passing test. */
  warnings?: { code: string; message: string; hint: string }[];
  /** Files attached to the issue itself (notes carry their own). */
  attachments?: Attachment[];
  notes: Note[];
  /** Its failure reports in brief, or null when it has none. */
  failure?: { reports: number; first_at: string; last_at: string; versions: { app_version: string | null; reports: number; last_at: string }[]; last_outcome: 'created' | 'repeat' | 'regression' | 'older_version' } | null;
  links: IssueLink[];
  watchers: string[];
  history: DfEvent[];
  tests: IssueTest[];
  docs: IssueDoc[];
  reviews: Review[];
  signoffs: Signoff[];
  /** Whether you can approve or decline its sign-off (and override its Definition of Done): a person who manages the project. */
  can_sign_off: boolean;
  /** The open question to a person, if any, and earlier ones with their answers. */
  ask?: Ask | null;
  asks?: Ask[];
  /** Branches, changes and commits for the issue; null when its project has no repo and nothing was recorded. */
  code?: IssueCode | null;
}
export interface Review {
  id: number;
  requested_by: string;
  requested_at: string;
  request_note: string;
  outcome: 'approved' | 'changes_requested' | 'withdrawn' | null;
  reviewer: string | null;
  note: string;
  decided_at: string | null;
}
/** Where a full-text search matched: plain text with [start, end) highlight ranges. */
export interface SearchMatch {
  field: 'summary' | 'description' | 'steps' | 'expected' | 'actual' | 'acceptance_criteria' | 'note';
  snippet: string;
  highlights: [number, number][];
  /** Highlight ranges in the summary. */
  summary: [number, number][];
  note_id?: number;
}
export interface TimelineItem {
  type: 'note' | 'event' | 'test_run' | 'doc' | 'message';
  at: string;
  note?: Note;
  event?: DfEvent;
  test_run?: { id: number; test: string; kind: string; result: TestResult; commit_sha: string | null; run_by: string; run_at: string };
  doc?: IssueDoc;
  message?: import('./chat').Message;
}
export interface Timeline {
  issue: string;
  items: TimelineItem[];
  total: number;
  next_cursor: string | null;
}
export interface SearchResult {
  issues: (Issue & { match?: SearchMatch })[];
  total: number;
  next_offset: number | null;
}
export interface ProjectSummary {
  key: string;
  name: string;
  description: string;
  parent: string | null;
  archived: boolean;
  open_issues: number;
  your_role: RoleName;
}
export interface Version {
  name: string;
  description: string;
  released: boolean;
  released_at: string | null;
}
export interface Project {
  key: string;
  name: string;
  description: string;
  archived: boolean;
  parent: string | null;
  subprojects: string[];
  your_role: RoleName;
  /** Your functions here (lead, web...): skills for those functions apply to you. */
  your_functions?: string[];
  categories: string[];
  versions: Version[];
  members: { username: string; kind: 'human' | 'agent'; role: RoleName; functions?: string[] }[];
  flow: Flow;
  working_agreement: WorkingAgreement;
  /** Skills that apply to you in the project: its own, and global ones it doesn't override, for everyone or your functions. */
  skills: { id: number; name: string; description: string; scope: 'global' | 'project'; audience?: string[]; always_load?: boolean }[];
  /** The Definition of Done the server checks. */
  done: { mode: DoneMode; rules: Record<DoneRule, { enabled: boolean; tags: string[]; categories: string[] }> };
  /** Issues with these tags or categories need a person's sign-off; approvers are the people who can give it. */
  signoff: { tags: string[]; categories: string[]; approvers: string[] };
  /** direct: developers, agents included, change skills and Brain entries at once; review: managers do, and edits to reviewed entries wait. */
  knowledge_edits: 'direct' | 'review';
  /** The GitHub repository the Factory view reads (read-only). */
  github?: { repo: string | null; default_branch: string | null };
}
export type WipMode = 'warn' | 'enforce';
export interface Flow {
  wip_limits: Partial<Record<Status, number>>;
  wip_mode: WipMode;
  require_ready: boolean;
  /** Each open column's count against its limit. */
  columns: { status: Status; count: number; limit: number | null; full: boolean; over: boolean }[];
}
export interface WorkingAgreement {
  instructions: string;
  definition_of_done: string;
  no_go_areas: string;
  updated_at: string | null;
  updated_by: string | null;
}
export interface Skill {
  id: number;
  name: string;
  description: string;
  scope: 'global' | 'project';
  project: string | null;
  revision: number;
  archived: boolean;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  can_edit: boolean;
  can_archive: boolean;
  /** Functions it is for; empty means everyone. */
  audience: string[];
  /** A brief: agents read it in full at session start. */
  always_load: boolean;
  tags: string[];
  files: SkillFileInfo[];
  usage?: SkillUsage;
  body?: string;
}
export interface SkillFileInfo {
  path: string;
  size: number;
}
export interface SkillUsage {
  loads_7d: number;
  loads_30d: number;
  syncs_7d: number;
  syncs_30d: number;
  last_loaded_at: string | null;
  last_loaded_by: string | null;
  last_synced_at: string | null;
}
export interface SkillRevision {
  revision: number;
  description: string;
  body: string;
  archived: boolean;
  audience: string[];
  always_load: boolean;
  tags: string[];
  reason: string;
  issue: string | null;
  reverted_from: number | null;
  files: SkillFileInfo[];
  edited_by: string;
  edited_at: string;
  /** Made by approving a skill change proposal. */
  proposal?: { id: number; proposed_by: string | null } | null;
}
/** Member function names: lowercase letters, digits and hyphens, at most 32. */
export const FUNCTION_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** Skill names as agent tools expect them. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export interface VersionReport {
  project: string;
  versions: {
    name: string;
    description: string;
    released_at: string | null;
    total: number;
    done: number;
    issues: { key: string; summary: string; status: Status; resolution: string; type: TicketType; severity: Severity }[];
  }[];
}
export interface Summary {
  by_status: Record<string, number>;
  open_by_type: Record<string, number>;
  open_by_severity: Record<string, number>;
  open_by_handler: Record<string, number>;
  open_by_project: Record<string, number>;
  unclaimed_open: number;
}
export interface Token {
  id: number;
  name: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}
export interface ReportResult {
  issue: Issue;
  created: boolean;
  deduplicated: boolean;
  regression: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint?: string,
    public field?: string,
    public details?: any,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | undefined | null | string[]>;

export function qs(q: Query): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, retried = false): Promise<T> {
  const token = await currentToken();
  let res: Response;
  try {
    res = await fetch('/api/v1' + path, {
      method,
      headers: {
        Accept: 'application/json',
        // The web app shows unread itself: the server skips the inbox notice for it (DF-41).
        'X-Dragonfly-Client': 'web',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'NETWORK', "Couldn't reach Dragonfly", 'Check your connection and try again.');
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON error page
  }
  if (res.status === 401 && token && !retried) {
    if (await handleUnauthorized()) return request<T>(method, path, body, headers, true);
  }
  if (!res.ok) {
    const e = json?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'HTTP_' + res.status, e.message ?? `Request failed (${res.status})`, e.hint, e.field, e.details);
  }
  return json as T;
}

export const api = {
  get: <T>(path: string, q: Query = {}) => request<T>('GET', path + qs(q)),
  post: <T>(path: string, body: unknown = {}, headers?: Record<string, string>) => request<T>('POST', path, body, headers),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
};

export const enc = encodeURIComponent;

export const asks = {
  answer: (id: number, body: { answer?: string; choice?: string }) => api.post<AskResult>(`/asks/${id}/answer`, body),
  snooze: (id: number, until: string | null) => api.post<{ ask: Ask }>(`/asks/${id}/snooze`, { until }),
  decline: (id: number, reason: string) => api.post<AskResult>(`/asks/${id}/decline`, { reason }),
  withdraw: (id: number, reason = '') => api.post<AskResult>(`/asks/${id}/withdraw`, { reason }),
  readMentions: (issue: string) => api.post<{ marked: number; unread: number }>('/mentions/read', { issue }),
};

// ------------------------------------------------------------------ version control (/git)

export type MergeMethod = 'squash' | 'merge' | 'rebase';
export type ChangeState = 'draft' | 'open' | 'queued' | 'merged' | 'closed';
export type Mergeable = 'unknown' | 'clean' | 'conflict' | 'behind' | 'blocked';
export interface RepoSettings {
  branch_pattern: string;
  branch_on_claim: boolean;
  merge_method: MergeMethod;
  require_up_to_date: boolean;
  require_review: boolean;
  resolve_on_merge: boolean;
  ci_checks_as_tests: boolean;
  required_checks: string[];
  manage_branch_rules: boolean;
  agent_workflows: boolean;
  archive_on_close: boolean;
  merge_check_timeout_minutes: number;
}
/** What the host can do for a repo (GitHub's rules depend on the plan and the repo's visibility). */
export interface RepoCapabilities {
  hosts_git?: boolean;
  branch_rules?: 'none' | 'protect_default' | 'per_actor';
  required_checks?: boolean;
  merge_queue?: 'none' | 'host' | 'dragonfly';
  merge_methods?: MergeMethod[];
  credentials?: string;
  ci?: 'host' | 'none';
  events?: string;
  review?: string;
  sha_formats?: string[];
}
export interface Repo {
  id: number;
  project: string;
  name: string;
  full_name: string;
  provider: string;
  connection: string | null;
  default_branch: string;
  visibility: 'public' | 'private' | 'internal';
  sha_format: 'sha1' | 'sha256';
  clone_url: string;
  html_url: string | null;
  settings: RepoSettings;
  capabilities: RepoCapabilities;
  health: { ok?: boolean; error?: string | null; checked_at?: string };
  archived: boolean;
  created_at: string;
  last_synced_at: string | null;
}
export interface ReposList {
  project: string;
  /** Whether any git host is connected (an administrator connects one under /git/admin). */
  connected: boolean;
  repos: Repo[];
}
export interface AvailableRepo {
  external_id: string;
  full_name: string;
  default_branch: string;
  visibility: string;
  html_url: string;
  archived: boolean;
  empty: boolean;
  linked_to: string | null;
}
export interface BranchRules {
  branch: string;
  block_deletion: boolean;
  block_force_push: boolean;
  require_change: boolean;
  required_checks: string[];
}
export interface BranchRulesResult {
  repo: number;
  supported: boolean;
  current: BranchRules | null;
  proposed: BranchRules;
}
export interface GateItem {
  rule: string;
  /** true passes, false fails, null is waiting. */
  ok: boolean | null;
  detail: string;
}
export interface Gate {
  conclusion: 'success' | 'failure' | 'action_required' | 'pending';
  title: string;
  items: GateItem[];
}
export interface MergeJobBrief {
  id: number;
  state: string;
  detail: string | null;
  method: MergeMethod;
  queued_at: string;
  finished_at: string | null;
  position: number | null;
}
export interface Change {
  id: number;
  repo: { id: number; name: string; full_name: string; project: string };
  issue: { key: string; status: Status; summary: string } | null;
  number: string;
  url: string;
  branch: string;
  target: string;
  title: string;
  body?: string;
  author: { username: string; kind: 'human' | 'agent' } | null;
  author_external: string | null;
  state: ChangeState;
  head_sha: string;
  base_sha: string;
  mergeable: Mergeable;
  additions: number;
  deletions: number;
  files_changed: number;
  merged_sha: string | null;
  merged_at: string | null;
  merged_by: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  merge_job: MergeJobBrief | null;
  /** One line on what the change waits for. */
  status_line: string;
  gate?: Gate;
  /** In lists: why it waits on you. */
  needs_you?: string | null;
}
export interface ChangeCheck {
  name: string;
  source: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: string | null;
  url: string | null;
  started_at: string | null;
  completed_at: string | null;
}
export interface ChangeReview {
  id: number;
  outcome: 'approved' | 'changes_requested' | 'withdrawn' | null;
  note: string;
  request_note: string;
  requested_at: string;
  decided_at: string | null;
  head_sha: string | null;
  requested_by: string | null;
  reviewer: string | null;
  /** Given on an earlier head. */
  outdated: boolean;
}
export interface MergeJob {
  id: number;
  state: string;
  detail: string | null;
  method: MergeMethod;
  head_sha: string;
  queued_by: string;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
}
export interface ChangeDetail {
  change: Change;
  heads: { number: number; head_sha: string; base_sha: string; seen_at: string }[];
  reviews: ChangeReview[];
  checks: ChangeCheck[];
  merge_jobs: MergeJob[];
  /** Number of comments. */
  comments: number;
  can: { merge: boolean; close: boolean; comment: boolean; edit: boolean };
}
export interface ChangedFile {
  path: string;
  previous_path: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  /** Unified diff hunks; null when the host left it out (binary or too large). */
  patch: string | null;
  sha: string | null;
}
export interface GitPerson {
  name: string;
  email: string;
  login: string | null;
  date: string;
}
export interface GitCommit {
  sha: string;
  message: string;
  author: GitPerson;
  committer: GitPerson;
  parents: string[];
  url: string;
  issues?: { key: string; status: Status; summary: string }[];
  trailers?: Record<string, string>;
}
export interface ChangeComment {
  id: number;
  parent_id: number | null;
  path: string | null;
  line: number | null;
  start_line: number | null;
  side: 'old' | 'new' | null;
  body: string;
  head_sha: string;
  outdated: boolean;
  author: string | null;
  resolved: boolean;
  resolved_by: string | null;
  created_at: string;
  edited_at: string | null;
}
export interface GitBranch {
  name: string;
  sha: string;
  protected: boolean;
  default: boolean;
  issue: { key: string; status: Status; summary: string; claim_holder: string | null } | null;
  change: { id: number; number: string; state: ChangeState } | null;
  /** issue_done: the issue is resolved or closed and the branch has no open change; unclaimed: nobody holds the issue. */
  flags: string[];
}
export interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  size: number | null;
  sha: string;
}
export interface GitBlob {
  path: string;
  sha: string;
  size: number;
  text: string | null;
  binary: boolean;
  truncated: boolean;
}
export interface ConnectionHealth {
  ok?: boolean;
  checked_at?: string;
  error?: string | null;
  account?: string | null;
  permissions?: Record<string, string>;
  missing?: string[];
}
export interface GitConnection {
  id: number;
  name: string;
  provider: string;
  app_id: string | null;
  slug: string | null;
  account: string | null;
  configured_by: 'environment' | 'setup' | 'none';
  health: ConnectionHealth;
  repos: number;
  created_at: string;
  archived: boolean;
  deliveries_24h?: Record<string, number>;
}
export interface GitDelivery {
  id: number;
  delivery_id: string;
  event: string;
  action: string | null;
  repo_external_id: string | null;
  state: string;
  error: string | null;
  received_at: string;
  processed_at: string | null;
}
export interface GitIdentity {
  username: string;
  connection: string;
  login: string;
}
export interface IssueCode {
  branches: { name: string; base_sha: string; head_sha: string; created_at: string; archived_at: string | null; repo_id: number; repo: string; full_name: string }[];
  changes: Change[];
  commits: { sha: string; branch: string | null; author_name: string | null; message_head: string; url: string | null; committed_at: string; repo: string }[];
}

/** Version-control calls. Paths follow the server's route table (src/http.ts, tag git). */
export const git = {
  repos: (project: string) => api.get<ReposList>(`/projects/${enc(project)}/repos`),
  linkRepo: (project: string, body: { repo: string; name?: string; settings?: Partial<RepoSettings> }) =>
    api.post<{ repo: Repo; warnings?: { code: string; message: string; hint: string }[] }>(`/projects/${enc(project)}/repos`, body),
  updateRepo: (id: number, body: { settings?: Partial<RepoSettings>; archived?: boolean }) => api.patch<{ repo: Repo }>(`/repos/${id}`, body),
  branchRules: (id: number, preview: boolean) => api.post<BranchRulesResult>(`/repos/${id}/branch-rules`, { preview }),
  available: (cursor?: string) => api.get<{ connection: string; install_url: string | null; repos: AvailableRepo[]; next_cursor: string | null }>('/git/repos-available', { cursor }),
  branches: (id: number) => api.get<{ repo: number; branches: GitBranch[]; next_cursor: string | null }>(`/repos/${id}/branches`),
  commits: (id: number, q: { ref?: string; path?: string; cursor?: string }) =>
    api.get<{ repo: number; ref: string; commits: GitCommit[]; next_cursor: string | null }>(`/repos/${id}/commits`, q),
  commit: (id: number, sha: string) =>
    api.get<{ repo: number; commit: GitCommit & { stats: { additions: number; deletions: number; total: number }; files: ChangedFile[]; files_next: string | null }; checks: ChangeCheck[] }>(
      `/repos/${id}/commits/${enc(sha)}`,
    ),
  tree: (id: number, q: { ref?: string; path?: string }) =>
    api.get<{ repo: number; ref: string; path: string; entries: TreeEntry[]; readme: { path: string; text: string } | null }>(`/repos/${id}/tree`, q),
  blob: (id: number, q: { ref?: string; path: string }) => api.get<{ repo: number; ref: string; file: GitBlob }>(`/repos/${id}/blob`, q),
  changes: (q: { project?: string; repo?: number; state?: string; waiting_on?: 'me'; q?: string }) => api.get<{ changes: Change[] }>('/changes', q),
  change: (id: number, refresh = false) => api.get<ChangeDetail>(`/changes/${id}`, { refresh: refresh || undefined }),
  changeFiles: (id: number, cursor?: string) =>
    api.get<{ change: number; head: string; against: string | null; files: ChangedFile[]; next_cursor: string | null }>(`/changes/${id}/files`, { cursor }),
  changeCommits: (id: number) => api.get<{ change: number; commits: GitCommit[] }>(`/changes/${id}/commits`),
  comments: (id: number) => api.get<{ change: number; comments: ChangeComment[] }>(`/changes/${id}/comments`),
  comment: (id: number, body: { body: string; path?: string; line?: number; side?: 'old' | 'new'; parent_id?: number }) =>
    api.post<{ change: number; comments: ChangeComment[] }>(`/changes/${id}/comments`, body),
  resolveComment: (id: number, cid: number, resolved: boolean) =>
    api.post<{ change: number; comments: ChangeComment[] }>(`/changes/${id}/comments/${cid}/resolve`, { resolved }),
  merge: (id: number, body: { method?: MergeMethod; override_reason?: string }) => api.post<ChangeDetail & { job_id: number }>(`/changes/${id}/merge`, body),
  close: (id: number, note = '') => api.post<ChangeDetail>(`/changes/${id}/close`, { note }),
  recheck: (id: number) => api.post<ChangeDetail>(`/changes/${id}/recheck`),
  updateChange: (id: number, body: { title?: string; body?: string; draft?: boolean; issue?: string | null }) => api.patch<ChangeDetail>(`/changes/${id}`, body),
  mergeQueue: (id: number) =>
    api.get<{ repo: number; jobs: { id: number; change: number; number: string; title: string; state: string; detail: string | null; method: string; queued_by: string; queued_at: string; finished_at: string | null }[] }>(
      `/repos/${id}/merge-queue`,
    ),
  connections: () => api.get<{ connections: GitConnection[]; public_url: string | null; can_setup: boolean }>('/git/connections'),
  verify: (id: number) => api.post<{ connection: GitConnection }>(`/git/connections/${id}/verify`),
  manifest: (body: { name?: string; connection?: string }) => api.post<{ action: string; manifest: unknown; state: string }>('/git/connections/github/manifest', body),
  deliveries: (name: string) => api.get<{ connection: string; deliveries: GitDelivery[] }>(`/git/connections/${enc(name)}/deliveries`),
  retry: (name: string, id: number) => api.post<{ connection: string; deliveries: GitDelivery[] }>(`/git/connections/${enc(name)}/deliveries/${id}/retry`),
  identities: () => api.get<{ identities: GitIdentity[] }>('/git/identities'),
  setIdentity: (body: { username: string; connection?: string; login: string | null }) => api.put<{ identities: GitIdentity[] }>('/git/identities', body),
};

// ------------------------------------------------------------------ agent runs (/runs, 0.15.0)

export const RUN_STATES = ['queued', 'starting', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out'] as const;
export const LIVE_RUN_STATES: readonly RunState[] = ['queued', 'starting', 'running'];
export const RUN_ADAPTERS = ['claude', 'fake'] as const;
export type RunState = (typeof RUN_STATES)[number];
export type RunPhase = 'context' | 'act' | 'verify' | 'finishing';
export type RunOutcome = 'review_requested' | 'change_opened' | 'released' | 'dispatched' | 'none';
export type RunTrigger = 'manual' | 'assigner' | 'schedule';
export type RunJob = 'work' | 'dispatch' | 'scheduled';
export type LogStream = 'runner' | 'agent' | 'stderr' | 'egress';

export interface RunUsage {
  cost_usd?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  turns?: number;
  tool_calls?: number;
  egress_refused?: number;
}
export interface Run {
  id: number;
  public_id: string;
  project: string;
  issue: { key: string; summary: string; status: Status } | null;
  job: RunJob;
  /** The schedule a scheduled run came from (DF-44); such runs have no ticket. */
  schedule?: { id: number; name: string; kind: string } | null;
  adapter: string;
  model: string | null;
  state: RunState;
  live: boolean;
  phase: RunPhase | null;
  reason: string | null;
  reason_detail: string | null;
  outcome: RunOutcome | null;
  trigger: RunTrigger;
  started_by: string | null;
  started_by_kind: 'human' | 'agent' | null;
  request_reason: string;
  agent: string | null;
  runner: string | null;
  attempt: number;
  branch: string | null;
  change: { id: number; url: string; state: ChangeState } | null;
  budget: { max_minutes: number | null; max_usd: number | null };
  usage: RunUsage;
  cost_usd: number | null;
  cost_aud: number | null;
  exit_code: number | null;
  summary: string | null;
  log_bytes: number;
  log_truncated: boolean;
  cancel_requested: boolean;
  cancel_requested_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  deadline_at: string | null;
  last_heartbeat_at: string | null;
  elapsed_seconds: number;
  can: { stop: boolean; log: boolean };
}
export interface RunLogLine {
  at: string | null;
  stream: LogStream;
  text: string;
}
export interface RunLogPage {
  run: number;
  lines: RunLogLine[];
  next_offset: number;
  size: number;
  truncated: boolean;
  done: boolean;
  state: RunState;
}
export interface RunRefusal {
  code: string;
  message: string;
}
export interface IssueRuns {
  issue: string;
  runs: Run[];
  eligible: { ok: boolean; reasons: RunRefusal[] };
  can_start: boolean;
  /** Why the signed-in user may not start runs here (null: they may). */
  start_refused: string | null;
  enabled: boolean;
  adapters: string[];
  max_minutes: number;
  paused: boolean;
}
export interface RunnerSettings {
  enabled: boolean;
  adapters: string[];
  model: string | null;
  pool: string[];
  start_runs: string[];
  assigner: { username: string | null; enabled: boolean; every_minutes: number; model: string | null };
  eligible: {
    require_ready: boolean;
    tags: string[];
    exclude_tags: string[];
    types?: string[];
    severities: string[];
    categories: string[];
    agent_reports_need_tag: string | null;
  };
  max_concurrent: number;
  max_runs_per_day: number;
  max_minutes: number;
  max_attempts: number;
  max_usd: number | null;
  never_touch: string[];
  allowed_tools: string[] | null;
  egress: string[];
  image: string | null;
}
export interface RunnerPerson {
  username: string;
  exists: boolean;
  kind: 'human' | 'agent' | null;
  role: string | null;
  busy: boolean;
}
export interface ProjectRunner {
  project: string;
  settings: RunnerSettings;
  pool: RunnerPerson[];
  start_runs: RunnerPerson[];
  today: number;
  can_edit: boolean;
  can_start: boolean;
  warnings: string[];
}
export type RunnerSettingsPatch = Partial<Omit<RunnerSettings, 'assigner' | 'eligible'>> & {
  assigner?: Partial<RunnerSettings['assigner']>;
  eligible?: Partial<RunnerSettings['eligible']>;
};
export interface RunnerInfo {
  name: string;
  version: string | null;
  adapters: string[];
  max: number;
  executor: string | null;
  state: string;
  last_seen_at: string | null;
  up: boolean;
  live: number;
}
export interface GlobalRunner {
  paused: boolean;
  max_concurrent: number;
  time_zone: string;
  aud_per_usd: number;
  live: number;
  queued: number;
  runners: RunnerInfo[];
  can_edit: boolean;
}
export interface RunsQuery {
  project?: string;
  issue?: string;
  state?: RunState;
  live?: boolean;
  job?: RunJob;
  schedule?: number;
  limit?: number;
  before?: number;
}

// ------------------------------------------------------------------ scheduled runs (DF-44)

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export interface ScheduleSlot {
  slot_at: string;
  local_time: string;
  outcome: 'queued' | 'refused' | 'missed' | 'pending';
  reason: string | null;
  detail: string | null;
  run: { id: number; state: RunState; outcome: RunOutcome | null; finished_at: string | null } | null;
}
export interface Schedule {
  id: number;
  project: string;
  name: string;
  kind: string;
  prompt: string;
  time: string;
  time_zone: string;
  days: Weekday[];
  enabled: boolean;
  archived: boolean;
  agent: string | null;
  adapter: string | null;
  model: string | null;
  max_minutes: number | null;
  options: Record<string, unknown>;
  abilities: string[];
  next_due_at: string | null;
  next_due_local: string | null;
  last_slot: ScheduleSlot | null;
  last_run: Run | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  can_edit: boolean;
}
export interface JobKindInfo {
  kind: string;
  label: string;
  description: string;
  needs_prompt: boolean;
  abilities: string[];
  /** Settings it reads from the schedule's options (e.g. the curator's window_hours). */
  options?: JobOptionInfo[];
}
export interface JobOptionInfo {
  key: string;
  label: string;
  hint: string;
  type: 'integer';
  default: number;
  min: number;
  max: number;
}
export interface ProjectSchedules {
  project: string;
  time_zone: string;
  catch_up_hours: number;
  kinds: JobKindInfo[];
  schedules: Schedule[];
  can_edit: boolean;
}
export interface ScheduleInput {
  name?: string;
  kind?: string;
  prompt?: string;
  time?: string;
  time_zone?: string;
  days?: Weekday[];
  enabled?: boolean;
  archived?: boolean;
  agent?: string | null;
  adapter?: string | null;
  model?: string | null;
  max_minutes?: number | null;
  options?: Record<string, unknown>;
}

/** Scheduled run calls (src/http.ts, tag runs). */
export const schedules = {
  list: (project: string, archived = false) => api.get<ProjectSchedules>(`/projects/${enc(project)}/schedules`, archived ? { archived: true } : {}),
  get: (id: number) => api.get<{ schedule: Schedule; slots: ScheduleSlot[] }>(`/schedules/${id}`),
  create: (project: string, body: ScheduleInput) => api.post<Schedule>(`/projects/${enc(project)}/schedules`, body),
  update: (id: number, body: ScheduleInput) => api.patch<Schedule>(`/schedules/${id}`, body),
};

/** Agent run calls. Paths follow the server's route table (src/http.ts, tag runs). */
export const runs = {
  list: (q: RunsQuery = {}) => api.get<{ runs: Run[]; next_before: number | null; paused: boolean }>('/runs', { ...q }),
  get: (id: number | string) => api.get<{ run: Run }>(`/runs/${enc(String(id))}`),
  log: (id: number | string, offset = 0) => api.get<RunLogPage>(`/runs/${enc(String(id))}/log`, { offset }),
  context: (id: number | string) => api.get<{ run: number; context: string | null }>(`/runs/${enc(String(id))}/context`),
  cancel: (id: number | string, note?: string) => api.post<{ run: Run }>(`/runs/${enc(String(id))}/cancel`, note ? { note } : {}),
  forIssue: (key: string) => api.get<IssueRuns>(`/issues/${enc(key)}/runs`),
  start: (key: string, body: { reason?: string; adapter?: string; model?: string; minutes?: number }) => api.post<Run>(`/issues/${enc(key)}/runs`, body),
  project: (key: string) => api.get<ProjectRunner>(`/projects/${enc(key)}/runner`),
  updateProject: (key: string, body: RunnerSettingsPatch) => api.patch<ProjectRunner>(`/projects/${enc(key)}/runner`, body),
  dispatch: (key: string) => api.post<{ run: Run }>(`/projects/${enc(key)}/runner/dispatch`),
  global: () => api.get<GlobalRunner>('/runner/settings'),
  updateGlobal: (body: { paused?: boolean; stop_all?: boolean; max_concurrent?: number; time_zone?: string; aud_per_usd?: number }) =>
    api.patch<GlobalRunner & { stopped: number[] }>('/runner/settings', body),
};
