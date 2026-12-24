import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JWTVerifyGetKey } from 'jose';
import { z, ZodError, type ZodType } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { DB } from './db.js';
import { DfError } from './errors.js';
import { Service, idemKey, type Actor, type IdemKey } from './service.js';
import { WithStatus } from './chat.js';
import { INBOX_HEADER } from './comms.js';
import type { ChatEvent } from './chathub.js';
import { buildMcpServer, parseInbox, type Caller } from './mcp.js';
import * as S from './schemas.js';
import { VERSION } from './version.js';
import { FactoryService } from './factory.js';
import * as G from './git/schemas.js';
import * as R from './runs/schemas.js';
import * as P from './proposal-schemas.js';
import * as B from './brain-schemas.js';
import type { GitOptions } from './git/service.js';
import { GitHub, githubFromEnv } from './github.js';
import { OidcVerifier, oidcConfigFromEnv, type OidcConfig } from './oidc.js';
import { MAX_ATTACHMENTS_PER_TARGET, type AttachmentKind } from './attachments.js';
import { FileStore, INLINE_IMAGES, TooLarge, cleanFilename, previewImage, processImage, sniff } from './filestore.js';
import { FailureLock, IpBlocks, WindowCounter, clientIp, clientIpModeFromEnv, ipKey, limitConfigFromEnv, type ClientIpMode, type LimitConfig } from './ratelimit.js';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';
interface Ctx {
  actor: Actor;
  params: Record<string, string>;
  body: any;
  query: any;
  idem?: IdemKey;
  /** The bearer token as sent (only for linking git credentials to the token that asked for them). */
  token?: string;
}
interface Route {
  method: Method;
  url: string;
  summary: string;
  tag: string;
  body?: ZodType;
  query?: ZodType;
  status?: number;
  /** false: the call reads or clears the inbox itself, so it never carries the inbox notice (DF-41). */
  inbox?: false;
  run: (svc: Service, c: Ctx) => unknown;
}

const LIST_KEYS = new Set(['status', 'exclude_tags', 'type', 'kinds']);
const BOOL_KEYS = new Set(['live', 'open', 'claimed', 'include_subprojects', 'blocked', 'ready', 'all', 'archived', 'include_body', 'raw', 'include_archived', 'refresh', 'preview', 'track', 'reviewed', 'diff', 'marked_wrong', 'full', 'include_memories']);
const NUM_KEYS = new Set(['limit', 'offset', 'after', 'before', 'days', 'revision']);

/** Turn query-string values into the types the shared schemas expect. */
function coerceQuery(raw: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const val = Array.isArray(v) ? v.join(',') : v;
    if (typeof val !== 'string') out[k] = val;
    else if (LIST_KEYS.has(k)) out[k] = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (BOOL_KEYS.has(k)) out[k] = val === 'true' ? true : val === 'false' ? false : val;
    else if (NUM_KEYS.has(k) && /^\d+$/.test(val)) out[k] = Number(val);
    else out[k] = val;
  }
  return out;
}

