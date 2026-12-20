// Agent runs (0.15.0): wording, time and money formatting, event sentences, and reading a run's log (Claude Code
// stream-json) into display items. Everything here is pure and never throws on odd input.
import { createSignal, onCleanup } from 'solid-js';
import type { DfEvent, LogStream, Run, RunLogLine, RunOutcome, RunState } from './api';

export const RUN_STATE_TEXT: Record<RunState, string> = {
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Stopped',
  timed_out: 'Timed out',
};

export const RUN_OUTCOME_TEXT: Record<RunOutcome, string> = {
  review_requested: 'change opened, review requested',
  change_opened: 'change opened',
  released: 'handed back with a note',
  dispatched: 'assigner started runs',
  none: 'nothing handed on',
};

/** Why a run ended, in words (the server's reason codes). */
export const RUN_REASON_TEXT: Record<string, string> = {
  exit_code: 'the agent exited with an error',
  no_handoff: 'it ended without handing the ticket on',
  no_go_path: 'it changed a never-touch path',
  timed_out: 'it ran out of time',
  cancelled: 'it was stopped',
  runner_error: 'the runner failed',
  sandbox_error: 'the sandbox failed',
  runner_lost: 'the runner stopped answering',
  failed: 'it failed',
  runs_off: 'runs were turned off',
  schedule_off: 'its schedule was turned off',
  no_agent: 'there was no agent user to act as',
  unknown_kind: 'the server has no such job kind',
};

export const runStateText = (s: string | null | undefined) => RUN_STATE_TEXT[s as RunState] ?? (s ? s.replace(/_/g, ' ') : '');
export const runOutcomeText = (o: string | null | undefined) => (o ? (RUN_OUTCOME_TEXT[o as RunOutcome] ?? o.replace(/_/g, ' ')) : '');
export const runReasonText = (r: string | null | undefined) => (r ? (RUN_REASON_TEXT[r] ?? r.replace(/_/g, ' ')) : '');

export const isLiveState = (s: string | null | undefined) => s === 'queued' || s === 'starting' || s === 'running';

/** "45 s", "4 min 12 s", "1 h 5 min". */
export function duration(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** Seconds a run has been going: counted from started_at while it is live, else what the server worked out. */
export function elapsedOf(r: { state: string; started_at?: string | null; elapsed_seconds: number }, nowMs: number): number {
  if ((r.state === 'starting' || r.state === 'running') && r.started_at) {
    const t = new Date(r.started_at).getTime();
    if (Number.isFinite(t)) return Math.max(r.elapsed_seconds, Math.round((nowMs - t) / 1000));
  }
  return r.elapsed_seconds;
}

/** "A$0.42 (US$0.27)", or "" when no cost is recorded. */
export function money(aud: number | null | undefined, usd: number | null | undefined): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '';
  const a = typeof aud === 'number' && Number.isFinite(aud) ? `A$${aud.toFixed(2)} ` : '';
  return a ? `${a}(US$${usd.toFixed(2)})` : `US$${usd.toFixed(2)}`;
}

/** "Josh", "yt-assigner (assigner)", "the schedule". */
export function startedBy(r: Pick<Run, 'started_by' | 'trigger' | 'job'>): string {
  if (r.trigger === 'schedule' || (!r.started_by && r.job === 'dispatch')) return 'the schedule';
  if (r.trigger === 'assigner') return `${r.started_by ?? 'the assigner'} (assigner)`;
  return r.started_by ?? 'someone';
}

/** One line on what a run is for: the issue, the assigner choosing work, or the schedule it came from. */
export const runTitle = (r: Pick<Run, 'issue' | 'job'> & { schedule?: Run['schedule'] }) =>
  r.issue ? r.issue.summary : r.job === 'dispatch' ? 'Assigner: choosing work' : r.job === 'scheduled' ? `Scheduled: ${r.schedule?.name ?? 'a schedule'}` : 'Run';

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

