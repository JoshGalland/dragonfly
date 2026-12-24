// Issue vocabularies (snake_case values), modelled on MantisBT's field values.

// 'review' (0.9.0) sits between assigned and resolved: the work is done and waits for someone else to approve it.
// Statuses are stored as text, so adding one needs no data migration; the order here is the board's column order.
export const STATUSES = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review', 'resolved', 'closed'] as const;
export const SEVERITIES = ['feature', 'trivial', 'text', 'tweak', 'minor', 'major', 'crash', 'block'] as const;
/**
 * Ticket types (0.16.0): what kind of work a ticket is. Stored as text and checked by the service, like severity.
 * New tickets default to the type in a `type:<value>` tag, else feature for severity feature, else bug.
 */
export const TICKET_TYPES = ['bug', 'feature', 'suggestion', 'documentation', 'release'] as const;
export const PRIORITIES = ['none', 'low', 'normal', 'high', 'urgent', 'immediate'] as const;
export const REPRODUCIBILITY = ['always', 'sometimes', 'random', 'have_not_tried', 'unable_to_duplicate', 'not_applicable'] as const;
export const RESOLUTIONS = ['open', 'fixed', 'reopened', 'unable_to_duplicate', 'not_fixable', 'duplicate', 'not_a_bug', 'suspended', 'wont_fix'] as const;
export const NOTE_KINDS = ['comment', 'analysis', 'fix', 'handoff', 'occurrence', 'lesson'] as const;
export const LINK_TYPES = ['duplicate_of', 'has_duplicate', 'related_to', 'parent_of', 'child_of', 'blocks', 'blocked_by'] as const;
/** runner (0.15.0): a dfly runner process. It leases runs and reports on them; nothing else. Only administrators grant it. */
export const SCOPES = ['read', 'write', 'admin', 'runner'] as const;
export const USER_KINDS = ['human', 'agent'] as const;
export const TEST_KINDS = ['unit', 'integration', 'e2e', 'manual'] as const;
export const TEST_RESULTS = ['pass', 'fail', 'skipped'] as const;
export const DOC_KINDS = ['user', 'api', 'runbook', 'changelog', 'design', 'other'] as const;
/** Verification of an issue's fix, computed from its tests (see Service.verification). */
export const VERIFICATION_STATES = ['untested', 'failing', 'pending', 'verified'] as const;

export type Status = (typeof STATUSES)[number];
export type Severity = (typeof SEVERITIES)[number];
export type TicketType = (typeof TICKET_TYPES)[number];

/** The type a new ticket gets when none is given: a type:<value> tag's, else feature for severity feature, else bug. */
export function defaultTicketType(severity: string, tags: readonly string[] = []): TicketType {
  for (const t of tags) {
    const v = t.trim().toLowerCase();
    if (v.startsWith('type:') && (TICKET_TYPES as readonly string[]).includes(v.slice(5))) return v.slice(5) as TicketType;
  }
  return severity === 'feature' ? 'feature' : 'bug';
}
export type Priority = (typeof PRIORITIES)[number];
export type Resolution = (typeof RESOLUTIONS)[number];
export type LinkType = (typeof LINK_TYPES)[number];
export type Scope = (typeof SCOPES)[number];

/** Per-project roles (MantisBT access levels). Admin is a global flag on the user. */
export const ROLES = { viewer: 10, reporter: 25, updater: 40, developer: 55, manager: 70 } as const;
export type RoleName = keyof typeof ROLES;
export const ROLE_NAMES = Object.keys(ROLES) as RoleName[];
export const ADMIN_LEVEL = 90;

export function roleName(level: number): RoleName | 'admin' {
  if (level >= ADMIN_LEVEL) return 'admin';
  let best: RoleName = 'viewer';
  for (const name of ROLE_NAMES) if (ROLES[name] <= level) best = name;
  return best;
}

export const OPEN_STATUSES: Status[] = ['new', 'feedback', 'acknowledged', 'confirmed', 'assigned', 'review'];
export const DONE_STATUSES: Status[] = ['resolved', 'closed'];

/**
 * Allowed status transitions. Reopening (resolved/closed → open) sets resolution to "reopened".
 * Into review only from assigned (request_review); out of review only to resolved (an approval, which the author of
 * the work can't give) or back to assigned (changes requested, or the author withdrawing the request).
 */
