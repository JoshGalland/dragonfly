// The runner (0.15.0): the Claude Code adapter's command line and stream-json reader (synthetic events), the egress
// proxy's decisions and a live proxy, and the whole loop: a real `dfly runner` (local executor), `dfly sandbox-run`
// and the fake agent against a server with a git repository (a local bare repo behind a fake GitHub): a change opened
// with a review, a never-touch path refused without a push, and a stop.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ClaudeStream, claudeArgs, claudeSettings, mcpConfig } from '../src/runner/claude.js';
import { allowed, parseAllow, privateAddress, startEgressProxy } from '../src/runner/egress.js';
import { LocalExecutor } from '../src/runner/executor.js';
import { runRunner } from '../src/runner/daemon.js';
import { scrubberFor } from '../src/runner/scrub.js';
import { FakeGitHub, gitEnv } from './fakegithub.js';
import { setup } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, '.test-dist');

describe('Claude Code adapter', () => {
  it('builds an unattended command line from the run', () => {
    const files = { mcpConfig: '/work/.run/mcp.json', settings: '/work/.run/settings.json' };
    const base = { public_id: '0b0c3a3e-0000-4000-8000-000000000001', model: null, max_usd: null, never_touch: [], allowed_tools: null };
    const a = claudeArgs(base, 'SYSTEM', files);
    expect(a.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(a).toEqual(expect.arrayContaining(['--append-system-prompt', 'SYSTEM', '--mcp-config', files.mcpConfig, '--strict-mcp-config', '--settings', files.settings, '--session-id', base.public_id]));
    expect(a.join(' ')).toContain('--permission-mode bypassPermissions');
    expect(a).not.toContain('--max-budget-usd');
    expect(a).not.toContain('--bare');
    const b = claudeArgs({ ...base, model: 'opus', max_usd: 3, allowed_tools: ['Read', 'Edit', 'Bash(npm test:*)'] }, 'S', files);
    expect(b.join(' ')).toContain('--permission-mode dontAsk --allowedTools Read Edit Bash(npm test:*)');
    expect(b.join(' ')).toContain('--model opus');
    expect(b.join(' ')).toContain('--max-budget-usd 3');
  });

  it('denies edits to never-touch paths with absolute rules, and runs Dragonfly MCP from the environment', () => {
    const s = claudeSettings(['.github/workflows/**', '*.pem'], '/work/repo');
    expect(s.permissions.deny).toEqual(expect.arrayContaining(['Edit(//work/repo/.github/workflows/**)', 'Write(//work/repo/**/*.pem)']));
    expect(mcpConfig(['/usr/bin/node', '/app/dist/cli.js'])).toEqual({ mcpServers: { dragonfly: { command: '/usr/bin/node', args: ['/app/dist/cli.js', 'mcp'] } } });
    expect(JSON.stringify(mcpConfig(['dfly']))).not.toContain('TOKEN');
  });

  it('reads stream-json: usage, phase, the final message and how it ended', () => {
    const s = new ClaudeStream();
    const lines = [
      { type: 'system', subtype: 'init', model: 'claude-opus-x', session_id: 's', tools: ['Bash'] },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Reading the issue.' }, { type: 'tool_use', id: 't1', name: 'mcp__dragonfly__get_issue', input: { issue: 'YT-1' } }], usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 500 } } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '...' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'src/a.ts' } }], usage: { input_tokens: 200, output_tokens: 80 } } },
    ];
    for (const l of lines) expect(s.feed(JSON.stringify(l))).toBe(true);
    expect(s.phase).toBe('act');
    expect(s.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test -- --run' } }] } }))).toBe(true);
    expect(s.phase).toBe('verify');
    expect(s.usage).toMatchObject({ input_tokens: 1200, output_tokens: 130, cache_read_tokens: 500, tool_calls: 3, turns: 3 });
    expect(s.feed('not json')).toBe(false);
    expect(s.feed('{"no":"type"}')).toBe(false);
    s.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 7, total_cost_usd: 0.4123, duration_ms: 9000, result: 'Opened the change.', usage: { input_tokens: 5000, output_tokens: 900 } }));
    expect(s.usage).toMatchObject({ cost_usd: 0.4123, turns: 7, input_tokens: 5000, output_tokens: 900 });
    expect(s.summary).toBe('Opened the change.');
    expect(s.outcome(0)).toEqual({ state: 'succeeded', reason: null });
    const t = new ClaudeStream();
    t.feed(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true }));
    expect(t.outcome(1)).toEqual({ state: 'failed', reason: 'budget' });
    expect(new ClaudeStream().outcome(1)).toEqual({ state: 'failed', reason: 'agent_exit' });
  });

  it('scrubs the exact secrets the runner passed in, and token shapes', () => {
    const scrub = scrubberFor(['dfly_runtoken_abcdefghijklmnop', 'sk-ant-oat01-SECRETSECRETSECRET', null, 'short']);
    expect(scrub('x dfly_runtoken_abcdefghijklmnop y sk-ant-oat01-SECRETSECRETSECRET short')).toBe('x [redacted] y [redacted] short');
  });
});

