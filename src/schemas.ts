import { z } from 'zod';
import {
  DOC_KINDS, LINK_TYPES, NOTE_KINDS, TEST_KINDS, TEST_RESULTS, PRIORITIES, REPRODUCIBILITY, RESOLUTIONS, REVIEW_VERDICTS, ROLE_NAMES, SCOPES, SEVERITIES, STATUSES, TICKET_TYPES,
  USER_KINDS, WIP_MODES, WIP_STATUSES, DONE_MODES, DONE_RULES, KNOWLEDGE_EDITS, SIGNOFF_VERDICTS, ASK_KINDS, ASK_STATES,
} from './enums.js';
import { oneLine } from './text.js';

const text = (max: number) => z.string().max(max);
const name = z.string().trim().min(1).max(100);
const username = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/, 'letters, digits, dot, dash, underscore; 2-64 chars');
const sha = z.string().trim().regex(/^[0-9a-f]{7,64}$/i, 'a hex commit SHA');
const bool = z.boolean();
/** Ids of your own pending uploads (POST /api/v1/attachments) to attach; at most 10. */
const attachmentIds = z
  .array(z.string().regex(/^att_[A-Za-z0-9_-]{16,40}$/, 'an attachment id from POST /api/v1/attachments, e.g. att_...'))
  .max(10)
  .describe('Ids of files you uploaded (upload first; each upload attaches once), at most 10');

export const CreateUser = z.object({
  username,
  display_name: name.optional(),
  kind: z.enum(USER_KINDS).default('agent'),
  is_admin: z.boolean().default(false),
});

/** Every API token expires: 12 months at most. */
export const TOKEN_MAX_DAYS = 365;

export const CreateToken = z.object({
  username: username.optional().describe('Token owner; defaults to you. Admins only for other users.'),
  name: name.describe('What the token is for, e.g. "triage-agent"'),
  scopes: z.array(z.enum(SCOPES)).min(1).default(['read', 'write']),
  expires_in_days: z
    .number().int().min(1).max(TOKEN_MAX_DAYS)
    .default(TOKEN_MAX_DAYS)
    .describe(`Days until the token expires; at most ${TOKEN_MAX_DAYS}, which is also the default`),
});

export const CreateProject = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/, '2-10 capitals/digits, starting with a letter, e.g. YT')
    .refine((k) => k !== 'COMPANY', 'COMPANY is reserved: it names the Brain\'s Company space'),
  name,
  description: text(5000).default(''),
  parent: z.string().optional().describe('Parent project key'),
});

/** Work-in-progress limits by board column: a whole number per open status, or null to remove that column's limit. */
const wipLimits = z
  .partialRecord(z.enum(WIP_STATUSES as unknown as [string, ...string[]]), z.number().int().min(1).max(1000).nullable())
  .describe(`Limit per board column, e.g. {"assigned": 5, "review": 3}; null removes a column's limit. Columns: ${WIP_STATUSES.join(', ')}`);
/** A GitHub repository, "owner/name". Empty means none. */
export const githubRepo = z
  .string()
  .trim()
  .regex(/^$|^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, 'a GitHub repository as "owner/name", e.g. "octo-org/app"')
  .refine((v) => !/\/\.{1,2}$/.test(v), 'not a repository name');
/** A git branch name (a safe subset: no spaces, "..", leading "-" or trailing "/"). Empty means none. */
export const gitBranch = z
  .string()
  .trim()
  .max(200)
  .regex(/^$|^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\/$)[A-Za-z0-9._\/-]+$/, 'a branch name such as "main" or "release/1.2"');
/** Project working agreement: Markdown every agent on the project reads (get_project, and AGENTS.md via dfly sync). */
export const AGREEMENT_MAX = 20_000;
export const WorkingAgreement = z.object({
  instructions: text(AGREEMENT_MAX).optional().describe('How to work on this project (Markdown)'),
  definition_of_done: text(AGREEMENT_MAX).optional().describe('What must be true before a ticket counts as done, as a Markdown checklist'),
  no_go_areas: text(AGREEMENT_MAX).optional().describe('What agents must not touch or do (Markdown)'),
});

const tagName = z.string().trim().min(1).max(50);
/** Where a Definition of Done rule applies: every issue (both lists empty), or issues with any of these tags or categories. */
const DoneRuleSetting = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().default(true),
    tags: z.array(tagName).max(50).optional().describe('Only tickets with any of these tags (with categories: either matches)'),
    categories: z.array(name).max(50).optional().describe('Only tickets in any of these categories'),
  }),
]);
export const DoneSettings = z.object({
  mode: z
    .enum(DONE_MODES)
    .optional()
    .describe('off: nothing is checked. warn (default): resolving as fixed succeeds with a warning per failing rule. enforce: resolving as fixed, or approving a review that would resolve, is refused (409 DONE_RULES_FAILING) until every rule passes; a person who manages the project can override with override_reason'),
  rules: z
    .partialRecord(z.enum(DONE_RULES), DoneRuleSetting)
    .optional()
    .describe(`Rules to switch on (true, or {tags, categories} to apply only to some tickets) or off (false); others are kept. Rules: ${DONE_RULES.join(', ')}`),
});
export const SignoffSettings = z.object({
  tags: z.array(tagName).max(50).optional().describe("Tickets with any of these tags need a person's sign-off before an agent resolves or closes them (replaces the list)"),
  categories: z.array(name).max(50).optional().describe('The same, for tickets in any of these categories (replaces the list)'),
});