/** History and Activity wording for run events; null for other events. */
export function runEventText(e: Pick<DfEvent, 'type' | 'data' | 'old' | 'new'>): string | null {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const run = d.run != null ? `run ${str(d.run)}` : 'a run';
  switch (e.type) {
    case 'run_queued': {
      if (d.job === 'dispatch') {
        const why = d.trigger === 'manual' ? 'by hand' : d.trigger === 'slot' ? 'a run slot freed' : 'on its schedule';
        return `started the assigner (${run}, ${why})`;
      }
      const reason = str(d.reason).trim();
      if (d.trigger === 'assigner') return `started ${run} (assigner${reason ? `: ${reason}` : ''})`;
      if (d.job === 'scheduled') return `queued ${run} (schedule${reason ? ` “${reason}”` : ''})`;
      if (d.trigger === 'schedule') return `started ${run} (schedule${reason ? `: ${reason}` : ''})`;
      return `started ${run}${reason ? ` (${reason})` : ''}`;
    }
    case 'run_started':
      return `began ${run}${d.runner ? ` on ${str(d.runner)}` : ''}${d.adapter ? ` with ${str(d.adapter)}` : ''}`;
    case 'run_finished': {
      // Said after the actor (the run's agent user): "finished run 12: change opened, review requested".
      const state = str(d.state);
      const outcome = d.outcome && d.outcome !== 'none' ? runOutcomeText(str(d.outcome)) : '';
      const tagged = d.tagged ? ` (tagged #${str(d.tagged)})` : '';
      if (state === 'succeeded') return `finished ${run}${outcome ? `: ${outcome}` : ''}${tagged}`;
      const reason = d.reason && d.reason !== state ? runReasonText(str(d.reason)) : '';
      return `ended ${run}: ${runStateText(state).toLowerCase() || 'ended'}${reason ? `, ${reason}` : ''}${outcome ? `; ${outcome}` : ''}${tagged}`;
    }
    case 'run_cancelled':
      return `stopped ${run}${d.note ? ` (${str(d.note)})` : ''}`;
    case 'runner_settings_changed':
      return 'changed the agent run settings';
    case 'runner_paused':
      return 'paused agent runs';
    case 'runner_resumed':
      return 'resumed agent runs';
    default:
      return null;
  }
}

// ------------------------------------------------------------------ a ticking clock for live timers

/** A signal holding Date.now(), updated every `ms` while the owner lives. */
export function createTicker(ms = 1000) {
  const [t, setT] = createSignal(Date.now());
  const h = setInterval(() => setT(Date.now()), ms);
  onCleanup(() => clearInterval(h));
  return t;
}

// ------------------------------------------------------------------ the log

export type LogItem =
  | { kind: 'raw'; stream: LogStream; text: string; at: string | null }
  | { kind: 'init'; text: string; at: string | null }
  | { kind: 'text'; text: string; at: string | null }
  | { kind: 'thinking'; text: string; at: string | null }
  | { kind: 'tool'; name: string; summary: string; input: string; at: string | null }
  | { kind: 'output'; tool: string | null; preview: string; text: string; error: boolean; at: string | null }
  | { kind: 'result'; text: string; detail: string; error: boolean; at: string | null };

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function pretty(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2) ?? '';
  } catch {
    return String(v);
  }
}

/** "Bash: npm test", "Read: src/a.ts", "Grep: TODO in src". */
export function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : '');
  let out = '';
  switch (name) {
    case 'Bash':
      out = s('command').includes('\n') ? `${s('command').split('\n')[0]} …` : s('command');
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      out = s('file_path') || s('notebook_path');
      break;
    case 'Grep':
      out = `${s('pattern')}${s('path') ? ` in ${s('path')}` : ''}`;
      break;
    case 'Glob':
      out = `${s('pattern')}${s('path') ? ` in ${s('path')}` : ''}`;
      break;
    case 'WebFetch':
      out = s('url');
      break;
    case 'WebSearch':
      out = s('query');
      break;
    case 'Task':
    case 'Agent':
      out = s('description') || s('prompt');
      break;
    case 'TodoWrite':
      out = Array.isArray(i.todos) ? `${i.todos.length} to-dos` : '';
      break;
    default: {
      const first = Object.values(i).find((v) => typeof v === 'string' && v.trim());
      out = typeof first === 'string' ? first : Object.keys(i).length ? JSON.stringify(i) : '';
    }
  }
  return clip(oneLine(out), 140);
}

