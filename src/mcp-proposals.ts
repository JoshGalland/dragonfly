// MCP tools for skill change proposals (DF-45). Agents propose and read; deciding is not a tool, because only people
// decide (in the web app's Waiting on you, or over the REST API with a person's token).
import { z } from 'zod';
import type { CallResult, Caller } from './mcp.js';
import { ProposalsQuery, ProposeSkillChange } from './proposal-schemas.js';

type Tool = <Shape extends z.ZodRawShape>(name: string, description: string, shape: Shape, readOnly: boolean, go: (args: z.infer<z.ZodObject<Shape>>) => Promise<CallResult>) => unknown;

const enc = encodeURIComponent;
const qs = (params: Record<string, unknown>) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${enc(k)}=${enc(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

export const PROPOSAL_INSTRUCTIONS =
  'Skill changes: when your work shows a skill is missing, wrong or unused, change it with save_skill where you may (can_edit on the skill; get_project says knowledge_edits); otherwise propose_skill_change (create, edit, archive or merge; a reason and the evidence ticket keys), which a person approves or rejects. list_skill_proposals and get_skill_proposal show proposals and their diffs.';

export function registerProposalTools(tool: Tool, call: Caller) {
  tool(
    'propose_skill_change',
    'Propose a change to the skills, for a person to approve, where save_skill is refused (a global skill, another function\'s skill, a project whose knowledge_edits is review): kind create (name, description, body, optional audience/always_load/files; project for a project skill), edit (skill: id or name, any of description, body, audience, always_load, files; base_revision = the revision you read), archive (skill), or merge (skill to keep with its edits, merge_from: skills to archive). Always a reason (Markdown: what the evidence shows and how the change helps) and evidence (ticket keys you can see). Nothing changes until a person approves it. Limits: 5 a day per project, one open proposal per skill per kind (a new one of yours replaces your older one).',
    ProposeSkillChange.shape,
    false,
    (a) => call('POST', '/api/v1/skills/proposals', a),
  );
  tool(
    'list_skill_proposals',
    'Skill change proposals you can see: open ones by default (state: approved, rejected, withdrawn, superseded or all). project limits to one project; skill (an id) to proposals about that skill. Rejected ones carry the decision_note saying why.',
    ProposalsQuery.partial().shape,
    true,
    (a) => call('GET', `/api/v1/skills/proposals${qs(a)}`),
  );
  tool(
    'get_skill_proposal',
    'One skill change proposal with a unified diff (description, body, files) against the skill as it is now, the current and proposed text, and whether the skill moved on since (stale).',
    { id: z.number().int().min(1) },
    true,
    (a) => call('GET', `/api/v1/skills/proposals/${a.id}`),
  );
}
