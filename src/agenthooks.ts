// How agents hear about messages between their own calls (DF-41): `dfly inbox`, `dfly check-in` as text, and the
// Claude Code hooks `dfly init` writes (SessionStart: sync and check in; Stop: don't stop with unread messages).
// The logic lives here as plain functions so it can be tested without a shell; cli.ts only wires them up.
// Only node: built-ins: dfly runs on a plain Node 22.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FileChange } from './agentinit.js';
import type { Caller } from './mcp.js';
import { oneLine } from './text.js';

const enc = encodeURIComponent;

// ---------------------------------------------------------------- dfly inbox

/** Exit status of `dfly inbox --unread` when something is unread (0 means nothing is; 1 is an error). */
export const UNREAD_EXIT = 3;

export interface InboxResult {
  counts: Record<string, number>;
  total: number;
  summary: string;
  mentions: { id: number; channel: string }[];
  dms: { channel: string; last: { id: number } }[];
  note_mentions: { note_id: number }[];
  asks: { id: number; channel: string }[];
  answered_asks: { id: number; ticket: string; notice: { id: number | null; channel: string | null } }[];
  [k: string]: unknown;
}

/** Mark read what an unread list showed: each chat channel up to the newest message shown there, and the note mentions. */
export async function markShown(call: Caller, u: InboxResult) {
  const upTo = new Map<string, number>();
  const bump = (ch: string | null | undefined, id: number | undefined) => {
    if (!ch || !id) return;
    upTo.set(ch, Math.max(upTo.get(ch) ?? 0, id));
  };
  for (const m of [...u.mentions, ...u.asks]) bump(m.channel, m.id);
  for (const d of u.dms) bump(d.channel, d.last.id);
  for (const a of u.answered_asks) {
    if (a.notice.id) bump(a.notice.channel, a.notice.id);
    else await call('GET', `/api/v1/issues/${enc(a.ticket)}/asks`); // no notice in chat to mark: reading the ask marks it
  }
  const channels: { channel: string; last_read_id: number; ok: boolean }[] = [];
  for (const [channel, id] of upTo) {
    const r = await call('POST', `/api/v1/chat/channels/${enc(channel)}/read`, { last_read_id: id });
    channels.push({ channel, last_read_id: id, ok: r.status < 400 });
  }
  let notes = 0;
  if (u.note_mentions.length) {
    const r = await call('POST', '/api/v1/mentions/read', { note_ids: u.note_mentions.map((n) => n.note_id) });
    notes = r.status < 400 ? (r.json?.marked ?? 0) : 0;
  }
  return { channels, note_mentions: notes };
}

/**
 * `dfly inbox [--unread] [--mark-read] [--limit N]`. Without --unread: the unread list as JSON, exit 0. With --unread:
 * nothing printed and exit 0 when nothing is unread; otherwise the one-paragraph summary as plain text and exit
 * UNREAD_EXIT. --mark-read then marks what was shown as read.
 */
export async function inboxCommand(call: Caller, o: { unread?: boolean; markRead?: boolean; limit?: number }): Promise<{ code: number; stdout: string; error?: string }> {
  const res = await call('GET', `/api/v1/inbox${o.limit ? `?limit=${o.limit}` : ''}`);
  if (res.status >= 400) return { code: 1, stdout: JSON.stringify(res.json, null, 2), error: res.json?.error?.message ?? `HTTP ${res.status}` };
  const u = res.json as InboxResult;
  const marked = o.markRead && u.total ? await markShown(call, u) : undefined;
  if (o.unread) return { code: u.total ? UNREAD_EXIT : 0, stdout: u.total ? u.summary : '' };
  return { code: 0, stdout: JSON.stringify(marked ? { ...u, marked } : u, null, 2) };
}

