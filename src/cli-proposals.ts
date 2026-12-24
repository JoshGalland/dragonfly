// dfly skills proposals | proposal | propose | approve | reject | withdraw (DF-45): skill change proposals from the CLI.
import { readFileSync } from 'node:fs';
import type { CallResult, Caller } from './mcp.js';

export const PROPOSALS_USAGE = `  dfly skills proposals [--project YT] [--state open|approved|rejected|withdrawn|superseded|all]
              skill change proposals you can see (default: open ones)
  dfly skills proposal ID                    one proposal with its diff against the skill as it is now
  dfly skills propose --file proposal.json | --file SKILL.md [--kind create|edit|archive|merge] [--project YT]
              [--name NAME | --skill ID-or-NAME] [--description ..] [--reason ..] [--evidence YT-1,YT-2] [--revision N]
              proposes a skill change for a person to approve: a JSON file is the request body; a Markdown file is the
              body (front matter "key: value" lines may give kind, name, skill, project, description, reason, evidence,
              audience, always_load, base_revision); flags win over the file
  dfly skills approve ID [--note ..] [--revision CURRENT] [--merged ID=REVISION,..] | reject ID --reason ".." | withdraw ID [--note ..]
              (approve and reject: people who may write the skills; --revision and --merged when the skill,
              or one a merge archives, changed since: the current revision you read)`;

type Opts = Record<string, any>;
const enc = encodeURIComponent;
const csv = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

/** A Markdown proposal: optional front matter of "key: value" lines, then the skill body. */
export function parseProposalMarkdown(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let body = text;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (m) {
    body = text.slice(m[0].length);
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      const [, k, raw] = kv as unknown as [string, string, string];
      const v = raw.replace(/^["']|["']$/g, '');
      if (k === 'evidence' || k === 'audience' || k === 'merge_from') out[k] = csv(v.replace(/^\[|\]$/g, '')).map((x) => (k === 'merge_from' && /^\d+$/.test(x) ? Number(x) : x));
      else if (k === 'always_load') out[k] = v === 'true';
      else if (k === 'base_revision') out[k] = Number(v);
      else if (k === 'skill') out[k] = /^\d+$/.test(v) ? Number(v) : v;
      else out[k] = v;
    }
  }
  if (body.trim()) out.body = body.replace(/^\s*\n/, '');
  return out;
}

export async function proposalsCommand(call: Caller, sub: string, id: string | undefined, o: Opts, need: (v: string | undefined, what: string) => string): Promise<CallResult> {
  const qs = (p: Record<string, unknown>) => {
    const parts = Object.entries(p).filter(([, v]) => v !== undefined).map(([k, v]) => `${enc(k)}=${enc(String(v))}`);
    return parts.length ? `?${parts.join('&')}` : '';
  };
  const pid = () => enc(need(id, 'proposal id'));
  switch (sub) {
    case 'proposals':
      return call('GET', `/api/v1/skills/proposals${qs({ project: o.project, state: o.state, limit: o.limit })}`);
    case 'proposal':
      return call('GET', `/api/v1/skills/proposals/${pid()}`);
    case 'propose': {
      const file = o.file?.[0] as string | undefined;
      let body: Record<string, unknown> = {};
      if (file) body = /\.json$/i.test(file) ? JSON.parse(readFileSync(file, 'utf8')) : parseProposalMarkdown(readFileSync(file, 'utf8'));
      const flags: Record<string, unknown> = {
        kind: o.kind, project: o.project, name: o.name, description: o.description, reason: o.reason,
        skill: o.skill === undefined ? undefined : /^\d+$/.test(o.skill) ? Number(o.skill) : o.skill,
        evidence: o.evidence === undefined ? undefined : csv(o.evidence),
        audience: o.audience === undefined ? undefined : csv(o.audience),
        base_revision: o.revision === undefined ? undefined : Number(o.revision),
      };
      for (const [k, v] of Object.entries(flags)) if (v !== undefined) body[k] = v;
      if (!body.kind) body.kind = body.skill === undefined ? 'create' : 'edit';
      return call('POST', '/api/v1/skills/proposals', body);
    }
    case 'approve':
      return call('POST', `/api/v1/skills/proposals/${pid()}/approve`, {
        ...(o.note ? { note: o.note } : {}), ...(o.revision ? { current_revision: Number(o.revision) } : {}),
        ...(o.merged ? { merge_revisions: Object.fromEntries(csv(o.merged).map((x) => [x.split('=')[0], Number(x.split('=')[1])])) } : {}),
      });
    case 'reject':
      return call('POST', `/api/v1/skills/proposals/${pid()}/reject`, { reason: need(o.reason, '--reason (why it is rejected)') });
    case 'withdraw':
      return call('POST', `/api/v1/skills/proposals/${pid()}/withdraw`, o.note ? { note: o.note } : {});
    default:
      throw new Error(`unknown skills subcommand "${sub}"\n\n${PROPOSALS_USAGE}`);
  }
}
