// Skill change proposals (DF-45): the input schemas and limits, shared by the server (src/proposals.ts), the MCP tools
// and the CLI. Only zod and the shared schemas here, so dfly mcp doesn't load the server.
import { z } from 'zod';
import { CreateSkill } from './schemas.js';

/** Proposals one proposer may make per scope (a project, or global) in 24 hours (superseded ones don't count). */
export const PROPOSALS_PER_DAY = 5;
/** Evidence tickets a scheduled run (the curator) must give, except for archive. */
export const CURATOR_MIN_EVIDENCE = 2;
export const PROPOSAL_KINDS = ['create', 'edit', 'archive', 'merge'] as const;
export const PROPOSAL_STATES = ['open', 'approved', 'rejected', 'withdrawn', 'superseded'] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

// ---------------------------------------------------------------- input

const skillRef = z
  .union([z.number().int().min(1), CreateSkill.shape.name])
  .describe('The skill: its id, or its name (with project: the project skill of that name, else the global one)');
const ticketKey = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'a ticket key, e.g. YT-12');
const fields = {
  description: CreateSkill.shape.description.optional(),
  body: CreateSkill.shape.body.optional(),
  audience: CreateSkill.shape.audience,
  always_load: CreateSkill.shape.always_load,
  files: CreateSkill.shape.files,
};

export const ProposeSkillChange = z
  .object({
    kind: z.enum(PROPOSAL_KINDS).describe('create (a new skill), edit, archive, or merge (edit `skill` and archive the skills in merge_from)'),
    project: z.string().optional().describe('Project key: create a project skill there (omit for global), or look up skill names there'),
    name: CreateSkill.shape.name.optional().describe('create: the new skill\'s name'),
    skill: skillRef.optional().describe('edit, archive, merge: the skill to change (merge: the one kept). Id, or name'),
    base_revision: z.number().int().min(1).optional().describe('The revision you read (default: the current one). Approving fails if the skill moved on since'),
    ...fields,
    merge_from: z.array(skillRef).min(1).max(10).optional().describe('merge: the skills to archive into `skill`'),
    reason: z.string().trim().min(1).max(20_000).describe('Why (Markdown): what went wrong or right in the evidence, and how this change helps'),
    evidence: z.array(ticketKey).min(1).max(20).describe('Ticket keys that show the need (you must be able to see them); at least 1, a scheduled run at least 2 (1 for archive)'),
  })
  .strict();

export const ProposalsQuery = z.object({
  project: z.string().optional().describe("Only this project's proposals (default: every one you can see, global ones included)"),
  scope: z.enum(['global', 'project']).optional().describe('Only global proposals, or only project ones'),
  state: z.enum([...PROPOSAL_STATES, 'all']).optional().describe('open (default), approved, rejected, withdrawn, superseded or all'),
  skill: z.coerce.number().int().min(1).optional().describe('Only proposals about this skill (id)'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const ApproveProposal = z
  .object({
    note: z.string().max(5000).optional().describe('A note for the proposer'),
    current_revision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('The skill moved on since the proposal: pass its current revision to apply the change over it anyway (you have read what changed)'),
    merge_revisions: z
      .record(z.string().regex(/^\d+$/, 'a skill id'), z.number().int().min(1))
      .optional()
      .describe('merge: skills it archives that moved on since the proposal, by id, each with the current revision you read, e.g. {"12": 4}'),
    ...fields,
  })
  .strict()
  .describe('Approve, optionally with your own edits: description, body, audience, always_load or files replace what was proposed');

export const RejectProposal = z.object({ reason: z.string().trim().min(1).max(5000).describe('Why not: later curator runs are told, so they don\'t propose it again') }).strict();
export const WithdrawProposal = z.object({ note: z.string().max(5000).optional() }).strict();