export const UpdateProject = z.object({
  name: name.optional(),
  description: text(5000).optional(),
  archived: z.boolean().optional(),
  wip_limits: wipLimits.optional().describe('Merged into the current limits. ' + wipLimits.description),
  wip_mode: z
    .enum(WIP_MODES)
    .optional()
    .describe('warn (default): moving past a limit succeeds with a warning. enforce: agents are refused (claims, next_issue, transitions into a full column); people still get only a warning, so they can move a card in an emergency'),
  require_ready: z.boolean().optional().describe('When true, next_issue hands out only Ready tickets: acceptance criteria present, no open blockers, not in feedback'),
  working_agreement: WorkingAgreement.optional().describe('Set any of the three parts; omitted parts are kept (manager)'),
  done: DoneSettings.optional().describe('Definition of Done checked by the server: mode and rules (manager)'),
  signoff: SignoffSettings.optional().describe("Tags and categories whose tickets need a person's sign-off (manager)"),
  knowledge_edits: z
    .enum(KNOWLEDGE_EDITS)
    .optional()
    .describe("Who changes the project's skills and Brain entries: direct (developers, agents included, at once, for everyone or their own functions; every change can be reverted) or review (default: managers write skills, and edits to reviewed entries wait). A person who manages the project sets it, never an agent"),
  github_repo: githubRepo.nullable().optional().describe('The GitHub repository the project ships from, "owner/name" (read-only use: the Factory view); null or "" removes it'),
  github_default_branch: gitBranch.nullable().optional().describe('The branch releases come from; omit or null to use the repository\'s default branch'),
});

/** A member function: what someone does on a project (lead, web, ios...), separate from the permission role. */
export const FUNCTION_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const FUNCTIONS_MAX = 8;
const functionName = z.string().trim().toLowerCase().regex(FUNCTION_NAME, 'lowercase letters, digits and hyphens, e.g. "lead" or "web" (at most 32)');
/** A list of functions, deduplicated and sorted. */
export const functionList = (max: number) =>
  z
    .array(functionName)
    .max(max, `at most ${max} functions`)
    .transform((l) => [...new Set(l)].sort());
export const SetMember = z
  .object({
    username,
    role: z.enum(ROLE_NAMES).optional().describe('Permission role; needed when adding someone new, optional when changing functions'),
    functions: functionList(FUNCTIONS_MAX)
      .optional()
      .describe('What they do on this project, e.g. ["lead", "web"] (at most 8): skills whose audience names a function go to its members. Replaces the list; [] clears it'),
  })
  .refine((m) => m.role !== undefined || m.functions !== undefined, { message: 'give role, functions or both', path: ['role'] });
export const AddCategory = z.object({ name });
export const AddVersion = z.object({ name, description: text(5000).default(''), released: z.boolean().default(false) });
export const UpdateVersion = z.object({ description: text(5000).optional(), released: z.boolean().optional() });

export const ErrorInfo = z.object({
  type: text(200).describe('Error class or code, e.g. "NullPointerException"'),
  message: text(2000).optional(),
  stack: text(50000).optional().describe('Raw stack trace; frames are normalised to build the fingerprint'),
});

/** An error seen in the web app, sent by the browser so Dragonfly can file it against itself. */
export const ClientError = z.object({
  name: text(100).describe('Error name, e.g. "TypeError"'),
  message: text(2000).optional(),
  stack: text(20000).optional(),
  path: text(500).optional().describe('The page path it happened on (no query string)'),
  source: z.enum(['error', 'unhandledrejection', 'boundary']).optional(),
  app_version: text(60).optional(),
});

export const ReportIssue = z.object({
  project: z.string().describe('Project key, e.g. YT'),
  summary: z.string().trim().min(3).max(255),
  description: text(50000).default(''),
  steps: text(20000).default('').describe('Steps to reproduce'),
  expected: text(10000).default(''),
  actual: text(10000).default(''),
  acceptance_criteria: text(20000).default('').describe('What must be true for the ticket to be done, as a Markdown checklist ("- [ ] ..."). Needed for the ticket to be Ready'),
  environment: z.record(z.string(), z.unknown()).optional().describe('e.g. {"platform":"android","os":"16","app_version":"0.3.1","device":"Nothing Phone (2a)"}'),
  type: z
    .enum(TICKET_TYPES)
    .optional()
    .describe('What kind of ticket: bug, feature, suggestion, documentation or release. Default: the value of a type:<value> tag if given, else feature when severity is feature, else bug'),
  severity: z.enum(SEVERITIES).default('minor'),
  priority: z.enum(PRIORITIES).default('normal'),
  reproducibility: z.enum(REPRODUCIBILITY).default('have_not_tried'),
  category: name.optional(),
  target_version: name.optional(),
  tags: z.array(name).max(20).default([]),
  fingerprint: z.string().trim().min(1).max(200).optional().describe('Stable identity of this defect; a repeat report adds an occurrence instead of a new ticket'),
  error: ErrorInfo.optional().describe('Crash details; used to derive a fingerprint when none is given'),
  app_version: z.string().trim().min(1).max(100).optional().describe('Version of the app that failed, e.g. "0.3.1 (42)". A repeat report from a version older than the ticket\'s fixed version adds an occurrence without reopening it'),
  occurred_at: z.string().datetime({ offset: true }).optional().describe('When the failure happened, if known (the report time is recorded anyway). A failure that happened before the ticket was resolved as fixed does not reopen it (before_fix: true)'),
  occurrence_key: z.string().trim().min(8).max(200).optional().describe('Identity of this one occurrence, e.g. a hash of the crash report. A report whose key the project has already seen is not counted again (already_counted: true)'),
  commit_sha: sha.optional(),
  branch: text(200).optional(),
  handler: username.optional(),
  attachment_ids: attachmentIds.optional().describe('Files you uploaded, attached to the ticket (to the occurrence note when the report is deduplicated)'),
});

