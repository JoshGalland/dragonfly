// Version control, provider side: the neutral types every git host adapter speaks, and the GitProvider interface.
// Nothing outside src/git/providers/* knows a host's URLs, ids or quirks. See planning/version-control.md.

export type MergeMethod = 'squash' | 'merge' | 'rebase';
export type ChangeState = 'draft' | 'open' | 'queued' | 'merged' | 'closed';
export type Mergeable = 'unknown' | 'clean' | 'conflict' | 'behind' | 'blocked';
export type CheckStatus = 'queued' | 'in_progress' | 'completed';
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'stale';

/** What a host can do for a repo. Read per repo: GitHub's rules depend on the account's plan and the repo's visibility. */
export interface Capabilities {
  /** Dragonfly stores the repository itself. */
  hosts_git: boolean;
  /** What the host can refuse at push time. */
  branch_rules: 'none' | 'protect_default' | 'per_actor';
  /** The host refuses merges until named checks pass. */
  required_checks: boolean;
  merge_queue: 'none' | 'host' | 'dragonfly';
  merge_methods: MergeMethod[];
  credentials: 'short_lived' | 'dragonfly_token';
  /** The host runs CI whose results Dragonfly reads. */
  ci: 'host' | 'none';
  events: 'webhook' | 'in_process' | 'poll';
  /** Reviews live in Dragonfly and are mirrored to the host, or are the host's own. */
  review: 'mirror' | 'native';
  sha_formats: ('sha1' | 'sha256')[];
}

/** A repo as Dragonfly addresses it on its host. */
export interface RepoRef {
  external_id: string;
  /** owner/name on the host. */
  full_name: string;
  default_branch: string;
}

export interface RemoteRepo extends RepoRef {
  visibility: 'public' | 'private' | 'internal';
  sha_format: 'sha1' | 'sha256';
  html_url: string;
  clone_url: string;
  archived: boolean;
  empty: boolean;
}

export interface Page<T> {
  items: T[];
  /** Pass back for the next page; null at the end. */
  next: string | null;
  /** Served from cache while the host could not be asked. */
  stale?: boolean;
}
export interface PageOpts {
  cursor?: string | null;
  limit?: number;
}

export interface Branch {
  name: string;
  sha: string;
  protected: boolean;
}

export interface Tag {
  name: string;
  sha: string;
}

export interface Person {
  name: string;
  email: string;
  /** Host login, when the host knows the person. */
  login: string | null;
  date: string;
}

export interface CommitSummary {
  sha: string;
  message: string;
  author: Person;
  committer: Person;
  parents: string[];
  url: string;
}

export interface ChangedFile {
  path: string;
  /** For renames: where the file came from. */
  previous_path: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  /** Unified diff hunks for this file; null when the host left it out (binary or too large). */
  patch: string | null;
  /** Content hash of the new version, when the host gives it. */
  sha: string | null;
}

export interface Commit extends CommitSummary {
  stats: { additions: number; deletions: number; total: number };
  files: ChangedFile[];
  /** More files than returned (paged). */
  files_next: string | null;
}

export interface Comparison {
  base: string;
  head: string;
  merge_base: string;
  status: 'ahead' | 'behind' | 'diverged' | 'identical';
  ahead_by: number;
  behind_by: number;
  commits: CommitSummary[];
  files: ChangedFile[];
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  size: number | null;
  sha: string;
}

export interface Blob {
  path: string;
  sha: string;
  size: number;
  /** Text content (UTF-8), or null for binary or over maxBytes. */
  text: string | null;
  binary: boolean;
  truncated: boolean;
}

