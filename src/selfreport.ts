// Dragonfly reports its own failures as tickets (DF-15): server errors (a request that ends in 500), a crash that
// kills the process (written to a file first, filed on the next start) and errors in the web app. Off unless a
// project is named (DRAGONFLY_SELF_REPORT=KEY). Reports are filed by the user `dragonfly-self`, made on first use
// with the reporter role on that project. The same error is filed at most once in ten minutes, and at most twenty
// reports go out in an hour; nothing here ever throws into the request that failed.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { DB } from './db.js';
import type { Actor, Service } from './service.js';
import { linesOf, oneLine } from './text.js';
import { VERSION } from './version.js';

type Row = Record<string, any>;

export const SELF_REPORT_USER = 'dragonfly-self';
export const SELF_REPORT_TAG = 'self-report';
const SAME_ERROR_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const PER_HOUR = 20;
const CLIENT_PER_USER = 5;

export interface SelfReportConfig {
  /** Project key the reports go to; null turns self-reporting off. */
  project: string | null;
  /** Where a fatal error is written before the process exits. */
  crashFile?: string | null;
  log?: (msg: string, data?: unknown) => void;
}

export interface ClientError {
  name: string;
  message?: string | undefined;
  stack?: string | undefined;
  path?: string | undefined;
  source?: 'error' | 'unhandledrejection' | 'boundary' | undefined;
  app_version?: string | undefined;
}

const line = (s: unknown, n: number) => oneLine(linesOf(String(s ?? ''))[0]).slice(0, n);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Write a fatal error where the next start finds it. Synchronous, and never throws: the process is about to exit. */
export function writeCrashFile(path: string, err: unknown, origin: string) {
  try {
    const e = err instanceof Error ? err : new Error(String(err));
    writeFileSync(path, JSON.stringify({ v: 1, at: new Date().toISOString(), origin, version: VERSION, node: process.version, name: e.name, message: line(e.message, 500), stack: String(e.stack ?? '').slice(0, 20000) }));
  } catch {
    // nothing more can be done
  }
}

export class SelfReporter {
  private cfg: SelfReportConfig = { project: null };
  private lastByKey = new Map<string, { at: number; suppressed: number }>();
  private sent: number[] = [];
  private clientByUser = new Map<number, number[]>();

  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {}

  configure(cfg: SelfReportConfig) {
    this.cfg = { ...cfg, project: cfg.project?.trim() || null };
  }

  get enabled() {
    return !!this.cfg.project;
  }

  get project() {
    return this.cfg.project;
  }

  /** The reporting user, made on first use and given the reporter role on the project. Null when the project is gone. */
  private actor(): Actor | null {
    const p = this.db.prepare('SELECT id, key, archived FROM projects WHERE key = ? COLLATE NOCASE').get(this.cfg.project!) as Row | undefined;
    if (!p || p.archived) return null;
    let u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(SELF_REPORT_USER) as Row | undefined;
    if (!u) {
      this.svc.createUser(null, { username: SELF_REPORT_USER, display_name: 'Dragonfly (self-report)', kind: 'agent', is_admin: false });
      u = this.db.prepare('SELECT * FROM users WHERE username = ?').get(SELF_REPORT_USER) as Row;
    }
    if (!this.db.prepare('SELECT 1 FROM memberships WHERE project_id = ? AND user_id = ?').get(p.id, u.id)) this.svc.setRole(SELF_REPORT_USER, p.key, 'reporter');
    return this.svc.actorForUser(u);
  }

  /** Whether a report with this identity may go out now; counts the ones held back. */
  private allow(key: string): { ok: boolean; suppressed: number } {
    const t = this.now().getTime();
    this.sent = this.sent.filter((x) => t - x < HOUR_MS);
    const last = this.lastByKey.get(key);
    if (last && t - last.at < SAME_ERROR_MS) {
      last.suppressed++;
      return { ok: false, suppressed: 0 };
    }
    if (this.sent.length >= PER_HOUR) return { ok: false, suppressed: 0 };
    if (this.lastByKey.size > 500) this.lastByKey.clear();
    this.lastByKey.set(key, { at: t, suppressed: 0 });
    this.sent.push(t);
    return { ok: true, suppressed: last?.suppressed ?? 0 };
  }

