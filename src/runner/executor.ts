// Where a run's sandbox runs.
//
// DockerExecutor (the real one): per run, an internal Docker network with no route out, an egress proxy container on
// that network and the default bridge (the only way out, allowlisted), and the sandbox container on the internal
// network only. The sandbox mounts nothing but the run's folder, runs as the runner's own uid with every capability
// dropped, a read-only root, no new privileges, and limits on CPU, memory and processes. No Docker socket, no host
// home, no credentials but what the run is given in its environment (its run token, and for Claude the subscription
// token).
//
// LocalExecutor (tests and e2e only): runs `dfly sandbox-run` as a child process. No isolation at all.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export interface Launch {
  runId: number;
  workDir: string;
  /** Environment for the sandbox: DRAGONFLY_URL, DRAGONFLY_TOKEN and, for Claude, CLAUDE_CODE_OAUTH_TOKEN. */
  env: Record<string, string>;
  image: string | null;
  /** Hosts the run may reach (egress proxy allowlist). */
  egress: string[];
  /** Hosts that may resolve to private addresses (the Dragonfly server, when local). */
  privateOk: string[];
  onLine: (line: string) => void;
}

export interface Handle {
  /** Ask the sandbox to stop (it still runs its finisher). */
  stop(reason: 'cancelled' | 'timed_out'): void;
  done: Promise<number | null>;
}

export interface Executor {
  readonly name: 'docker' | 'local';
  start(l: Launch): Promise<Handle>;
  /** Containers and networks of runs that aren't live any more (after a crash). */
  sweep?(liveRunIds: number[]): void;
  /** Re-attach to a run's sandbox that outlived a runner restart; null when there is none. */
  reattach?(l: Launch): Handle | null;
}

function lines(stream: NodeJS.ReadableStream | null, onLine: (l: string) => void) {
  if (stream) createInterface({ input: stream }).on('line', onLine);
}

function stopFile(workDir: string, reason: string) {
  try {
    writeFileSync(join(workDir, '.run', 'stop'), reason);
  } catch {
    /* the folder went */
  }
}

export class LocalExecutor implements Executor {
  readonly name = 'local' as const;
  /** extraEnv: more environment for the sandbox (tests map repository URLs to local folders with it). */
  constructor(
    private dfly: string[],
    private extraEnv: Record<string, string> = {},
  ) {}

  async start(l: Launch): Promise<Handle> {
    const home = join(l.workDir, '.home');
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, NODE_OPTIONS: '--disable-warning=ExperimentalWarning --disable-warning=UNDICI-EHPA', ...this.extraEnv, ...l.env };
    spawnSync('mkdir', ['-p', home]);
    const child: ChildProcess = spawn(this.dfly[0]!, [...this.dfly.slice(1), 'sandbox-run', '--dir', l.workDir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    lines(child.stdout, l.onLine);
    lines(child.stderr, (m) => l.onLine(JSON.stringify({ dfly: 'log', s: 'stderr', m })));
    return {
      stop: (reason) => {
        stopFile(l.workDir, reason);
        child.kill('SIGTERM');
      },
      done: new Promise((res) => {
        child.on('close', (code) => res(code));
        child.on('error', () => res(127));
      }),
    };
  }
}

export interface DockerOptions {
  image: string;
  /** Prefix of every container and network name (dfly-run). */
  prefix: string;
  runner: string;
  cpus: string;
  memory: string;
  pids: number;
  /** Map host.docker.internal to the host, for a Dragonfly server on this machine. */
  hostGateway: boolean;
  docker?: string;
}

export class DockerExecutor implements Executor {
  readonly name = 'docker' as const;
  private docker: string;
  constructor(private o: DockerOptions) {
    this.docker = o.docker ?? 'docker';
  }

  private names(id: number) {
    const base = `${this.o.prefix}-${id}`;
    return { net: `${base}-net`, proxy: `${base}-egress`, box: `${base}-sandbox` };
  }

  private d(args: string[]) {
    const r = spawnSync(this.docker, args, { encoding: 'utf8' });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
  }

  private labels(id: number) {
    return ['--label', `dragonfly.run=${id}`, '--label', `dragonfly.runner=${this.o.runner}`];
  }

  private cleanup(id: number) {
    const n = this.names(id);
    this.d(['rm', '-f', n.box, n.proxy]);
    this.d(['network', 'rm', n.net]);
  }

  /** The egress proxy's refusals and connections, into the run's log. */
  private tailProxy(id: number, onLine: (l: string) => void) {
    const p = spawn(this.docker, ['logs', '-f', this.names(id).proxy], { stdio: ['ignore', 'pipe', 'pipe'] });
    const each = (line: string) => {
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        return onLine(JSON.stringify({ dfly: 'log', s: 'egress', m: line }));
      }
      if (j.egress === 'refused') onLine(JSON.stringify({ dfly: 'egress', refused: true, m: `refused ${j.method} ${j.host}:${j.port} (${j.reason})` }));
      else if (j.egress === 'allowed') onLine(JSON.stringify({ dfly: 'log', s: 'egress', m: `allowed ${j.method} ${j.host}:${j.port}` }));
    };
    lines(p.stdout, each);
    lines(p.stderr, each);
    return p;
  }