export interface OpenChange {
  branch: string;
  target: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface ChangePatch {
  title?: string;
  body?: string;
  draft?: boolean;
}

export interface RemoteChange {
  external_id: string;
  url: string;
  branch: string;
  target: string;
  title: string;
  body: string;
  author_login: string | null;
  state: ChangeState;
  head_sha: string;
  base_sha: string;
  mergeable: Mergeable;
  additions: number;
  deletions: number;
  files_changed: number;
  merged_sha: string | null;
  merged_at: string | null;
  merged_by_login: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MergeResult {
  merged: boolean;
  sha: string | null;
  /** The host's reason when it didn't merge. */
  message: string;
}

export interface NeutralReview {
  verdict: 'approve' | 'request_changes' | 'comment';
  body: string;
  head_sha: string;
}

export interface NeutralComment {
  body: string;
  head_sha: string;
  path: string | null;
  line: number | null;
  start_line: number | null;
  side: 'old' | 'new' | null;
  /** Reply to this host comment id. */
  in_reply_to: string | null;
}

export interface NeutralCheck {
  name: string;
  status: CheckStatus;
  conclusion: CheckConclusion | null;
  title: string;
  summary: string;
  details_url: string | null;
  /** Buttons on the host's check page (GitHub: at most 3). */
  actions: { id: string; label: string; description: string }[];
  /** The check's id on the host when updating it. */
  external_id: string | null;
}

export interface CheckResult {
  external_id: string;
  name: string;
  /** Which app or system reported it, e.g. "github-actions" or "dragonfly". */
  source: string;
  status: CheckStatus;
  conclusion: CheckConclusion | null;
  url: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface BranchRules {
  /** The branch the rules protect. */
  branch: string;
  block_deletion: boolean;
  block_force_push: boolean;
  require_change: boolean;
  /** Check names that must pass (the Dragonfly check first). */
  required_checks: string[];
}

export interface GitCredential {
  username: string;
  password: string;
  expires_at: string;
}

export interface ConnectionHealth {
  ok: boolean;
  checked_at: string;
  error: string | null;
  /** Account the connection reaches, e.g. a GitHub login. */
  account: string | null;
  /** Permissions granted, by name (provider vocabulary). */
  permissions: Record<string, string>;
  /** Permissions Dragonfly asks for that are missing. */
  missing: string[];
}

/** A host event, already verified and parsed into neutral terms. */
export type ProviderEvent =
  | { kind: 'push'; repo: string; ref: string; before: string; after: string; forced: boolean; deleted: boolean; created: boolean; commits: CommitSummary[]; truncated: boolean; pusher: string | null }
  | { kind: 'branch_created' | 'branch_deleted'; repo: string; branch: string }
  | { kind: 'change'; repo: string; action: string; change: RemoteChange }
  | { kind: 'review'; repo: string; change: string; action: 'submitted' | 'dismissed' | 'edited'; review: { external_id: string; login: string; user_id: string; verdict: 'approve' | 'request_changes' | 'comment'; body: string; head_sha: string; at: string; by_app: boolean } }
  | { kind: 'comment'; repo: string; change: string; action: 'created' | 'edited' | 'deleted'; comment: { external_id: string; login: string; user_id: string; body: string; head_sha: string; path: string | null; line: number | null; start_line: number | null; side: 'old' | 'new' | null; in_reply_to: string | null; at: string; by_app: boolean } }
  | { kind: 'thread'; repo: string; change: string; resolved: boolean; comment_ids: string[] }
  | { kind: 'check'; repo: string; head_sha: string; check: CheckResult; action: string; requested_action: string | null; mine: boolean }
  | { kind: 'repo'; repo: string; action: string; full_name: string; default_branch: string; visibility: 'public' | 'private' | 'internal' }
  | { kind: 'installation'; action: string; repos_added: string[]; repos_removed: string[] }
  | { kind: 'rules'; repo: string; action: string };

export interface ParsedDelivery {
  delivery_id: string;
  event: string;
  action: string | null;
  repo: string | null;
  events: ProviderEvent[];
}

export interface GitProvider {
  readonly kind: string;
  /** Capabilities before any repo is known (the best case). */
  readonly capabilities: Capabilities;

  verifyConnection(): Promise<ConnectionHealth>;
  listAvailableRepos(opts?: PageOpts): Promise<Page<RemoteRepo>>;
  getRepo(repo: Pick<RepoRef, 'external_id' | 'full_name'>): Promise<RemoteRepo>;
  /** Effective capabilities for one repo (plan and visibility). */
  repoCapabilities(repo: RepoRef, visibility: RemoteRepo['visibility']): Promise<Capabilities>;
  /** The git URL agents clone. */
  cloneUrl(repo: RepoRef): string;
  /** Map a git URL (host + path, as git asks a credential helper) to a repo full name, or null when it isn't this host's. */
  repoForUrl(host: string, path: string): string | null;

  issueCredential(repo: RepoRef, access: 'read' | 'write', opts: { workflows: boolean }): Promise<GitCredential>;
  revokeCredential(password: string): Promise<void>;

