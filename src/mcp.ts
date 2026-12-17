import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as S from './schemas.js';
import { VERSION } from './version.js';

/** Calls the Dragonfly HTTP API as the connected agent. Paths start with /api/v1. */
export type Caller = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;

const issueRef = z.string().describe('Issue key, e.g. YT-12');
const idemKey = z.string().max(200).optional().describe('Reuse the same key only when retrying the identical call, so a retry never creates a duplicate; a key reused with different arguments fails with IDEMPOTENCY_KEY_REUSED');
const enc = encodeURIComponent;

function qs(params: Record<string, unknown>) {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${enc(k)}=${enc(Array.isArray(v) ? v.join(',') : String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * Error hints come from the HTTP API and name its routes; an MCP caller needs the matching tool instead.
 * Routes with no tool (users, saved queries, versions, the OpenAPI schema) keep their API wording.
 */
const HINT_TOOLS: [RegExp, string][] = [
  [/GET \/api\/v1\/projects\b(?!\/)/g, 'the list_projects tool'],
  [/POST \/api\/v1\/issues\/next\b/g, 'the next_issue tool'],
  [/POST \/api\/v1\/issues\/[^/\s]+\/tests\b(?!\/)/g, 'the record_test tool'],
  [/GET \/api\/v1\/chat\/channels\?all=true/g, 'the chat_channels tool (all: true)'],
  [/GET \/api\/v1\/chat\/channels\/<channel>\/messages/g, 'the chat_read tool'],
];

const toolHint = (hint: string) => HINT_TOOLS.reduce((h, [re, tool]) => h.replace(re, tool), hint);

/** Rewrite REST routes to tool names in an error's hint and in any warnings' hints. */
export function mcpHints(json: any): any {
  let out = json;
  const hint = json?.error?.hint;
  if (typeof hint === 'string' && toolHint(hint) !== hint) out = { ...out, error: { ...out.error, hint: toolHint(hint) } };
  if (Array.isArray(json?.warnings))
    out = { ...out, warnings: json.warnings.map((w: any) => (typeof w?.hint === 'string' ? { ...w, hint: toolHint(w.hint) } : w)) };
  return out;
}

const INSTRUCTIONS =`Dragonfly is the defect tracker. Workflow for agents:
1. search_issues (or report_issue with a fingerprint/error, which deduplicates for you) before filing anything new.
2. To work on something: next_issue (claims the most urgent unclaimed issue; skips status "feedback", which means waiting on a person, and issues blocked_by an open issue; filter with tag and exclude_tags) or claim_issue. Claims are leases: re-claim to renew before expires_at.
3. Record findings with add_note (kind: analysis | fix | handoff). Update fields with update_issue, passing expected_revision (notes, claim renewals and releases don't change the revision; field and status changes do).
4. Record the test that proves the fix with record_test (name, result, commit_sha) before or when resolving; add_doc for any docs you wrote or updated. Then finish with transition_issue status=resolved (resolution, commit_sha, fixed_version), or release_claim with a handoff note if you stop.
5. Chat: chat_inbox is how to find messages addressed to you (@mentions and unread DMs); handle them, reply with chat_post (parent_id to answer in the thread) or chat_dm, then chat_mark_read. Posting joins the channel.
Nothing can be deleted. Every error includes a hint saying how to fix the call.`;

export function buildMcpServer(call: Caller) {
  const server = new McpServer({ name: 'dragonfly', version: VERSION }, { instructions: INSTRUCTIONS });

  const tool = <Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    readOnly: boolean,
    go: (args: z.infer<z.ZodObject<Shape>>) => Promise<{ status: number; json: any }>,
  ) =>
    (server.registerTool as any)(
      name,
      { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly } },
      async (args: any) => {
        const res = await go(args);
        const isError = res.status >= 400;
        const json = mcpHints(res.json);
        return { content: [{ type: 'text' as const, text: JSON.stringify(json, null, 2) }], isError };
      },
    );

  tool('whoami', 'Your user, token scopes and role in each project', {}, true, () => call('GET', '/api/v1/me'));
  tool('list_projects', 'Projects you can see, with open issue counts and your role', {}, true, () => call('GET', '/api/v1/projects'));
  tool('get_project', 'A project with its categories, versions, members and allowed field values', { project: z.string() }, true, (a) =>
    call('GET', `/api/v1/projects/${enc(a.project)}`),
  );
  tool('search_issues', 'Search issues. Defaults: most urgent first, 50 per page; follow next_offset to page.', S.SearchQuery.shape, true, (a) =>
    call('GET', `/api/v1/issues${qs(a)}`),
  );
  tool('get_issue', 'Full issue: fields, notes, links, tests (latest run each) and verification, docs, watchers, claim, history and allowed_transitions', { issue: issueRef }, true, (a) =>
    call('GET', `/api/v1/issues/${enc(a.issue)}`),
  );
  tool(
    'report_issue',
    'File a defect. With a fingerprint or error stack, a repeat report adds an occurrence to the existing issue (deduplicated: true) and reopens it if it was fixed (regression: true).',
    { ...S.ReportIssue.shape, idempotency_key: idemKey },
    false,
    ({ idempotency_key, ...body }) => call('POST', '/api/v1/issues', body, idempotency_key ? { 'idempotency-key': idempotency_key } : undefined),
  );
  tool('update_issue', 'Change issue fields (not status). Pass expected_revision to avoid overwriting someone else.', { issue: issueRef, ...S.UpdateIssue.shape }, false, ({ issue, ...body }) =>
    call('PATCH', `/api/v1/issues/${enc(issue)}`, body),
  );
  tool('transition_issue', 'Move an issue through the workflow (see allowed_transitions on the issue).', { issue: issueRef, ...S.Transition.shape }, false, ({ issue, ...body }) =>
    call('POST', `/api/v1/issues/${enc(issue)}/transition`, body),
  );
  tool('add_note', 'Add a note: comment, analysis, fix or handoff.', { issue: issueRef, ...S.AddNote.shape, idempotency_key: idemKey }, false, ({ issue, idempotency_key, ...body }) =>
    call('POST', `/api/v1/issues/${enc(issue)}/notes`, body, idempotency_key ? { 'idempotency-key': idempotency_key } : undefined),
  );
  tool('claim_issue', 'Claim an issue for a lease (default 30 min) so no other agent works on it; call again to renew.', { issue: issueRef, ...S.Claim.shape }, false, ({ issue, ...body }) =>
    call('POST', `/api/v1/issues/${enc(issue)}/claim`, body),
  );
  tool('release_claim', 'Release your claim, leaving a handoff note for the next agent.', { issue: issueRef, ...S.Release.shape }, false, ({ issue, ...body }) =>
    call('POST', `/api/v1/issues/${enc(issue)}/release`, body),
  );
  tool('next_issue', 'Claim and return the most urgent open, unclaimed issue matching the filter; issue is null when none is left. Skips "feedback" issues (waiting on a person) unless include_feedback, and issues blocked_by an open issue unless include_blocked; exclude_tags skips issues with any of those tags.', S.NextIssue.shape, false, (a) =>
    call('POST', '/api/v1/issues/next', a),
  );
  tool('link_issues', 'Link two issues (duplicate_of, related_to, parent_of, child_of, blocks, blocked_by).', { issue: issueRef, ...S.Link.shape }, false, ({ issue, ...body }) =>
    call('POST', `/api/v1/issues/${enc(issue)}/links`, body),
  );
  tool(
    'record_test',
    'Record a run of a test that proves this issue is fixed (or still broken). The first run of a name creates the test; record again with the same name after each run. Returns the verification state: verified when every test\'s latest run passed since the issue was last reopened.',
    { issue: issueRef, ...S.RecordTest.shape, idempotency_key: idemKey },
    false,
    ({ issue, idempotency_key, ...body }) =>
      call('POST', `/api/v1/issues/${enc(issue)}/tests`, body, idempotency_key ? { 'idempotency-key': idempotency_key } : undefined),
  );
  tool('list_tests', "An issue's tests with every run (newest first), including output, and its verification state", { issue: issueRef }, true, (a) =>
    call('GET', `/api/v1/issues/${enc(a.issue)}/tests`),
  );
  tool(
    'retire_test',
    'Retire a test that no longer applies (wrong test, replaced by another) so it stops counting toward verification; retired=false restores it. Its runs are kept.',
    { issue: issueRef, ...S.RetireTest.shape },
    false,
    ({ issue, ...body }) => call('POST', `/api/v1/issues/${enc(issue)}/tests/retire`, body),
  );
  tool(
    'add_doc',
    'Link documentation written or updated for this issue (user docs, API docs, runbook, changelog entry, design note): a title plus a url, a repo path, or both.',
    { issue: issueRef, ...S.AddDoc.shape, idempotency_key: idemKey },
    false,
    ({ issue, idempotency_key, ...body }) =>
      call('POST', `/api/v1/issues/${enc(issue)}/docs`, body, idempotency_key ? { 'idempotency-key': idempotency_key } : undefined),
  );
  tool(
    'issue_chat',
    'Chat messages that mention an issue (its key, e.g. YT-12, anywhere in the message), newest first, from channels you can see. Mention an issue key in chat_post to link it: readers see its status and summary.',
    { issue: issueRef, limit: z.number().int().min(1).max(100).optional() },
    true,
    ({ issue, ...q }) => call('GET', `/api/v1/issues/${enc(issue)}/chat${qs(q)}`),
  );
  tool('get_events', 'Activity feed in order; pass next_after back as after to get only new events.', S.EventsQuery.shape, true, (a) =>
    call('GET', `/api/v1/events${qs(a)}`),
  );
  tool('summary', 'Issue counts by status, severity, handler and project', { project: z.string().optional() }, true, (a) => call('GET', `/api/v1/summary${qs(a)}`));
  tool('roadmap', 'Unreleased versions with the issues targeting them and progress', { project: z.string() }, true, (a) =>
    call('GET', `/api/v1/projects/${enc(a.project)}/roadmap`),
  );
  // chat
  const channelArg = z.string().describe('Channel slug, e.g. "general", "yt" (a project channel is its lowercased key) or a DM slug "dm-..."');
  const idem = (k?: string) => (k ? { 'idempotency-key': k } : undefined);
  tool(
    'chat_channels',
    'Chat channels and DMs you are in, with unread and mention counts per channel. all=true also lists channels you can see but have not joined (posting in one joins it).',
    { all: z.boolean().optional().describe('Include visible channels you have not joined'), archived: z.boolean().optional().describe('Include archived channels') },
    true,
    (a) => call('GET', `/api/v1/chat/channels${qs(a)}`),
  );
  tool(
    'chat_read',
    'Read a channel: top-level messages, oldest first, with reply counts (default the latest 50). Page back with before=<oldest id>; fetch new ones with after=<newest id>. Pass thread=<message id> instead to read a whole thread (root and replies). Reading does not mark read: call chat_mark_read when handled.',
    {
      channel: channelArg.optional(),
      thread: z.number().int().min(1).optional().describe('Message id: read its thread instead of a channel'),
      ...S.ChatMessagesQuery.partial().shape,
    },
    true,
    ({ channel, thread, ...q }) => {
      if (thread !== undefined) return call('GET', `/api/v1/chat/messages/${thread}/thread`);
      if (!channel)
        return Promise.resolve({ status: 400, json: { error: { code: 'INVALID_INPUT', message: 'Give a channel or a thread id', hint: 'List channels with the chat_channels tool.', field: 'channel' } } });
      return call('GET', `/api/v1/chat/channels/${enc(channel)}/messages${qs(q)}`);
    },
  );
  tool(
    'chat_post',
    'Post a chat message (Markdown). Posting joins the channel. @username mentions someone (they see it in chat_inbox), @channel mentions every member; issue keys like YT-12 become links. parent_id replies in that message\'s thread. Pass idempotency_key so a retry never posts twice.',
    { channel: channelArg, ...S.PostMessage.shape, idempotency_key: idemKey },
    false,
    ({ channel, idempotency_key, ...body }) => call('POST', `/api/v1/chat/channels/${enc(channel)}/messages`, body, idem(idempotency_key)),
  );
  tool(
    'chat_dm',
    'Send a direct message to one or more users (up to 7 others): gets or creates the DM between you and them, then posts body. Returns the channel and the message.',
    { ...S.OpenDm.shape, body: S.PostMessage.shape.body, idempotency_key: idemKey },
    false,
    async ({ usernames, body, idempotency_key }) => {
      const dm = await call('POST', '/api/v1/chat/dms', { usernames });
      if (dm.status >= 400) return dm;
      const msg = await call('POST', `/api/v1/chat/channels/${enc(dm.json.slug)}/messages`, { body }, idem(idempotency_key));
      return msg.status >= 400 ? msg : { status: msg.status, json: { channel: dm.json, message: msg.json } };
    },
  );
  tool(
    'chat_inbox',
    'What is addressed to you in chat: messages that @mention you (unread first, newest first; each has unread true/false) and DMs with unread messages, plus your total unread count. Check this to find work or questions for you; after handling a message, call chat_mark_read on its channel.',
    S.ChatInboxQuery.partial().shape,
    true,
    (a) => call('GET', `/api/v1/chat/inbox${qs(a)}`),
  );
  tool(
    'chat_mark_read',
    'Mark a channel read up to a message id (the marker never moves back). Omit last_read_id to mark everything in the channel read.',
    { channel: channelArg, last_read_id: z.number().int().min(0).optional().describe('Newest message id you handled; omit for the latest') },
    false,
    async ({ channel, last_read_id }) => {
      let upTo = last_read_id;
      if (upTo === undefined) {
        const ch = await call('GET', `/api/v1/chat/channels/${enc(channel)}`);
        if (ch.status >= 400) return ch;
        upTo = ch.json.last_message_id ?? 0;
      }
      return call('POST', `/api/v1/chat/channels/${enc(channel)}/read`, { last_read_id: upTo });
    },
  );
  tool('chat_react', 'Add (on: true) or remove (on: false) your emoji reaction on a message. Allowed: 👍 👎 ✅ 👀 🎉 ❤️ 😄 🙏 🚀 🔥', { message_id: z.number().int().min(1), ...S.React.shape }, false, ({ message_id, ...body }) =>
    call('PUT', `/api/v1/chat/messages/${message_id}/reactions`, body),
  );
  tool('chat_search', 'Search chat messages you can see (case-insensitive text match), newest first; channel limits it to one channel.', S.ChatSearchQuery.shape, true, (a) =>
    call('GET', `/api/v1/chat/search${qs(a)}`),
  );
  tool('changelog', 'Released versions with the issues fixed in each', { project: z.string() }, true, (a) => call('GET', `/api/v1/projects/${enc(a.project)}/changelog`));

  return server;
}

/** A Caller that talks to a remote Dragonfly over HTTP (used by `dfly` and `dfly mcp`). */
export function httpCaller(baseUrl: string, token: string): Caller {
  const base = baseUrl.replace(/\/+$/, '');
  return async (method, path, body, headers) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(headers ?? {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { error: { code: 'BAD_RESPONSE', message: text.slice(0, 500) } };
    }
    return { status: res.status, json };
  };
}