  async start(l: Launch): Promise<Handle> {
    const n = this.names(l.runId);
    const image = l.image ?? this.o.image;
    this.cleanup(l.runId);
    const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    const harden = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only'];
    const fail = (what: string, err: string) => {
      this.cleanup(l.runId);
      throw new Error(`${what}: ${err}`);
    };
    let r = this.d(['network', 'create', '--internal', ...this.labels(l.runId), n.net]);
    if (!r.ok) fail('docker network create', r.err);
    r = this.d([
      'run', '-d', '--name', n.proxy, ...this.labels(l.runId), ...harden, '--user', uid, '--memory', '256m', '--pids-limit', '128',
      ...(this.o.hostGateway ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
      '--entrypoint', 'dfly', image, 'egress-proxy', '--port', '3128', '--allow', l.egress.join(','), '--private-ok', l.privateOk.join(','),
    ]);
    if (!r.ok) fail('egress proxy', r.err);
    r = this.d(['network', 'connect', '--alias', 'egress', n.net, n.proxy]);
    if (!r.ok) fail('docker network connect', r.err);
    const tail = this.tailProxy(l.runId, l.onLine);
    const proxy = 'http://egress:3128';
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries({
      HOME: '/home/run', HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '', no_proxy: '',
      NODE_USE_ENV_PROXY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NODE_OPTIONS: '--disable-warning=ExperimentalWarning --disable-warning=UNDICI-EHPA',
    })) envArgs.push('-e', `${k}=${v}`);
    // Secrets go by name only (-e NAME), so they never appear in a process list; the values come from this process.
    for (const k of Object.keys(l.env)) envArgs.push('-e', k);
    const args = [
      'run', '--name', n.box, ...this.labels(l.runId), '--init', '--sig-proxy=false', ...harden, '--user', uid,
      '--network', n.net, '--cpus', this.o.cpus, '--memory', this.o.memory, '--pids-limit', String(this.o.pids),
      '--tmpfs', '/tmp:rw,exec,nosuid,size=2g', '--tmpfs', `/home/run:rw,exec,nosuid,size=1g,uid=${uid.split(':')[0]},gid=${uid.split(':')[1]},mode=0700`,
      '-v', `${l.workDir}:/work`, '-w', '/work', ...envArgs,
      '--entrypoint', 'dfly', image, 'sandbox-run', '--dir', '/work',
    ];
    const child = spawn(this.docker, args, { env: { ...process.env, ...l.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    lines(child.stdout, l.onLine);
    lines(child.stderr, (m) => l.onLine(JSON.stringify({ dfly: 'log', s: 'stderr', m })));
    return {
      stop: (reason) => {
        stopFile(l.workDir, reason);
        spawn(this.docker, ['stop', '-t', '90', n.box], { stdio: 'ignore' });
      },
      done: new Promise((res) => {
        child.on('close', (code) => {
          tail.kill();
          this.cleanup(l.runId);
          res(code);
        });
        child.on('error', () => res(127));
      }),
    };
  }

  reattach(l: Launch): Handle | null {
    const n = this.names(l.runId);
    const state = this.d(['inspect', '-f', '{{.State.Running}}', n.box]);
    if (!state.ok || state.out !== 'true') return null;
    const tail = this.tailProxy(l.runId, l.onLine);
    const logs = spawn(this.docker, ['logs', '-f', '--since', '1s', n.box], { stdio: ['ignore', 'pipe', 'pipe'] });
    lines(logs.stdout, l.onLine);
    const wait = spawn(this.docker, ['wait', n.box], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    wait.stdout!.on('data', (d) => (out += d));
    return {
      stop: (reason) => {
        stopFile(l.workDir, reason);
        spawn(this.docker, ['stop', '-t', '90', n.box], { stdio: 'ignore' });
      },
      done: new Promise((res) => {
        wait.on('close', () => {
          logs.kill();
          tail.kill();
          this.cleanup(l.runId);
          res(Number(out.trim()) || 0);
        });
      }),
    };
  }

  sweep(liveRunIds: number[]) {
    const live = new Set(liveRunIds.map(String));
    const ids = new Set<string>();
    for (const line of this.d(['ps', '-a', '--filter', `label=dragonfly.runner=${this.o.runner}`, '--format', '{{.Label "dragonfly.run"}}']).out.split('\n')) if (line) ids.add(line);
    for (const line of this.d(['network', 'ls', '--filter', `label=dragonfly.runner=${this.o.runner}`, '--format', '{{.Label "dragonfly.run"}}']).out.split('\n')) if (line) ids.add(line);
    for (const id of ids) if (!live.has(id)) this.cleanup(Number(id));
  }
}