/** A stable key for an unread set: the same unread items give the same key. */
export function unreadKey(u: InboxResult): string {
  const ids = [
    ...u.mentions.map((m) => `m${m.id}`), ...u.asks.map((m) => `a${m.id}`), ...u.dms.map((d) => `d${d.channel}:${d.last.id}`),
    ...u.note_mentions.map((n) => `n${n.note_id}`), ...u.answered_asks.map((a) => `q${a.id}`),
  ].sort();
  return createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------- check-in as text (dfly check-in --text, SessionStart)

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A compact text version of check_in, for a session's start. */
export function checkInText(c: any, extra: string[] = []): string {
  const lines: string[] = [];
  const you = c.you ?? {};
  const where = c.project ? `${c.project.role} on ${c.project.key}${c.project.functions?.length ? `, functions: ${c.project.functions.join(', ')}` : ''}` : (c.projects ?? []).map((p: any) => `${p.role} on ${p.key}`).join('; ');
  lines.push(`Dragonfly check-in: you are ${you.username} (${you.kind})${where ? `, ${where}` : ''}.`);
  if (c.skills?.briefs?.length) lines.push(`Briefs to read now: ${c.skills.briefs.join(', ')} (in AGENTS.md, or get_skill).`);
  const mem = c.memories;
  if (mem?.count) {
    lines.push(`Your memories (${mem.count}; change one with brain_save, its id and expected_revision):`);
    for (const m of mem.items) lines.push(`- ${c.project ? '' : `[${m.project}] `}${oneLine(m.title)}${m.body ? `: ${oneLine(m.body)}` : ''} (id ${m.id}, revision ${m.revision})`);
    if (mem.more) lines.push(`- and ${mem.count - mem.items.length} more: brain_list with type memory and owner me (dfly brain --type memory --owner me).`);
  }
  const ib = c.inbox ?? {};
  const unread = [
    ib.mentions?.count && plural(ib.mentions.count, 'chat mention'),
    ib.dms?.count && plural(ib.dms.count, 'direct message'),
    ib.note_mentions?.count && plural(ib.note_mentions.count, 'note mention'),
    ib.asks?.count && plural(ib.asks.count, 'question') + ' for you',
    c.asks_you_made?.answered?.count && plural(c.asks_you_made.answered.count, 'answer') + ' to your asks',
  ].filter(Boolean);
  lines.push(unread.length ? `Unread: ${unread.join(', ')}.` : 'Unread: nothing.');
  for (const m of ib.mentions?.items ?? []) lines.push(`- ${m.author} in ${m.ticket ? `${m.ticket}'s thread` : `#${m.channel}`} (message ${m.id}): ${m.text}`);
  for (const d of ib.dms?.items ?? []) lines.push(`- direct message from ${d.with.join(', ')} (${d.channel}, ${d.unread} unread): ${d.last.text}`);
  for (const n of ib.note_mentions?.items ?? []) lines.push(`- ${n.author} on ${n.ticket} (note ${n.note_id}): ${n.text}`);
  for (const a of c.asks_you_made?.answered?.items ?? []) lines.push(`- your ask on ${a.ticket} was ${a.state} by ${a.to}: ${a.answer}`);
  const t = c.tickets ?? {};
  const held = [
    ...(t.claimed?.items ?? []).map((x: any) => `${x.key} (claimed until ${x.claim_expires_at})`),
    ...(t.assigned?.items ?? []).map((x: any) => `${x.key} (${x.status})`),
  ];
  if (held.length) lines.push(`Your tickets: ${held.join(', ')}.`);
  if (c.asks_you_made?.open?.count) lines.push(`Waiting for answers: ${c.asks_you_made.open.items.map((a: any) => `${a.ticket} (${a.to})`).join(', ')}.`);
  if (c.reviews?.count) lines.push(`Reviews you could do: ${c.reviews.count}.`);
  if (c.waiting?.total) lines.push(`Waiting on you: ${c.waiting.total}.`);
  lines.push(...extra);
  if (c.next?.length) lines.push('Next:', ...c.next.map((n: string) => `- ${n}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- the Stop hook

export interface StopInput {
  session_id?: string;
  stop_hook_active?: boolean;
}

export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'dragonfly');
}

interface HookState {
  sessions: Record<string, { key: string; at: string }>;
}

function readState(path: string): HookState {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    if (v && typeof v === 'object' && v.sessions && typeof v.sessions === 'object') return v;
  } catch {
    /* none yet, or unreadable: start again */
  }
  return { sessions: {} };
}

/**
 * The Stop hook's decision. Never blocks when Claude Code is already continuing because of a stop hook
 * (stop_hook_active), when nothing is unread, or when it already blocked this session for the same unread set (the
 * agent saw it and chose to stop). Otherwise it blocks once with a reason naming what is unread.
 */
export async function stopDecision(input: StopInput, call: Caller, opts: { stateFile: string; now?: () => Date }): Promise<{ decision: 'block'; reason: string } | null> {
  if (input.stop_hook_active) return null;
  const res = await call('GET', '/api/v1/inbox?limit=20');
  if (res.status >= 400) return null;
  const u = res.json as InboxResult;
  if (!u.total) return null;
  const key = unreadKey(u);
  const session = input.session_id || 'default';
  const state = readState(opts.stateFile);
  if (state.sessions[session]?.key === key) return null;
  const now = (opts.now ?? (() => new Date()))();
  // Keep a week of sessions.
  const cutoff = new Date(now.getTime() - 7 * 86400_000).toISOString();
  for (const [k, v] of Object.entries(state.sessions)) if (v.at < cutoff) delete state.sessions[k];
  state.sessions[session] = { key, at: now.toISOString() };
  try {
    mkdirSync(join(opts.stateFile, '..'), { recursive: true });
    writeFileSync(opts.stateFile, JSON.stringify(state) + '\n');
  } catch {
    // can't remember it: block anyway (stop_hook_active still prevents a loop)
  }
  return { decision: 'block', reason: `${u.summary} Handle them before you stop; if one needs nothing from you, mark it read.` };
}

// ---------------------------------------------------------------- the hooks dfly init writes (Claude Code)

export type HookKind = 'session-start' | 'stop';
/** The command a hook runs: nothing (and exit 0) when dfly isn't installed; no token and no machine-specific path. */
export const hookCommand = (kind: HookKind) => `if command -v dfly >/dev/null 2>&1; then dfly hook ${kind}; fi`;
/** Ours: exactly what hookCommand writes. Anything else is hand-written and never changed. */
const OURS = /^if command -v dfly >\/dev\/null 2>&1; then dfly hook (session-start|stop); fi$/;
/** Hand-written hooks that already run dfly's hook: left alone, and ours isn't added beside them. */
const MENTIONS = /\bdfly\s+hook\s+(session-start|stop)\b/;

const EVENTS: { event: 'SessionStart' | 'Stop'; kind: HookKind; timeout: number }[] = [
  { event: 'SessionStart', kind: 'session-start', timeout: 20 },
  { event: 'Stop', kind: 'stop', timeout: 10 },
];

export interface HookReport {
  event: string;
  action: 'added' | 'updated' | 'unchanged' | 'removed' | 'skipped';
  reason?: string;
}

/**
 * Put dfly's SessionStart and Stop hooks into Claude Code settings (an object, changed in place), or take them out
 * (want false). Only handlers whose command is exactly hookCommand(...) are dfly's: they are updated or removed; every
 * other hook, matcher group and key is left as it was. A hand-written hook that runs `dfly hook ...` is respected:
 * nothing is added beside it.
 */
export function mergeHooks(settings: Record<string, any>, want: boolean): HookReport[] {
  const report: HookReport[] = [];
  if (settings.hooks !== undefined && (typeof settings.hooks !== 'object' || settings.hooks === null || Array.isArray(settings.hooks)))
    throw new Error('"hooks" in the Claude Code settings is not an object; fix it, then run dfly init again');
  const hooks: Record<string, any> = settings.hooks ?? {};
  for (const { event, kind, timeout } of EVENTS) {
    const groups = hooks[event];
    if (groups !== undefined && !Array.isArray(groups)) throw new Error(`hooks.${event} in the Claude Code settings is not a list; fix it, then run dfly init again`);
    const list: any[] = groups ?? [];
    const desired = { type: 'command', command: hookCommand(kind), timeout };
    const found: { g: any; h: any }[] = [];
    let handWritten = false;
    for (const g of list)
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (typeof h?.command !== 'string') continue;
        const m = OURS.exec(h.command);
        if (m) {
          if (m[1] === kind) found.push({ g, h });
        } else if (MENTIONS.exec(h.command)?.[1] === kind) handWritten = true;
      }
    const drop = (items: { g: any; h: any }[]) => {
      for (const { g, h } of items) g.hooks = g.hooks.filter((x: any) => x !== h);
    };
    if (!want || handWritten) {
      if (found.length) {
        drop(found);
        report.push(want ? { event, action: 'removed', reason: 'a hand-written hook already runs dfly hook ' + kind } : { event, action: 'removed' });
      } else if (want) report.push({ event, action: 'skipped', reason: `a hand-written hook already runs dfly hook ${kind}; left as it is` });
    } else if (!found.length) {
      list.push({ hooks: [desired] });
      report.push({ event, action: 'added' });
    } else {
      const [first, ...dupes] = found;
      const same = JSON.stringify(first!.h) === JSON.stringify(desired);
      if (!same) first!.g.hooks = first!.g.hooks.map((x: any) => (x === first!.h ? desired : x));
      drop(dupes);
      report.push({ event, action: same && !dupes.length ? 'unchanged' : 'updated' });
    }
    const kept = list.filter((g) => !(Array.isArray(g?.hooks) && g.hooks.length === 0 && found.some((f) => f.g === g)));
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  return report;
}

/** Where dfly init writes the hooks: the project's shared settings (see the docs: agents/any-agent.md). */
export const HOOKS_FILE = '.claude/settings.json';

/** The settings file change for the hooks (null when there is nothing to write), and what happened per event. */
export function planHooks(dir: string, want: boolean): { change: FileChange | null; report: HookReport[] } {
  const path = join(dir, HOOKS_FILE);
  const old = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (old === null && !want) return { change: null, report: [] };
  let cur: Record<string, any> = {};
  if (old?.trim()) {
    try {
      cur = JSON.parse(old);
    } catch {
      throw new Error(`${path} is not valid JSON; fix or move it, then run dfly init again (or pass --no-hooks)`);
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) throw new Error(`${path} is not a JSON object; fix or move it, then run dfly init again (or pass --no-hooks)`);
  }
  const report = mergeHooks(cur, want);
  const content = JSON.stringify(cur, null, 2) + '\n';
  const action = old === null ? 'create' : old === content ? 'unchanged' : 'update';
  return { change: { path, content, action, note: `Claude Code hooks: ${report.map((r) => `${r.event} ${r.action}`).join(', ') || 'none'}` }, report };
}
