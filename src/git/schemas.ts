// Request schemas for version control (REST, MCP and CLI share them).
import { z } from 'zod';

const text = (max: number) => z.string().max(max);
const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, 'a full commit SHA (40 or 64 hex characters)');

export const RepoSettings = z
  .object({
    branch_pattern: z.string().regex(/^[A-Za-z0-9._/{}-]{3,80}$/).refine((s) => s.includes('{KEY}') && s.includes('{n}'), 'must contain {KEY} and {n}'),
    branch_on_claim: z.boolean(),
    merge_method: z.enum(['squash', 'merge', 'rebase']),
    require_up_to_date: z.boolean(),
    require_review: z.boolean(),
    resolve_on_merge: z.boolean(),
    ci_checks_as_tests: z.boolean(),
    required_checks: z.array(text(100).min(1)).max(30),
    manage_branch_rules: z.boolean(),
    agent_workflows: z.boolean(),
    archive_on_close: z.boolean(),
    merge_check_timeout_minutes: z.number().int().min(1).max(360),
  })
  .partial()
  .strict();
export type RepoSettingsT = Required<z.output<typeof RepoSettings>>;

export const DEFAULT_REPO_SETTINGS: RepoSettingsT = {
  branch_pattern: '{KEY}-{n}',
  branch_on_claim: true,
  merge_method: 'squash',
  require_up_to_date: false,
  require_review: true,
  resolve_on_merge: true,
  ci_checks_as_tests: true,
  required_checks: [],
  manage_branch_rules: false,
  agent_workflows: false,
  archive_on_close: true,
  merge_check_timeout_minutes: 60,
};

export const LinkRepo = z.object({
  connection: text(80).optional().describe('Connection name; defaults to the only one'),
  repo: text(200).min(3).describe('owner/name on the host, or its numeric id'),
  name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe('Short name within the project; defaults to the repo name'),
  settings: RepoSettings.optional(),
});

export const UpdateRepo = z.object({
  settings: RepoSettings.optional(),
  archived: z.boolean().optional(),
});

export const ManifestStart = z.object({
  name: text(34).min(3).optional().describe('GitHub App name (34 characters at most, unique on GitHub)'),
  connection: z.string().regex(/^[a-z0-9-]{2,40}$/).optional(),
});

export const CredentialRequest = z.object({
  host: text(200).optional(),
  path: text(400).optional(),
  repo: z.coerce.number().int().positive().optional(),
  project: text(20).optional(),
  access: z.enum(['read', 'write']).default('write'),
});

export const ReposQuery = z.object({ include_archived: z.boolean().optional() });

export const ListQuery = z.object({
  ref: text(250).optional(),
  path: text(1000).optional(),
  cursor: text(20).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const FileQuery = z.object({
  ref: text(250).optional(),
  path: text(1000).default(''),
  raw: z.boolean().optional(),
});

export const OpenChange = z.object({
  repo: text(64).optional().describe('Repo name in the project; defaults to the ticket branch\'s repo'),
  title: text(250).optional(),
  body: text(20000).optional(),
  draft: z.boolean().default(false),
});

export const UpdateChange = z.object({
  title: text(250).optional(),
  body: text(20000).optional(),
  draft: z.boolean().optional(),
  issue: text(30).nullable().optional().describe('Link the change to this ticket (KEY-n)'),
  expected_revision: z.number().int().optional(),
});

export const ChangesQuery = z.object({
  project: text(20).optional(),
  repo: z.coerce.number().int().optional(),
  state: z.enum(['open', 'draft', 'queued', 'merged', 'closed', 'active', 'all']).default('active'),
  author: text(64).optional(),
  waiting_on: z.enum(['me']).optional(),
  q: text(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const ChangeFilesQuery = z.object({
  head: sha.optional(),
  against: sha.optional(),
  cursor: text(20).optional(),
});

export const ChangeComment = z.object({
  body: text(20000).min(1),
  path: text(1000).optional(),
  line: z.number().int().positive().optional(),
  start_line: z.number().int().positive().optional(),
  side: z.enum(['old', 'new']).default('new'),
  parent_id: z.number().int().positive().optional(),
});

export const ResolveComment = z.object({ resolved: z.boolean().default(true) });

export const MergeChange = z.object({
  method: z.enum(['squash', 'merge', 'rebase']).optional(),
  override_reason: text(2000).optional(),
});

export const CloseChange = z.object({ note: text(2000).default('') });

export const BranchRulesApply = z.object({ preview: z.boolean().default(false) });

export const ConnectionVerify = z.object({});
