// Request shapes for the Brain (DF-55): entries in the Company space or a project's space, their review, and one
// search over everything in the app. Shared by the REST API, the MCP tools and the CLI.
import { z } from 'zod';
import { FUNCTION_NAME } from './schemas.js';

export const ENTRY_TYPES = ['page', 'decision', 'lesson', 'finding'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];
/** What one Brain search covers. */
export const SEARCH_KINDS = ['entry', 'skill', 'agreement', 'ask', 'ticket', 'note', 'chat'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export const ENTRY_TITLE_MAX = 200;
export const ENTRY_BODY_MAX = 200_000;

const space = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .describe('"company" for the Company space (true everywhere; every signed-in member reads it), or a project key such as YT');
const title = z.string().trim().min(1).max(ENTRY_TITLE_MAX).describe('Short title, e.g. "How a release works" or "Why we chose SQLite"');
const folder = z
  .string()
  .trim()
  .max(200)
  .regex(/^[^/]*(\/[^/]+)*$/, 'folder names separated by single slashes, e.g. "Operations/Releases"')
  .describe('Pages only: the folder in the page tree, folder names separated by slashes (e.g. "Operations/Releases"); empty for the top');
const body = z.string().max(ENTRY_BODY_MAX).describe('The entry in Markdown. Decision: context, decision, reason. Lesson: what happened, why, what to do now. Finding: the fact and how it was found');
const readWhen = z.string().trim().max(300).describe('One line saying when to read this, e.g. "before cutting a release"; agents decide from it whether to open the entry');
const source = z.string().trim().max(500).describe('Where it came from: a link, a ticket, a run, a conversation (findings and decisions)');
const tags = z.array(z.string().trim().toLowerCase().min(1).max(50)).max(20).describe('Tags, e.g. ["release", "android"]');
const issues = z.array(z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'a ticket key such as YT-12')).max(20).describe('Tickets it is about or came from (keys such as YT-12)');
const ownerUser = z.string().trim().max(64).nullable().describe("The person or agent who keeps it current (a username); null clears it");
const ownerFunction = z
  .string()
  .trim()
  .toLowerCase()
  .regex(FUNCTION_NAME, 'a member function such as "lead" or "web"')
  .nullable()
  .describe('Or the member function that keeps it current, e.g. "lead"; null clears it');
const note = z.string().trim().max(1000).describe('What changed and why, kept with the revision (or the proposal)');

export const CreateEntry = z.object({
  space,
  type: z.enum(ENTRY_TYPES).describe('page (how something works), decision (what was decided and why), lesson (what went wrong and what to do now) or finding (something discovered)'),
  title,
  body: body.default(''),
  folder: folder.optional(),
  read_when: readWhen.optional(),
  source: source.optional(),
  tags: tags.optional(),
  issues: issues.optional(),
  owner_user: ownerUser.optional(),
  owner_function: ownerFunction.optional(),
  note: note.optional(),
});

export const UpdateEntry = z
  .object({
    title: title.optional(),
    body: body.optional(),
    folder: folder.optional(),
    read_when: readWhen.optional(),
    source: source.optional(),
    tags: tags.optional().describe('Replaces the tags'),
    issues: issues.optional().describe('Replaces the linked tickets'),
    owner_user: ownerUser.optional(),
    owner_function: ownerFunction.optional(),
    archived: z.boolean().optional().describe('true archives the entry (nothing is deleted); false brings it back'),
    checked: z.boolean().optional().describe('true records that you checked it is still right today (last-checked date), with or without other changes'),
    note: note.optional(),
    expected_revision: z.number().int().min(1).optional().describe('Refuse the change if the entry has moved past this revision'),
  })
  .refine(
    (u) => Object.entries(u).some(([k, v]) => v !== undefined && k !== 'note' && k !== 'expected_revision'),
    { message: 'give at least one change (title, body, folder, read_when, source, tags, issues, owner_user, owner_function, archived or checked)', path: ['body'] },
  );

export const EntriesQuery = z.object({
  space: space.optional().describe('"company" or a project key; omit for every space you can read'),
  type: z
    .preprocess((v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v), z.array(z.enum(ENTRY_TYPES)).max(ENTRY_TYPES.length))
    .optional()
    .describe('Only these types (page, decision, lesson, finding; several separated by commas)'),
  folder: z.string().trim().max(200).optional().describe('Pages in this folder and the folders under it'),
  tag: z.string().trim().toLowerCase().max(50).optional(),
  reviewed: z.boolean().optional().describe('true: only reviewed entries; false: only unreviewed ones'),
  issue: z.string().trim().max(40).optional().describe('Only entries linked to this ticket'),
  archived: z.boolean().optional().describe('Include archived entries'),
  include_body: z.boolean().optional().describe("Include each entry's body (otherwise only brain_get / GET /brain/entries/:id returns it)"),
  limit: z.number().int().min(1).max(500).default(200),
  offset: z.number().int().min(0).default(0),
});

export const ApproveEntry = z.object({
  proposal: z.number().int().min(1).optional().describe('Approve this proposed edit (it is applied as a new revision); omit to approve the entry as it is now'),
  note: z.string().trim().max(1000).optional(),
});
export const RejectProposal = z.object({ reason: z.string().trim().min(1).max(1000).describe('Why, for the person or agent who proposed it') });
export const WithdrawProposal = z.object({ reason: z.string().trim().max(1000).optional() });
export const BrainProposalsQuery = z.object({
  space: space.optional(),
  state: z.enum(['open', 'approved', 'rejected', 'withdrawn', 'superseded']).default('open'),
  limit: z.number().int().min(1).max(200).default(50),
});

export const BrainSearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Words to find (all must match, any order, case-insensitive); "quoted phrases" match in order; word* matches a prefix (the last word always does)'),
  space: space.optional().describe('"company" (Company entries and global skills) or a project key; omit to search everything you can read'),
  kinds: z.array(z.enum(SEARCH_KINDS)).max(SEARCH_KINDS.length).optional().describe('Only these kinds: entry, skill, agreement, ask, ticket, note, chat (default: all)'),
  limit: z.number().int().min(1).max(100).default(30),
});

export const BrainOverviewQuery = z.object({ space: space.optional() });