/** A tool call's full input: a shell command as it is, anything else as JSON. */
function toolInput(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name === 'Bash' && typeof i.command === 'string') return `${typeof i.description === 'string' && i.description ? `# ${i.description}\n` : ''}${i.command}`;
  return pretty(input ?? {});
}

/** mcp__dragonfly__add_note → "dragonfly add_note". */
export const toolName = (name: string) => (name.startsWith('mcp__') ? name.slice(5).replace('__', ' ') : name);

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((c) => (c && typeof c === 'object' ? ((c as Record<string, unknown>).type === 'text' ? str((c as Record<string, unknown>).text) : `[${str((c as Record<string, unknown>).type) || 'content'}]`) : str(c)))
      .join('\n');
  return content == null ? '' : pretty(content);
}

/**
 * Reads log lines into display items. Agent lines that are Claude Code stream-json become session, text, tool and
 * result items; everything else stays raw text. Keeps tool names by id so a tool's output can say what it came from.
 */
export function createLogReader() {
  const tools = new Map<string, string>();
  const read = (line: RunLogLine): LogItem[] => {
    const at = line?.at ?? null;
    const stream = (line?.stream ?? 'agent') as LogStream;
    const text = str(line?.text);
    const raw: LogItem[] = [{ kind: 'raw', stream, text, at }];
    if (stream !== 'agent') return raw;
    const t = text.trim();
    if (!t.startsWith('{')) return raw;
    let j: Record<string, unknown>;
    try {
      const parsed = JSON.parse(t);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
      j = parsed as Record<string, unknown>;
    } catch {
      return raw;
    }
    try {
      const message = (j.message && typeof j.message === 'object' ? j.message : {}) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [];
      switch (j.type) {
        case 'system':
          if (j.subtype === 'init') return [{ kind: 'init', text: `Session started${j.model ? ` (model ${str(j.model)})` : ''}`, at }];
          return [{ kind: 'raw', stream: 'runner', text: `System: ${str(j.subtype) || 'event'}`, at }];
        case 'assistant': {
          const out: LogItem[] = [];
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue;
            if (b.type === 'text' && str(b.text).trim()) out.push({ kind: 'text', text: str(b.text), at });
            else if (b.type === 'thinking' && str(b.thinking).trim()) out.push({ kind: 'thinking', text: str(b.thinking), at });
            else if (b.type === 'tool_use') {
              const name = str(b.name) || 'tool';
              if (b.id) tools.set(str(b.id), name);
              out.push({ kind: 'tool', name: toolName(name), summary: toolSummary(name, b.input), input: toolInput(name, b.input), at });
            }
          }
          return out.length ? out : raw;
        }
        case 'user': {
          const out: LogItem[] = [];
          for (const b of blocks) {
            if (!b || typeof b !== 'object' || b.type !== 'tool_result') continue;
            const body = resultText(b.content);
            const first = body.split('\n').find((l) => l.trim()) ?? '';
            const name = b.tool_use_id ? (tools.get(str(b.tool_use_id)) ?? null) : null;
            out.push({ kind: 'output', tool: name ? toolName(name) : null, preview: clip(oneLine(first), 120), text: body, error: b.is_error === true, at });
          }
          return out.length ? out : raw;
        }
        case 'result': {
          const bits = [
            str(j.subtype),
            n(j.num_turns) !== null ? `${n(j.num_turns)} turns` : '',
            n(j.duration_ms) !== null ? duration((n(j.duration_ms) as number) / 1000) : '',
            n(j.total_cost_usd) !== null ? `US$${(n(j.total_cost_usd) as number).toFixed(2)}` : '',
          ].filter(Boolean);
          return [{ kind: 'result', text: str(j.result), detail: bits.join(' · '), error: j.is_error === true || (typeof j.subtype === 'string' && j.subtype.startsWith('error')), at }];
        }
        default:
          return raw;
      }
    } catch {
      return raw;
    }
  };
  return { read };
}