  private file(input: {
    summary: string; type: string; message: string; stack: string; severity: 'major' | 'crash' | 'minor'; category: string; actual: string;
    environment: Record<string, unknown>; app_version: string; occurrence_key?: string; occurred_at?: string; fingerprint?: string;
  }): { key: string; created: boolean } | null {
    try {
      const actor = this.actor();
      if (!actor) return null;
      const r = this.svc.reportIssue(actor, {
        project: this.cfg.project!, summary: input.summary.slice(0, 255), description: '', steps: '', expected: '', actual: input.actual, acceptance_criteria: '',
        environment: input.environment, type: 'bug', severity: input.severity, priority: 'normal', reproducibility: 'have_not_tried',
        tags: [SELF_REPORT_TAG, input.category], error: { type: input.type, message: input.message, stack: input.stack },
        app_version: input.app_version, ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
        ...(input.occurrence_key ? { occurrence_key: input.occurrence_key } : {}), ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}),
      } as any) as any;
      return { key: r.issue.key, created: r.created };
    } catch (e) {
      this.cfg.log?.('self-report failed', { error: line((e as Error)?.message, 200) });
      return null;
    }
  }

  /** A request ended in an unexpected error (HTTP 500). */
  serverError(err: unknown, ctx: { method: string; route: string }) {
    if (!this.enabled) return null;
    const e = err instanceof Error ? err : new Error(String(err));
    const type = e.name || 'Error';
    const stack = String(e.stack ?? '').slice(0, 20000);
    const { ok, suppressed } = this.allow(`server:${type}:${sha(stack).slice(0, 16)}`);
    if (!ok) return null;
    return this.file({
      summary: `Server error: ${type}: ${line(e.message, 140)}`,
      type, message: line(e.message, 500), stack, severity: 'major', category: 'server-error',
      actual: `${ctx.method} ${ctx.route} answered 500.${suppressed ? ` ${suppressed} more of the same in the ten minutes before this report were not filed.` : ''}`,
      environment: { component: 'server', method: ctx.method, route: ctx.route, node: process.version },
      app_version: VERSION,
    });
  }

  /** File the crash a previous process left behind, once. */
  flushCrashFile() {
    const path = this.cfg.crashFile;
    if (!path || !existsSync(path)) return null;
    let raw = '';
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      return null;
    }
    // Without a project the file is left for a start that has one.
    if (!this.enabled) return null;
    let out: ReturnType<SelfReporter['file']> = null;
    let c: Row;
    try {
      c = JSON.parse(raw) as Row;
    } catch {
      // Not ours to read: set it aside so it isn't tried on every start.
      try {
        renameSync(path, `${path}.unread`);
      } catch {
        // leave it
      }
      return null;
    }
    {
      out = this.file({
        summary: `Server crashed: ${line(c.name, 60) || 'Error'}: ${line(c.message, 140)}`,
        type: line(c.name, 100) || 'Error', message: line(c.message, 500), stack: String(c.stack ?? '').slice(0, 20000), severity: 'crash', category: 'server-crash',
        actual: `The server process ended on an ${c.origin === 'unhandledRejection' ? 'unhandled promise rejection' : 'uncaught exception'} and was restarted.`,
        environment: { component: 'server', origin: c.origin ?? null, node: c.node ?? null },
        app_version: typeof c.version === 'string' ? c.version : VERSION,
        occurrence_key: `crash:${sha(raw).slice(0, 40)}`,
        ...(typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) ? { occurred_at: new Date(c.at).toISOString() } : {}),
      });
    }
    // Filed: the file has done its job. Not filed (the project is missing, say): it stays for the next start.
    try {
      if (out) unlinkSync(path);
    } catch {
      // leave it
    }
    return out;
  }

  /** An error in the web app, sent by a signed-in browser. Returns whether a report was filed. */
  clientError(actor: Actor, input: ClientError): { reported: boolean } {
    if (!this.enabled) return { reported: false };
    const t = this.now().getTime();
    const mine = (this.clientByUser.get(actor.id) ?? []).filter((x) => t - x < SAME_ERROR_MS);
    if (mine.length >= CLIENT_PER_USER) return { reported: false };
    mine.push(t);
    if (this.clientByUser.size > 2000) this.clientByUser.clear();
    this.clientByUser.set(actor.id, mine);
    const type = line(input.name, 100) || 'Error';
    const stack = String(input.stack ?? '').slice(0, 20000);
    const { ok } = this.allow(`web:${type}:${sha(stack || line(input.message, 200)).slice(0, 16)}`);
    if (!ok) return { reported: false };
    const path = line(input.path, 200).replace(/[?#].*$/, '');
    const out = this.file({
      summary: `Web app error: ${type}: ${line(input.message, 140)}`,
      type, message: line(input.message, 500), stack, severity: 'minor', category: 'web-error',
      actual: `Seen in the web app${path ? ` on ${path}` : ''} (${input.source ?? 'error'}), signed in as ${actor.username}.`,
      environment: { component: 'web', path: path || null, source: input.source ?? 'error' },
      app_version: line(input.app_version, 60) || VERSION,
      // Bundled frames differ between builds, so a stackless error is told apart by its message.
      ...(stack ? {} : { fingerprint: `web:${sha(`${type}\n${line(input.message, 200)}`).slice(0, 32)}` }),
    });
    return { reported: !!out };
  }
}