export const UpdateIssue = z.object({
  expected_revision: z.number().int().optional().describe('Fail with 409 if the ticket changed since this revision'),
  summary: z.string().trim().min(3).max(255).optional(),
  description: text(50000).optional(),
  steps: text(20000).optional(),
  expected: text(10000).optional(),
  actual: text(10000).optional(),
  acceptance_criteria: text(20000).optional().describe('Markdown checklist of what must be true for the ticket to be done; needed for it to be Ready'),
  environment: z.record(z.string(), z.unknown()).nullable().optional(),
  type: z.enum(TICKET_TYPES).optional().describe('bug, feature, suggestion, documentation or release'),
  severity: z.enum(SEVERITIES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  reproducibility: z.enum(REPRODUCIBILITY).optional(),
  category: name.nullable().optional(),
  target_version: name.nullable().optional(),
  handler: username.nullable().optional(),
  commit_sha: sha.nullable().optional(),
  branch: text(200).nullable().optional(),
  tags: z.array(name).max(20).optional().describe('Replaces the tag set'),
}).strict();


/**
 * What the work taught (DF-57), saved as a lesson note on the ticket; or "none: <why>" when it taught nothing the next
 * agent needs. Taken by the calls that finish work, so it is asked for when the answer is fresh.
 */
const readWhen = z
  .string()
  .trim()
  .max(300)
  .transform((s) => oneLine(s))
  .describe('When to read it, in the words of the symptom someone would report ("photos stop sending when the app is in the background"), not of the cause: it is what a later ticket is matched on');
const replaces = z.number().int().min(1).describe('The id of an earlier lesson note on the same ticket that this one replaces: it is no longer handed out. Needs reason; a lesson a person wrote is a person\'s to replace');
const replaceReason = z.string().trim().max(1000).describe('With replaces: what was wrong with the earlier lesson. Its author is told, and it can be brought back');
const lesson = z
  .union([z.string().trim().min(1).max(5000), z.object({ text: z.string().trim().min(1).max(5000), read_when: readWhen.optional(), replaces: replaces.optional(), reason: replaceReason.optional() })])
  .describe(
    'What the next agent working on something similar should know, in one or two sentences with the reason: {text, read_when}, read_when being the symptom someone would report. A plain string works too. "none: <why>" when there is nothing to pass on. Bugs are asked for one',
  );
const helped = z.array(z.number().int().min(1)).max(20).describe('Ids of Brain entries (recall.entries) that helped you do this');
const wrong = z
  .array(z.union([z.object({ id: z.number().int().min(1), reason: z.string().trim().max(1000).optional().describe('What is wrong with it') }), z.number().int().min(1)]))
  .max(20)
  .describe('Brain entries that were wrong, each {id, reason}: without a reason the mark is not saved. Enough wrong marks stop an entry being handed out until someone edits or checks it');

export const Transition = z.object({
  status: z.enum(STATUSES).describe('Moving to review requests a review; moving out of review is a review decision (resolved approves, assigned requests changes or, for the author, withdraws)'),
  resolution: z.enum(RESOLUTIONS).optional().describe('For resolved/closed; defaults to "fixed"'),
  handler: username.optional().describe('For assigned; defaults to the current handler, then you'),
  duplicate_of: z.string().optional().describe('Ticket key; required when resolution is "duplicate"'),
  fixed_version: name.optional(),
  commit_sha: sha.optional(),
  note: text(50000).optional(),
  lesson: lesson.optional(),
  helped: helped.optional(),
  wrong: wrong.optional(),
  override_reason: text(2000).optional().describe('Only for a person who manages the project, where the Definition of Done is enforced: resolve although rules fail, recording why'),
  expected_revision: z.number().int().optional(),
});

export const AddNote = z
  .object({
    body: z.string().trim().max(50000).default('').describe('Markdown; may be empty when attachment_ids are given'),
    kind: z.enum(NOTE_KINDS).default('comment').describe('comment, analysis (what you found), fix (what you changed), handoff (for whoever continues), or lesson: one thing the next agent working on something similar should know, with the reason. Lessons come back through recall when a related ticket is claimed'),
    visibility: z.enum(['public', 'private']).default('public'),
    attachment_ids: attachmentIds.optional().describe('Files you uploaded, attached to this note (a private note keeps its files private)'),
    read_when: readWhen.optional().describe('For a lesson. ' + readWhen.description),
    replaces: replaces.optional().describe('For a lesson. ' + replaces.description),
    reason: replaceReason.optional(),
  })
  .refine((n) => n.kind === 'lesson' || (n.read_when === undefined && n.replaces === undefined), { message: 'read_when and replaces go with kind lesson', path: ['read_when'] })
  .refine((n) => n.reason === undefined || n.replaces !== undefined, { message: 'reason goes with replaces', path: ['reason'] })
  .refine((n) => n.body.length > 0 || (n.attachment_ids?.length ?? 0) > 0, { message: 'a note needs some text or an attachment', path: ['body'] });

export const AttachFiles = z.object({ attachment_ids: attachmentIds.min(1) });
export const HideAttachment = z.object({
  hidden: z.boolean().default(true).describe('true hides the file from everyone but administrators; false shows it again'),
});

/** Test output kept per run: the last this many characters (the end of a test log is where failures show). */
export const TEST_OUTPUT_KEEP = 20_000;
const testName = z.string().trim().min(1).max(200);

export const RecordTest = z.object({
  name: testName.describe('Names the test within this ticket, e.g. "drops call after 30s keepalive". Reuse the same name to record another run.'),
  result: z.enum(TEST_RESULTS).describe('pass, fail or skipped'),
  kind: z.enum(TEST_KINDS).optional().describe('unit, integration, e2e or manual. A new test defaults to unit; given for an existing test, it updates it.'),
  location: z.string().trim().min(1).max(500).optional().describe('File path or test id, e.g. "test/call.test.ts > keepalive"'),
  command: z.string().trim().min(1).max(2000).optional().describe('Command that runs the test, e.g. "npm test -- -t keepalive"'),
  commit_sha: sha.optional().describe('Commit the test ran against'),
  environment: z
    .union([z.string().trim().min(1).max(500), z.record(z.string(), z.unknown())])
    .refine((v) => JSON.stringify(v).length <= 5000, 'at most 5000 characters as JSON')
    .optional()
    .describe('Where it ran: short text ("CI, node 22") or JSON like a ticket environment'),
  output: z.string().max(200_000).optional().describe(`Test output; the last ${TEST_OUTPUT_KEEP.toLocaleString('en')} characters are kept`),
});

export const RetireTest = z.object({
  name: testName.describe('The test to retire (or restore)'),
  retired: z.boolean().default(true).describe('false restores a retired test'),
  reason: text(2000).optional().describe('Why it no longer counts, e.g. "replaced by the e2e test"'),
});

export const AddDoc = z
  .object({
    title: z.string().trim().min(1).max(200).describe('e.g. "Keepalive settings" or "Changelog 0.3.2"'),
    url: z.url({ protocol: /^https?$/, error: 'an http(s) URL' }).max(2000).optional().describe('Link to the published page'),
    path: z.string().trim().min(1).max(500).optional().describe('Path in the repository, e.g. "docs/calls.md" or "CHANGELOG.md#0.3.2"'),
    kind: z.enum(DOC_KINDS).default('other').describe('user, api, runbook, changelog, design or other'),
    note: text(2000).default('').describe('What was written or changed'),
  })
  .refine((d) => d.url || d.path, { message: 'Give a url, a repo path, or both', path: ['url'] });

export const Claim = z.object({
  ttl_seconds: z.number().int().min(60).max(86400).default(1800),
  assign: z.boolean().default(true).describe('Also make you the handler and move the ticket to "assigned"'),
  repo: z.string().max(64).optional().describe("Where the project has several repos: which one the ticket's branch goes in (default: the first)"),
});

export const RequestReview = z.object({
  note: text(50000).default('').describe('What to look at: what changed, where, and how it was tested'),
  lesson: lesson.optional(),
  helped: helped.optional(),
  wrong: wrong.optional(),
  expected_revision: z.number().int().optional(),
});

export const SubmitReview = z
  .object({
    verdict: z.enum(REVIEW_VERDICTS).describe('approve (the ticket is resolved) or request_changes (it goes back to assigned, to its handler)'),
    note: text(50000).default('').describe('What you checked, or what must change; required for request_changes'),
    resolution: z.enum(RESOLUTIONS).optional().describe('For approve; defaults to "fixed"'),
    fixed_version: name.optional().describe('For approve'),
    commit_sha: sha.optional().describe('For approve: the commit that was reviewed'),
    lesson: lesson.optional().describe('For approve, when the work has no lesson yet'),
    helped: helped.optional(),
    wrong: wrong.optional(),
    override_reason: text(2000).optional().describe('Only for a person who manages the project, where the Definition of Done is enforced: resolve although rules fail, recording why'),
    expected_revision: z.number().int().optional(),
  })
  .refine((r) => r.verdict !== 'request_changes' || r.note.trim().length > 0, { message: 'say what must change', path: ['note'] });

export const RequestSignoff = z.object({
  action: z.enum(['resolve', 'close']).default('resolve').describe('What needs approving: resolving or closing the ticket'),
  note: text(20000).default('').describe('What to look at and why it is ready: the change, its risk, and how it was tested'),
});

export const DecideSignoff = z
  .object({
    verdict: z.enum(SIGNOFF_VERDICTS).describe('approve (an agent may then resolve or close the ticket) or decline (it may not; say why)'),
    note: text(20000).default('').describe('Why; required to decline'),
  })
  .refine((r) => r.verdict !== 'decline' || r.note.trim().length > 0, { message: 'say why it is declined', path: ['note'] });

export const WaitingQuery = z.object({
  project: z.string().optional().describe('Only this project'),
  limit: z.number().int().min(1).max(500).default(200).describe('Most items per section'),
});

// ---------------------------------------------------------------- asks (src/asks.ts)

export const ASK_OPTIONS_MAX = 8;
const askOption = z.string().trim().min(1).max(100);

export const AskPerson = z
  .object({
    to: username
      .optional()
      .describe("The person to ask (a human member of the ticket's project). Optional only when the project has exactly one person who manages it"),
    kind: z
      .enum(ASK_KINDS)
      .default('decision')
      .describe('decision (choose or approve something), hands (a physical test or action, e.g. try it on a phone), account (sign up, pay or buy), info (tell me something)'),
    question: z.string().trim().min(1).max(20000).describe('The question (Markdown): what you need, why, and what you will do with the answer'),
    options: z
      .array(askOption)
      .max(ASK_OPTIONS_MAX)
      .optional()
      .describe(`Up to ${ASK_OPTIONS_MAX} short answers the person can pick with one tap, e.g. ["Ship it", "Hold for 0.18"]`),
    recommended: askOption.optional().describe('The option you recommend (one of options)'),
  })
  .refine((a) => !a.options || new Set(a.options.map((o) => o.toLowerCase())).size === a.options.length, { message: 'options must be different from each other', path: ['options'] })
  .refine((a) => a.recommended === undefined || (a.options ?? []).includes(a.recommended), { message: 'recommended must be one of options', path: ['recommended'] });

export const AnswerAsk = z
  .object({
    answer: text(20000).default('').describe('The answer (Markdown); may be empty when choice is given'),
    choice: askOption.optional().describe("One of the ask's options"),
  })
  .refine((a) => a.answer.trim().length > 0 || a.choice !== undefined, { message: 'give an answer, a choice, or both', path: ['answer'] });

export const WithdrawAsk = z.object({ reason: text(2000).default('').describe('Why the question no longer needs an answer') });

export const SnoozeAsk = z.object({
  until: z.string().datetime({ offset: true }).nullable().describe('Hide it from your Waiting on you until then (ISO date-time); null shows it again now'),
});

export const DeclineAsk = z.object({ reason: z.string().trim().min(1).max(2000).describe('Why it is not yours, and who to ask instead if you know') });

export const AsksQuery = z.object({
  to: z.string().optional().describe('Asks addressed to this username ("me" for you)'),
  asked_by: z.string().optional().describe('Asks made by this username ("me" for you)'),
  state: z.enum([...ASK_STATES, 'closed', 'all']).default('open').describe('open (default), answered, withdrawn, declined, closed (any but open) or all'),
  project: z.string().optional().describe('Only this project'),
  limit: z.number().int().min(1).max(500).default(100),
});

export const MentionsRead = z
  .object({
    note_ids: z.array(z.number().int().min(1)).max(500).optional().describe('Notes whose mentions of you to mark read'),
    issue: z.string().optional().describe('Mark every mention of you in this ticket\'s notes read, e.g. YT-12'),
  })
  .refine((m) => (m.note_ids?.length ?? 0) > 0 || m.issue !== undefined, { message: 'give note_ids or issue', path: ['note_ids'] });

export const Release = z.object({ note: text(50000).optional().describe('Handoff note for whoever picks it up next') });

export const Link = z.object({ type: z.enum(LINK_TYPES), target: z.string().describe('Ticket key, e.g. YT-12') });

/**
 * Search filters as a caller sends them: nothing filled in, so a saved query's own sort, order and limit survive when
 * the request doesn't give its own. SearchQuery below is the same with the defaults applied.
 */
export const SearchFilters = z.object({
  project: z.string().optional(),
  include_subprojects: bool.optional().describe('Include subprojects of project (default true)'),
  status: z.array(z.enum(STATUSES)).optional(),
  open: bool.optional().describe('true = new..review, false = resolved/closed'),
  handler: z.string().optional().describe('username, "me" or "none"'),
  handler_kind: z.enum(USER_KINDS).optional().describe('Only tickets handled by a person (human) or by an agent'),
  reporter: z.string().optional().describe('username or "me"'),
  type: z.array(z.enum(TICKET_TYPES)).optional().describe('Only tickets of these types (bug, feature, suggestion, documentation, release)'),
  min_severity: z.enum(SEVERITIES).optional(),
  min_priority: z.enum(PRIORITIES).optional(),
  tag: z.string().optional(),
  exclude_tags: z.array(z.string()).optional().describe('Skip tickets carrying any of these tags, e.g. ["owner-human","needs-hands"]'),
  category: z.string().optional(),
  target_version: z.string().optional(),
  text: z
    .string()
    .max(200)
    .optional()
    .describe(
      'Full-text search over summary, description, steps, expected, actual, acceptance criteria and the notes you can read. Words must all match (any order); "quoted phrases" match in order; word* matches a prefix (the last word always does). Results carry match: the field, a snippet and highlight ranges. Sorted by relevance unless sort is given.',
    ),
  claimed: bool.optional(),
  blocked: bool.optional().describe('true = only tickets blocked by an open ticket (a blocked_by link to one not resolved or closed), false = only tickets with no such blocker'),
  ready: bool.optional().describe('true = only Ready tickets (acceptance criteria present, no open blockers, not in feedback); false = only tickets that are not Ready. Each ticket says why in ready.reasons'),
  fingerprint: z.string().optional(),
  updated_since: z.string().datetime({ offset: true }).optional(),
  sort: z
    .enum(['relevance', 'priority', 'severity', 'updated', 'created', 'number'])
    .optional()
    .describe('Default: relevance when text is given, else priority'),
  order: z.enum(['asc', 'desc']).optional().describe('Default desc'),
  limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
  offset: z.number().int().min(0).optional().describe('Default 0'),
  saved: z.string().optional().describe('Name of one of your saved queries; parameters you give override its own'),
});
export const SearchQuery = SearchFilters.extend({
  include_subprojects: bool.default(true),
  order: z.enum(['asc', 'desc']).default('desc'),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});
export type SearchQueryT = z.infer<typeof SearchQuery>;
export type SearchInput = z.input<typeof SearchQuery>;
/** A saved search: any search filters (not another saved query); unknown fields are refused so typos don't save. */
export const SavedSearch = SearchFilters.omit({ saved: true }).strict();

export const NextIssue = SearchQuery.pick({
  project: true, include_subprojects: true, type: true, min_severity: true, min_priority: true, tag: true, exclude_tags: true, category: true, text: true,
}).extend({
  include_feedback: bool.default(false).describe('Also hand out tickets in "feedback" (waiting on someone outside the agent loop); skipped by default'),
  include_blocked: bool.default(false).describe('Also hand out tickets blocked by an open ticket (blocked_by link); skipped by default. Ignored in projects that require Ready tickets'),
  job: z
    .enum(['any', 'work', 'review'])
    .default('any')
    .describe('any (default): work or a review job, most urgent first, but review jobs first where a review column is full (at or over its WIP limit); work: only tickets to work on; review: only tickets waiting for review that you did not work on'),
  ttl_seconds: z.number().int().min(60).max(86400).default(1800),
});

export const EventsQuery = z.object({
  after: z.number().int().min(0).default(0).describe('Cursor: last event id you saw'),
  before: z.number().int().min(1).optional().describe('Only events older than this id (with order=desc, to page back through history)'),
  order: z.enum(['asc', 'desc']).default('asc').describe('asc (default) for polling; desc for newest first'),
  project: z.string().optional(),
  issue: z.string().optional(),
  limit: z.number().int().min(1).max(500).default(100),
});

export const SaveQuery = z.object({ query: SavedSearch.describe('Search filters, as GET /issues takes them') });
export const SummaryQuery = z.object({ project: z.string().optional() });
export const FactoryQuery = z.object({
  project: z.string().trim().min(1).max(20).describe('Project key, e.g. YT'),
  /** Days of history for the per-day chart and the self-healing counts. */
  days: z.number().int().min(7).max(90).default(30).describe('Days of history for the per-day chart and the self-healing counts (7-90, default 30)'),
  tz: z.string().max(64).optional().describe('IANA time zone for the per-day chart, e.g. Australia/Sydney (default UTC)'),
});

// ---------------------------------------------------------------- chat (CHAT.md)

/** The fixed reaction set. */
export const CHAT_EMOJI = ['👍', '👎', '✅', '👀', '🎉', '❤️', '😄', '🙏', '🚀', '🔥'] as const;
const channelSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, '2-40 lowercase letters, digits or dashes, starting with a letter or digit, e.g. "release-notes"');
const channelName = z.string().trim().min(1).max(80);
const channelTopic = z.string().trim().max(250);
const messageBody = z.string().trim().max(8000);
const messageId = z.number().int().min(1);