  listBranches(repo: RepoRef, opts?: PageOpts): Promise<Page<Branch>>;
  getBranch(repo: RepoRef, name: string): Promise<Branch | null>;
  /** Create a branch at a commit. Never overwrites: an existing branch is GIT_CONFLICT. */
  createBranch(repo: RepoRef, name: string, fromSha: string): Promise<Branch>;
  /** Keep the tip somewhere safe, then remove the branch. */
  archiveBranch(repo: RepoRef, name: string, sha: string, stamp: string): Promise<void>;
  listTags(repo: RepoRef, opts?: PageOpts): Promise<Page<Tag>>;

  listCommits(repo: RepoRef, opts: PageOpts & { ref?: string; path?: string }): Promise<Page<CommitSummary>>;
  getCommit(repo: RepoRef, sha: string, opts?: PageOpts): Promise<Commit>;
  compare(repo: RepoRef, base: string, head: string): Promise<Comparison>;
  getTree(repo: RepoRef, ref: string, path: string): Promise<TreeEntry[]>;
  getBlob(repo: RepoRef, ref: string, path: string, opts: { maxBytes: number }): Promise<Blob>;
  /** Raw bytes of a file (for downloads), capped. */
  getRaw(repo: RepoRef, ref: string, path: string, maxBytes: number): Promise<Buffer>;
  getReadme(repo: RepoRef, ref: string, dir: string): Promise<Blob | null>;

  openChange(repo: RepoRef, input: OpenChange): Promise<RemoteChange>;
  getChange(repo: RepoRef, externalId: string): Promise<RemoteChange>;
  updateChange(repo: RepoRef, externalId: string, patch: ChangePatch): Promise<RemoteChange>;
  listOpenChanges(repo: RepoRef, opts?: PageOpts): Promise<Page<RemoteChange>>;
  listChangeFiles(repo: RepoRef, externalId: string, opts?: PageOpts): Promise<Page<ChangedFile>>;
  listChangeCommits(repo: RepoRef, externalId: string): Promise<CommitSummary[]>;
  closeChange(repo: RepoRef, externalId: string): Promise<RemoteChange>;
  /** Bring the change up to date with its target. GIT_STALE_HEAD when the head isn't expectedHeadSha. */
  updateChangeBranch(repo: RepoRef, externalId: string, expectedHeadSha: string): Promise<void>;
  /** Merge at exactly sha. GIT_STALE_HEAD when the head moved; GIT_CONFLICT when the host can't merge it. */
  mergeChange(repo: RepoRef, externalId: string, opts: { sha: string; method: MergeMethod; title: string; message: string }): Promise<MergeResult>;

  postReview(repo: RepoRef, externalId: string, review: NeutralReview): Promise<string | null>;
  postComment(repo: RepoRef, externalId: string, comment: NeutralComment): Promise<string | null>;

  /** Create or update the Dragonfly check on a commit; returns its host id. */
  upsertCheck(repo: RepoRef, sha: string, check: NeutralCheck): Promise<string>;
  listChecks(repo: RepoRef, sha: string): Promise<CheckResult[]>;
  rerunCheck(repo: RepoRef, externalId: string): Promise<void>;

  getBranchRules(repo: RepoRef): Promise<BranchRules | null>;
  applyBranchRules(repo: RepoRef, rules: BranchRules): Promise<void>;

  /** Verify a delivery's signature and parse it; null when the signature is wrong. */
  parseDelivery(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): ParsedDelivery | null;
  /** Failed deliveries since a time, for the reconcile sweep. */
  listFailedDeliveries?(sinceIso: string): Promise<{ id: string; delivery_id: string; event: string; at: string }[]>;
  redeliver?(id: string): Promise<void>;
}

/** Errors a provider throws, mapped to DfError codes by the git service. */
export class GitError extends Error {
  constructor(
    public readonly code: 'GIT_NOT_FOUND' | 'GIT_CONFLICT' | 'GIT_STALE_HEAD' | 'GIT_RATE_LIMITED' | 'GIT_UNAVAILABLE' | 'GIT_FORBIDDEN' | 'GIT_INVALID',
    message: string,
    public readonly retryAt?: number,
  ) {
    super(message);
  }
}

export const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const isSha = (s: unknown): s is string => typeof s === 'string' && SHA_RE.test(s);
