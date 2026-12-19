// The Claude Code adapter: the command line for one unattended run, and a reader for its stream-json output.
//
// Flags (checked against `claude --help`, Claude Code 2.1.352):
//   -p (print: one prompt, no terminal; the prompt comes on stdin), --output-format stream-json (one JSON event per
//   line), --verbose (stream-json needs it in print mode), --append-system-prompt, --mcp-config + --strict-mcp-config
//   (only the Dragonfly MCP server), --settings (permission deny rules for never-touch paths), --permission-mode,
//   --allowedTools, --model, --session-id (the run's public id), --max-budget-usd (only when the project sets max_usd).
// Authentication is CLAUDE_CODE_OAUTH_TOKEN in the environment (a subscription token from `claude setup-token`).
// --bare is not used: it reads only ANTHROPIC_API_KEY.
//
// Events read (Claude Code's stream-json; fields not present are ignored, unknown events are logged as they are):
//   {type:'system', subtype:'init', model, session_id, tools}
//   {type:'assistant', message:{content:[{type:'text',text} | {type:'tool_use',name,input}], usage:{...}}}
//   {type:'user', message:{content:[{type:'tool_result', ...}]}}
//   {type:'result', subtype:'success'|'error_max_turns'|'error_during_execution'|..., is_error, num_turns,
//    total_cost_usd, duration_ms, result, usage:{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}}

export interface ClaudeJob {
  public_id: string;
  model: string | null;
  max_usd: number | null;
  never_touch: string[];
  allowed_tools: string[] | null;
}

export interface ClaudeFiles {
  mcpConfig: string;
  settings: string;
}

/** Arguments for `claude` (the prompt goes on stdin). */
export function claudeArgs(job: ClaudeJob, system: string, files: ClaudeFiles): string[] {
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--append-system-prompt', system,
    '--mcp-config', files.mcpConfig, '--strict-mcp-config',
    '--settings', files.settings,
    '--session-id', job.public_id,
  ];
  if (job.allowed_tools?.length) args.push('--permission-mode', 'dontAsk', '--allowedTools', ...job.allowed_tools);
  else args.push('--permission-mode', 'bypassPermissions');
  if (job.model) args.push('--model', job.model);
  if (job.max_usd != null) args.push('--max-budget-usd', String(job.max_usd));
  return args;
}

/**
 * Claude Code settings for a run: deny edits to never-touch paths (the finisher checks again, and so does the server).
 * Rules use absolute paths ("//abs/path"), so they don't depend on where the settings file lives.
 */
export function claudeSettings(neverTouch: string[], repoDir: string) {
  const root = repoDir.replace(/\/+$/, '');
  const deny: string[] = [];
  for (const g of neverTouch) {
    const rel = g.trim().replace(/^\.?\//, '');
    const path = `/${root}/${rel.includes('/') ? rel : `**/${rel}`}`;
    for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) deny.push(`${tool}(${path})`);
  }
  return {
    permissions: { deny },
    // No telemetry or update checks from a sandbox; the egress proxy refuses them anyway.
    env: { DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
  };
}

/** MCP config: the Dragonfly server over stdio, with the run token from the environment (never written to disk). */
export function mcpConfig(dfly: string[]) {
  return { mcpServers: { dragonfly: { command: dfly[0]!, args: [...dfly.slice(1), 'mcp'] } } };
}

export interface Usage {
  cost_usd?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  turns?: number;
  tool_calls?: number;
}

export type Phase = 'context' | 'act' | 'verify' | 'finishing';

const VERIFY_RE = /\b(test|tests|vitest|jest|pytest|playwright|cargo test|go test|npm (run )?test|dfly test(-run)?|tsc|typecheck|lint)\b/;

/** Reads Claude Code's stream-json, line by line: usage, the phase it's in, and its final message. */
export class ClaudeStream {
  usage: Usage = {};
  phase: Phase = 'context';
  summary: string | null = null;
  lastText: string | null = null;
  result: { subtype: string | null; is_error: boolean } | null = null;
  model: string | null = null;
  private tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  /** Feed one line; returns true when it was a Claude event (false: not JSON, logged as is). */
  feed(line: string): boolean {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return false;
    }
    if (!e || typeof e !== 'object' || typeof e.type !== 'string') return false;
    switch (e.type) {
      case 'system':
        if (e.subtype === 'init' && typeof e.model === 'string') this.model = e.model;
        break;
      case 'assistant': {
        const content: any[] = Array.isArray(e.message?.content) ? e.message.content : [];
        for (const c of content) {
          if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) this.lastText = c.text;
          if (c?.type === 'tool_use') {
            this.usage.tool_calls = (this.usage.tool_calls ?? 0) + 1;
            const name = String(c.name ?? '');
            const input = c.input ?? {};
            if (this.phase === 'context' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) this.phase = 'act';
            if (name === 'Bash' && typeof input.command === 'string') {
              if (VERIFY_RE.test(input.command)) this.phase = 'verify';
              else if (this.phase === 'context' && /\bgit (commit|add)\b/.test(input.command)) this.phase = 'act';
            }
            if (/record_test|request_review/.test(name)) this.phase = 'verify';
          }
        }
        const u = e.message?.usage;
        if (u) {
          this.tokens.input += Number(u.input_tokens) || 0;
          this.tokens.output += Number(u.output_tokens) || 0;
          this.tokens.cacheRead += Number(u.cache_read_input_tokens) || 0;
          this.tokens.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
          this.usage.input_tokens = this.tokens.input;
          this.usage.output_tokens = this.tokens.output;
          this.usage.cache_read_tokens = this.tokens.cacheRead;
          this.usage.cache_write_tokens = this.tokens.cacheWrite;
        }
        this.usage.turns = (this.usage.turns ?? 0) + 1;
        break;
      }
      case 'result': {
        this.result = { subtype: typeof e.subtype === 'string' ? e.subtype : null, is_error: !!e.is_error };
        if (typeof e.total_cost_usd === 'number') this.usage.cost_usd = e.total_cost_usd;
        if (typeof e.num_turns === 'number') this.usage.turns = e.num_turns;
        const u = e.usage;
        if (u) {
          if (typeof u.input_tokens === 'number') this.usage.input_tokens = u.input_tokens;
          if (typeof u.output_tokens === 'number') this.usage.output_tokens = u.output_tokens;
          if (typeof u.cache_read_input_tokens === 'number') this.usage.cache_read_tokens = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === 'number') this.usage.cache_write_tokens = u.cache_creation_input_tokens;
        }
        this.summary = typeof e.result === 'string' && e.result.trim() ? e.result : this.lastText;
        break;
      }
    }
    return true;
  }

  /** How the run ended, from the result event and the exit code. */
  outcome(exitCode: number | null): { state: 'succeeded' | 'failed'; reason: string | null } {
    if (exitCode === 0 && this.result && !this.result.is_error) return { state: 'succeeded', reason: null };
    const sub = this.result?.subtype ?? '';
    if (/budget/.test(sub)) return { state: 'failed', reason: 'budget' };
    if (/max_turns/.test(sub)) return { state: 'failed', reason: 'max_turns' };
    if (!this.result) return { state: 'failed', reason: exitCode === 0 ? 'no_result' : 'agent_exit' };
    return { state: 'failed', reason: 'agent_error' };
  }
}