export const ChatChannelsQuery = z.object({
  all: bool.default(false).describe('Also list visible channels you have not joined'),
  archived: bool.default(false).describe('Include archived channels'),
});

export const CreateChannel = z.object({
  slug: channelSlug.describe('Channel id used in URLs, e.g. "release-notes"'),
  name: channelName.optional().describe('Display name; defaults to the slug'),
  topic: channelTopic.default(''),
  project: z.string().optional().describe('Project key for a project channel (developer or higher); omit for a workspace channel'),
});

export const UpdateChannel = z.object({
  name: channelName.optional(),
  topic: channelTopic.optional(),
  archived: z.boolean().optional().describe('Archived channels refuse new posts; #general cannot be archived'),
}).strict();

export const OpenDm = z.object({
  usernames: z.array(username).min(1).max(7).describe('The other participants (1-7); you are added'),
});

export const ChatMessagesQuery = z.object({
  before: messageId.optional().describe('Only messages older than this id (page back)'),
  after: messageId.optional().describe('Only messages newer than this id (poll for new ones)'),
  limit: z.number().int().min(1).max(100).default(50),
});

export const PostMessage = z
  .object({
    body: messageBody
      .default('')
      .describe('Markdown. @username mentions a person or agent, @channel everyone in the channel; ticket keys like YT-12 are linked. May be empty when attachment_ids are given'),
    parent_id: messageId.optional().describe('Reply in the thread of this message (a reply to a reply goes to its root)'),
    attachment_ids: attachmentIds.optional().describe('Files you uploaded, shown with the message (at most 10 per message)'),
  })
  .refine((m) => m.body.length > 0 || (m.attachment_ids?.length ?? 0) > 0, { message: 'a message needs some text or an attachment', path: ['body'] });

