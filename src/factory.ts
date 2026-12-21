// The Factory view (0.13.0): one project's work as a flow, after the "software factory" model.
//   people in charge → 1 context (the queue) → 2 act (agent loops) → review gate → 3 verify → production → 4 learn,
//   with a self-healing loop from failures back into context.
// Everything comes from Dragonfly's own tables, except where fixes are on GitHub (src/github.ts, read-only).
// Each stage, and each part of a stage, says whether its data source is live, offline (exists but not connected) or
// not_built (Dragonfly doesn't have it yet), with a reason, so nothing missing ever looks like a real zero.
import type { DB } from './db.js';
import { DONE_STATUSES, OPEN_STATUSES, PRIORITIES, ROLES, SEVERITIES, rankSql } from './enums.js';
import { invalid } from './errors.js';
import { GitHub, GitHubUnavailable, classify, latestTag, repoInfo, type ShipStage, type ShipState } from './github.js';
import type { Actor, Service } from './service.js';

type Row = Record<string, any>;

/** An issue's Definition of Done check in brief: how many rules apply and which fail. */
export interface DoneBrief {
  mode: 'warn' | 'enforce';
  ok: boolean;
  rules: number;
  failing: { rule: string; detail: string }[];
}

export type PartStatus = 'live' | 'offline' | 'not_built';
export interface Part {
  status: PartStatus;
  /** Why it isn't live, and what would make it live. */
  reason?: string;
}
const live: Part = { status: 'live' };
const notBuilt = (reason: string): Part => ({ status: 'not_built', reason });
const offline = (reason: string): Part => ({ status: 'offline', reason });

// ---------------------------------------------------------------- phases of an agent loop

export type Phase = 'context' | 'act' | 'verify' | 'review';
export const PHASES: Phase[] = ['context', 'act', 'verify', 'review'];

export interface PhaseSignals {
  /** A review job (an issue in review, claimed by its reviewer) or work. */
  job: 'work' | 'review';
  /** analysis or fix notes since the claim. */
  notes: number;
  /** commit_sha or branch set since the claim. */
  code: boolean;
  /** Test runs recorded since the claim. */
  test_runs: number;
}

/**
 * Where a claim is in its loop, from what happened on the issue since it was claimed:
 * context (claimed, nothing yet) → act (analysis/fix notes, or a commit or branch recorded) → verify (test runs
 * recorded) → review (the claim is a review job). progress is the share of the loop done, for the progress bar.
 */
export function derivePhase(s: PhaseSignals): { phase: Phase; progress: number } {
  if (s.job === 'review') return { phase: 'review', progress: 1 };
  if (s.test_runs > 0) return { phase: 'verify', progress: 0.75 };
  if (s.notes > 0 || s.code) return { phase: 'act', progress: 0.5 };
  return { phase: 'context', progress: 0.25 };
}

/** A claim with no note, field change or test run for this long (renewals don't count) is flagged stale. */
export const STALE_MS = 60 * 60_000;
/** Claims that lapsed this recently are listed as lapsed (the agent stopped without releasing). */
export const LAPSED_WINDOW_MS = 24 * 60 * 60_000;
/** Queue chips shown; the rest are a "+N". */
export const QUEUE_CHIPS = 12;
/** Resolved fixes examined for the production stage, newest first. */
export const SHIP_ITEMS = 40;
/** How long one factory request waits for GitHub before answering with what it has (the rest keeps filling the cache). */
export const GITHUB_BUDGET_MS = 4000;

/** Sign-offs decided this many at most are listed as recent decisions. */
export const RECENT_SIGNOFFS = 5;

export interface FactoryOptions {
  github?: GitHub | null;
  /** How long to wait for GitHub per request (tests use a small value). */
  githubBudgetMs?: number;
}

/** Calendar date (YYYY-MM-DD) of an instant in a time zone. */
function dayIn(tz: string) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (d: Date) => f.format(d);
}

export function validTimeZone(tz: string | undefined): string {
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz;
  } catch {
    throw invalid('tz', `'${tz}' is not a time zone`, 'Use an IANA name such as Australia/Sydney, or omit it for UTC.');
  }
}

