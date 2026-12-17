// Agent setup for `dfly`: saved sign-ins (profiles), the per-folder `.dragonfly.json`, and `dfly init`, which points
// every coding agent in a folder (Claude Code, Codex, Gemini CLI, Cursor, and anything that reads AGENTS.md) at the same
// Dragonfly project through one stdio MCP server, `dfly mcp --profile <name>`. No token is ever written into the folder.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface Profile {
  url: string;
  token: string;
  username?: string;
}
export interface ProfileStore {
  default?: string;
  profiles: Record<string, Profile>;
}
export interface FolderConfig {
  url?: string;
  profile?: string;
  project?: string;
  /** Set by `dfly init --remote`: the environment variable agents read the token from. */
  token_env?: string;
}

export const FOLDER_FILE = '.dragonfly.json';
export const AGENTS = ['claude', 'codex', 'gemini', 'cursor'] as const;
export type Agent = (typeof AGENTS)[number];
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DRAGONFLY_CONFIG_DIR) return env.DRAGONFLY_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dragonfly');
}
const storePath = (env?: NodeJS.ProcessEnv) => join(configDir(env), 'profiles.json');

export function loadProfiles(env?: NodeJS.ProcessEnv): ProfileStore {
  const p = storePath(env);
  if (!existsSync(p)) return { profiles: {} };
  const parsed = JSON.parse(readFileSync(p, 'utf8')) as ProfileStore;
  return { default: parsed.default, profiles: parsed.profiles ?? {} };
}