export const EditMessage = z
  .object({
    body: messageBody.optional().describe('The new text; omit to keep it'),
    attachment_ids: attachmentIds.optional().describe('More of your uploads to add to the message (remove one with POST /api/v1/attachments/<id>/hide)'),
  })
  .refine((m) => m.body !== undefined || (m.attachment_ids?.length ?? 0) > 0, { message: 'give a new body or attachment_ids', path: ['body'] });

export const React = z.object({
  emoji: z.enum(CHAT_EMOJI).describe(`One of ${CHAT_EMOJI.join(' ')}`),
  on: z.boolean().describe('true adds your reaction, false removes it'),
});

export const MarkRead = z.object({
  last_read_id: z.number().int().min(0).describe('Id of the newest message you have read; the marker never moves backwards'),
});

/** GET /check-in (DF-41): what an agent needs at the start of a session and between tickets. */
export const CheckInQuery = z.object({
  project: z.string().optional().describe('Project key: your role and functions there, its tickets, reviews and skills'),
  limit: z.number().int().min(1).max(50).default(5).describe('Most items listed per section (counts are always full)'),
});

/** GET /inbox (DF-41): everything unread, for dfly inbox. */
export const InboxQuery = z.object({ limit: z.number().int().min(1).max(200).default(50).describe('Most items listed per kind') });