export const ROUTES: Route[] = [
  // identity
  { method: 'POST', url: '/client-errors', tag: 'identity', summary: 'Report an error seen in the web app; where the server reports its own failures (DRAGONFLY_SELF_REPORT) it becomes a ticket there, deduplicated and rate-limited. Any signed-in user', body: S.ClientError, status: 202, run: (s, c) => s.selfReport.clientError(c.actor, c.body) },
  { method: 'GET', url: '/me', tag: 'identity', summary: 'Who am I: user, scopes and project roles', run: (s, c) => s.me(c.actor) },
  { method: 'GET', url: '/users', tag: 'identity', summary: 'List users (for assigning handlers)', run: (s, c) => ({ users: s.listUsers(c.actor) }) },
  { method: 'POST', url: '/users', tag: 'identity', summary: 'Create a user (admin)', body: S.CreateUser, status: 201, run: (s, c) => s.createUser(c.actor, c.body) },
  { method: 'GET', url: '/tokens', tag: 'identity', summary: 'List your API tokens (never the secrets)', run: (s, c) => ({ tokens: s.listTokens(c.actor) }) },
  { method: 'POST', url: '/tokens', tag: 'identity', summary: 'Create an API token; the secret is shown once', body: S.CreateToken, status: 201, run: (s, c) => s.createToken(c.actor, c.body) },
  { method: 'POST', url: '/tokens/:id/revoke', tag: 'identity', summary: 'Revoke a token', run: (s, c) => s.revokeToken(c.actor, Number(c.params.id)) },
  // projects
  { method: 'GET', url: '/projects', tag: 'projects', summary: 'List projects you can see', run: (s, c) => ({ projects: s.listProjects(c.actor) }) },
  { method: 'POST', url: '/projects', tag: 'projects', summary: 'Create a project (admin)', body: S.CreateProject, status: 201, run: (s, c) => s.createProject(c.actor, c.body) },
  { method: 'GET', url: '/projects/:key', tag: 'projects', summary: 'Project details: categories, versions, members, vocabulary, flow (WIP limits per column, Ready gate), working agreement, skills, Definition of Done and sign-off settings', run: (s, c) => s.getProject(c.actor, c.params.key!) },
  { method: 'PATCH', url: '/projects/:key', tag: 'projects', summary: 'Update a project, its flow settings (WIP limits, wip_mode, require_ready), working agreement, Definition of Done (done) or sign-off tags and categories (signoff) (manager)', body: S.UpdateProject, run: (s, c) => s.updateProject(c.actor, c.params.key!, c.body) },
  { method: 'PUT', url: '/projects/:key/members', tag: 'projects', summary: 'Add a member, or change their role or functions (manager)', body: S.SetMember, run: (s, c) => ({ members: s.setMember(c.actor, c.params.key!, c.body) }) },
  { method: 'POST', url: '/projects/:key/categories', tag: 'projects', summary: 'Add a category (manager)', body: S.AddCategory, status: 201, run: (s, c) => ({ categories: s.addCategory(c.actor, c.params.key!, c.body) }) },
  { method: 'POST', url: '/projects/:key/versions', tag: 'projects', summary: 'Add a version (manager)', body: S.AddVersion, status: 201, run: (s, c) => ({ versions: s.addVersion(c.actor, c.params.key!, c.body) }) },
  { method: 'PATCH', url: '/projects/:key/versions/:name', tag: 'projects', summary: 'Update or release a version (manager)', body: S.UpdateVersion, run: (s, c) => ({ versions: s.updateVersion(c.actor, c.params.key!, c.params.name!, c.body) }) },
  { method: 'GET', url: '/projects/:key/roadmap', tag: 'reports', summary: 'Unreleased versions and the tickets targeting them', run: (s, c) => s.roadmap(c.actor, c.params.key!) },
  { method: 'GET', url: '/projects/:key/changelog', tag: 'reports', summary: 'Released versions and the tickets fixed in them', run: (s, c) => s.changelog(c.actor, c.params.key!) },
  { method: 'GET', url: '/factory', tag: 'reports', summary: "The Factory view of a project: the queue, agent loops and their phase, the review gate, what is ready to push, in a pull request, merged and shipped (GitHub, read-only), lessons and self-healing. Each stage has status live, offline or not_built with a reason", query: S.FactoryQuery, run: (s, c) => s.factory.state(c.actor, c.query.project, c.query) },
  { method: 'GET', url: '/summary', tag: 'reports', summary: 'Counts by status, severity, handler and project', query: S.SummaryQuery, run: (s, c) => s.summary(c.actor, c.query.project) },
  // issues
  { method: 'GET', url: '/issues', tag: 'issues', summary: 'Search tickets', query: S.SearchFilters, run: (s, c) => s.searchIssues(c.actor, c.query) },
  { method: 'POST', url: '/issues', tag: 'issues', summary: 'Report a ticket; deduplicates by fingerprint. Honours Idempotency-Key.', body: S.ReportIssue, status: 201, run: (s, c) => s.reportIssue(c.actor, c.body, c.idem) },
  { method: 'POST', url: '/issues/next', tag: 'agents', summary: 'Claim the most urgent open, unclaimed job matching a filter: work, or a review of work you did not do', body: S.NextIssue, run: (s, c) => s.git.afterClaim(c.actor, s.nextIssue(c.actor, c.body) as any) },
  { method: 'GET', url: '/issues/:ref', tag: 'issues', summary: 'Get a ticket with notes, links, tests, docs, watchers and history', run: (s, c) => s.getIssue(c.actor, c.params.ref!) },
  { method: 'PATCH', url: '/issues/:ref', tag: 'issues', summary: 'Update ticket fields (not status: use /transition)', body: S.UpdateIssue, run: (s, c) => s.updateIssue(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/transition', tag: 'issues', summary: 'Change status through the workflow', body: S.Transition, run: (s, c) => s.transitionIssue(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/notes', tag: 'issues', summary: 'Add a note. Honours Idempotency-Key.', body: S.AddNote, status: 201, run: (s, c) => s.addNote(c.actor, c.params.ref!, c.body, c.idem) },
  { method: 'POST', url: '/issues/:ref/attachments', tag: 'attachments', summary: 'Attach your uploads to the ticket itself (reporter or higher). Honours Idempotency-Key.', body: S.AttachFiles, status: 201, run: (s, c) => s.attachToIssue(c.actor, c.params.ref!, c.body, c.idem) },
  { method: 'GET', url: '/issues/:ref/recall', tag: 'agents', summary: "What the project already learned that bears on a ticket: its fixed tickets about the same things, each with its latest fix note and lessons, Brain entries for your functions (each with its trust) and lesson notes from other tickets: the strongest matches in full (limit, default 3, of every kind together), and an index of the rest. Matches on any of the summary's words, rare ones weighing more", query: S.RecallQuery, run: (s, c) => s.recall.forIssue(c.actor, c.params.ref!, c.query.limit) },
  { method: 'GET', url: '/recall', tag: 'agents', summary: 'Recall for free text in a project (see /issues/{ref}/recall)', query: S.RecallTextQuery, run: (s, c) => s.recall.forText(c.actor, c.query.project, c.query.text, c.query.limit) },
  { method: 'GET', url: '/issues/:ref/timeline', tag: 'issues', summary: "Everything on a ticket in one list: notes, field changes, test runs, docs and its chat thread's messages; paged with ?cursor=<next_cursor>", query: S.TimelineQuery, run: (s, c) => s.timeline(c.actor, c.params.ref!, c.query) },
  { method: 'GET', url: '/issues/:ref/thread', tag: 'chat', summary: "The ticket's chat thread (in its project's channel) with recent replies, or thread: null when nobody has started one", query: S.IssueThreadQuery, run: (s, c) => s.chat.issueThread(c.actor, c.params.ref!, false, c.query.limit) },
  { method: 'POST', url: '/issues/:ref/thread', tag: 'chat', summary: "Get or start the ticket's chat thread (201 when started); reply with POST /chat/channels/:channel/messages and parent_id = thread.root.id", query: S.IssueThreadQuery, status: 201, run: (s, c) => { const out = s.chat.issueThread(c.actor, c.params.ref!, true, c.query.limit); return new WithStatus(out.created ? 201 : 200, out); } },
  { method: 'GET', url: '/issues/:ref/chat', tag: 'chat', summary: 'Chat messages that mention the ticket key, newest first, from channels you can see', query: S.IssueChatQuery, run: (s, c) => s.chat.issueChat(c.actor, c.params.ref!, c.query.limit) },
  { method: 'GET', url: '/issues/:ref/tests', tag: 'verification', summary: "A ticket's tests with every run (newest first) and its verification state", run: (s, c) => s.listTests(c.actor, c.params.ref!) },
  { method: 'POST', url: '/issues/:ref/tests', tag: 'verification', summary: 'Record a test run that verifies the fix; the first run of a name creates the test. Honours Idempotency-Key.', body: S.RecordTest, status: 201, run: (s, c) => s.recordTest(c.actor, c.params.ref!, c.body, c.idem) },
  { method: 'POST', url: '/issues/:ref/tests/retire', tag: 'verification', summary: 'Retire a test so it no longer counts toward verification (or restore it)', body: S.RetireTest, run: (s, c) => s.retireTest(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/docs', tag: 'verification', summary: 'Link documentation written or updated for the ticket. Honours Idempotency-Key.', body: S.AddDoc, status: 201, run: (s, c) => s.addDoc(c.actor, c.params.ref!, c.body, c.idem) },
  { method: 'POST', url: '/issues/:ref/review', tag: 'agents', summary: 'Ask for a review of the work on an assigned ticket (developer): it moves to review and your claim is released', body: S.RequestReview, run: (s, c) => s.requestReview(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/review/submit', tag: 'agents', summary: "Approve (resolves the ticket) or request changes (back to assigned) on a ticket in review; the work's author can't", body: S.SubmitReview, run: (s, c) => s.submitReview(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/signoff', tag: 'agents', summary: "Ask a person to approve resolving or closing a ticket that needs sign-off (its tags or category are on the project's list)", body: S.RequestSignoff, run: (s, c) => s.requestSignoff(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/signoff/decide', tag: 'agents', summary: "Approve or decline a ticket's sign-off (a person who manages the project; never an agent)", body: S.DecideSignoff, run: (s, c) => s.decideSignoff(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/claim', tag: 'agents', summary: "Claim (or renew) a ticket for a lease period. Where the project has a repo, the ticket's branch is made (from the default branch) and repo says where it is", body: S.Claim, run: (s, c) => s.git.afterClaim(c.actor, s.claim(c.actor, c.params.ref!, c.body) as any, c.body.repo) },
  { method: 'POST', url: '/issues/:ref/release', tag: 'agents', summary: 'Release your claim, optionally with a handoff note', body: S.Release, run: (s, c) => s.release(c.actor, c.params.ref!, c.body) },
  { method: 'POST', url: '/issues/:ref/links', tag: 'issues', summary: 'Link to another ticket', body: S.Link, status: 201, run: (s, c) => s.link(c.actor, c.params.ref!, c.body) },
  { method: 'PUT', url: '/issues/:ref/watch', tag: 'issues', summary: 'Start or stop watching a ticket', body: z.object({ watching: z.boolean() }), run: (s, c) => s.watch(c.actor, c.params.ref!, c.body.watching) },
  // feeds
  { method: 'GET', url: '/waiting', tag: 'agents', summary: 'What waits on you, with `top` (the few to do first, ranked by priority, severity, what they unblock and how long they have waited): open asks to you (not snoozed), sign-offs you can approve, feedback tickets you reported or handle or tagged owner-<you> (needs-hands / needs-human where you manage) with no open ask, reviews in projects you manage, unread @mentions in chat and ticket notes', query: S.WaitingQuery, run: (s, c) => s.waitingOnMe(c.actor, c.query) },
  // how agents communicate (src/comms.ts, DF-41)
  { method: 'GET', url: '/check-in', inbox: false, tag: 'agents', summary: 'What an agent needs at the start of a session and between tickets: who you are and your role and functions, unread mentions, DMs and note mentions, asks you made (answered and open), tickets you hold or handle, reviews you could do, the Waiting on you total (people), skills changed since you last loaded them and your briefs, and suggested next steps', query: S.CheckInQuery, run: (s, c) => s.comms.checkIn(c.actor, c.query) },
  { method: 'GET', url: '/inbox', inbox: false, tag: 'agents', summary: 'Everything unread for you: chat mentions, direct messages, note mentions, asks to you and answers to your asks, with a one-paragraph summary (dfly inbox)', query: S.InboxQuery, run: (s, c) => s.comms.unread(c.actor, c.query) },
  // asks: one question to one person on a ticket (src/asks.ts)
  { method: 'POST', url: '/issues/:ref/asks', tag: 'asks', summary: 'Ask one person one question about a ticket (updater): it moves to feedback, your claim is released, and they are told in its chat thread. One open ask per ticket', body: S.AskPerson, status: 201, run: (s, c) => s.asks.create(c.actor, c.params.ref!, c.body) },
  { method: 'GET', url: '/issues/:ref/asks', tag: 'asks', summary: "A ticket's asks, oldest first, with their answers", run: (s, c) => s.asks.listForIssue(c.actor, c.params.ref!) },
  { method: 'GET', url: '/asks', tag: 'asks', summary: 'Asks to you (default), ?to=<user|me> or ?asked_by=<user|me>; ?state=open (default), answered, withdrawn, declined, closed or all', query: S.AsksQuery, run: (s, c) => s.asks.list(c.actor, c.query) },
  { method: 'POST', url: '/asks/:id/answer', tag: 'asks', summary: 'Answer an ask (the person asked, or a person who manages the project; never an agent): saved as a note, and the ticket goes back to its status before the ask', body: S.AnswerAsk, run: (s, c) => s.asks.answer(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/asks/:id/withdraw', tag: 'asks', summary: 'Withdraw an ask (who asked, or a project manager); the ticket goes back to its status before the ask', body: S.WithdrawAsk, run: (s, c) => s.asks.withdraw(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/asks/:id/snooze', tag: 'asks', summary: 'Not now: hide an ask from your Waiting on you until a time (the person asked); until null shows it again', body: S.SnoozeAsk, run: (s, c) => s.asks.snooze(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/asks/:id/decline', tag: 'asks', summary: 'Not mine: send an ask back with a reason (the person asked); the ticket goes back and the asker is told', body: S.DeclineAsk, run: (s, c) => s.asks.decline(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/mentions/read', inbox: false, tag: 'asks', summary: 'Mark your @mentions in ticket notes read: by note_ids, or every one in a ticket (issue)', body: S.MentionsRead, run: (s, c) => s.asks.markRead(c.actor, c.body) },
  { method: 'GET', url: '/events', tag: 'agents', summary: 'Event feed; poll with ?after=<next_after>, or read newest first with ?order=desc&before=<next_before>', query: S.EventsQuery, run: (s, c) => s.events(c.actor, c.query) },
  { method: 'GET', url: '/queries', tag: 'issues', summary: 'Your saved queries', run: (s, c) => ({ queries: s.listQueries(c.actor) }) },
  { method: 'PUT', url: '/queries/:name', tag: 'issues', summary: 'Save a named search query', body: S.SaveQuery, run: (s, c) => s.saveQuery(c.actor, c.params.name!, c.body.query) },
  // attachments (upload: POST /api/v1/attachments with the raw file; bytes: GET /api/v1/attachments/:id/content)
  { method: 'GET', url: '/attachments/:id', tag: 'attachments', summary: 'An attachment you can see: metadata and fresh signed URLs', run: (s, c) => s.attachments.get(c.actor, c.params.id!) },
  { method: 'POST', url: '/attachments/:id/hide', tag: 'attachments', summary: 'Remove (hide) an attached file, or show it again with hidden=false (uploader, project manager or admin)', body: S.HideAttachment, run: (s, c) => s.attachments.hide(c.actor, c.params.id!, c.body.hidden) },
  // skills
  { method: 'GET', url: '/skills', tag: 'skills', summary: 'Skills you can read: global ones and those of your projects (?project=KEY: the skills that apply to you there; audience=all for every one), with usage counts', query: S.SkillsQuery, run: (s, c) => s.skills.list(c.actor, c.query) },
  { method: 'GET', url: '/skills/pull', tag: 'skills', summary: 'For dfly sync: the skills that apply to you in a project, with bodies and file contents (recorded as sync pulls)', query: S.SkillPullQuery, run: (s, c) => s.skills.pull(c.actor, c.query.project) },
  { method: 'POST', url: '/skills', tag: 'skills', summary: 'Create a skill: global (administrators) or for a project (its managers; where knowledge_edits is direct, its developers, for everyone or one of their own functions)', body: S.CreateSkill, status: 201, run: (s, c) => s.skills.create(c.actor, c.body) },
  { method: 'GET', url: '/skills/:id', tag: 'skills', summary: 'A skill with its body and file list (recorded as a load); ?file=PATH returns one file instead', query: S.SkillGetQuery, run: (s, c) => s.skills.load(c.actor, Number(c.params.id), c.query) },
  { method: 'PATCH', url: '/skills/:id', tag: 'skills', summary: 'Edit a skill, or archive it (archived: true); every revision is kept. Agents give a reason and expected_revision', body: S.UpdateSkill, run: (s, c) => s.skills.update(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/skills/:id/revisions', tag: 'skills', summary: "A skill's revisions, newest first", run: (s, c) => s.skills.revisions(c.actor, Number(c.params.id)) },
  { method: 'GET', url: '/skills/:id/compare', tag: 'skills', summary: 'What changed between two revisions of a skill (?from=1&to=3; to defaults to the current one): description, audience, tags, and diffs of the instructions and files', query: S.CompareRevisions, run: (s, c) => s.skills.compare(c.actor, Number(c.params.id), c.query) },
  { method: 'POST', url: '/skills/:id/revert', tag: 'skills', summary: "Bring back an earlier revision of a skill, its files included, as a new revision (who may edit the skill). Agents give a reason and expected_revision", body: S.RevertRevision, run: (s, c) => s.skills.revert(c.actor, Number(c.params.id), c.body) },
  // skill change proposals (DF-45): anyone who can read the scope proposes; a person who may write it decides
  { method: 'POST', url: '/skills/proposals', tag: 'skills', summary: 'Propose a skill change (create, edit, archive or merge) with a reason and evidence tickets; a person who may write the skills decides', body: P.ProposeSkillChange, status: 201, run: (s, c) => s.proposals.propose(c.actor, c.body) },
  { method: 'GET', url: '/skills/proposals', tag: 'skills', summary: 'Skill change proposals you can see (default: open ones); ?project=KEY, ?state=, ?skill=ID', query: P.ProposalsQuery, run: (s, c) => s.proposals.list(c.actor, c.query) },
  { method: 'GET', url: '/skills/proposals/:id', tag: 'skills', summary: 'One proposal, with a unified diff of description, body and files against the skill as it is now', run: (s, c) => s.proposals.get(c.actor, c.params.id!) },
  { method: 'POST', url: '/skills/proposals/:id/approve', tag: 'skills', summary: 'Approve a proposal (people who may write the skills; never agents): applies it as a new revision by you, optionally with your edits', body: P.ApproveProposal, run: (s, c) => s.proposals.approve(c.actor, c.params.id!, c.body) },
  { method: 'POST', url: '/skills/proposals/:id/reject', tag: 'skills', summary: 'Reject a proposal with a reason (people who may write the skills; never agents)', body: P.RejectProposal, run: (s, c) => s.proposals.reject(c.actor, c.params.id!, c.body) },
  { method: 'POST', url: '/skills/proposals/:id/withdraw', tag: 'skills', summary: 'Withdraw your own open proposal', body: P.WithdrawProposal, run: (s, c) => s.proposals.withdraw(c.actor, c.params.id!, c.body ?? {}) },
  // the Brain (DF-55): entries in the Company space or a project's space, their review, and one search over everything
  { method: 'GET', url: '/brain', tag: 'brain', summary: 'The Brain at a glance: every space you can read (company, then projects) with entry counts by type, ticket lessons, unreviewed entries, open proposals, and whether you may write or review there', query: B.BrainOverviewQuery, run: (s, c) => s.brain.overview(c.actor, c.query) },
  { method: 'GET', url: '/brain/search', tag: 'brain', summary: 'One search over everything you can read: Brain entries, skills, working agreements, asks and their answers, tickets, notes (private ones only for developers and their author) and chat. Each hit names its kind, its source (a link) and its trust: reviewed, unreviewed, curated or record', query: B.BrainSearchQuery, run: (s, c) => s.brain.search(c.actor, c.query) },
  { method: 'GET', url: '/brain/entries', tag: 'brain', summary: 'Brain entries you can read (?space=company|KEY, type, folder, tag, function, owner, reviewed, issue; memories only with type=memory); with type=lesson, also the lesson notes on tickets (ticket_lessons)', query: B.EntriesQuery, run: (s, c) => s.brain.list(c.actor, c.query) },
  { method: 'POST', url: '/brain/entries', tag: 'brain', summary: "Save a Brain entry (page, decision, lesson or finding) in the Company space or a project's space (developers; Company: a developer on any project). Entries by anyone but a reviewer start unreviewed. Honours Idempotency-Key.", body: B.CreateEntry, status: 201, run: (s, c) => s.brain.create(c.actor, c.body, c.idem) },
  { method: 'GET', url: '/brain/entries/:id', tag: 'brain', summary: 'A Brain entry with its body, linked tickets and open proposals', query: B.EntryQuery, run: (s, c) => s.brain.get(c.actor, Number(c.params.id), c.query) },
  { method: 'PATCH', url: '/brain/entries/:id', tag: 'brain', summary: "Edit, archive or mark checked a Brain entry (a memory: its own agent, or a person who manages the project). A reviewer's edit applies at once, and so does a developer's where knowledge_edits is direct (the entry is then unreviewed); otherwise an edit to a reviewed entry waits as a proposal (applied: false). Agents give a reason and expected_revision", body: B.UpdateEntry, run: (s, c) => s.brain.update(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/brain/entries/:id/revisions', tag: 'brain', summary: "A Brain entry's revisions, newest first", run: (s, c) => s.brain.revisions(c.actor, Number(c.params.id)) },
  { method: 'GET', url: '/brain/entries/:id/compare', tag: 'brain', summary: 'What changed between two revisions of an entry (?from=1&to=3; to defaults to the current one)', query: S.CompareRevisions, run: (s, c) => s.brain.compare(c.actor, Number(c.params.id), c.query) },
  { method: 'POST', url: '/brain/entries/:id/revert', tag: 'brain', summary: 'Bring back an earlier revision of an entry as a new revision (a proposal where your edit would be one). Agents give a reason and expected_revision', body: S.RevertRevision, run: (s, c) => s.brain.revert(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/brain/entries/:id/mark', tag: 'brain', summary: 'Say how an entry you were given served: helped, or wrong with what is wrong (developers). Two wrong marks stop recall handing it out until someone edits or checks it', body: B.MarkEntry, run: (s, c) => s.brain.mark(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/brain/lessons/:id/restore', tag: 'brain', summary: 'Bring back a lesson note that a later one on its ticket replaced (developers): it is handed out again and the later one is not. Agents give a reason, and leave a person\'s lesson alone', body: S.RestoreLesson, run: (s, c) => s.restoreLesson(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/brain/changes', tag: 'brain', summary: 'Every change to the skills, briefs, memories and entries you can read, and every lesson note replaced, newest first: who, when, why and for which ticket; ?space=company|KEY, agent, type, tag, issue; diff=true adds what each one changed', query: B.ChangesQuery, run: (s, c) => s.knowledge.changes(c.actor, c.query) },
  { method: 'GET', url: '/brain/tags', tag: 'brain', summary: 'Tags in use on the entries, skills and tickets you can read, with counts', query: B.TagsQuery, run: (s, c) => s.knowledge.tags(c.actor, c.query) },
  { method: 'PATCH', url: '/brain/settings', tag: 'brain', summary: "The Company space's knowledge_edits: direct or review (administrators, never agents). A project's is on PATCH /projects/:key", body: B.BrainSettings, run: (s, c) => s.knowledge.setCompany(c.actor, c.body) },
  { method: 'POST', url: '/brain/entries/:id/approve', tag: 'brain', summary: 'Approve a Brain entry as it is, or one of its proposals (applied as a new revision). Reviewers only: people who manage the project, or administrators for the Company space; never agents', body: B.ApproveEntry, run: (s, c) => s.brain.approve(c.actor, Number(c.params.id), c.body ?? {}) },
  { method: 'GET', url: '/brain/proposals', tag: 'brain', summary: 'Proposed edits to Brain entries you can see (default: open ones), each with what it changes and whether you may decide it', query: B.BrainProposalsQuery, run: (s, c) => s.brain.proposals(c.actor, c.query) },
  { method: 'POST', url: '/brain/proposals/:id/reject', tag: 'brain', summary: 'Reject a proposed edit with a reason (reviewers only)', body: B.RejectProposal, run: (s, c) => s.brain.reject(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/brain/proposals/:id/withdraw', tag: 'brain', summary: 'Withdraw your own open proposal', body: B.WithdrawProposal, run: (s, c) => s.brain.withdraw(c.actor, Number(c.params.id), c.body ?? {}) },
  // chat (live updates: GET /api/v1/chat/stream, Server-Sent Events)
  { method: 'GET', url: '/chat/channels', tag: 'chat', summary: 'Channels and DMs you have joined (?all=true adds visible channels you have not; ?archived=true includes archived)', query: S.ChatChannelsQuery, run: (s, c) => s.chat.listChannels(c.actor, c.query) },
  { method: 'POST', url: '/chat/channels', tag: 'chat', summary: 'Create a channel (workspace: any user; project channel: developer or higher)', body: S.CreateChannel, status: 201, run: (s, c) => s.chat.createChannel(c.actor, c.body) },
  { method: 'GET', url: '/chat/channels/:channel', tag: 'chat', summary: 'A channel with its members', run: (s, c) => s.chat.getChannel(c.actor, c.params.channel!) },
  { method: 'PATCH', url: '/chat/channels/:channel', tag: 'chat', summary: 'Rename, set the topic, archive or unarchive (creator, project manager or admin)', body: S.UpdateChannel, run: (s, c) => s.chat.updateChannel(c.actor, c.params.channel!, c.body) },
  { method: 'POST', url: '/chat/channels/:channel/join', tag: 'chat', summary: 'Join a channel', run: (s, c) => s.chat.joinChannel(c.actor, c.params.channel!) },
  { method: 'POST', url: '/chat/channels/:channel/leave', tag: 'chat', summary: 'Leave a channel (not a DM)', run: (s, c) => s.chat.leaveChannel(c.actor, c.params.channel!) },
  { method: 'POST', url: '/chat/dms', tag: 'chat', summary: 'Get or create the direct message with these users (200 existing, 201 new)', body: S.OpenDm, status: 201, run: (s, c) => s.chat.openDm(c.actor, c.body) },
  { method: 'GET', url: '/chat/channels/:channel/messages', inbox: false, tag: 'chat', summary: 'Top-level messages, oldest first; page back with ?before=<id>, poll with ?after=<id>', query: S.ChatMessagesQuery, run: (s, c) => s.chat.listMessages(c.actor, c.params.channel!, c.query) },
  { method: 'POST', url: '/chat/channels/:channel/messages', tag: 'chat', summary: 'Post a message or thread reply (parent_id); joins the channel. Honours Idempotency-Key.', body: S.PostMessage, status: 201, run: (s, c) => s.chat.postMessage(c.actor, c.params.channel!, c.body, c.idem) },
  { method: 'POST', url: '/chat/channels/:channel/read', inbox: false, tag: 'chat', summary: 'Move your read marker forward (it never moves back)', body: S.MarkRead, run: (s, c) => s.chat.markRead(c.actor, c.params.channel!, c.body) },
  { method: 'GET', url: '/chat/messages/:id/thread', inbox: false, tag: 'chat', summary: 'A thread: its root message and every reply, oldest first', run: (s, c) => s.chat.getThread(c.actor, Number(c.params.id)) },
  { method: 'PATCH', url: '/chat/messages/:id', tag: 'chat', summary: 'Edit your own message; the previous body is kept', body: S.EditMessage, run: (s, c) => s.chat.editMessage(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/chat/messages/:id/edits', tag: 'chat', summary: "A message's earlier bodies, oldest first", run: (s, c) => s.chat.listEdits(c.actor, Number(c.params.id)) },
  { method: 'PUT', url: '/chat/messages/:id/reactions', tag: 'chat', summary: 'Add or remove your reaction (fixed emoji set)', body: S.React, run: (s, c) => s.chat.react(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/chat/inbox', inbox: false, tag: 'chat', summary: 'Messages addressed to you: mentions (unread first) and DMs with unread messages', query: S.ChatInboxQuery, run: (s, c) => s.chat.inbox(c.actor, c.query) },
  { method: 'GET', url: '/chat/search', tag: 'chat', summary: 'Search messages in channels you can see', query: S.ChatSearchQuery, run: (s, c) => s.chat.search(c.actor, c.query) },
  // version control (planning/version-control.md)
  { method: 'GET', url: '/git/connections', tag: 'git', summary: 'Git host connections, their health and webhook deliveries in the last day (admin)', run: (s, c) => s.git.listConnections(c.actor) },
  { method: 'POST', url: '/git/connections/github/manifest', tag: 'git', summary: 'Start creating the GitHub App: returns the GitHub URL and the manifest to post there (admin)', body: G.ManifestStart, run: (s, c) => s.git.manifestStart(c.actor, c.body) },
  { method: 'POST', url: '/git/connections/:id/verify', tag: 'git', summary: "Re-check a connection: the app's installation, permissions granted and missing (admin)", run: (s, c) => s.git.verifyConnection(c.actor, Number(c.params.id)) },
  { method: 'GET', url: '/git/connections/:name/deliveries', tag: 'git', summary: 'Recent webhook deliveries and how each was processed (admin)', run: (s, c) => s.git.deliveries(c.actor, c.params.name!) },
  { method: 'POST', url: '/git/connections/:name/deliveries/:id/retry', tag: 'git', summary: 'Process a recorded delivery again (admin)', run: (s, c) => s.git.retryDelivery(c.actor, c.params.name!, Number(c.params.id)) },
  { method: 'GET', url: '/git/repos-available', tag: 'git', summary: 'Repositories the connection can reach, for linking to a project (managers)', query: z.object({ connection: z.string().optional(), cursor: z.string().optional() }), run: (s, c) => s.git.availableRepos(c.actor, c.query.connection, c.query.cursor) },
  { method: 'GET', url: '/git/identities', tag: 'git', summary: "People's logins on git hosts, so their reviews and comments there count as theirs (admin)", run: (s, c) => s.git.identities(c.actor) },
  { method: 'PUT', url: '/git/identities', tag: 'git', summary: "Set (or clear with login: null) a person's login on a git host (admin)", body: z.object({ username: z.string(), connection: z.string().optional(), login: z.string().regex(/^[A-Za-z0-9-]{1,39}$/).nullable() }), run: (s, c) => s.git.linkIdentity(c.actor, c.body) },
  { method: 'POST', url: '/git/credentials', tag: 'git', summary: 'A short-lived git credential for one repo (read: viewers; write: developers). dfly git-credential calls this for git', body: G.CredentialRequest, run: (s, c) => s.git.credential(c.actor, c.body, s.tokenIdFor(c.token)) },
  { method: 'GET', url: '/projects/:key/repos', tag: 'git', summary: "A project's repos: default branch, clone URL, settings, what the host can enforce", query: G.ReposQuery, run: (s, c) => s.git.listRepos(c.actor, c.params.key!, c.query.include_archived) },
  { method: 'POST', url: '/projects/:key/repos', tag: 'git', summary: 'Link a repository to the project (manager)', body: G.LinkRepo, status: 201, run: (s, c) => s.git.linkRepo(c.actor, c.params.key!, c.body) },
  { method: 'GET', url: '/repos/:id', tag: 'git', summary: 'One repo', run: (s, c) => s.git.getRepo(c.actor, Number(c.params.id)) },
  { method: 'PATCH', url: '/repos/:id', tag: 'git', summary: "Change a repo's settings, or archive it (manager)", body: G.UpdateRepo, run: (s, c) => s.git.updateRepo(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/repos/:id/branch-rules', tag: 'git', summary: "Protect the default branch on the host (no deletes, no force pushes, changes only, the Dragonfly check required). preview: true shows what would be set (manager)", body: G.BranchRulesApply, run: (s, c) => s.git.branchRules(c.actor, Number(c.params.id), c.body.preview) },
  { method: 'GET', url: '/repos/:id/branches', tag: 'git', summary: 'Branches with the ticket each belongs to, its claim and change, and flags (ticket done, unclaimed)', query: z.object({ cursor: z.string().optional() }), run: (s, c) => s.git.listBranches(c.actor, Number(c.params.id), c.query.cursor) },
  { method: 'POST', url: '/repos/:id/branches/archive', tag: 'git', summary: "Archive a branch: its tip is kept under an archive ref and the branch is removed (developer)", body: z.object({ branch: z.string().min(1).max(250) }), run: (s, c) => s.git.archiveIssueBranch(c.actor, Number(c.params.id), c.body.branch) },
  { method: 'GET', url: '/repos/:id/commits', tag: 'git', summary: 'Commits on a ref (default branch) or path, newest first, with the tickets they name', query: G.ListQuery, run: (s, c) => s.git.listCommits(c.actor, Number(c.params.id), c.query) },
  { method: 'GET', url: '/repos/:id/commits/:sha', tag: 'git', summary: 'One commit: message, trailers, files with patches (paged), checks', query: z.object({ cursor: z.string().optional() }), run: (s, c) => s.git.getCommit(c.actor, Number(c.params.id), c.params.sha!, c.query.cursor) },
  { method: 'GET', url: '/repos/:id/compare', tag: 'git', summary: 'Compare two refs: commits and files', query: z.object({ base: z.string().min(1).max(250), head: z.string().min(1).max(250) }), run: (s, c) => s.git.compareBranch(c.actor, Number(c.params.id), c.query.base, c.query.head) },
  { method: 'GET', url: '/repos/:id/tree', tag: 'git', summary: 'A folder at a ref (default branch), folders first, with its README', query: G.FileQuery, run: (s, c) => s.git.tree(c.actor, Number(c.params.id), c.query) },
  { method: 'GET', url: '/repos/:id/blob', tag: 'git', summary: 'A file at a ref as text (up to 1 MB; binary files say so). Raw bytes: /repos/:id/raw', query: G.FileQuery, run: (s, c) => s.git.blob(c.actor, Number(c.params.id), c.query) },
  { method: 'GET', url: '/repos/:id/merge-queue', tag: 'git', summary: "The repo's merge queue: waiting and running jobs, and those finished in the last day", run: (s, c) => s.git.mergeQueue(c.actor, Number(c.params.id)) },
  { method: 'GET', url: '/changes', tag: 'git', summary: 'Changes (pull requests) you can see, with a status line each; waiting_on=me for those that need you', query: G.ChangesQuery, run: (s, c) => s.git.listChanges(c.actor, c.query) },
  { method: 'POST', url: '/issues/:ref/changes', tag: 'git', summary: "Open a change for the ticket's branch (developer); returns the existing one if it is open", body: G.OpenChange, status: 201, run: (s, c) => s.git.openChange(c.actor, c.params.ref!, c.body) },
  { method: 'GET', url: '/changes/:id', tag: 'git', summary: 'A change: its gate (what it waits for), heads, reviews, checks, merge jobs; refresh=true asks the host first', query: z.object({ refresh: z.boolean().optional() }), run: (s, c) => s.git.getChange(c.actor, Number(c.params.id), c.query.refresh) },
  { method: 'PATCH', url: '/changes/:id', tag: 'git', summary: 'Edit title, body, draft, or link it to a ticket', body: G.UpdateChange, run: (s, c) => s.git.updateChange(c.actor, Number(c.params.id), c.body) },
  { method: 'GET', url: '/changes/:id/files', tag: 'git', summary: "The change's files with patches (paged); against=<sha> compares two heads", query: G.ChangeFilesQuery, run: (s, c) => s.git.changeFiles(c.actor, Number(c.params.id), c.query) },
  { method: 'GET', url: '/changes/:id/commits', tag: 'git', summary: "The change's commits", run: (s, c) => s.git.changeCommits(c.actor, Number(c.params.id)) },
  { method: 'GET', url: '/changes/:id/comments', tag: 'git', summary: 'Comments, Dragonfly and host ones, with outdated and resolved flags', run: (s, c) => s.git.listComments(c.actor, Number(c.params.id)) },
  { method: 'POST', url: '/changes/:id/comments', tag: 'git', summary: 'Comment on the change, a file, or a line (also posted on the host)', body: G.ChangeComment, status: 201, run: (s, c) => s.git.comment(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/changes/:id/comments/:cid/resolve', tag: 'git', summary: 'Resolve (or reopen) a comment thread', body: G.ResolveComment, run: (s, c) => s.git.resolveComment(c.actor, Number(c.params.id), Number(c.params.cid), c.body.resolved) },
  { method: 'POST', url: '/changes/:id/merge', tag: 'git', summary: 'Queue the merge (developer). Refused with MERGE_BLOCKED until the gate passes; a person who manages the project can give override_reason', body: G.MergeChange, run: (s, c) => s.git.queueMerge(c.actor, Number(c.params.id), c.body) },
  { method: 'POST', url: '/changes/:id/close', tag: 'git', summary: 'Close the change without merging (author or manager)', body: G.CloseChange, run: (s, c) => s.git.closeChange(c.actor, Number(c.params.id), c.body.note) },
  { method: 'POST', url: '/changes/:id/recheck', tag: 'git', summary: 'Read the change and its checks from the host again and update the Dragonfly check', run: (s, c) => s.git.recheck(c.actor, Number(c.params.id)) },
  // agent runs (planning/agent-runner.md)
  { method: 'GET', url: '/runs', tag: 'runs', summary: 'Agent runs you can see, newest first (filters: project, issue, state, live, job); page with before=<next_before>', query: R.RunsQuery, run: (s, c) => s.runs.listRuns(c.actor, c.query) },
  { method: 'GET', url: '/runs/eligible', tag: 'runs', summary: "Tickets a run can start on now in a project (the server's eligibility rules), with free run slots", query: R.EligibleQuery, run: (s, c) => s.runs.eligibleIssues(c.actor, c.query.project) },
  { method: 'GET', url: '/runs/:id', tag: 'runs', summary: 'One run: state, phase, who started it and why, outcome, usage and cost', run: (s, c) => s.runs.getRun(c.actor, c.params.id!) },
  { method: 'GET', url: '/runs/:id/log', tag: 'runs', summary: "A run's log from a byte offset (developer); poll with offset=<next_offset> while it runs", query: R.LogQuery, run: (s, c) => s.runs.readLog(c.actor, c.params.id!, c.query) },
  { method: 'GET', url: '/runs/:id/context', tag: 'runs', summary: 'The brief (context pack) the run was given (developer)', run: (s, c) => s.runs.context(c.actor, c.params.id!) },
  { method: 'POST', url: '/runs/:id/cancel', tag: 'runs', summary: 'Stop a run: a queued one at once, a live one within a heartbeat (whoever started it, a project manager, or the assigner)', body: R.StopRun, run: (s, c) => s.runs.cancel(c.actor, c.params.id!, c.body.note) },
  { method: 'GET', url: '/issues/:ref/runs', tag: 'runs', summary: "A ticket's runs, whether a run can start on it now (and why not), and what you may do", run: (s, c) => s.runs.issueRuns(c.actor, c.params.ref!) },
  { method: 'POST', url: '/issues/:ref/runs', tag: 'runs', summary: 'Start an agent run on the ticket (people with developer or above, or an agent granted start_runs, which gives a reason). Refused with NOT_ELIGIBLE and the reasons when the ticket is not eligible', body: R.StartRun, status: 201, run: (s, c) => s.runs.startRun(c.actor, c.params.ref!, c.body) },
  { method: 'GET', url: '/projects/:key/runner', tag: 'runs', summary: "A project's runner settings: on or off, pool, start_runs, assigner, eligibility, limits, never-touch paths", run: (s, c) => s.runs.projectSettings(c.actor, c.params.key!) },
  { method: 'PATCH', url: '/projects/:key/runner', tag: 'runs', summary: "Change a project's runner settings (manager); omitted keys are kept", body: R.UpdateRunnerSettings, run: (s, c) => s.runs.updateProjectSettings(c.actor, c.params.key!, c.body) },
  { method: 'POST', url: '/projects/:key/runner/dispatch', tag: 'runs', summary: "Start the project's assigner now (manager)", run: (s, c) => s.runs.dispatchNow(c.actor, c.params.key!) },
  { method: 'GET', url: '/projects/:key/schedules', tag: 'runs', summary: "A project's scheduled runs: kind, time of day and time zone, days, next due time, last slot and run, and the job kinds this server has", query: R.SchedulesQuery, run: (s, c) => s.runs.schedules.list(c.actor, c.params.key!, c.query) },
  { method: 'POST', url: '/projects/:key/schedules', tag: 'runs', summary: 'Add a scheduled run to a project (manager): a name, a job kind (prompt with its instructions), a time of day, a time zone and days', body: R.CreateSchedule, status: 201, run: (s, c) => s.runs.schedules.create(c.actor, c.params.key!, c.body) },
  { method: 'GET', url: '/schedules/:id', tag: 'runs', summary: 'One schedule with its recent slots: queued (with the run), refused (and why) or missed', run: (s, c) => s.runs.schedules.get(c.actor, c.params.id!) },
  { method: 'PATCH', url: '/schedules/:id', tag: 'runs', summary: 'Change a schedule (manager); omitted keys are kept. Nothing is deleted: turn it off (enabled false) or archive it', body: R.UpdateSchedule, run: (s, c) => s.runs.schedules.update(c.actor, c.params.id!, c.body) },
  { method: 'GET', url: '/runner/settings', tag: 'runs', summary: 'Global runner state: paused, limits, time zone, runners and whether each is up', run: (s, c) => s.runs.globalSettings(c.actor) },
  { method: 'PATCH', url: '/runner/settings', tag: 'runs', summary: 'Pause or resume runs (stop_all also stops live runs), and set global limits (admin)', body: R.UpdateGlobalRunner, run: (s, c) => s.runs.updateGlobal(c.actor, c.body) },
  { method: 'POST', url: '/runner/register', tag: 'runner', summary: 'A runner says who it is and what it can run (runner scope)', body: R.RunnerRegister, run: (s, c) => s.runs.register(c.actor, c.body) },
  { method: 'POST', url: '/runner/lease', tag: 'runner', summary: 'The next run for this runner, with its run token and brief, or run: null (runner scope)', body: R.RunnerLease, run: (s, c) => s.runs.lease(c.actor) },
  { method: 'GET', url: '/runner/runs', tag: 'runner', summary: "This runner's runs that haven't ended (runner scope)", run: (s, c) => s.runs.runnerRuns(c.actor) },
  { method: 'POST', url: '/runner/runs/:id/heartbeat', tag: 'runner', summary: 'The run is alive: phase and usage; answers cancel: true when a stop was asked for (runner scope)', body: R.RunnerHeartbeat, run: (s, c) => s.runs.heartbeat(c.actor, c.params.id!, c.body) },
  { method: 'POST', url: '/runner/runs/:id/log', tag: 'runner', summary: 'Append log lines (runner scope)', body: R.RunnerLog, run: (s, c) => s.runs.appendLog(c.actor, c.params.id!, c.body) },
  { method: 'POST', url: '/runner/runs/:id/finish', tag: 'runner', summary: 'The run ended: the server works out the outcome, revokes the run token and hands the ticket on (runner scope)', body: R.RunnerFinish, run: (s, c) => s.runs.finish(c.actor, c.params.id!, c.body) },
];

function zodToDfError(e: ZodError, where: string, schema?: ZodType) {
  const shape = Object.keys((schema as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});
  const issue = e.issues[0]!;
  const field = issue.path.join('.') || where;
  const allowed = (issue as any).values as unknown[] | undefined;
  return new DfError(
    400,
    'INVALID_INPUT',
    `${field}: ${issue.message}`,
    (issue as any).code === 'unrecognized_keys' && shape.length ? `This takes: ${shape.join(', ')}` : allowed ? `Allowed values: ${allowed.join(', ')}` : `See the ${where} schema at GET /api/v1/openapi.json.`,
    field,
    e.issues.length > 1 ? e.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) : undefined,
  );
}

function openapi() {
  const paths: Record<string, any> = {};
  const schema = (t: ZodType) => z.toJSONSchema(t, { io: 'input', unrepresentable: 'any' });
  for (const r of ROUTES) {
    const path = '/api/v1' + r.url.replace(/:(\w+)/g, '{$1}');
    const params = [...r.url.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const query = r.query
      ? Object.entries((schema(r.query) as any).properties ?? {}).map(([name, s]) => ({ name, in: 'query', schema: s, description: (s as any).description }))
      : [];
    (paths[path] ??= {})[r.method.toLowerCase()] = {
      summary: r.summary,
      tags: [r.tag],
      parameters: [...params, ...query],
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: schema(r.body) } } } } : {}),
      responses: { [r.status ?? 200]: { description: 'OK' }, default: { description: 'Error: { error: { code, message, hint, field } }' } },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Dragonfly API',
      version: VERSION,
      description:
        'Agent-first defect tracker. Authenticate with "Authorization: Bearer dfly_...". Nothing can be deleted through the API. Paths and fields call tickets issues (/issues, issue_id): they were named first and keep working. ' +
        'Retried creates are safe with an Idempotency-Key header. MCP (streamable HTTP) is at /mcp.',
    },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
    paths,
  };
}

export interface AppOptions {
  db: DB;
  now?: () => Date;
  logger?: boolean;
  /** Keycloak sign-in for the web UI. Defaults to DRAGONFLY_OIDC_ISSUER / DRAGONFLY_OIDC_CLIENT_ID; null turns it off. */
  oidc?: OidcConfig | null;
  /** Key source for verifying sign-in tokens (tests); defaults to the issuer's JWKS. */
  oidcKeys?: JWTVerifyGetKey;
  /** Built web UI (index.html + assets/). Defaults to ../web/dist next to the server; null turns the UI off. */
  webRoot?: string | null;
  /** Built Zensical docs site (from app-docs/), served at /docs/. Defaults to ../docs-site, then ../app-docs/site; null turns it off. */
  docsRoot?: string | null;
  /** Per-IP request limit and failed sign-in backoff. Defaults to the DRAGONFLY_* env values; null turns both off. */
  limits?: LimitConfig | null;
  /** Where the caller's IP comes from (limits and IP blocks). Defaults to DRAGONFLY_CLIENT_IP, else 'direct'. */
  clientIp?: ClientIpMode;
  /** Directory for attachment files (content-addressed). Unset or null turns uploads off. */
  filesDir?: string | null;
  /** Largest upload in bytes. Defaults to DRAGONFLY_MAX_UPLOAD_MB (25) megabytes. */
  maxUploadBytes?: number;
  /** Sweep unattached uploads older than 24 hours every hour (default true when filesDir is set). */
  sweep?: boolean;
  /** Read-only GitHub client for the Factory view. Defaults to one using DRAGONFLY_GITHUB_TOKEN (anonymous when unset); null turns GitHub off. */
  github?: GitHub | null;
  /** How long a Factory request waits for GitHub (ms). */
  githubBudgetMs?: number;
  /** Version control: provider fetch (tests), secrets dir, public URL. Defaults come from the environment. */
  git?: GitOptions;
  /** Where agent run logs go. Defaults to DRAGONFLY_RUN_LOGS, else runs/ beside filesDir; null keeps no logs. */
  runLogsDir?: string | null;
  /**
   * Dragonfly filing its own failures as tickets: the project they go to, and the file a crash is written to.
   * Defaults to DRAGONFLY_SELF_REPORT (a project key; unset: off) with no crash file; null turns it off.
   */
  selfReport?: { project: string | null; crashFile?: string | null } | null;
}

export function maxUploadFromEnv(): number {
  const mb = Number(process.env.DRAGONFLY_MAX_UPLOAD_MB ?? 25);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : 25) * 1024 * 1024);
}

/** Content-Disposition with a plain ASCII fallback and the exact UTF-8 name (RFC 6266). */
function disposition(type: 'inline' | 'attachment', name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Remove unattached uploads older than 24 hours, then their files if nothing else uses them. Returns how many rows went. */
export function sweepAttachments(svc: Service, store: FileStore, nowMs = Date.now()) {
  const { removed, unused } = svc.attachments.sweepPending();
  store.remove(unused);
  store.cleanTmp(nowMs);
  return removed;
}

const defaultDocsRoot = () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [resolve(here, '..', 'docs-site'), resolve(here, '..', 'app-docs', 'site')])
    if (existsSync(join(dir, 'index.html'))) return dir;
  return null;
};

/** CSP hashes for every inline <script> in the docs site (Zensical's theme bootstrap), so no 'unsafe-inline' is needed. */
function inlineScriptHashes(root: string): string[] {
  const hashes = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.html'))
        for (const m of readFileSync(p, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g))
          hashes.add(`'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`);
    }
  };
  walk(root);
  return [...hashes].sort();
}

const defaultWebRoot = () => {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');
  return existsSync(join(dir, 'index.html')) ? dir : null;
};

/** API and MCP paths, which count against the per-IP rate limit. */
const LIMITED_PATH = /^\/(api|mcp|files)(\/|$)/;

/** A request path as the limiter sees it: query dropped, percent-decoded, repeated slashes collapsed, lowercased. */
export function limitPath(url: string): string {
  let path = url.split('?')[0]!;
  for (let i = 0; i < 3 && path.includes('%'); i++) {
    try {
      path = decodeURIComponent(path);
    } catch {
      break;
    }
  }
  return path.replace(/\/{2,}/g, '/').toLowerCase();
}

/** Paths the web UI never claims. */
const SERVER_PATH = /^\/(api|mcp|healthz|docs|files)(\/|$|\?)/;

/** The GitHub web origin the manifest form posts to (GitHub Enterprise Server: DRAGONFLY_GITHUB_WEB_URL). */
function githubWebOrigin(): string {
  try {
    return new URL(process.env.DRAGONFLY_GITHUB_WEB_URL || 'https://github.com').origin;
  } catch {
    return 'https://github.com';
  }
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const svc = new Service(opts.db, opts.now);
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024, trustProxy: false });
  app.decorate('dragonfly', svc); // the app's service (tests wait on its background git work)
  // The GitHub client logs only paths and reasons, never the token.
  const github = opts.github === undefined ? githubFromEnv((msg, data) => app.log.warn(data ?? {}, msg)) : opts.github;
  svc.factory = new FactoryService(opts.db, opts.now ?? (() => new Date()), svc, { github, githubBudgetMs: opts.githubBudgetMs });
  svc.selfReport.configure({
    ...(opts.selfReport === undefined ? { project: process.env.DRAGONFLY_SELF_REPORT ?? null } : (opts.selfReport ?? { project: null })),
    log: (msg, data) => app.log.warn(data ?? {}, msg),
  });
  // A crash the previous process wrote down is filed once the server is up.
  app.addHook('onReady', async () => void svc.selfReport.flushCrashFile());
  svc.git.configure({
    publicUrl: process.env.DRAGONFLY_PUBLIC_URL?.replace(/\/$/, '') || null,
    log: (msg, data) => app.log.warn(data ?? {}, msg),
    ...opts.git,
  });
  const runMax = Number(process.env.DRAGONFLY_RUNNER_MAX);
  svc.runs.configure({
    logsDir: opts.runLogsDir === undefined ? (process.env.DRAGONFLY_RUN_LOGS || (opts.filesDir ? join(dirname(opts.filesDir), 'runs') : null)) : opts.runLogsDir,
    ...(Number.isInteger(runMax) && runMax > 0 ? { defaultMax: runMax } : {}),
  });
  const ipMode = opts.clientIp ?? clientIpModeFromEnv();
  const bearer = (req: FastifyRequest) => /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
  const oidcConfig = opts.oidc === undefined ? oidcConfigFromEnv() : opts.oidc;
  const verifier = oidcConfig ? new OidcVerifier(oidcConfig, opts.oidcKeys, opts.now) : null;
  const webRoot = opts.webRoot === undefined ? defaultWebRoot() : opts.webRoot;
  const docsRoot = opts.docsRoot === undefined ? defaultDocsRoot() : opts.docsRoot;
  const store = opts.filesDir ? new FileStore(opts.filesDir) : null;
  const maxUpload = opts.maxUploadBytes ?? maxUploadFromEnv();

  // Per-IP protection. MCP tool calls re-enter the API through app.inject; those carry a per-process secret header
  // so they aren't counted twice (or as 127.0.0.1).
  const limits = opts.limits === undefined ? limitConfigFromEnv() : opts.limits;
  const clockMs = () => (opts.now ? opts.now() : new Date()).getTime();
  const perIp = limits?.perMinute ? new WindowCounter(limits.perMinute, clockMs) : null;
  const failLock = limits?.authFailures ? new FailureLock(limits.authFailures, limits.lockoutMinutes * 60_000, clockMs) : null;
  const blocks = new IpBlocks(opts.db, opts.now ?? (() => new Date()));
  const INTERNAL = randomBytes(24).toString('base64url');
  const internal = (req: FastifyRequest) => req.headers['x-dragonfly-internal'] === INTERNAL;
  const tooMany = (reply: FastifyReply, seconds: number, message: string, hint: string) => {
    reply.header('Retry-After', String(seconds));
    return new DfError(429, 'RATE_LIMITED', message, hint);
  };

  /** API tokens start with dfly_; anything else is tried as a Keycloak access token when sign-in is configured. */
  const verifyToken = async (token: string | undefined) => {
    if (!token || token.startsWith('dfly_') || !verifier) return svc.authenticate(token);
    return svc.actorForIdentity(await verifier.verify(token));
  };
  /**
   * Too many failed sign-ins from one IP start a backoff: while it lasts, that IP's failing sign-ins get 429 instead
   * of 401. Valid tokens keep working, so one misconfigured agent can't lock out everyone behind the same address.
   */
  const authenticate = async (token: string | undefined, req: FastifyRequest, reply: FastifyReply) => {
    if (!failLock || internal(req)) return verifyToken(token);
    const key = ipKey(clientIp(req, ipMode));
    try {
      return await verifyToken(token);
    } catch (e) {
      if (!(e instanceof DfError) || e.status !== 401) throw e;
      failLock.fail(key);
      const left = failLock.locked(key);
      if (left)
        throw tooMany(reply, left, `Too many failed sign-ins from this address; try again in ${left} s`, 'Check the token: it may be mistyped, expired or revoked.');
      throw e;
    }
  };

  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${oidcConfig ? ' ' + new URL(oidcConfig.issuer).origin : ''}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    // Admin → Git → Connect GitHub posts the app manifest to GitHub (its manifest flow needs a real form post).
    `form-action 'self' ${githubWebOrigin()}`,
    "object-src 'none'",
  ].join('; ');
  const docsCsp = docsRoot
    ? [
        "default-src 'self'",
        `script-src 'self' ${inlineScriptHashes(docsRoot).join(' ')}`,
        // Zensical's search injects its own <style> at runtime. Styles can't run code and the docs are static
        // files from the repo, so inline styles are allowed here (only); scripts stay hash-locked.
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'",
      ].join('; ')
    : csp;
  app.addHook('onRequest', async (req, reply) => {
    if (internal(req)) return;
    const route = req.routeOptions.url;
    const path = limitPath(req.url);
    if (route === '/healthz' || (route === undefined && path === '/healthz')) return;
    const ip = clientIp(req, ipMode);
    if (blocks.blocked(ip))
      throw new DfError(403, 'IP_BLOCKED', 'Requests from this address are blocked', 'Contact the Dragonfly administrator.');
    // Limit by the route that matched (the router decodes the path, so /%61pi/v1/me is /api/v1/me), and for unmatched
    // requests by the decoded, normalised path, so no spelling of /api or /mcp escapes the count.
    if (perIp && (LIMITED_PATH.test(route ?? '') || LIMITED_PATH.test(path))) {
      const wait = perIp.hit(ipKey(ip));
      if (wait)
        throw tooMany(reply, wait, `Rate limit: more than ${limits!.perMinute} requests a minute from this address`, `Wait ${wait} s, then slow down.`);
    }
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('text/html')) {
      reply.header('Content-Security-Policy', req.url.startsWith('/docs/') ? docsCsp : csp);
      reply.header('X-Frame-Options', 'DENY');
    }
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DfError) return reply.status(err.status).send(err.toJSON());
    if (err instanceof ZodError) return reply.status(400).send(zodToDfError(err, 'request').toJSON());
    const e = err as any;
    if (e.statusCode && e.statusCode < 500)
      return reply.status(e.statusCode).send(new DfError(e.statusCode, e.code ?? 'BAD_REQUEST', e.message, 'Send a JSON body with Content-Type: application/json.').toJSON());
    req.log.error(err);
    svc.selfReport.serverError(err, { method: req.method, route: req.routeOptions?.url ?? 'unknown route' });
    return reply.status(500).send(new DfError(500, 'INTERNAL', 'Internal error', 'Retry; if it persists, report it.').toJSON());
  });
  const sendIndex = (reply: FastifyReply) =>
    reply.header('Cache-Control', 'no-cache').sendFile('index.html', webRoot!, { cacheControl: false });

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!;
    if (docsRoot && path.startsWith('/docs/') && (req.method === 'GET' || req.method === 'HEAD'))
      return reply.status(404).header('Cache-Control', 'no-cache').sendFile('404.html', docsRoot, { cacheControl: false });
    if (webRoot && (req.method === 'GET' || req.method === 'HEAD') && !SERVER_PATH.test(path) && !path.startsWith('/assets/')) {
      // Top-level files from the build (favicon and the like), else the SPA's index.html for client-side routes.
      const rel = normalize(decodeURIComponent(path)).replace(/^[/\\]+/, '');
      const file = join(webRoot, rel);
      if (rel && !rel.includes(sep) && file.startsWith(webRoot + sep) && existsSync(file) && statSync(file).isFile())
        return reply.header('Cache-Control', 'public, max-age=3600').sendFile(rel, webRoot, { cacheControl: false });
      return sendIndex(reply);
    }
    return reply.status(404).send(new DfError(404, 'NO_ROUTE', `No route ${req.method} ${req.url}`, 'See GET /api/v1/openapi.json for the routes.').toJSON());
  });

  if (docsRoot) {
    // The Zensical site: directory URLs (/docs/agents/) resolve to index.html. Short cache; HTML revalidates.
    app.get('/docs', async (_req, reply) => reply.redirect('/docs/', 301));
    app.register(fastifyStatic, {
      root: docsRoot,
      prefix: '/docs/',
      decorateReply: !webRoot, // the web UI's registration provides reply.sendFile when it exists
      redirect: true,
      index: ['index.html'],
      cacheControl: false,
      setHeaders: (res, file) => void res.header('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600'),
    });
  }

  if (webRoot) {
    // Hashed build assets never change: cache them for a year. index.html is never cached.
    app.register(fastifyStatic, { root: join(webRoot, 'assets'), prefix: '/assets/', immutable: true, maxAge: '365d', index: false, wildcard: true });
  }

  app.get('/healthz', async () => ({ ok: true, version: VERSION }));
  app.get('/api/v1/openapi.json', async () => openapi());
  app.get('/', async (_req, reply) =>
    webRoot
      ? sendIndex(reply)
      : reply.type('text/plain').send(
          `Dragonfly ${VERSION}: agent-first defect tracker.\nAPI: /api/v1 (OpenAPI at /api/v1/openapi.json). MCP: /mcp. Every call needs a bearer token.\n`,
        ),
  );
  // Public: tells the web UI whether Keycloak sign-in is available.
  app.get('/api/v1/auth/config', async () => ({
    oidc: oidcConfig ? { issuer: oidcConfig.issuer, client_id: oidcConfig.clientId } : null,
    uploads: store ? { max_bytes: maxUpload, max_per_message: MAX_ATTACHMENTS_PER_TARGET } : null,
  }));

  for (const r of ROUTES) {
    app.route({
      method: r.method,
      url: '/api/v1' + r.url,
      handler: async (req, reply) => {
        const actor = await authenticate(bearer(req), req, reply);
        const parse = (schema: ZodType | undefined, value: unknown, where: string) => {
          if (!schema) return value;
          const res = schema.safeParse(value ?? {});
          if (!res.success) throw zodToDfError(res.error, where, schema);
          return res.data;
        };
        const idem = req.headers['idempotency-key'];
        const params = req.params as Record<string, string>;
        const body = parse(r.body, req.body, 'body');
        const out = await r.run(svc, {
          actor,
          params,
          body,
          query: parse(r.query, coerceQuery((req.query ?? {}) as Record<string, unknown>), 'query'),
          idem: idemKey(typeof idem === 'string' ? idem : undefined, r.method, '/api/v1' + r.url, params, body),
          token: bearer(req),
        });
        // The inbox notice (DF-41): API-token callers (agents, dfly, MCP tool calls) learn on every call that something
        // is unread. Not for web sign-ins or the web app (it shows unread itself), nor on calls that read the inbox.
        if (r.inbox !== false && actor.via === 'token' && req.headers['x-dragonfly-client'] !== 'web') {
          const notice = svc.comms.notice(actor);
          if (notice) reply.header(INBOX_HEADER, JSON.stringify(notice));
        }
        if (out instanceof WithStatus) return reply.status(out.status).send(out.body);
        const status = (out as any)?.idempotent_replay ? 200 : (out as any)?.created === false ? 200 : (r.status ?? 200);
        return reply.status(status).send(out);
      },
    });
  }

  // ---------------------------------------------------------------- version control: webhooks, app setup, raw files

  // Webhooks: the raw body is needed for the signature check, so nothing parses it first. Answered within GitHub's
  // 10 seconds; processing happens after the response.
  app.register(async (inst) => {
    inst.removeAllContentTypeParsers();
    inst.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 26 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    inst.post('/api/v1/git/webhooks/:connection', async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const out = await svc.git.receive((req.params as { connection: string }).connection, req.headers as Record<string, string>, raw);
      return reply.status(out.status).send(out.body);
    });
  });

  // GitHub sends the admin's browser back here after creating the app; the state from manifestStart proves who asked.
  app.get('/api/v1/git/connections/github/callback', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    try {
      const out = await svc.git.manifestCallback(String(q.code ?? ''), String(q.state ?? ''));
      return reply.redirect(`/git/admin?connected=${encodeURIComponent(out.connection)}`);
    } catch (e) {
      const msg = e instanceof DfError ? e.message : 'Setup failed';
      return reply.redirect(`/git/admin?error=${encodeURIComponent(msg)}`);
    }
  });

  // A repo file's bytes (downloads, images). Served as an attachment with nosniff and a sandbox CSP, like attachments.
  app.get('/api/v1/repos/:id/raw', async (req, reply) => {
    const actor = await authenticate(bearer(req), req, reply);
    svc.need(actor, 'read');
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const { bytes, name } = await svc.git.raw(actor, Number((req.params as { id: string }).id), { ref: q.ref, path: q.path ?? '' } as any);
    const image = /\.(png|jpe?g|gif|webp)$/i.test(name) && q.download !== '1';
    const type = image ? `image/${name.toLowerCase().endsWith('jpg') ? 'jpeg' : name.toLowerCase().split('.').pop()}` : 'application/octet-stream';
    return reply
      .header('content-type', type)
      .header('content-disposition', disposition(image ? 'inline' : 'attachment', name))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, max-age=60')
      .send(bytes);
  });

  // ---------------------------------------------------------------- attachments: upload and bytes

  const uploadsOff = () =>
    new DfError(503, 'UPLOADS_OFF', 'File uploads are not set up on this server', 'The administrator needs to give Dragonfly a writable data directory.');
  const kindOf = (k: AttachmentKind, mime: string) => ({ kind: k, mime });

  // Upload: the raw file is the request body (any Content-Type; the type is sniffed from the bytes), streamed to disk
  // with a size cap, never buffered whole. The name comes from ?filename= (or an X-Filename header, URL-encoded).
  app.register(async (inst) => {
    inst.removeAllContentTypeParsers();
    inst.addContentTypeParser('*', (_req, _payload, done) => done(null));
    inst.post('/api/v1/attachments', async (req, reply) => {
      const actor = await authenticate(bearer(req), req, reply);
      svc.need(actor, 'write');
      if (!store) throw uploadsOff();
      svc.attachments.checkPendingQuota(actor);
      const tooBig = () => {
        reply.header('connection', 'close');
        return new DfError(413, 'FILE_TOO_LARGE', `Files can be at most ${Math.round(maxUpload / 1024 / 1024)} MB`, 'Compress the file or share a smaller excerpt (for logs, the end usually matters).', 'file');
      };
      const declared = Number(req.headers['content-length'] ?? NaN);
      if (Number.isFinite(declared) && declared > maxUpload) throw tooBig();
      const q = (req.query ?? {}) as Record<string, string | undefined>;
      let rawName = q.filename;
      if (!rawName && typeof req.headers['x-filename'] === 'string') {
        try {
          rawName = decodeURIComponent(req.headers['x-filename']);
        } catch {
          rawName = req.headers['x-filename'];
        }
      }
      let got: Awaited<ReturnType<FileStore['receive']>>;
      try {
        got = await store.receive(req.raw, maxUpload);
      } catch (e) {
        if (e instanceof TooLarge) throw tooBig();
        throw new DfError(400, 'UPLOAD_FAILED', 'The upload did not complete', 'Retry the upload.');
      }
      try {
        if (!got.size) throw new DfError(400, 'EMPTY_FILE', 'The file is empty', 'Send the file as the request body.', 'file');
        let type = sniff(store.head(got.tmp));
        const filename = cleanFilename(rawName, type);
        if (type.kind === 'image') {
          const img = await processImage(got.tmp, type.mime).catch(() => null);
          if (img) {
            // From here to the insert everything is synchronous, so the sweep can't remove a file in between.
            let main = { sha256: got.sha256, size: got.size };
            if (img.data) main = store.put(img.data);
            else store.commit(got.tmp, got.sha256);
            const thumb = store.put(img.thumb);
            const dto = svc.attachments.insert(actor, {
              ...main, ...kindOf('image', type.mime), filename, width: img.width, height: img.height, thumbSha256: thumb.sha256, thumbSize: thumb.size,
            });
            return reply.status(201).send(dto);
          }
          // Claims to be an image but doesn't decode: keep it as a plain download.
          type = { mime: 'application/octet-stream', kind: 'file' };
        }
        store.commit(got.tmp, got.sha256);
        return reply.status(201).send(svc.attachments.insert(actor, { sha256: got.sha256, size: got.size, ...kindOf(type.kind, type.mime), filename }));
      } finally {
        rmSync(got.tmp, { force: true });
      }
    });
  });

  /**
   * Send an attachment's bytes. Only PNG, JPEG, WebP and GIF images are shown inline; every other file (SVG, HTML,
   * PDF, logs, archives) is a download, text as text/plain and the rest as application/octet-stream. Every file
   * response carries a sandboxing CSP and nosniff, so nothing served here can run in Dragonfly's origin.
   */
  const sendAttachment = async (reply: FastifyReply, a: Record<string, any>, variant: string, download: boolean, cache: string) => {
    if (!store) throw uploadsOff();
    let sha: string = a.sha256;
    let mime: string = a.mime;
    let body: Buffer | null = null;
    let name: string = a.filename;
    if (variant === 'thumb') {
      if (!a.thumb_sha256) throw new DfError(404, 'NO_THUMBNAIL', 'Only images have thumbnails', 'Use variant=full.', 'variant');
      sha = a.thumb_sha256;
      mime = 'image/webp';
      name = name.replace(/\.[^.]*$/, '') + '.thumb.webp';
    } else if (variant === 'preview' && a.kind === 'image') {
      if (!store.has(sha)) throw new DfError(404, 'FILE_MISSING', 'The file is missing from storage', 'Ask the administrator to restore it from a backup.');
      body = await previewImage(store.path(sha));
      mime = 'image/webp';
      name = name.replace(/\.[^.]*$/, '') + '.preview.webp';
    } else if (variant !== 'full' && variant !== 'preview') throw new DfError(400, 'INVALID_INPUT', `Unknown variant '${variant}'`, 'Use full, thumb or preview.', 'variant');
    if (!body && !store.has(sha)) throw new DfError(404, 'FILE_MISSING', 'The file is missing from storage', 'Ask the administrator to restore it from a backup.');
    const image = a.kind === 'image' && INLINE_IMAGES.has(mime);
    const type = image ? mime : a.kind === 'text' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
    reply
      .header('Content-Type', type)
      .header('Content-Disposition', disposition(image && !download ? 'inline' : 'attachment', name))
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', cache);
    if (body) return reply.header('Content-Length', String(body.length)).send(body);
    const f = store.open(sha);
    return reply.header('Content-Length', String(f.size)).send(f.stream);
  };

  // With a bearer token (agents and API clients): ?variant=full (default), thumb, or preview (an image scaled to at
  // most 1568 px, WebP); ?download=1 forces a download.
  app.get('/api/v1/attachments/:id/content', async (req, reply) => {
    const actor = await authenticate(bearer(req), req, reply);
    svc.need(actor, 'read');
    const a = svc.attachments.readable(actor, (req.params as { id: string }).id);
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    return sendAttachment(reply, a, q.variant ?? 'full', q.download === '1' || q.download === 'true', 'private, max-age=300');
  });

  // Signed URLs from listings, for <img> and download links (no token): valid until exp, for this id and variant only.
  app.get('/files/:id/:variant', async (req, reply) => {
    const { id, variant } = req.params as { id: string; variant: string };
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    if (!svc.attachments.verify(id, variant, q.exp, q.sig)) {
      const expired = !!q.exp && /^\d+$/.test(q.exp) && Number(q.exp) * 1000 < clockMs();
      throw new DfError(403, expired ? 'URL_EXPIRED' : 'BAD_SIGNATURE', expired ? 'This file link has expired' : 'This file link is not valid', 'Reload the page (or fetch the message or ticket again) for a fresh link.');
    }
    const a = svc.attachments.row(id);
    if (!a || a.hidden_at) throw new DfError(404, 'NOT_FOUND', 'Attachment not found', 'It may have been removed.');
    const left = Math.max(0, Number(q.exp) - Math.floor(clockMs() / 1000));
    return sendAttachment(reply, a, variant, q.download === '1', `private, max-age=${left}`);
  });

  // Version control: redeliver missed webhooks, refresh open changes, drain merge queues every 10 minutes.
  if (opts.sweep !== false) {
    svc.git.startSweeps();
    app.addHook('onClose', async () => svc.git.stopSweeps());
    // Agent runs: lost runners and the assigner's schedule, every minute.
    svc.runs.startSweeps();
    app.addHook('onClose', async () => svc.runs.stopSweeps());
  }

  if (store && opts.sweep !== false) {
    const run = () => {
      try {
        const n = sweepAttachments(svc, store, clockMs());
        if (n) app.log.info({ removed: n }, 'swept unattached uploads');
      } catch (err) {
        app.log.warn({ err }, 'attachment sweep failed');
      }
    };
    const timer = setInterval(run, 3600_000);
    timer.unref();
    app.addHook('onReady', async () => run());
    app.addHook('onClose', async () => clearInterval(timer));
  }

  // Chat live updates: Server-Sent Events. Hijacked, so Fastify neither buffers nor times it out and the onSend hook
  // doesn't run; the per-IP limiter counted the request once in onRequest and never sees it again.
  const hub = svc.chat.hub;
  app.get('/api/v1/chat/stream', async (req, reply) => {
    const token = bearer(req);
    const actor = await authenticate(token, req, reply);
    svc.need(actor, 'read');
    // A sign-in (OIDC) bearer is a JWT: the stream ends when it expires, and the client reconnects with a fresh one.
    let jwtExp = 0;
    if (actor.via === 'sign-in' && token) {
      try {
        jwtExp = Number(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()).exp ?? 0) * 1000;
      } catch {
        jwtExp = 0;
      }
    }
    /** The caller as of now, re-read from the database on every event and ping; null closes the stream. */
    const current = () => {
      if (jwtExp && Date.now() >= jwtExp) return null;
      const a = svc.refreshActor(actor, token);
      return a && a.scopes.includes('read') ? a : null;
    };
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    req.raw.socket.setTimeout(0);
    req.raw.socket.setNoDelay(true);
    req.raw.socket.setKeepAlive(true, 30_000);
    let closed = false;
    const send = (event: string, data: unknown) => {
      if (closed) return;
      // A client that stops reading is dropped rather than buffered without limit; it reconnects and refetches.
      if (res.writableLength > 4 * 1024 * 1024) return handle.close();
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const onEvent = (e: ChatEvent) =>
      // Deferred so the write's transaction has committed before the event is rendered.
      setImmediate(() => {
        if (closed) return;
        try {
          const now = current();
          if (!now) return handle.close();
          const out = svc.chat.streamEvent(now, e);
          if (out) send(out.event, out.data);
        } catch (err) {
          req.log.warn({ err }, 'chat stream event failed');
        }
      });
    const unsubscribe = hub.subscribe(onEvent);
    const ping = setInterval(() => {
      if (closed) return;
      if (!current()) return handle.close();
      res.write(': ping\n\n');
    }, 20_000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      unsubscribe();
      hub.removeStream(handle);
    };
    const handle = {
      userId: actor.id,
      close: () => {
        cleanup();
        if (!res.writableEnded) res.end();
      },
    };
    res.on('close', cleanup);
    hub.addStream(handle);
    send('ready', { user: svc.chat.streamUser(actor) });
  });
  app.addHook('preClose', async () => hub.closeAll());

  // MCP over streamable HTTP, stateless: each request gets a fresh server whose tools call this API as the same caller.
  const mcpHandler = async (req: FastifyRequest, reply: any) => {
    // A JSON-RPC batch counts once per message: onRequest charged the first, so charge the rest here. The tool calls
    // inside re-enter the API as internal requests and aren't counted again.
    if (perIp && !internal(req) && Array.isArray(req.body) && req.body.length > 1) {
      const wait = perIp.hit(ipKey(clientIp(req, ipMode)), req.body.length - 1);
      if (wait)
        throw tooMany(reply, wait, `Rate limit: more than ${limits!.perMinute} requests a minute from this address (a JSON-RPC batch counts each message)`, `Wait ${wait} s, then send smaller batches or slow down.`);
    }
    const token = bearer(req);
    await authenticate(token, req, reply); // fail fast with 401 before speaking MCP
    const call: Caller = async (method, url, body, headers, opts) => {
      const binary = Buffer.isBuffer(body);
      const res = await app.inject({
        method: method as any,
        url,
        payload: body === undefined ? undefined : (body as any),
        headers: {
          authorization: `Bearer ${token}`, 'x-dragonfly-internal': INTERNAL,
          ...(binary ? { 'content-type': 'application/octet-stream' } : {}), ...(headers ?? {}),
        },
      });
      if (opts?.binary && res.statusCode < 400)
        return { status: res.statusCode, json: null, bytes: res.rawPayload, contentType: String(res.headers['content-type'] ?? '') };
      return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null, inbox: parseInbox(res.headers[INBOX_HEADER]) };
    };
    // /mcp?project=KEY: that project's skills are offered as prompts under their bare names.
    const project = typeof (req.query as any)?.project === 'string' && /^[A-Za-z][A-Za-z0-9]{1,9}$/.test((req.query as any).project) ? (req.query as any).project : undefined;
    const server = buildMcpServer(call, { project });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  // Tool calls can carry a base64 upload (upload_attachment), so /mcp takes bigger bodies than the API's JSON routes.
  app.post('/mcp', { bodyLimit: 8 * 1024 * 1024 }, mcpHandler);
  app.get('/mcp', async (_req, reply) =>
    reply.status(405).send(new DfError(405, 'METHOD_NOT_ALLOWED', 'This MCP endpoint is stateless', 'POST JSON-RPC messages to /mcp.').toJSON()),
  );

  return app;
}
