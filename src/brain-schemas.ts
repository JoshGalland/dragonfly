// Request shapes for the Brain (DF-55): entries in the Company space or a project's space, their review, and one
// search over everything in the app; memories, tags and the log of changes (DF-56). Shared by the REST API, the MCP tools and the CLI.
import { z } from 'zod';
import { KNOWLEDGE_EDITS } from './enums.js';
import { FUNCTION_NAME, changeIssue, changeReason, functionList, knowledgeTags } from './schemas.js';
import { oneLine } from './text.js';

/** memory (DF-56): something one agent keeps for itself on one project; check_in gives it back. */
export const ENTRY_TYPES = ['page', 'decision', 'lesson', 'finding', 'memory'] as const;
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
/** One line, whatever was sent: titles and read-when lines go into lists and briefs, where a line break could pose as structure. */
const title = z.string().trim().min(1).max(ENTRY_TITLE_MAX).transform((s) => oneLine(s)).describe('Short title, e.g. "How a release works" or "Why we chose SQLite"');
const folder = z
  .string()
  .trim()
  .max(200)
  .regex(/^[^/]*(\/[^/]+)*$/, 'folder names separated by single slashes, e.g. "Operations/Releases"')
  .describe('Pages only: the folder in the page tree, folder names separated by slashes (e.g. "Operations/Releases"); empty for the top');
const body = z.string().max(ENTRY_BODY_MAX).describe('The entry in Markdown. Decision: context, decision, reason. Lesson: what happened, why, what to do now. Finding: the fact and how it was found');
const readWhen = z.string().trim().max(300).transform((s) => oneLine(s)).describe('One line saying when to read this, e.g. "before cutting a release"; agents decide from it whether to open the entry');
const source = z.string().trim().max(500).describe('Where it came from: a link, a ticket, a run, a conversation (findings and decisions)');
const tags = knowledgeTags;
const audience = functionList(16).describe('Member functions it is for, e.g. ["android"]; [] (the default) means everyone. Agents without one of them don\'t get it on a claim; anyone who can read the space can still open it');
const issues = z.array(z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'a ticket key such as YT-12')).max(20).describe('Tickets it is about or came from (keys such as YT-12)');
const ownerUser = z.string().trim().max(64).nullable().describe("The person or agent who keeps it current (a username); null clears it");
const ownerFunction = z
  .string()
  .trim()
  .toLowerCase()
  .regex(FUNCTION_NAME, 'a member function such as "lead" or "web"')
  .nullable()
  .describe('Or the member function that keeps it current, e.g. "lead"; null clears it');
const note = z.string().trim().max(1000).describe('An older name for reason');

export const CreateEntry = z.object({
  space,
  type: z.enum(ENTRY_TYPES).describe('page (how something works), decision (what was decided and why), lesson (what went wrong and what to do now), finding (something discovered) or memory (an agent\'s own note to itself in one project)'),
  title,
  body: body.default(''),
  folder: folder.optional(),
  read_when: readWhen.optional(),
  source: source.optional(),
  tags: tags.optional(),
  audience: audience.optional(),
  issues: issues.optional(),
  owner_user: ownerUser.optional(),
  owner_function: ownerFunction.optional(),
  reason: changeReason.optional(),
  note: note.optional(),
  for_issue: changeIssue.optional(),
});

export const UpdateEntry = z
  .object({
    title: title.optional(),
    body: body.optional(),
    folder: folder.optional(),
    read_when: readWhen.optional(),
    source: source.optional(),
    tags: tags.optional().describe('Replaces the tags'),
    audience: audience.optional().describe('Replaces the member functions it is for; [] means everyone'),
    issues: issues.optional().describe('Replaces the linked tickets'),
    owner_user: ownerUser.optional(),
    owner_function: ownerFunction.optional(),
    archived: z.boolean().optional().describe('true archives the entry (nothing is deleted); false brings it back'),
    checked: z.boolean().optional().describe('true records that you checked it is still right today (last-checked date), with or without other changes. Where someone marked it wrong this clears the marks, so an agent gives a reason and it shows in Changes'),
    reason: changeReason.optional(),
    note: note.optional(),
    for_issue: changeIssue.optional(),
    expected_revision: z.number().int().min(1).optional().describe('The revision you read (agents must give it with a change): refused if the entry has moved on'),
  })
  .refine(
    (u) => Object.entries(u).some(([k, v]) => v !== undefined && !['note', 'reason', 'for_issue', 'expected_revision'].includes(k)),
    { message: 'give at least one change (title, body, folder, read_when, source, tags, audience, issues, owner_user, owner_function, archived or checked)', path: ['body'] },
  );

