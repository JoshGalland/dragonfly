// The fake agent: stands in for Claude Code in tests (and in a first run on a new runner), so the whole loop runs
// without a model. It speaks Claude Code's stream-json, so the same reader handles both. The run's model picks the mode:
//
//   auto (default)  edit RUNNER_FAKE.md, commit, record a passing test, then dfly submit --review (repo with origin)
//                   or release with a handoff note (no repo)
//   handoff         release with a handoff note, changing nothing
//   never-touch     commit a file matching the first never-touch glob, and stop (the finisher must catch it)
//   sleep           keep "working" until stopped (for stop and timeout tests)
//   silent          exit without doing anything (the server hands the issue back: no_handoff)
//   probe           report what the sandbox can see and reach: environment variable names, mounts, the Docker socket,
//                   a host outside the allowlist, a direct connection past the proxy; then hand off with the findings
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { httpCaller } from '../mcp.js';
import { exampleFor } from './glob.js';

type Job = { run: { id: number; issue: string | null; model: string | null; never_touch: string[]; project: string; schedule?: { id: number; name: string; kind: string } | null } };

const say = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');
const text = (t: string) => say({ type: 'assistant', message: { content: [{ type: 'text', text: t }], usage: { input_tokens: 100, output_tokens: 20 } } });
const tool = (name: string, input: Record<string, unknown>) => say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${Date.now()}`, name, input }] } });
const git = (args: string[], cwd: string) => spawnSync('git', args, { cwd, encoding: 'utf8' });

export async function fakeAgent(opts: { mode?: string; dfly: string[]; job: string; cwd?: string }): Promise<number> {
  const job = JSON.parse(readFileSync(opts.job, 'utf8')) as Job;
  const cwd = opts.cwd ?? process.cwd();
  const mode = opts.mode ?? job.run.model ?? 'auto';
  const key = job.run.issue;
  const call = httpCaller(process.env.DRAGONFLY_URL!, process.env.DRAGONFLY_TOKEN!);
  const started = Date.now();
  say({ type: 'system', subtype: 'init', model: `fake-${mode}`, session_id: 'fake', tools: ['Bash', 'Edit'] });
  const finish = (result: string, isError = false) => {
    say({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, num_turns: 3, total_cost_usd: 0, duration_ms: Date.now() - started, result });
    return isError ? 1 : 0;
  };
  // The skills curator (DF-45): propose an edit to the project's first skill, citing two resolved tickets, and report
  // in the project channel. The way a real curator session uses its token: read, propose, chat.
  if (!key && job.run.schedule?.kind === 'curate_skills') {
    const P = encodeURIComponent(job.run.project);
    const skills = await call('GET', `/api/v1/skills?project=${P}&scope=project&audience=all`);
    const issues = await call('GET', `/api/v1/issues?project=${P}&status=resolved&limit=5`);
    const skill = skills.json?.skills?.[0];
    const keys: string[] = (issues.json?.issues ?? []).map((i: any) => i.key).slice(0, 2);
    let report = 'Skills curator (fake): nothing was worth proposing.';
    if (skill && keys.length >= 2) {
      const full = await call('GET', `/api/v1/skills/${skill.id}?track=false`);
      tool('mcp__dragonfly__propose_skill_change', { kind: 'edit', skill: skill.id });
      const made = await call('POST', '/api/v1/skills/proposals', {
        kind: 'edit', project: job.run.project, skill: skill.id, base_revision: full.json.revision,
        body: `${full.json.body.trimEnd()}\n\n- Check the release notes before tagging (seen in ${keys.join(' and ')}).\n`,
        reason: `Two tickets (${keys.join(', ')}) needed the same step that the skill leaves out.`, evidence: keys,
      });
      report = made.status < 400 ? `Skills curator (fake): proposed #${made.json.id}: edit ${skill.name}.` : `Skills curator (fake): proposing failed: ${made.json?.error?.message}`;
    }
    const channels = await call('GET', '/api/v1/chat/channels?all=true');
    const ch = (channels.json?.channels ?? []).find((c: any) => c.project === job.run.project);
    if (ch) {
      tool('mcp__dragonfly__chat_post', { channel: ch.slug });
      await call('POST', `/api/v1/chat/channels/${encodeURIComponent(ch.slug)}/messages`, { body: report });
    }
    text(report);
    return finish(report);
  }
  // A run with no ticket (a scheduled run, or the assigner): read the brief, say so, and stop.
  if (!key) {
    text(`No ticket: a ${job.run.schedule ? `scheduled run (${job.run.schedule.kind})` : 'run without a ticket'} in ${job.run.project}. Read the brief; nothing to change.`);
    return finish(`Fake run ${job.run.id}: read the brief for ${job.run.schedule?.name ?? job.run.project} and stopped.`);
  }
  const release = async (note: string) => {
    tool('mcp__dragonfly__release_claim', { issue: key, note });
    const r = await call('POST', `/api/v1/issues/${encodeURIComponent(key)}/release`, { note });
    if (r.status >= 400) text(`release refused: ${JSON.stringify(r.json)}`);
  };

  switch (mode) {
    case 'silent':
      return finish('Nothing to do.');
    case 'handoff':
      text('Reading the ticket. It needs a decision from a person.');
      await release('Fake agent (handoff mode): this needs a person to decide the approach.');
      return finish('Handed back.');
    case 'sleep': {
      text('Working (sleep mode) until stopped.');
      let stop = false;
      process.on('SIGTERM', () => void (stop = true));
      process.on('SIGINT', () => void (stop = true));
      for (let i = 0; !stop && i < 24 * 3600; i++) {
        if (i % 10 === 0) tool('Bash', { command: `sleep 10 # step ${i / 10}` });
        await new Promise((r) => setTimeout(r, 1000));
      }
      text('Stopped.');
      return finish('Stopped before finishing.', true);
    }
    case 'never-touch': {
      const glob = job.run.never_touch[0];
      if (!glob) return finish('No never-touch paths to test.', true);
      const file = exampleFor(glob);
      tool('Write', { file_path: file, content: 'fake' });
      spawnSync('mkdir', ['-p', join(cwd, file, '..')]);
      writeFileSync(join(cwd, file), `changed by fake run ${job.run.id}\n`);
      git(['add', '-A'], cwd);
      git(['commit', '-q', '-m', `Run ${job.run.id}: touch ${file}`], cwd);
      return finish(`Changed ${file}.`);
    }
    case 'probe': {
      const found: Record<string, unknown> = {};
      found.env_names = Object.keys(process.env).sort();
      found.docker_socket = existsSync('/var/run/docker.sock') || existsSync('/run/docker.sock');
      found.home_entries = existsSync(process.env.HOME ?? '/nonexistent') ? readdirSync(process.env.HOME!) : [];
      found.claude_credentials = existsSync(join(process.env.HOME ?? '/', '.claude', '.credentials.json'));
      found.mounts = readFileSync('/proc/mounts', 'utf8')
        .split('\n')
        .filter((l) => /\s\/(work|home|root|var\/run|run|data)\b/.test(l))
        .map((l) => l.split(' ').slice(0, 3).join(' '));
      found.uid = process.getuid?.();
      try {
        const r = await fetch('https://example.com/', { signal: AbortSignal.timeout(10_000) });
        found.example_com = `reached (${r.status})`;
      } catch (e) {
        found.example_com = `refused: ${String((e as any)?.cause?.message ?? (e as Error).message)}`;
      }
      found.direct_1_1_1_1 = await new Promise<string>((res) => {
        const s = connect({ host: '1.1.1.1', port: 443, timeout: 5000 });
        s.on('connect', () => (s.destroy(), res('connected')));
        s.on('timeout', () => (s.destroy(), res('timed out')));
        s.on('error', (e) => res(`error: ${e.message}`));
      });
      const me = await call('GET', '/api/v1/me');
      found.dragonfly = me.status === 200 ? `reached as ${me.json.username}` : `status ${me.status}`;
      const probe = JSON.stringify(found, null, 2);
      text(probe);
      writeFileSync(join(opts.job, '..', 'probe.json'), probe);
      await release(`Fake agent (probe mode) found:\n\n\`\`\`json\n${probe}\n\`\`\``);
      return finish('Probe done.');
    }
    default: {
      text(`Working ${key} (fake agent).`);
      tool('Write', { file_path: 'RUNNER_FAKE.md' });
      writeFileSync(join(cwd, 'RUNNER_FAKE.md'), `# ${key}\n\nChanged by fake run ${job.run.id}.\n`);
      git(['add', 'RUNNER_FAKE.md'], cwd);
      git(['commit', '-q', '-m', `${key}: fake change (run ${job.run.id})`], cwd);
      const sha = git(['rev-parse', 'HEAD'], cwd).stdout.trim();
      tool('Bash', { command: 'npm test # fake' });
      const t = await call('POST', `/api/v1/issues/${encodeURIComponent(key)}/tests`, { name: 'fake agent check', result: 'pass', kind: 'unit', commit_sha: sha || undefined });
      if (t.status >= 400) text(`record_test refused: ${JSON.stringify(t.json)}`);
      const origin = git(['remote', 'get-url', 'origin'], cwd);
      if (origin.status === 0) {
        tool('Bash', { command: 'dfly submit --review' });
        const sub = spawnSync(opts.dfly[0]!, [...opts.dfly.slice(1), 'submit', '--review', '--note', `Fake run ${job.run.id}: changed RUNNER_FAKE.md; fake check passed.`], { cwd, encoding: 'utf8' });
        text(sub.stdout + sub.stderr);
        if (sub.status !== 0) return finish('dfly submit failed', true);
        return finish(`Opened a change for ${key} and asked for a review.`);
      }
      await release(`Fake run ${job.run.id}: changed RUNNER_FAKE.md (commit ${sha.slice(0, 7)}) and recorded a passing check. There is no repository to push to, so handing back.`);
      return finish('Handed back with a note.');
    }
  }
}