export const ChatInboxQuery = z.object({ limit: z.number().int().min(1).max(100).default(20) });

export const ChatSearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Words to find (all must match, any order, case-insensitive); "quoted phrases" match in order; word* matches a prefix (the last word always does)'),
  channel: z.string().optional().describe('Limit to one channel slug'),
  sort: z.enum(['relevance', 'newest']).default('relevance').describe('relevance (best match first) or newest'),
  limit: z.number().int().min(1).max(100).default(20),
});

export const IssueChatQuery = z.object({ limit: z.number().int().min(1).max(100).default(20).describe('Most messages to return (newest first)') });

export const IssueThreadQuery = z.object({
  limit: z.number().int().min(1).max(100).default(20).describe('Most recent replies to return'),
});

/** Recall for a ticket: how many related fixed tickets (and loose lessons) to return. */
const recallLimit = z.number().int().min(1).max(10).default(3).describe('How many of the strongest matches come in full, every kind together; the index lists the rest');
export const RecallQuery = z.object({ limit: recallLimit });
/** Recall for free text in a project. */
export const RecallTextQuery = z.object({
  project: z.string().trim().min(1).max(20).describe('Project key, e.g. YT'),
  text: z.string().trim().min(3).max(500).describe('What you are about to work on, in a few words'),
  limit: recallLimit,
});