describe('egress proxy', () => {
  it('allows listed hosts on 443 (and listed ports), wildcards by suffix; refuses private addresses', () => {
    const rules = parseAllow(['github.com', '*.npmjs.org', 'dragonfly.local:8080', 'http://plain.example']);
    expect(allowed(rules, 'github.com', 443)).toBe(true);
    expect(allowed(rules, 'github.com', 22)).toBe(false);
    expect(allowed(rules, 'evil-github.com', 443)).toBe(false);
    expect(allowed(rules, 'registry.npmjs.org', 443)).toBe(true);
    expect(allowed(rules, 'dragonfly.local', 8080)).toBe(true);
    expect(allowed(rules, 'plain.example', 80)).toBe(true);
    expect(allowed(rules, 'example.com', 443)).toBe(false);
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.17.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) expect(privateAddress(ip)).toBe(true);
    for (const ip of ['140.82.112.3', '1.1.1.1', '2606:4700::1111']) expect(privateAddress(ip)).toBe(false);
  });

  it('a live proxy refuses what is not allowed and tunnels what is', async () => {
    const target: Server = createServer((_q, s) => s.end('hello'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const tport = (target.address() as any).port;
    const logs: any[] = [];
    const proxy = startEgressProxy({ port: 0, host: '127.0.0.1', allow: ['localhost:' + tport, 'blocked.local:' + tport], privateOk: ['localhost'], log: (l) => logs.push(l) });
    await new Promise((r) => proxy.once('listening', r));
    const pport = (proxy.address() as any).port;
    const connect = (host: string) =>
      new Promise<number>((res) => {
        const q = request({ host: '127.0.0.1', port: pport, method: 'CONNECT', path: `${host}:${tport}` });
        q.on('connect', (r, sock) => (sock.destroy(), res(r.statusCode ?? 0)));
        q.on('error', () => res(-1));
        q.end();
      });
    expect(await connect('localhost')).toBe(200);
    expect(await connect('example.com')).toBe(403);
    // Allowed by name but resolves to a private address and isn't private-ok: refused.
    const viaPlain = await new Promise<number>((res) => {
      const q = request({ host: '127.0.0.1', port: pport, method: 'GET', path: `http://127.0.0.1:${tport}/` });
      q.on('response', (r) => (r.resume(), res(r.statusCode ?? 0)));
      q.end();
    });
    expect(viaPlain).toBe(403);
    expect(logs.filter((l) => l.egress === 'refused').map((l) => l.host)).toEqual(['example.com', '127.0.0.1']);
    proxy.close();
    target.close();
  });
});

/** A bare repository standing in for GitHub's git side, kept in step with the fake GitHub API both ways. */
function gitBridge(fake: FakeGitHub) {
  const dir = mkdtempSync(join(tmpdir(), 'dfly-bare-'));
  const bare = join(dir, 'app.git');
  const g = (args: string[], cwd = bare) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = join(dir, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# app\n');
  mkdirSync(join(seed, 'src'));
  writeFileSync(join(seed, 'src', 'app.ts'), 'export const x = 1;\n');
  for (const a of [['add', '-A'], ['-c', 'user.name=josh', '-c', 'user.email=j@example.com', 'commit', '-q', '-m', 'Initial commit'], ['push', '-q', bare, 'main']]) g(a, seed);
  fake.refs.clear();
  /** Bare → fake: every branch and the commits behind it. */
  const syncIn = () => {
    for (const line of g(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']).split('\n').filter(Boolean)) {
      const [ref, sha] = line.split(' ') as [string, string];
      for (const c of g(['rev-list', '--format=%H %P%n%an%n%s', sha]).split('commit ').filter(Boolean)) {
        const [, head, author, subject] = c.split('\n');
        const [csha, ...parents] = head!.trim().split(' ');
        if (fake.commits.has(csha!)) continue;
        const files = g(['diff-tree', '--root', '--no-commit-id', '-r', '--name-status', csha!]).split('\n').filter(Boolean).map((l) => {
          const [st, f] = l.split('\t');
          return { filename: f!, status: st === 'A' ? 'added' : st === 'D' ? 'removed' : 'modified', additions: 1, deletions: 0, patch: '' };
        });
        fake.commits.set(csha!, { sha: csha!, message: subject ?? '', parents: parents.filter(Boolean), author: author ?? 'agent', files });
      }
      fake.refs.set(ref, sha);
      for (const p of fake.pulls) if (p.state === 'open' && `refs/heads/${p.head}` === ref) p.head_sha = sha;
    }
  };
  /** Fake → bare: branches the API made (issue branches). */
  const syncOut = () => {
    for (const [ref, sha] of fake.refs) {
      if (!ref.startsWith('refs/heads/')) continue;
      if (spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: bare }).status !== 0) continue;
      if (spawnSync('git', ['show-ref', '--verify', '--quiet', ref], { cwd: bare }).status === 0) continue;
      g(['update-ref', ref, sha]);
    }
  };
  syncIn();
  const inner = fake.fetch;
  const fetch: typeof fake.fetch = async (url, init) => {
    syncIn();
    const r = await inner(url, init);
    syncOut();
    return r;
  };
  return { bare, fetch, g, env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/acme/app.git' } };
}

describe('the whole loop: dfly runner, sandbox-run and the fake agent', () => {
  beforeAll(() => {
    // The runner starts `dfly sandbox-run` as a process, so it needs the compiled CLI.
    execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(ROOT, 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { stdio: 'inherit' });
  }, 180_000);

  async function loopWorld() {
    const fake = new FakeGitHub();
    const bridge = gitBridge(fake);
    const ctx = await setup({ git: { env: gitEnv(), fetch: bridge.fetch, inline: true, publicUrl: 'https://df.test', providerOptions: { writeGapMs: 0 } } });
    Object.defineProperty(ctx.clock, 't', { get: () => Date.now(), set: () => {} });
    expect((await ctx.asAdmin('POST', '/projects/YT/repos', { repo: 'acme/app' })).status).toBe(201);
    await ctx.member('run-1', 'developer');
    const dev = await ctx.member('dev', 'developer', 'human');
    expect((await ctx.asAdmin('PATCH', '/projects/YT/runner', { enabled: true, adapters: ['fake'], pool: ['run-1'], never_touch: ['.github/workflows/**'] })).status).toBe(200);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(ctx.app.server.address() as any).port}`;
    const runnerToken = (ctx.app as any).dragonfly.runs.createRunner('box-1').token.token as string;
    const workDir = mkdtempSync(join(tmpdir(), 'dfly-runs-'));
    const runner = (maxRuns: number, signal?: AbortSignal) =>
      runRunner({
        url, token: runnerToken, name: 'box-1', max: 1, executor: new LocalExecutor([process.execPath, join(DIST, 'cli.js')], bridge.env),
        adapters: ['fake'], workDir, pollMs: 200, keepDays: 7, egress: [], maxRuns, log: () => {}, heartbeatMs: 300, signal: signal ?? new AbortController().signal,
      });
    const issue = async (summary: string) => (await ctx.asAdmin('POST', '/issues', { project: 'YT', summary, acceptance_criteria: '- [ ] done' })).body.issue.key as string;
    return { ...ctx, fake, bridge, dev, url, runner, workDir, issue };
  }

  it('works an issue and opens a change with a review request; the log and Factory show it', async () => {
    const w = await loopWorld();
    const key = await w.issue('Add the fake file');
    const run = (await w.dev('POST', `/issues/${key}/runs`, { reason: 'loop test' })).body;
    await w.runner(1);
    const got = (await w.dev('GET', `/runs/${run.id}`)).body.run;
    expect(got).toMatchObject({ state: 'succeeded', outcome: 'review_requested', agent: 'run-1', runner: 'box-1', change: expect.objectContaining({ state: expect.any(String) }) });
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.status).toBe('review');
    const branch = issue.branch ?? got.branch;
    expect(w.bridge.g(['show', `refs/heads/${branch}:RUNNER_FAKE.md`])).toContain(`Changed by fake run ${run.id}`);
    const log = (await w.dev('GET', `/runs/${run.id}/log`)).body;
    const text = log.lines.map((l: any) => l.text).join('\n');
    expect(text).toContain('phase: context');
    expect(text).toContain('Opened a change');
    expect(text).not.toMatch(/dfly_[A-Za-z0-9_-]{20,}/);
    expect(log.done).toBe(true);
    // The run's token is dead now.
    expect(existsSync(join(w.workDir, got.public_id, '.run', 'result.json'))).toBe(true);
    expect(readFileSync(join(w.workDir, got.public_id, '.run', 'job.json'), 'utf8')).not.toContain('dfly_');
    await w.app.close();
  }, 120_000);

  it('a never-touch change is not pushed: the run fails as no_go_path and the issue is handed back', async () => {
    const w = await loopWorld();
    const key = await w.issue('Change the CI workflow');
    const run = (await w.dev('POST', `/issues/${key}/runs`, { model: 'never-touch' })).body;
    await w.runner(1);
    const got = (await w.dev('GET', `/runs/${run.id}`)).body.run;
    expect(got).toMatchObject({ state: 'failed', reason: 'no_go_path', change: null });
    const issue = (await w.asAdmin('GET', `/issues/${key}`)).body;
    expect(issue.claim).toBeNull();
    expect(issue.tags).toContain('runner-failed');
    const branch = got.branch;
    expect(spawnSync('git', ['cat-file', '-e', `refs/heads/${branch}:.github/workflows/x`], { cwd: w.bridge.bare }).status).not.toBe(0);
    expect(w.bridge.g(['-C', join(w.workDir, got.public_id, 'repo'), 'log', '--format=%s', '-1'])).toContain('touch .github/workflows/x');
    await w.app.close();
  }, 120_000);

  it('a stop request reaches a sleeping agent through the heartbeat; the run ends cancelled', async () => {
    const w = await loopWorld();
    const key = await w.issue('Sleep until stopped');
    const run = (await w.dev('POST', `/issues/${key}/runs`, { model: 'sleep' })).body;
    const done = w.runner(1);
    for (let i = 0; i < 100; i++) {
      const r = (await w.dev('GET', `/runs/${run.id}`)).body.run;
      if (r.state === 'running') break;
      await new Promise((res) => setTimeout(res, 100));
    }
    expect((await w.dev('POST', `/runs/${run.id}/cancel`, { note: 'test stop' })).body.run.cancel_requested).toBe(true);
    await done; // the next heartbeat carries the stop
    expect((await w.dev('GET', `/runs/${run.id}/log`)).body.lines.map((l: any) => l.text).join('\n')).toContain('Stop requested');
    const got = (await w.dev('GET', `/runs/${run.id}`)).body.run;
    expect(got.state).toBe('cancelled');
    expect((await w.asAdmin('GET', `/issues/${key}`)).body.claim).toBeNull();
    await w.app.close();
  }, 120_000);
});
