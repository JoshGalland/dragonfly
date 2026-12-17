// Typed client for the Dragonfly REST API (/api/v1). Every call carries the current session's bearer token.
import { currentToken, handleUnauthorized } from './auth';
import type { Attachment } from './attachments';

export const STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review', 'resolved', 'closed'] as const;
export const OPEN_STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review'] as const;
export const BOARD_STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review', 'resolved', 'closed'] as const;
/** Before work starts: where an issue's readiness matters. */
export const PRE_WORK_STATUSES: readonly string[] = ['new', 'feedback', 'acknowledged', 'confirmed'];
export const SEVERITIES = ['feature', 'trivial', 'text', 'tweak', 'minor', 'major', 'crash', 'block'] as const;
export const PRIORITIES = ['none', 'low', 'normal', 'high', 'urgent', 'immediate'] as const;
export const REPRODUCIBILITY = ['always', 'sometimes', 'random', 'have_not_tried', 'unable_to_duplicate', 'not_applicable'] as const;
export const RESOLUTIONS = ['fixed', 'duplicate', 'not_a_bug', 'wont_fix', 'unable_to_duplicate', 'not_fixable', 'suspended'] as const;
export const NOTE_KINDS = ['comment', 'analysis', 'fix', 'handoff'] as const;
export const LINK_TYPES = ['related_to', 'duplicate_of', 'has_duplicate', 'parent_of', 'child_of', 'blocks', 'blocked_by'] as const;
export const ROLE_NAMES = ['viewer', 'reporter', 'updater', 'developer', 'manager'] as const;
export const SCOPES = ['read', 'write', 'admin'] as const;

export type Status = (typeof STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];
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
  allowed_transitions: Status[];
  created_at: string;
  updated_at: string;
}
export const DONE_RULES = ['tests_verified', 'commit_recorded', 'reviewed', 'docs_linked'] as const;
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
export interface Waiting {
  signoffs: { key: string; project: string; summary: string; status: Status; signoff_id: number; action: string; note: string; requested_by: string; requested_at: string }[];
  feedback: { key: string; project: string; summary: string; status: Status; as: 'reporter' | 'handler'; since: string }[];
  reviews: { key: string; project: string; summary: string; status: Status; note: string; requested_by: string; requested_at: string }[];
  mentions: { id: number; channel: string; parent_id: number | null; author: string; body: string; created_at: string }[];
  counts: { signoffs: number; feedback: number; reviews: number; mentions: number };
  total: number;
}
export interface Note {
  id: number;
  author: string;
  author_kind: 'human' | 'agent';
  kind: string;
  visibility: 'public' | 'private';
  body: string;
  created_at: string;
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
  links: IssueLink[];
  watchers: string[];
  history: DfEvent[];
  tests: IssueTest[];
  docs: IssueDoc[];
  reviews: Review[];
  signoffs: Signoff[];
  /** Whether you can approve or decline its sign-off (and override its Definition of Done): a person who manages the project. */
  can_sign_off: boolean;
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
  categories: string[];
  versions: Version[];
  members: { username: string; kind: 'human' | 'agent'; role: RoleName }[];
  flow: Flow;
  working_agreement: WorkingAgreement;
  /** Skills that apply to the project: its own, and global ones it doesn't override. */
  skills: { id: number; name: string; description: string; scope: 'global' | 'project' }[];
  /** The Definition of Done the server checks. */
  done: { mode: DoneMode; rules: Record<DoneRule, { enabled: boolean; tags: string[]; categories: string[] }> };
  /** Issues with these tags or categories need a person's sign-off; approvers are the people who can give it. */
  signoff: { tags: string[]; categories: string[]; approvers: string[] };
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
  body?: string;
}
export interface SkillRevision {
  revision: number;
  description: string;
  body: string;
  archived: boolean;
  edited_by: string;
  edited_at: string;
}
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
    issues: { key: string; summary: string; status: Status; resolution: string; severity: Severity }[];
  }[];
}
export interface Summary {
  by_status: Record<string, number>;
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