export const TimelineQuery = z.object({
  order: z.enum(['asc', 'desc']).default('asc').describe('asc: oldest first (default); desc: newest first'),
  cursor: z.string().max(100).optional().describe('next_cursor from the previous page'),
  limit: z.number().int().min(1).max(200).default(100),
});

// ---------------------------------------------------------------- skills

/** A skill name, as agent tools expect it (Agent Skills format): lowercase letters, digits and single hyphens. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_BODY_MAX = 100_000;
const skillName = z.string().trim().max(64).regex(SKILL_NAME, 'lowercase letters, digits and single hyphens, e.g. "release-checklist" (at most 64)');
const skillDescription = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((s) => !/[\r\n]/.test(s), 'one line: no line breaks')
  .describe('One line saying what the skill does and when to use it; agents decide whether to load the skill from this');

/** Skill files: extra text files next to SKILL.md, e.g. references/keycloak.md or scripts/check.sh. */
export const SKILL_FILE_MAX = 200_000; // bytes (UTF-8) per file
export const SKILL_FILES_MAX = 20; // files per skill
export const SKILL_FILES_TOTAL_MAX = 1_000_000; // bytes (UTF-8) of all of a skill's files together
const SKILL_FILE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export const skillFilePath = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(SKILL_FILE_PATH, 'a relative path of letters, digits, ".", "_" and "-" separated by "/", e.g. "references/keycloak.md" (no leading "/", no "..")')
  .refine((p) => !p.split('/').some((seg) => seg === '.' || seg === '..' || /^\.+$/.test(seg)), 'no "." or ".." segments')
  .refine((p) => p.toLowerCase() !== 'skill.md', 'SKILL.md is the skill itself: put the instructions in body')
  .describe('Path inside the skill folder, e.g. "references/keycloak.md"');