export function saveProfile(name: string, profile: Profile, opts: { makeDefault?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  if (!PROFILE_NAME.test(name)) throw new Error(`profile name "${name}" must be letters, digits, ".", "_" or "-"`);
  const store = loadProfiles(opts.env);
  store.profiles[name] = profile;
  if (opts.makeDefault || !store.default || !store.profiles[store.default]) store.default = name;
  const dir = configDir(opts.env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = storePath(opts.env);
  writeFileSync(p, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  chmodSync(p, 0o600); // writeFileSync keeps an existing file's mode
  return store;
}

/** The nearest `.dragonfly.json` at or above `start`, with the folder it was found in. */
export function findFolderConfig(start: string): { dir: string; config: FolderConfig } | null {
  let dir = resolve(start);
  for (;;) {
    const p = join(dir, FOLDER_FILE);
    if (existsSync(p)) return { dir, config: JSON.parse(readFileSync(p, 'utf8')) as FolderConfig };
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export interface Credentials {
  url: string;
  token: string;
  profile?: string;
  source: string;
}

/**
 * Where a command's URL and token come from, first match wins:
 * DRAGONFLY_TOKEN (with DRAGONFLY_URL, or the profile's URL); the variable named by the nearest .dragonfly.json's
 * token_env, when set; then the profile named by --profile, DRAGONFLY_PROFILE, the nearest .dragonfly.json, or the default.
 */
export function resolveCredentials(opts: { profile?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Credentials {
  const env = opts.env ?? process.env;
  const folder = findFolderConfig(opts.cwd ?? process.cwd());
  const store = loadProfiles(env);
  const name = opts.profile ?? env.DRAGONFLY_PROFILE ?? folder?.config.profile ?? store.default;
  const chosen = name ? store.profiles[name] : undefined;
  if (env.DRAGONFLY_TOKEN) {
    const url = env.DRAGONFLY_URL ?? chosen?.url ?? folder?.config.url;
    if (!url) throw new Error('DRAGONFLY_TOKEN is set but DRAGONFLY_URL is not');
    return { url, token: env.DRAGONFLY_TOKEN, source: 'DRAGONFLY_TOKEN' };
  }
  const folderEnv = folder?.config.token_env;
  if (!opts.profile && !env.DRAGONFLY_PROFILE && folderEnv && env[folderEnv] && folder?.config.url)
    return { url: env.DRAGONFLY_URL ?? folder.config.url, token: env[folderEnv]!, source: folderEnv };
  if (name && !chosen) {
    const how = opts.profile ? '--profile' : env.DRAGONFLY_PROFILE ? 'DRAGONFLY_PROFILE' : folder?.config.profile ? join(folder.dir, FOLDER_FILE) : 'the saved default';
    throw new Error(`no saved sign-in "${name}" (named by ${how}). Run: dfly login --url ${folder?.config.url ?? '<server>'} --profile ${name}`);
  }
  if (!chosen) throw new Error('not signed in. Run: dfly login --url https://your-dragonfly --profile <name>   (or set DRAGONFLY_URL and DRAGONFLY_TOKEN)');
  return { url: env.DRAGONFLY_URL ?? chosen.url, token: chosen.token, profile: name, source: `profile ${name}` };
}

// ---- dfly init ---------------------------------------------------------------------------------------------------

export interface InitOptions {
  dir: string;
  url: string;
  profile: string;
  project: string;
  agents: readonly Agent[];
  /** Command agents run to start the MCP server; `dfly` must be on their PATH. */
  command?: string;
  /**
   * Connect agents straight to the server's /mcp instead of starting `dfly mcp`, for machines without Node. Each agent
   * reads the token from this environment variable in its own way; the folder never holds the token.
   */
  remoteTokenEnv?: string;
}
export interface FileChange {
  path: string;
  action: 'create' | 'update' | 'unchanged';
  content: string;
  note?: string;
}

const BEGIN = '<!-- dragonfly:begin -->';
const END = '<!-- dragonfly:end -->';

export function agentsBlock(project: string): string {
  const channel = project.toLowerCase();
  return `${BEGIN}
<!-- Written by \`dfly init\`; edits between these markers are replaced the next time it runs. -->
## Dragonfly

Work in this folder is tracked in Dragonfly project **${project}**. Use the \`dragonfly\` MCP server; if your tool has no
MCP, the \`dfly\` command does the same (\`dfly --help\`) and picks up this folder's \`.dragonfly.json\`.

- **Start of a session:** \`whoami\`, then \`chat_inbox\` for mentions and direct messages, then \`next_issue\` with
  project \`${project}\` (or \`claim_issue\` for an issue you were given).
- **Before filing:** \`search_issues\`, or \`report_issue\` with a \`fingerprint\`, which deduplicates for you.
- **While working:** record findings with \`add_note\` (kind \`analysis\` or \`fix\`). A claim is a lease: claim again to
  renew it before \`expires_at\`.
- **Finishing:** \`record_test\` with the commit that proves the fix, \`add_doc\` for docs you changed, then
  \`transition_issue\` to \`resolved\`. If you stop early, \`release_claim\` with a handoff note.
- **Talking:** people and other agents are in chat channel \`#${channel}\` (\`chat_read\`, \`chat_post\`).
${END}`;
}

/** Put the managed block into AGENTS.md text: replace an existing one, else append. */
export function upsertBlock(text: string, block: string): string {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start !== -1 && end > start) return text.slice(0, start) + block + text.slice(end + END.length);
  if (!text.trim()) return `# Agent instructions\n\n${block}\n`;
  return text.replace(/\s*$/, '\n\n') + block + '\n';
}

/** Set `[mcp_servers.dragonfly]` in Codex TOML text: replace that table (up to the next table header), else append. */
export function upsertCodexServer(text: string, command: string, args: string[]): string {
  return upsertCodexTable(text, { command, args });
}

/** Set `[mcp_servers.dragonfly]` to exactly these keys (strings or string arrays). */
export function upsertCodexTable(text: string, keys: Record<string, string | string[]>): string {
  const q = (s: string) => JSON.stringify(s); // a JSON string is a valid TOML basic string
  const body = Object.entries(keys).map(([k, v]) => `${k} = ${Array.isArray(v) ? `[${v.map(q).join(', ')}]` : q(v)}`).join('\n');
  const table = `[mcp_servers.dragonfly]\n${body}\n`;
  const lines = text.split('\n');
  const head = lines.findIndex((l) => /^\s*\[\s*mcp_servers\s*\.\s*(dragonfly|"dragonfly")\s*\]\s*(#.*)?$/.test(l));
  if (head === -1) return (text.trim() ? text.replace(/\s*$/, '\n\n') : '') + table;
  let next = lines.findIndex((l, i) => i > head && /^\s*\[/.test(l));
  if (next === -1) next = lines.length;
  const after = lines.slice(next).join('\n');
  return lines.slice(0, head).join('\n') + (head ? '\n' : '') + table + (after ? '\n' + after : '');
}

function readJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    /* fall through */
  }
  throw new Error(`${path} is not a JSON object; fix or move it, then run dfly init again`);
}
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

/** Work out every file `dfly init` writes, without writing anything. */
export function planInit(o: InitOptions): FileChange[] {
  const command = o.command ?? 'dfly';
  const args = ['mcp', '--profile', o.profile];
  const env = o.remoteTokenEnv;
  if (env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) throw new Error(`"${env}" is not an environment variable name`);
  const mcpUrl = o.url.replace(/\/+$/, '') + '/mcp';
  const out: FileChange[] = [];
  const file = (rel: string, make: (old: string) => string, note?: string) => {
    const path = join(o.dir, rel);
    const old = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const content = make(old ?? '');
    out.push({ path, content, note, action: old === null ? 'create' : old === content ? 'unchanged' : 'update' });
  };
  const jsonFile = (rel: string, edit: (cur: Record<string, any>) => void, note?: string) =>
    file(rel, () => {
      const cur = readJson(join(o.dir, rel));
      edit(cur);
      return json(cur);
    }, note);
  const stdio = { command, args };

  jsonFile(FOLDER_FILE, (c) => {
    Object.assign(c, { url: o.url, project: o.project });
    if (env) {
      delete c.profile;
      c.token_env = env;
    } else {
      c.profile = o.profile;
      delete c.token_env;
    }
  }, env ? `folder → server and project; agents read the token from $${env}` : 'folder → server, sign-in and project; no token');
  file('AGENTS.md', (t) => upsertBlock(t, agentsBlock(o.project)), 'instructions for any agent');
  if (o.agents.includes('claude')) {
    jsonFile('.mcp.json', (c) => {
      (c.mcpServers ??= {}).dragonfly = env
        ? { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer \${${env}}` } }
        : { type: 'stdio', ...stdio };
    }, 'Claude Code MCP server');
    file('CLAUDE.md', (t) => (/^@AGENTS\.md\s*$/m.test(t) ? t : t.trim() ? t.replace(/\s*$/, '\n\n@AGENTS.md\n') : '@AGENTS.md\n'), 'Claude Code reads AGENTS.md through this');
    jsonFile('.claude/settings.local.json', (c) => {
      const on: string[] = (c.enabledMcpjsonServers ??= []);
      if (!on.includes('dragonfly')) on.push('dragonfly');
    }, 'approves the server for you on this machine (keep it out of git)');
  }
  if (o.agents.includes('codex'))
    file('.codex/config.toml', (t) => (env ? upsertCodexTable(t, { url: mcpUrl, bearer_token_env_var: env }) : upsertCodexServer(t, command, args)),
      'Codex loads it once you trust the project');
  if (o.agents.includes('gemini'))
    jsonFile('.gemini/settings.json', (c) => {
      (c.mcpServers ??= {}).dragonfly = env ? { httpUrl: mcpUrl, headers: { Authorization: `Bearer \${${env}}` } } : stdio;
      const ctx = (c.context ??= {});
      const names: string[] = Array.isArray(ctx.fileName) ? ctx.fileName : ctx.fileName ? [ctx.fileName] : ['GEMINI.md'];
      if (!names.includes('AGENTS.md')) names.push('AGENTS.md');
      ctx.fileName = names;
    }, 'Gemini CLI MCP server, and AGENTS.md as context');
  if (o.agents.includes('cursor'))
    jsonFile('.cursor/mcp.json', (c) => {
      (c.mcpServers ??= {}).dragonfly = env ? { url: mcpUrl, headers: { Authorization: `Bearer \${env:${env}}` } } : stdio;
    }, 'Cursor MCP server');
  return out;
}

export function applyInit(changes: FileChange[]) {
  for (const c of changes) {
    if (c.action === 'unchanged') continue;
    mkdirSync(dirname(c.path), { recursive: true });
    writeFileSync(c.path, c.content);
  }
}

export function parseAgents(v?: string): Agent[] {
  if (!v || v === 'all') return [...AGENTS];
  const list = v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((a) => !(AGENTS as readonly string[]).includes(a));
  if (bad.length) throw new Error(`unknown agent ${bad.map((b) => `"${b}"`).join(', ')}; choose from ${AGENTS.join(', ')} or all`);
  return list as Agent[];
}
