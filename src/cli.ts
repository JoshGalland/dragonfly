#!/usr/bin/env node
// dfly: a thin client for agents in a shell. Prints JSON. Env: DRAGONFLY_URL, DRAGONFLY_TOKEN.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildMcpServer, httpCaller } from './mcp.js';

const USAGE = `dfly: Dragonfly client (env DRAGONFLY_URL, DRAGONFLY_TOKEN)
  dfly whoami | projects | project KEY
  dfly search [--project YT] [--status new,confirmed] [--open] [--text crash] [--handler me] [--tag t] [--exclude-tag t]... [--limit 20]
  dfly show YT-12
  dfly report --project YT --summary "..." [--description ..] [--steps ..] [--actual ..] [--severity major]
              [--priority high] [--fingerprint F] [--tag t]... [--env '{"os":"16"}'] [--commit SHA] [--key IDEMPOTENCY_KEY]
  dfly update YT-12 --json '{"priority":"high","expected_revision":3}'
  dfly next [--project YT] [--tag lane-web] [--exclude-tag t]... [--include-feedback] [--include-blocked] [--ttl 1800]
  dfly claim YT-12 [--ttl 1800] | dfly release YT-12 [--note "handoff"]
  dfly note YT-12 "text" [--kind analysis|fix|handoff|comment] [--private]
  dfly transition YT-12 confirmed [--note ..]
  dfly resolve YT-12 [--resolution fixed] [--commit SHA] [--version 0.3.2] [--note ..]
  dfly link YT-12 duplicate_of YT-3
  dfly test YT-12 --name "drops call after 30s keepalive" --result pass|fail|skipped [--kind unit|integration|e2e|manual]
              [--location path] [--command "npm test"] [--commit SHA] [--env ..] [--output-file log.txt] [--key ..]
  dfly tests YT-12            tests with every run and the verification state
  dfly doc YT-12 --title "..." [--url https://..] [--path docs/x.md] [--kind user|api|runbook|changelog|design|other] [--note ..]
  dfly events [--after N] [--project YT]
  dfly summary [--project YT]
  dfly chat channels [--all]                 channels and DMs with unread and mention counts
  dfly chat read <channel> [--limit 50] [--after ID] [--thread ID]
  dfly chat post <channel> "text" [--parent ID] [--key IDEMPOTENCY_KEY]
  dfly chat inbox                            mentions of you and unread DMs
  dfly mcp          run an MCP server on stdio that talks to DRAGONFLY_URL`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string' }, status: { type: 'string' }, open: { type: 'boolean' }, text: { type: 'string' },
    handler: { type: 'string' }, tag: { type: 'string', multiple: true }, limit: { type: 'string' }, offset: { type: 'string' },
    summary: { type: 'string' }, description: { type: 'string' }, steps: { type: 'string' }, expected: { type: 'string' },
    actual: { type: 'string' }, severity: { type: 'string' }, priority: { type: 'string' }, fingerprint: { type: 'string' },
    env: { type: 'string' }, commit: { type: 'string' }, key: { type: 'string' }, json: { type: 'string' }, ttl: { type: 'string' },
    note: { type: 'string' }, kind: { type: 'string' }, private: { type: 'boolean' }, resolution: { type: 'string' },
    version: { type: 'string' }, after: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    name: { type: 'string' }, result: { type: 'string' }, location: { type: 'string' }, command: { type: 'string' },
    'exclude-tag': { type: 'string', multiple: true }, 'include-feedback': { type: 'boolean' }, 'include-blocked': { type: 'boolean' },
    'output-file': { type: 'string' }, title: { type: 'string' }, url: { type: 'string' }, path: { type: 'string' },
    all: { type: 'boolean' }, thread: { type: 'string' }, parent: { type: 'string' },
  },
});
const [cmd, a1, a2, a3] = positionals;
const enc = encodeURIComponent;
const num = (v?: string) => (v === undefined ? undefined : Number(v));
const clean = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
const qs = (obj: Record<string, unknown>) => {
  const e = Object.entries(clean(obj));
  return e.length ? '?' + e.map(([k, v]) => `${k}=${enc(String(v))}`).join('&') : '';
};
function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing ${what}\n\n${USAGE}`);
  return v;
}

async function main() {
  if (!cmd || o.help) return console.log(USAGE);
  const url = need(process.env.DRAGONFLY_URL, 'DRAGONFLY_URL');
  const token = need(process.env.DRAGONFLY_TOKEN, 'DRAGONFLY_TOKEN');
  const call = httpCaller(url, token);

  if (cmd === 'mcp') {
    await buildMcpServer(call).connect(new StdioServerTransport());
    return;
  }

  const ttl = num(o.ttl);
  const req: Record<string, () => Promise<{ status: number; json: any }>> = {
    whoami: () => call('GET', '/api/v1/me'),
    projects: () => call('GET', '/api/v1/projects'),
    project: () => call('GET', `/api/v1/projects/${enc(need(a1, 'project key'))}`),
    search: () =>
      call('GET', `/api/v1/issues${qs({ project: o.project, status: o.status, open: o.open, text: o.text, handler: o.handler, tag: o.tag?.[0], exclude_tags: o['exclude-tag']?.join(','), limit: o.limit, offset: o.offset })}`),
    show: () => call('GET', `/api/v1/issues/${enc(need(a1, 'issue key'))}`),
    report: () =>
      call(
        'POST',
        '/api/v1/issues',
        clean({
          project: need(o.project, '--project'), summary: need(o.summary, '--summary'), description: o.description, steps: o.steps,
          expected: o.expected, actual: o.actual, severity: o.severity, priority: o.priority, fingerprint: o.fingerprint, tags: o.tag,
          environment: o.env ? JSON.parse(o.env) : undefined, commit_sha: o.commit,
        }),
        o.key ? { 'idempotency-key': o.key } : undefined,
      ),
    update: () => call('PATCH', `/api/v1/issues/${enc(need(a1, 'issue key'))}`, JSON.parse(need(o.json, '--json'))),
    next: () => call('POST', '/api/v1/issues/next', clean({ project: o.project, tag: o.tag?.[0], exclude_tags: o['exclude-tag'], include_feedback: o['include-feedback'], include_blocked: o['include-blocked'], ttl_seconds: ttl })),
    claim: () => call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/claim`, clean({ ttl_seconds: ttl })),
    release: () => call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/release`, clean({ note: o.note })),
    note: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/notes`, clean({ body: need(a2, 'note text'), kind: o.kind, visibility: o.private ? 'private' : undefined }),
        o.key ? { 'idempotency-key': o.key } : undefined),
    transition: () => call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/transition`, clean({ status: need(a2, 'status'), resolution: o.resolution, note: o.note, commit_sha: o.commit })),
    resolve: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/transition`,
        clean({ status: 'resolved', resolution: o.resolution ?? 'fixed', commit_sha: o.commit, fixed_version: o.version, note: o.note })),
    link: () => call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/links`, { type: need(a2, 'link type'), target: need(a3, 'target issue') }),
    test: () =>
      call(
        'POST',
        `/api/v1/issues/${enc(need(a1, 'issue key'))}/tests`,
        clean({
          name: need(o.name, '--name'), result: need(o.result, '--result'), kind: o.kind, location: o.location, command: o.command,
          commit_sha: o.commit, environment: o.env ? (/^\s*\{/.test(o.env) ? JSON.parse(o.env) : o.env) : undefined,
          output: o['output-file'] ? readFileSync(o['output-file'], 'utf8') : undefined,
        }),
        o.key ? { 'idempotency-key': o.key } : undefined,
      ),
    tests: () => call('GET', `/api/v1/issues/${enc(need(a1, 'issue key'))}/tests`),
    doc: () =>
      call('POST', `/api/v1/issues/${enc(need(a1, 'issue key'))}/docs`,
        clean({ title: need(o.title, '--title'), url: o.url, path: o.path, kind: o.kind, note: o.note }), o.key ? { 'idempotency-key': o.key } : undefined),
    events: () => call('GET', `/api/v1/events${qs({ after: o.after, project: o.project, limit: o.limit })}`),
    summary: () => call('GET', `/api/v1/summary${qs({ project: o.project })}`),
    chat: () => {
      const sub: Record<string, () => Promise<{ status: number; json: any }>> = {
        channels: () => call('GET', `/api/v1/chat/channels${qs({ all: o.all })}`),
        read: () =>
          o.thread
            ? call('GET', `/api/v1/chat/messages/${enc(o.thread)}/thread`)
            : call('GET', `/api/v1/chat/channels/${enc(need(a2, 'channel'))}/messages${qs({ limit: o.limit, after: o.after })}`),
        post: () =>
          call('POST', `/api/v1/chat/channels/${enc(need(a2, 'channel'))}/messages`, clean({ body: need(a3, 'message text'), parent_id: num(o.parent) }),
            o.key ? { 'idempotency-key': o.key } : undefined),
        inbox: () => call('GET', `/api/v1/chat/inbox${qs({ limit: o.limit })}`),
      };
      const go = sub[need(a1, 'chat subcommand (channels, read, post, inbox)')];
      if (!go) throw new Error(`unknown chat subcommand "${a1}"\n\n${USAGE}`);
      return go();
    },
  };
  const run = req[cmd];
  if (!run) throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
  const res = await run();
  console.log(JSON.stringify(res.json, null, 2));
  if (res.status >= 400) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