const skillFile = z.object({
  path: skillFilePath,
  content: z
    .string()
    .max(SKILL_FILE_MAX)
    .refine((c) => !c.includes('\u0000'), 'text files only (no NUL characters)')
    .nullable()
    .describe('The file\'s text (UTF-8, at most 200 KB); null removes the file'),
});
const skillFiles = z
  .array(skillFile)
  .max(SKILL_FILES_MAX * 2)
  .describe('Changes to the skill\'s files: each {path, content} adds or replaces that file, {path, content: null} removes it; files not listed are kept. At most 20 files and 1 MB in all');
const audience = functionList(16).describe('Functions the skill is for, e.g. ["lead", "web"]; [] (the default) means everyone. A skill goes to members with any of these functions');
const alwaysLoad = z.boolean().describe('A brief: agents read it in full at the start of every session (dfly sync puts it in AGENTS.md) instead of loading it on demand');

/** Tags on skills and Brain entries: lowercase words, as on tickets. */
export const knowledgeTags = z.array(z.string().trim().toLowerCase().min(1).max(50)).max(20).describe('What it is about, e.g. ["release", "android"]; use a tag that exists where one fits (GET /brain/tags)');
/** Why a skill or entry changed, kept with the revision. */
export const changeReason = z.string().trim().max(1000).describe('Why you change it, in a sentence; kept with the revision. Agents must give one');
export const changeIssue = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'a ticket key such as YT-12')
  .describe('The ticket this change came from (a key such as YT-12), kept with the revision');

export const CreateSkill = z.object({
  name: skillName.describe('Skill name, e.g. "release-checklist"; unique within its scope'),
  description: skillDescription,
  body: text(SKILL_BODY_MAX).describe('The instructions (Markdown): what goes in SKILL.md after the frontmatter'),
  project: z.string().optional().describe('Project key for a project skill (manager); omit for a global skill (administrators)'),
  audience: audience.optional(),
  always_load: alwaysLoad.optional(),
  files: skillFiles.optional(),
  tags: knowledgeTags.optional(),
  reason: changeReason.optional(),
  for_issue: changeIssue.optional(),
});

export const UpdateSkill = z
  .object({
    description: skillDescription.optional(),
    body: text(SKILL_BODY_MAX).optional(),
    archived: z.boolean().optional().describe('true archives the skill (agents stop getting it); false brings it back'),
    audience: audience.optional(),
    always_load: alwaysLoad.optional(),
    files: skillFiles.optional(),
    tags: knowledgeTags.optional().describe('Replaces the tags'),
    reason: changeReason.optional(),
    for_issue: changeIssue.optional(),
    expected_revision: z.number().int().min(1).optional().describe('The revision you read (agents must give it): the change is refused if the skill has moved on'),
  })
  .refine(
    (u) =>
      u.description !== undefined || u.body !== undefined || u.archived !== undefined || u.audience !== undefined || u.always_load !== undefined || u.files !== undefined || u.tags !== undefined,
    { message: 'give description, body, archived, audience, always_load, files or tags', path: ['body'] },
  );

/** POST .../revert on a skill or a Brain entry: bring back an earlier revision, as a new one. */
export const RevertRevision = z.object({
  revision: z.number().int().min(1).describe('The revision to bring back'),
  reason: changeReason.optional(),
  for_issue: changeIssue.optional(),
  expected_revision: z.number().int().min(1).optional().describe('The current revision you read (agents must give it): refused if it has moved on'),
});
/** POST /brain/lessons/:id/restore: bring back a lesson note a later one replaced. */
export const RestoreLesson = z.object({ reason: changeReason.optional().describe('Why (agents must give it)') });
/** GET .../compare on a skill or a Brain entry. */
export const CompareRevisions = z.object({
  from: z.coerce.number().int().min(0).describe('The older revision (0: nothing, so everything shows as added)'),
  to: z.coerce.number().int().min(1).optional().describe('The newer revision (default: the current one)'),
});

export const SkillsQuery = z.object({
  project: z.string().optional().describe('Skills that apply to this project: its own plus global ones it does not override'),
  scope: z.enum(['effective', 'project', 'global']).optional().describe('effective (default with project), project (only its own) or global (only global skills)'),
  audience: z
    .enum(['mine', 'all'])
    .optional()
    .describe('mine (default with project): only skills for everyone or for one of your functions there; all: every skill you can read, whoever it is for (default without project)'),
  name: z.string().trim().max(64).optional().describe('Only the skill with this name'),
  tag: z.string().trim().toLowerCase().max(50).optional().describe('Only skills with this tag'),
  function: z.string().trim().toLowerCase().max(32).optional().describe('Only skills for this member function (those for everyone included)'),
  archived: z.boolean().optional().describe('Include archived skills'),
  include_body: z.boolean().optional().describe('Include each skill\'s body (otherwise only get_skill / GET /skills/:id returns it)'),
});

export const SkillGetQuery = z.object({
  file: skillFilePath.optional().describe('Return this one file\'s content instead of the skill'),
  revision: z.number().int().min(1).optional().describe('With file: the file as it was at this revision (default: the current one)'),
  project: z.string().optional().describe('The project you are working in (recorded with the load, for usage counts)'),
  track: z.boolean().optional().describe('false: do not count this read as a load (the web app passes it when someone just looks)'),
});

export const SkillPullQuery = z.object({
  project: z.string().describe('Project key: the skills that apply to you there, with bodies and files'),
});