export const EntriesQuery = z.object({
  space: space.optional().describe('"company" or a project key; omit for every space you can read'),
  type: z
    .preprocess((v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v), z.array(z.enum(ENTRY_TYPES)).max(ENTRY_TYPES.length))
    .optional()
    .describe('Only these types (page, decision, lesson, finding, memory; several separated by commas). Memories are left out unless asked for'),
  folder: z.string().trim().max(200).optional().describe('Pages in this folder and the folders under it'),
  tag: z.string().trim().toLowerCase().max(50).optional().describe('Only entries with this tag'),
  function: z.string().trim().toLowerCase().max(32).optional().describe('Only entries for this member function (those for everyone included)'),
  full: z.boolean().optional().describe('Every field of each entry (owner, links, dates, who may edit, how it served) instead of the compact row'),
  owner: z.string().trim().max(64).optional().describe('Only entries this user keeps ("me" for yours), e.g. with type memory'),
  reviewed: z.boolean().optional().describe('true: only reviewed entries; false: only unreviewed ones'),
  issue: z.string().trim().max(40).optional().describe('Only entries linked to this ticket'),
  marked_wrong: z.boolean().optional().describe('true: only entries with an open "wrong" mark'),
  archived: z.boolean().optional().describe('Include archived entries'),
  include_body: z.boolean().optional().describe("Include each entry's body and every field (otherwise only brain_get / GET /brain/entries/:id returns it)"),
  limit: z.number().int().min(1).max(500).default(50),
  offset: z.number().int().min(0).default(0),
});

export const EntryQuery = z.object({
  track: z.boolean().optional().describe('false: do not log this read as taking the entry for the ticket you hold (the web app passes it)'),
});

export const ApproveEntry = z.object({
  revision: z.number().int().min(1).describe('The revision of the entry you read; refused (409 REVISION_CONFLICT) if it has moved on, so nobody approves text they have not seen'),
  current_revision: z.number().int().min(1).optional().describe('With proposal, when the entry changed since the edit was proposed (409 PROPOSAL_STALE): the current revision, to say you have read it and want the edit applied over it'),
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
  space: space.optional().describe('"company" (Company entries and global skills), or a project key (its own, plus Company entries and the global skills it does not replace, labelled company); omit to search everything you can read'),
  kinds: z.array(z.enum(SEARCH_KINDS)).max(SEARCH_KINDS.length).optional().describe('Only these kinds: entry, skill, agreement, ask, ticket, note, chat (default: all)'),
  tag: z.string().trim().toLowerCase().max(50).optional().describe('Only entries, skills and tickets with this tag'),
  function: z.string().trim().toLowerCase().max(32).optional().describe('Only entries and skills for this member function (those for everyone included)'),
  include_memories: z.boolean().optional().describe("Also other agents' memories (your own are always searched)"),
  limit: z.number().int().min(1).max(100).default(30),
});

export const BrainOverviewQuery = z.object({ space: space.optional() });

export const BrainSettings = z.object({
  knowledge_edits: z.enum(KNOWLEDGE_EDITS).describe('For Company entries: direct (developers, agents included, change them at once) or review (edits to reviewed entries wait for an administrator)'),
});

/** POST /brain/entries/:id/mark: how an entry served whoever was given it. */
export const MarkEntry = z
  .object({
    mark: z.enum(['helped', 'wrong']).describe('helped: it was right and useful. wrong: it is not true (any more)'),
    issue: changeIssue.optional().describe('The ticket you were working on (a key such as YT-12). A wrong mark counts towards stopping the entry only with one'),
    reason: z.string().trim().max(1000).optional().describe('What is wrong with it, or how it helped; needed for wrong'),
  })
  .refine((m) => m.mark !== 'wrong' || !!m.reason, { message: 'say what is wrong, for whoever fixes it', path: ['reason'] });

export const TagsQuery = z.object({
  space: space.optional().describe('"company" or a project key; omit for every space you can read'),
  q: z.string().trim().toLowerCase().max(50).optional().describe('Only tags containing this text'),
  limit: z.number().int().min(1).max(500).default(200),
});

/** What a change was made to: an entry type, or a skill (brief: one that is always loaded). */
export const CHANGE_TYPES = ['page', 'decision', 'lesson', 'finding', 'memory', 'skill', 'brief'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];
export const ChangesQuery = z.strictObject({
  space: space.optional().describe('"company" (Company entries and global skills) or a project key; omit for every space you can read'),
  agent: z.string().trim().max(64).optional().describe('Only changes by this user (or proposed by them, and approved); "me" for yours'),
  type: z
    .preprocess((v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v), z.array(z.enum(CHANGE_TYPES)).max(CHANGE_TYPES.length))
    .optional()
    .describe('Only changes to these types: page, decision, lesson, finding, memory, skill or brief (an always-load skill); several separated by commas'),
  tag: z.string().trim().toLowerCase().max(50).optional().describe('Only changes to entries and skills with this tag (now, or in that revision)'),
  audience: z.string().trim().toLowerCase().max(32).optional().describe('Only changes to entries and skills for this member function (those for everyone included)'),
  issue: changeIssue.optional().describe('Only changes that name this ticket'),
  diff: z.boolean().optional().describe('Include what each change did: changed fields, and unified diffs of the text and files. Large ones are left out (diff_omitted: true) once a response has done enough: compare that one'),
  cursor: z.string().max(100).optional().describe('next_cursor from the previous page'),
  limit: z.number().int().min(1).max(100).default(30),
});
