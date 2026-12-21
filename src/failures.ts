// Failure reports (DF-15): what makes a report a failure report, comparing app versions, and the summary shown on a
// ticket. A failure report is a report_issue call that carries crash details: an error, the app version, when it
// happened, or an occurrence key. Plain reports with only a fingerprint (agents use one as a dedupe key for any kind
// of ticket) are not failure reports.

import type { DB } from './db.js';

type Row = Record<string, any>;

export type FailureOutcome = 'created' | 'repeat' | 'regression' | 'older_version';

export function isFailureReport(input: { error?: unknown; app_version?: string | undefined; occurred_at?: string | undefined; occurrence_key?: string | undefined }): boolean {
  return !!(input.error || input.app_version || input.occurred_at || input.occurrence_key);
}

/** The numbers in a version string, in order: "0.3.1 (42)" → [0, 3, 1, 42]. Null when it has none. */
export function versionNumbers(v: string | null | undefined): number[] | null {
  const m = (v ?? '').match(/\d+/g);
  if (!m) return null;
  return m.slice(0, 8).map((n) => Number(n.slice(0, 12)));
}

/**
 * Compare two version strings by their numbers, over the parts both have: "0.3.1 (42)" equals "0.3.1", and is older
 * than "0.4". Returns -1, 0 or 1, or null when either has no numbers (unknown: the caller treats it as not older).
 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const x = versionNumbers(a);
  const y = versionNumbers(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i]! < y[i]!) return -1;
    if (x[i]! > y[i]!) return 1;
  }
  return 0;
}

export interface FailureInsert {
  project_id: number;
  issue_id: number;
  occurrence_key: string | null;
  app_version: string | null;
  environment: unknown;
  error_type: string | null;
  occurred_at: string | null;
  reported_by: number;
  reported_at: string;
  outcome: FailureOutcome;
}

export function insertFailure(db: DB, f: FailureInsert) {
  db.prepare(
    `INSERT INTO failure_reports (project_id, issue_id, occurrence_key, app_version, environment, error_type, occurred_at, reported_by, reported_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(f.project_id, f.issue_id, f.occurrence_key, f.app_version, f.environment ? JSON.stringify(f.environment) : null, f.error_type, f.occurred_at, f.reported_by, f.reported_at, f.outcome);
  db.prepare('UPDATE issues SET failures = failures + 1 WHERE id = ?').run(f.issue_id);
}

/** A ticket's failure reports in brief: how many, when, and which app versions (most reports first). Null when it has none. */
export function failureSummary(db: DB, issueId: number) {
  const t = db.prepare('SELECT count(*) AS n, min(reported_at) AS first_at, max(reported_at) AS last_at FROM failure_reports WHERE issue_id = ?').get(issueId) as Row;
  if (!t.n) return null;
  const versions = db
    .prepare("SELECT coalesce(app_version, '') AS v, count(*) AS n, max(reported_at) AS last_at FROM failure_reports WHERE issue_id = ? GROUP BY v ORDER BY n DESC, last_at DESC LIMIT 12")
    .all(issueId) as Row[];
  const last = db.prepare('SELECT outcome, app_version FROM failure_reports WHERE issue_id = ? ORDER BY id DESC LIMIT 1').get(issueId) as Row;
  return {
    reports: t.n as number,
    first_at: t.first_at as string,
    last_at: t.last_at as string,
    versions: versions.map((r) => ({ app_version: (r.v || null) as string | null, reports: r.n as number, last_at: r.last_at as string })),
    last_outcome: last.outcome as FailureOutcome,
  };
}