export const WORKFLOW: Record<Status, Status[]> = {
  new: ['feedback', 'acknowledged', 'confirmed', 'assigned', 'resolved', 'closed'],
  feedback: ['new', 'acknowledged', 'confirmed', 'assigned', 'resolved', 'closed'],
  acknowledged: ['feedback', 'confirmed', 'assigned', 'resolved', 'closed'],
  confirmed: ['feedback', 'assigned', 'resolved', 'closed'],
  assigned: ['feedback', 'confirmed', 'review', 'resolved', 'closed'],
  review: ['assigned', 'resolved'],
  resolved: ['feedback', 'confirmed', 'assigned', 'closed'],
  closed: ['feedback', 'confirmed'],
};

/** Columns that can carry a work-in-progress limit: every open status. */
export const WIP_STATUSES = OPEN_STATUSES;
export const WIP_MODES = ['warn', 'enforce'] as const;
export type WipMode = (typeof WIP_MODES)[number];
export const REVIEW_VERDICTS = ['approve', 'request_changes'] as const;
/**
 * Definition of Done (0.12.0): server-checked rules a project can switch on. off: nothing is checked. warn (the
 * default): resolving as fixed succeeds with a warning per failing rule. enforce: resolving as fixed (or approving a
 * review that would resolve) is refused until every rule passes, unless a person who manages the project overrides it
 * with a recorded reason.
 */
export const DONE_MODES = ['off', 'warn', 'enforce'] as const;
export type DoneMode = (typeof DONE_MODES)[number];
/** lesson_recorded (DF-57) applies to bugs only: a lesson note, or a stated "none", since the ticket was last reopened. change_merged and checks_passing (0.14.0) need a linked repo: a merged change in this cycle, and every check on the change's head passing. */
export const DONE_RULES = ['tests_verified', 'commit_recorded', 'reviewed', 'docs_linked', 'change_merged', 'checks_passing', 'lesson_recorded'] as const;
export type DoneRule = (typeof DONE_RULES)[number];
/**
 * Who changes a project's skills and Brain entries (DF-56). review (the default): managers write skills, and edits to
 * reviewed entries wait for a reviewer. direct: developers, agents included, change them at once, for everyone or for
 * their own functions; every change is a revision anyone who may edit can revert.
 */
export const KNOWLEDGE_EDITS = ['direct', 'review'] as const;
export type KnowledgeEdits = (typeof KNOWLEDGE_EDITS)[number];
export const SIGNOFF_VERDICTS = ['approve', 'decline'] as const;
/**
 * Asks (0.18.0): one question from someone (usually an agent) to one person, on a ticket. decision: choose or approve;
 * hands: a physical test or action; account: sign up, pay or buy; info: tell me something.
 */
export const ASK_KINDS = ['decision', 'hands', 'account', 'info'] as const;
export type AskKind = (typeof ASK_KINDS)[number];
/** open, then answered, withdrawn (by the asker or a manager) or declined (the person asked sent it back: not mine). */
export const ASK_STATES = ['open', 'answered', 'withdrawn', 'declined'] as const;
export type AskState = (typeof ASK_STATES)[number];
export type SignoffVerdict = (typeof SIGNOFF_VERDICTS)[number];
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** Each link type and the name the other issue sees. Stored links use only the canonical (left) form. */
export const LINK_INVERSE: Record<LinkType, LinkType> = {
  duplicate_of: 'has_duplicate',
  has_duplicate: 'duplicate_of',
  related_to: 'related_to',
  parent_of: 'child_of',
  child_of: 'parent_of',
  blocks: 'blocked_by',
  blocked_by: 'blocks',
};
export const CANONICAL_LINKS: LinkType[] = ['duplicate_of', 'related_to', 'parent_of', 'blocks'];

export function rankSql(column: string, values: readonly string[]): string {
  return `CASE ${column} ${values.map((v, i) => `WHEN '${v}' THEN ${i}`).join(' ')} ELSE -1 END`;
}

/** Agent runs (0.15.0). A work run does one issue; a dispatch run is a project's assigner choosing what to start. */
export const RUN_STATES = ['queued', 'starting', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out'] as const;
export type RunState = (typeof RUN_STATES)[number];
export const LIVE_RUN_STATES: RunState[] = ['queued', 'starting', 'running'];
export const RUN_JOBS = ['work', 'dispatch'] as const;
export const RUN_OUTCOMES = ['review_requested', 'change_opened', 'released', 'dispatched', 'none'] as const;
/** Adapters a run can use: claude (Claude Code), fake (a test agent that edits, commits and records a test). */
export const RUN_ADAPTERS = ['claude', 'fake'] as const;
export type RunAdapter = (typeof RUN_ADAPTERS)[number];