export class FactoryService {
  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
    private opts: FactoryOptions = {},
  ) {}

  async state(actor: Actor, key: string, q: { days?: number; tz?: string } = {}) {
    const p = this.svc.projectFor(actor, key);
    const project = this.svc.getProject(actor, p.key);
    const role = this.svc.roleLevel(actor, p.id);
    const days = q.days ?? 30;
    const tz = validTimeZone(q.tz);
    const now = this.now();
    const nowIso = now.toISOString();
    const since = new Date(now.getTime() - days * 86400_000).toISOString();
    const db = this.db;
    const key_ = (n: number) => `${p.key}-${n}`;
    const open = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
    const done = DONE_STATUSES.map((s) => `'${s}'`).join(',');
    const blockedSql = `EXISTS (SELECT 1 FROM relationships rl JOIN issues bi ON bi.id = rl.source_id WHERE rl.type = 'blocks' AND rl.target_id = i.id AND bi.status NOT IN (${done}))`;

    // ------------------------------------------------ people in charge
    const managers = project.members.filter((m) => m.role === 'manager');
    const wa = project.working_agreement;
    const people = {
      ...live,
      managers: managers.map((m) => ({ username: m.username, kind: m.kind })),
      admins: (db.prepare('SELECT count(*) AS n FROM users WHERE is_admin = 1 AND disabled = 0').get() as Row).n as number,
      members: { humans: project.members.filter((m) => m.kind === 'human').length, agents: project.members.filter((m) => m.kind === 'agent').length },
      working_agreement: {
        exists: !!(wa.instructions.trim() || wa.definition_of_done.trim() || wa.no_go_areas.trim()),
        has_definition_of_done: !!wa.definition_of_done.trim(),
        updated_at: wa.updated_at,
        updated_by: wa.updated_by,
      },
    };

    // ------------------------------------------------ 1 context: the queue (open, not in review, not actively claimed)
    const unclaimed = `(i.claim_user_id IS NULL OR i.claim_expires_at <= ?)`;
    const queueWhere = `i.project_id = ? AND i.status IN (${open}) AND i.status <> 'review' AND ${unclaimed}`;
    const readyExpr = `(trim(i.acceptance_criteria) <> '' AND i.status <> 'feedback' AND NOT ${blockedSql})`;
    const counts = db
      .prepare(
        `SELECT count(*) AS total, sum(CASE WHEN ${readyExpr} THEN 1 ELSE 0 END) AS ready,
           sum(CASE WHEN i.status = 'feedback' THEN 1 ELSE 0 END) AS feedback, sum(CASE WHEN ${blockedSql} THEN 1 ELSE 0 END) AS blocked
         FROM issues i WHERE ${queueWhere}`,
      )
      .get(p.id, nowIso) as Row;
    const bySeverity = Object.fromEntries(
      (db.prepare(`SELECT i.severity AS k, count(*) AS n FROM issues i WHERE ${queueWhere} GROUP BY i.severity`).all(p.id, nowIso) as Row[]).map((r) => [r.k, r.n as number]),
    );
    const chips = (
      db
        .prepare(
          `SELECT i.number, i.summary, i.severity, i.priority, i.status, i.created_at, ${readyExpr} AS ready, ${blockedSql} AS blocked
           FROM issues i WHERE ${queueWhere}
           ORDER BY ${rankSql('i.priority', PRIORITIES)} DESC, ${rankSql('i.severity', SEVERITIES)} DESC, i.id ASC LIMIT ?`,
        )
        .all(p.id, nowIso, QUEUE_CHIPS) as Row[]
    ).map((r) => ({
      key: key_(r.number), summary: r.summary as string, severity: r.severity as string, priority: r.priority as string, status: r.status as string,
      ready: !!r.ready, blocked: !!r.blocked, waiting: r.status === 'feedback', created_at: r.created_at as string,
    }));
    const total = (counts.total ?? 0) as number;
    const context = {
      ...live,
      total,
      ready: (counts.ready ?? 0) as number,
      not_ready: total - ((counts.ready ?? 0) as number),
      waiting_on_people: (counts.feedback ?? 0) as number,
      blocked: (counts.blocked ?? 0) as number,
      by_severity: SEVERITIES.filter((s) => bySeverity[s]).map((s) => ({ severity: s, count: bySeverity[s] as number })),
      require_ready: project.flow.require_ready,
      items: chips,
      more: Math.max(0, total - chips.length),
    };

    // ------------------------------------------------ 2 act: one loop per active claim
    const claims = db
      .prepare(
        `SELECT i.id, i.number, i.summary, i.severity, i.priority, i.status, i.claim_user_id, i.claim_expires_at, u.username AS holder, u.kind AS holder_kind
         FROM issues i JOIN users u ON u.id = i.claim_user_id
         WHERE i.project_id = ? AND i.status IN (${open}) AND i.claim_expires_at > ? ORDER BY i.claim_expires_at ASC`,
      )
      .all(p.id, nowIso) as Row[];
    const claimedAt = db.prepare("SELECT created_at FROM events WHERE issue_id = ? AND actor_id = ? AND type = 'claimed' ORDER BY id DESC LIMIT 1");
    const notesSince = db.prepare("SELECT count(*) AS n, max(created_at) AS last FROM notes WHERE issue_id = ? AND kind IN ('analysis', 'fix') AND created_at >= ?");
    const anyNoteSince = db.prepare('SELECT max(created_at) AS last FROM notes WHERE issue_id = ? AND created_at >= ?');
    const codeSince = db.prepare("SELECT count(*) AS n FROM events WHERE issue_id = ? AND type = 'updated' AND field IN ('commit_sha', 'branch') AND new_value IS NOT NULL AND created_at >= ?");
    const lastEvent = db.prepare("SELECT max(created_at) AS last FROM events WHERE issue_id = ? AND type NOT IN ('claim_renewed') AND created_at >= ?");
    const runsSince = db.prepare('SELECT count(*) AS n, max(r.run_at) AS last FROM test_runs r JOIN issue_tests t ON t.id = r.test_id WHERE t.issue_id = ? AND r.run_at >= ?');
    // Agent runs (0.15.0): a claim held by a live run's agent user is drawn as that run's loop.
    const agentRuns = this.svc.runs.liveByIssue(p.id);
    const loops = claims.map((c) => {
      const at = ((claimedAt.get(c.id, c.claim_user_id) as Row | undefined)?.created_at ?? null) as string | null;
      const from = at ?? '0000';
      const n = notesSince.get(c.id, from) as Row;
      const code = (codeSince.get(c.id, from) as Row).n > 0;
      const runs = runsSince.get(c.id, from) as Row;
      const job = c.status === 'review' ? ('review' as const) : ('work' as const);
      const derived = derivePhase({ job, notes: n.n, code, test_runs: runs.n });
      const run = agentRuns.get(c.id);
      const mine = run && run.agent === c.holder ? run : null;
      // A run's own phase (from its adapter) wins over the one derived from the issue; finishing counts as verify.
      const runPhase = mine?.phase === 'finishing' ? 'verify' : (mine?.phase as Phase | null | undefined);
      const phase: Phase = runPhase && PHASES.includes(runPhase) && job === 'work' ? runPhase : derived.phase;
      const progress = phase === derived.phase ? derived.progress : { context: 0.25, act: 0.5, verify: 0.75, review: 1 }[phase];
      const last = [at, (anyNoteSince.get(c.id, from) as Row).last, (lastEvent.get(c.id, from) as Row).last, runs.last].filter(Boolean).sort().pop() ?? null;
      return {
        issue: { key: key_(c.number), summary: c.summary as string, severity: c.severity as string, priority: c.priority as string, status: c.status as string },
        holder: c.holder as string,
        holder_kind: c.holder_kind as 'human' | 'agent',
        job,
        claimed_at: at,
        expires_at: c.claim_expires_at as string,
        seconds_left: Math.max(0, Math.round((new Date(c.claim_expires_at).getTime() - now.getTime()) / 1000)),
        phase,
        progress,
        signals: { notes: n.n as number, code, test_runs: runs.n as number },
        last_activity_at: last,
        stale: !!last && now.getTime() - new Date(last).getTime() > STALE_MS,
        run: mine
          ? {
              id: mine.id, adapter: mine.adapter, state: mine.state, phase: mine.phase, elapsed_seconds: mine.elapsed_seconds, cost_usd: mine.cost_usd, cost_aud: mine.cost_aud,
              started_by: mine.started_by, started_by_kind: mine.started_by_kind, trigger: mine.trigger, reason: mine.request_reason, deadline_at: mine.deadline_at,
              cancel_requested: mine.cancel_requested, log_url: `/runs/${mine.id}`,
            }
          : null,
      };
    });
    const lapsed = (
      db
        .prepare(
          `SELECT i.number, i.summary, i.claim_expires_at, u.username AS holder, u.kind AS holder_kind FROM issues i JOIN users u ON u.id = i.claim_user_id
           WHERE i.project_id = ? AND i.status IN (${open}) AND i.claim_expires_at <= ? AND i.claim_expires_at > ? ORDER BY i.claim_expires_at DESC LIMIT 20`,
        )
        .all(p.id, nowIso, new Date(now.getTime() - LAPSED_WINDOW_MS).toISOString()) as Row[]
    ).map((r) => ({ issue: { key: key_(r.number), summary: r.summary as string }, holder: r.holder as string, holder_kind: r.holder_kind as string, expired_at: r.claim_expires_at as string }));
    const act = {
      ...live,
      loops,
      lapsed,
      wip: project.flow.columns.filter((c) => c.limit !== null).map((c) => ({ status: c.status, count: c.count, limit: c.limit, full: c.full, over: c.over })),
      wip_mode: project.flow.wip_mode,
      runner: this.svc.runs.factory(p.id),
    };

    // ------------------------------------------------ review gate
    const reviewItems = (
      db
        .prepare(
          `SELECT i.number, i.summary, i.claim_user_id, i.claim_expires_at, h.username AS handler, rq.username AS requested_by, rv.requested_at, cu.username AS reviewer
           FROM issues i LEFT JOIN users h ON h.id = i.handler_id LEFT JOIN reviews rv ON rv.issue_id = i.id AND rv.decided_at IS NULL
             LEFT JOIN users rq ON rq.id = rv.requested_by LEFT JOIN users cu ON cu.id = i.claim_user_id
           WHERE i.project_id = ? AND i.status = 'review' ORDER BY rv.requested_at ASC, i.id ASC`,
        )
        .all(p.id) as Row[]
    ).map((r) => ({
      key: key_(r.number), summary: r.summary as string, handler: (r.handler ?? null) as string | null,
      requested_by: (r.requested_by ?? null) as string | null, requested_at: (r.requested_at ?? null) as string | null,
      reviewer: r.claim_user_id && r.claim_expires_at > nowIso ? (r.reviewer as string) : null,
    }));
    // Sign-off by a person (0.12.0): requests still waiting, and recent decisions.
    const signoffRows = (sql: string, ...args: (string | number)[]) =>
      db
        .prepare(
          `SELECT s.*, i.number, i.summary, i.status, rq.username AS requester, rq.kind AS requester_kind, dd.username AS decider
           FROM signoffs s JOIN issues i ON i.id = s.issue_id JOIN users rq ON rq.id = s.requested_by LEFT JOIN users dd ON dd.id = s.decided_by
           WHERE i.project_id = ? AND ${sql}`,
        )
        .all(p.id, ...args) as Row[];
    const pendingRows = signoffRows('s.decided_at IS NULL ORDER BY s.requested_at ASC, s.id ASC');
    const decidedRows = signoffRows('s.decided_at >= ? ORDER BY s.decided_at DESC, s.id DESC LIMIT ?', since, RECENT_SIGNOFFS);
    const so = project.signoff;
    const signoffConfigured = so.tags.length > 0 || so.categories.length > 0;
    const review = {
      ...live,
      items: reviewItems as (typeof reviewItems[number] & { done?: DoneBrief | null; signoff?: string | null })[],
      signoff: {
        ...(signoffConfigured || pendingRows.length || decidedRows.length
          ? live
          : offline('Off for this project: no tags or categories need sign-off. A project manager chooses them under Setup → Quality gates.')),
        tags: so.tags,
        categories: so.categories,
        approvers: so.approvers,
        /** Whether you can approve or decline: a person who manages the project (never an agent). */
        can_decide: actor.kind === 'human' && (actor.isAdmin || role >= ROLES.manager),
        pending: pendingRows.map((r) => ({
          key: key_(r.number), summary: r.summary as string, status: r.status as string, action: r.action as string, note: r.note as string,
          requested_by: r.requester as string, requested_by_kind: r.requester_kind as 'human' | 'agent', requested_at: r.requested_at as string,
          /** What makes it need sign-off now, e.g. "tag release" or "category Migration" (null if the project no longer asks). */
          required_by: null as string | null,
        })),
        recent: decidedRows.map((r) => ({
          key: key_(r.number), summary: r.summary as string, outcome: r.outcome as 'approved' | 'declined', decided_by: (r.decider ?? null) as string | null,
          decided_at: r.decided_at as string, decision_note: r.decision_note as string, requested_by: r.requester as string, implicit: !!r.implicit,
        })),
      },
      /** The project's Definition of Done mode; items in review and ready to push carry their check unless it is off. */
      done_mode: project.done.mode,
      /** Fixes recorded but not pushed or merged yet (from GitHub): someone has to push or open a pull request. */
      ready_to_push: 0,
    };

    // ------------------------------------------------ 3 verify → production
    const versions = new Map(project.versions.map((v) => [v.name, v]));
    const fixes = db
      .prepare(
        `SELECT i.number, i.summary, i.status, i.commit_sha, i.branch, i.status_changed_at, i.updated_at, fv.name AS fixed_version, h.username AS handler
         FROM issues i LEFT JOIN versions fv ON fv.id = i.fixed_version_id LEFT JOIN users h ON h.id = i.handler_id
         WHERE i.project_id = ? AND i.status IN (${done}) AND i.resolution = 'fixed'
         ORDER BY coalesce(i.status_changed_at, i.updated_at) DESC, i.id DESC LIMIT ?`,
      )
      .all(p.id, SHIP_ITEMS) as Row[];
    const gh = await this.github(p, fixes);
    type ShipItem = {
      key: string; summary: string; status: string; handler: string | null; resolved_at: string; commit_sha: string | null; branch: string | null;
      fixed_version: string | null; version_released: boolean; stage: ShipStage; detail: string; source: 'github' | 'version' | 'none';
      pr?: ShipState['pr']; tag?: string; stale?: boolean; done?: DoneBrief | null;
    };
    const groups: Record<'ready_to_push' | 'in_pr' | 'merged' | 'shipped' | 'untracked', ShipItem[]> = { ready_to_push: [], in_pr: [], merged: [], shipped: [], untracked: [] };
    fixes.forEach((f, i) => {
      const released = !!(f.fixed_version && versions.get(f.fixed_version)?.released);
      const s = gh.states?.[i];
      let stage: ShipStage = s?.stage ?? 'unknown';
      let source: ShipItem['source'] = s && s.stage !== 'unknown' ? 'github' : 'none';
      // A released fixed_version counts as shipped when GitHub doesn't say otherwise (or isn't connected).
      if (released && (stage === 'unknown' || stage === 'merged')) {
        stage = 'shipped';
        source = source === 'github' ? 'github' : 'version';
      }
      const item: ShipItem = {
        key: key_(f.number), summary: f.summary, status: f.status, handler: f.handler ?? null, resolved_at: f.status_changed_at ?? f.updated_at,
        commit_sha: f.commit_sha ?? null, branch: f.branch ?? null, fixed_version: f.fixed_version ?? null, version_released: released,
        stage, detail: s?.detail ?? (gh.part.status === 'live' ? 'checking' : 'github_offline'), source,
        ...(s?.pr ? { pr: s.pr } : {}), ...(s?.tag ? { tag: s.tag } : {}), ...(s?.stale ? { stale: true } : {}),
      };
      groups[stage === 'unknown' ? 'untracked' : stage].push(item);
    });
    review.ready_to_push = groups.ready_to_push.length;

    // Definition of Done and sign-off state, as the issue pages show them.
    const num = (k: string) => Number(k.slice(k.lastIndexOf('-') + 1));
    const quality = this.svc.qualityOf(p.id, [...review.items, ...groups.ready_to_push, ...review.signoff.pending].map((x) => num(x.key)));
    const doneBrief = (k: string): DoneBrief | null => {
      const d = quality.get(num(k))?.done;
      return d && d.mode !== 'off' ? { mode: d.mode, ok: d.ok, rules: d.rules.length, failing: d.rules.filter((r) => !r.ok).map((r) => ({ rule: r.rule, detail: r.detail })) } : null;
    };
    for (const it of review.items) {
      it.done = doneBrief(it.key);
      const st = quality.get(num(it.key))?.signoff;
      it.signoff = st?.required ? st.state : null;
    }
    for (const it of groups.ready_to_push) it.done = doneBrief(it.key);
    for (const it of review.signoff.pending) it.required_by = quality.get(num(it.key))?.signoff.reason ?? null;

    const dayOf = dayIn(tz);
    const perDayRows = db
      .prepare(
        `SELECT created_at FROM events WHERE project_id = ? AND type = 'status_changed' AND created_at >= ?
           AND (new_value = 'resolved' OR (new_value = 'closed' AND coalesce(old_value, '') <> 'resolved'))`,
      )
      .all(p.id, since) as Row[];
    const buckets = new Map<string, number>();
    for (let d = days - 1; d >= 0; d--) buckets.set(dayOf(new Date(now.getTime() - d * 86400_000)), 0);
    for (const r of perDayRows) {
      const d = dayOf(new Date(r.created_at));
      if (buckets.has(d)) buckets.set(d, buckets.get(d)! + 1);
    }
    const production = {
      status: gh.part.status,
      ...(gh.part.reason ? { reason: gh.part.reason } : {}),
      github: gh.info,
      groups,
      counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])) as Record<keyof typeof groups, number>,
      examined: fixes.length,
      per_day: {
        ...live,
        /** What is counted: issues moving to resolved (or straight to closed), per calendar day in tz. */
        measure: 'resolved' as const,
        tz,
        days: [...buckets].map(([date, count]) => ({ date, count })),
        total: perDayRows.length,
      },
      deploys: notBuilt('Not built yet: deploy records. Dragonfly does not know when a release reaches production; "shipped" means in a GitHub release or a released version.'),
    };

    // ------------------------------------------------ 4 learn
    const privateOk = role >= ROLES.developer;
    const noteCounts = db
      .prepare(
        `SELECT n.kind, count(*) AS n, sum(CASE WHEN n.created_at >= ? THEN 1 ELSE 0 END) AS recent FROM notes n JOIN issues i ON i.id = n.issue_id
         WHERE i.project_id = ? AND n.kind IN ('analysis', 'fix') AND (n.visibility = 'public' OR ? OR n.author_id = ?) GROUP BY n.kind`,
      )
      .all(since, p.id, privateOk ? 1 : 0, actor.id) as Row[];
    const nc = (k: string) => noteCounts.find((r) => r.kind === k) ?? { n: 0, recent: 0 };
    const skillRow = db
      .prepare('SELECT count(*) AS n, max(updated_at) AS last FROM skills WHERE archived_at IS NULL AND (project_id = ? OR project_id IS NULL)')
      .get(p.id) as Row;
    const lessonRow = db
      .prepare(
        `SELECT count(*) AS n, sum(CASE WHEN n.created_at >= ? THEN 1 ELSE 0 END) AS recent, max(n.created_at) AS last FROM notes n JOIN issues i ON i.id = n.issue_id
         WHERE i.project_id = ? AND n.kind = 'lesson' AND (n.visibility = 'public' OR ? OR n.author_id = ?)`,
      )
      .get(since, p.id, privateOk ? 1 : 0, actor.id) as Row;
    // The Brain (DF-55): entries in this project's space and the Company space. Lesson entries count as lessons too.
    const brain = this.svc.brain.countsFor(p.id);
    const brainLessonRow = db
      .prepare(
        `SELECT count(*) AS n, sum(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS recent, max(updated_at) AS last FROM brain_entries
         WHERE type = 'lesson' AND archived_at IS NULL AND (project_id = ? OR project_id IS NULL)`,
      )
      .get(since, p.id) as Row;
    const lastLesson = [lessonRow.last, brainLessonRow.last].filter(Boolean).sort().pop() ?? null;
    const learn = {
      ...live,
      /**
       * Lessons: lesson notes on tickets plus lesson entries in the Brain (this project's space and the Company space).
       * Recall hands both back on related tickets.
       */
      lessons: {
        ...live,
        count: (lessonRow.n as number) + (brainLessonRow.n as number),
        recent: ((lessonRow.recent ?? 0) as number) + ((brainLessonRow.recent ?? 0) as number),
        last_at: lastLesson as string | null,
        notes: lessonRow.n as number,
        entries: brainLessonRow.n as number,
      },
      /** Brain entries in this project's space (and the Company space's under company), for the tile's links into the Brain. */
      brain,
      notes: { analysis: nc('analysis').n as number, fix: nc('fix').n as number, recent: ((nc('analysis').recent ?? 0) + (nc('fix').recent ?? 0)) as number },
      skills: { count: project.skills.length, last_updated_at: (skillRow.last ?? null) as string | null },
      working_agreement_updated_at: wa.updated_at,
    };

    // ------------------------------------------------ self-healing: failures come back as new work
    const regressions = (
      db
        .prepare(
          `SELECT e.created_at, i.number, i.summary, i.status FROM events e JOIN issues i ON i.id = e.issue_id
           WHERE e.project_id = ? AND e.type = 'status_changed' AND e.created_at >= ? AND json_extract(e.data, '$.reason') = 'regression'
           ORDER BY e.id DESC LIMIT 50`,
        )
        .all(p.id, since) as Row[]
    ).map((r) => ({ key: key_(r.number), summary: r.summary as string, status: r.status as string, at: r.created_at as string }));
    const occurrences = (db.prepare("SELECT count(*) AS n FROM events WHERE project_id = ? AND type = 'occurrence' AND created_at >= ?").get(p.id, since) as Row).n as number;
    const fingerprinted = (db.prepare(`SELECT count(*) AS n FROM issues i WHERE i.project_id = ? AND i.fingerprint IS NOT NULL AND i.status IN (${open})`).get(p.id) as Row).n as number;
    // Failure intake: reports that carry crash details (an error, the app version), from an app's crash importer, a
    // monitor, or Dragonfly reporting itself. Live once the project has had one.
    const fr = db
      .prepare(
        `SELECT count(*) AS total, sum(CASE WHEN reported_at >= ? THEN 1 ELSE 0 END) AS recent, max(reported_at) AS last_at,
           sum(CASE WHEN reported_at >= ? AND outcome = 'created' THEN 1 ELSE 0 END) AS created,
           sum(CASE WHEN reported_at >= ? AND outcome = 'regression' THEN 1 ELSE 0 END) AS regressions,
           sum(CASE WHEN reported_at >= ? AND outcome = 'older_version' THEN 1 ELSE 0 END) AS older
         FROM failure_reports WHERE project_id = ?`,
      )
      .get(since, since, since, since, p.id) as Row;
    const failuresOpen = (db.prepare(`SELECT count(*) AS n FROM issues i WHERE i.project_id = ? AND i.failures > 0 AND i.status IN (${open})`).get(p.id) as Row).n as number;
    const selfReports = this.svc.selfReport.project?.toLowerCase() === String(p.key).toLowerCase();
    const intake = fr.total
      ? {
          ...live,
          /** Failure reports in the window: how many, and what came of them. */
          reports: (fr.recent ?? 0) as number,
          new_tickets: (fr.created ?? 0) as number,
          regressions: (fr.regressions ?? 0) as number,
          older_version: (fr.older ?? 0) as number,
          total: fr.total as number,
          last_report_at: fr.last_at as string,
          self_report: selfReports,
        }
      : offline(
          selfReports
            ? 'No failure reports yet. This server files its own errors and crashes here (DRAGONFLY_SELF_REPORT); none has happened.'
            : 'No failure reports yet. Nothing has reported a crash to this project: send report_issue with error and app_version from a crash importer or a monitor.',
        );
    const selfHealing = {
      ...live,
      regressions,
      regression_count: regressions.length,
      occurrences,
      fingerprinted_open: fingerprinted,
      /** Open tickets that have failure reports (reports with crash details), as opposed to any ticket with a fingerprint. */
      failures_open: failuresOpen,
      intake,
    };

    // ------------------------------------------------ communication (DF-41): who talks where, asks, handoffs, unread
    const communication = this.svc.comms.factory(p.id, since, [...buckets.keys()], (iso) => dayOf(new Date(iso)));

    return {
      project: { key: p.key as string, name: p.name as string },
      generated_at: nowIso,
      days,
      people,
      communication,
      context,
      act,
      review,
      production,
      learn,
      self_healing: selfHealing,
    };
  }

  /** A project's first linked, unarchived GitHub repository, if any. Tolerates databases from before 0.14.0. */
  private linkedRepo(projectId: number): Row | null {
    try {
      return (this.db
        .prepare("SELECT r.full_name, r.default_branch FROM repos r JOIN git_connections c ON c.id = r.connection_id WHERE r.project_id = ? AND r.archived_at IS NULL AND c.provider = 'github' ORDER BY r.id LIMIT 1")
        .get(projectId) as Row | undefined) ?? null;
    } catch {
      return null;
    }
  }

  /** GitHub's view of the fixes, or why it's offline. Waits at most the budget; slower answers fill the cache for next time. */
  private async github(p: Row, fixes: Row[]): Promise<{ part: Part; info: Record<string, unknown>; states: (ShipState | undefined)[] | null }> {
    // The project's first linked GitHub repository (Repos, 0.14.0) is where issue branches go, so the Factory follows
    // it; the older per-project github_repo field is the fallback for projects without a linked repository.
    const linked = this.linkedRepo(p.id as number);
    const repo = (linked?.full_name ?? p.github_repo ?? null) as string | null;
    const source = linked ? 'repos' : repo ? 'project' : null;
    const gh = this.opts.github ?? null;
    const base = { repo, source, connected: false, authenticated: !!gh?.authenticated };
    if (!repo)
      return {
        part: offline('GitHub not connected: a project manager links a repository under Repos on the project page. Private repositories also need DRAGONFLY_GITHUB_TOKEN on the server.'),
        info: base, states: null,
      };
    if (!gh) return { part: offline('GitHub not connected: this server has GitHub turned off.'), info: base, states: null };
    try {
      const r = await withBudget(repoInfo(gh, repo), this.opts.githubBudgetMs ?? GITHUB_BUDGET_MS);
      if (r === TIMED_OUT) return { part: offline('GitHub is slow to answer; trying again on the next refresh.'), info: base, states: null };
      if (!r)
        return {
          part: offline(
            gh.authenticated
              ? `GitHub offline: ${repo} wasn't found, or DRAGONFLY_GITHUB_TOKEN can't read it (it needs read-only Actions, Commit statuses, Contents, Metadata and Pull requests access to this repository).`
              : `GitHub not connected: ${repo} isn't public (or doesn't exist). Set DRAGONFLY_GITHUB_TOKEN on the server to read private repositories.`,
          ),
          info: base, states: null,
        };
      const defaultBranch = (linked ? (linked.default_branch as string | null) : (p.github_default_branch as string | null)) || r.default_branch;
      const started = Date.now();
      const budget = this.opts.githubBudgetMs ?? GITHUB_BUDGET_MS;
      const tagRes = await withBudget(latestTag(gh, repo).catch(() => null), budget);
      const tag = tagRes === TIMED_OUT ? null : tagRes;
      const ctx = { repo, defaultBranch, latestTag: tag?.tag ?? null };
      const states: (ShipState | undefined)[] = fixes.map(() => undefined);
      const jobs = fixes.map((f, i) =>
        classify(gh, ctx, { commit_sha: f.commit_sha ?? null, branch: f.branch ?? null })
          .then((s) => void (states[i] = s))
          .catch(() => undefined),
      );
      await withBudget(Promise.all(jobs), Math.max(0, budget - (Date.now() - started)));
      const rate = gh.rate;
      const backoff = gh.backedOffUntil;
      const anyStale = states.some((s) => s?.stale) || r.stale;
      return {
        part: backoff && states.some((s) => !s)
          ? { status: 'live', reason: `GitHub rate limit reached until ${new Date(backoff).toISOString()}; showing what was already known.` }
          : live,
        info: {
          ...base,
          connected: true,
          url: r.html_url,
          private: r.private,
          default_branch: defaultBranch,
          latest_release: tag,
          rate_limit: rate ? { limit: rate.limit, remaining: rate.remaining, reset_at: new Date(rate.reset).toISOString() } : null,
          backed_off_until: backoff ? new Date(backoff).toISOString() : null,
          stale: anyStale,
          pending: states.filter((s) => !s).length,
        },
        states,
      };
    } catch (e) {
      const msg = e instanceof GitHubUnavailable ? e.message : 'GitHub could not be read';
      return { part: offline(`GitHub offline: ${msg}.`), info: base, states: null };
    }
  }
}

const TIMED_OUT = Symbol('timed out');
async function withBudget<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<typeof TIMED_OUT>((res) => (timer = setTimeout(() => res(TIMED_OUT), ms)));
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}
