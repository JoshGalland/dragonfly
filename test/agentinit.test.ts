import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyInit, parseAgents, planInit, resolveCredentials, saveProfile, upsertBlock, upsertCodexServer } from '../src/agentinit.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dfly-init-'));
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');
const base = { url: 'https://df.example.com', profile: 'yt-web', project: 'YT', agents: parseAgents('all') };

describe('dfly init', () => {
  it('writes one stdio server for every agent, AGENTS.md and the folder file, with no token anywhere', () => {
    const dir = tmp();
    applyInit(planInit({ dir, ...base }));
    const server = { command: 'dfly', args: ['mcp', '--profile', 'yt-web'] };
    expect(JSON.parse(read(dir, '.dragonfly.json'))).toEqual({ url: base.url, profile: 'yt-web', project: 'YT', agents: ['claude', 'codex', 'gemini', 'cursor'] });
    expect(JSON.parse(read(dir, '.mcp.json')).mcpServers.dragonfly).toEqual({ type: 'stdio', ...server });
    expect(JSON.parse(read(dir, '.cursor/mcp.json')).mcpServers.dragonfly).toEqual(server);
    const gemini = JSON.parse(read(dir, '.gemini/settings.json'));
    expect(gemini.mcpServers.dragonfly).toEqual(server);
    expect(gemini.context.fileName).toEqual(['GEMINI.md', 'AGENTS.md']);
    expect(read(dir, '.codex/config.toml')).toBe('[mcp_servers.dragonfly]\ncommand = "dfly"\nargs = ["mcp", "--profile", "yt-web"]\n');
    expect(JSON.parse(read(dir, '.claude/settings.local.json')).enabledMcpjsonServers).toEqual(['dragonfly']);
    expect(read(dir, 'CLAUDE.md')).toBe('@AGENTS.md\n');
    const agents = read(dir, 'AGENTS.md');
    expect(agents).toContain('Dragonfly project **YT**');
    expect(agents).toContain('`#yt`');
    expect(agents).toContain('`request_signoff`');
    expect(agents).toContain('DONE_RULES_FAILING');
    for (const f of ['.dragonfly.json', '.mcp.json', '.codex/config.toml', 'AGENTS.md']) expect(read(dir, f)).not.toMatch(/dfly_|token"/);
  });

  it('keeps what is already there and changes nothing on a second run', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.codex'));
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    writeFileSync(join(dir, 'CLAUDE.md'), '# Project rules\n\nBe careful.\n');
    writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n\nRun the tests.\n');
    writeFileSync(join(dir, '.codex/config.toml'), 'model = "o4"\n\n[mcp_servers.dragonfly]\ncommand = "old"\n\n[mcp_servers.other]\ncommand = "y"\n');
    applyInit(planInit({ dir, ...base }));
    expect(JSON.parse(read(dir, '.mcp.json')).mcpServers.other).toEqual({ command: 'x' });
    expect(read(dir, 'CLAUDE.md')).toBe('# Project rules\n\nBe careful.\n\n@AGENTS.md\n');
    expect(read(dir, 'AGENTS.md')).toMatch(/^# Agents\n\nRun the tests\.\n\n<!-- dragonfly:begin -->/);
    const toml = read(dir, '.codex/config.toml');
    expect(toml).toContain('model = "o4"');
    expect(toml).toContain('[mcp_servers.other]\ncommand = "y"');
    expect(toml).not.toContain('"old"');
    expect(toml.match(/\[mcp_servers\.dragonfly\]/g)).toHaveLength(1);

    const again = planInit({ dir, ...base });
    expect(again.filter((c) => c.action !== 'unchanged')).toEqual([]);

    // Switching project rewrites the managed AGENTS.md block in place, not a second copy.
    applyInit(planInit({ dir, ...base, project: 'AB' }));
    const agents = read(dir, 'AGENTS.md');
    expect(agents.match(/dragonfly:begin/g)).toHaveLength(1);
    expect(agents).toContain('project **AB**');
    expect(agents).toContain('Run the tests.');
  });

  it('--remote points every agent at /mcp with the token from an environment variable, and switches back cleanly', () => {
    const dir = tmp();
    applyInit(planInit({ dir, ...base }));
    applyInit(planInit({ dir, ...base, url: 'https://df.example.com/', remoteTokenEnv: 'YT_WEB_TOKEN' }));
    const url = 'https://df.example.com/mcp';
    expect(JSON.parse(read(dir, '.dragonfly.json'))).toEqual({ url: 'https://df.example.com/', project: 'YT', token_env: 'YT_WEB_TOKEN', agents: ['claude', 'codex', 'gemini', 'cursor'] });
    expect(JSON.parse(read(dir, '.mcp.json')).mcpServers.dragonfly).toEqual({ type: 'http', url, headers: { Authorization: 'Bearer ${YT_WEB_TOKEN}' } });
    expect(JSON.parse(read(dir, '.cursor/mcp.json')).mcpServers.dragonfly).toEqual({ url, headers: { Authorization: 'Bearer ${env:YT_WEB_TOKEN}' } });
    expect(JSON.parse(read(dir, '.gemini/settings.json')).mcpServers.dragonfly).toEqual({ httpUrl: url, headers: { Authorization: 'Bearer ${YT_WEB_TOKEN}' } });
    expect(read(dir, '.codex/config.toml')).toBe(`[mcp_servers.dragonfly]\nurl = "${url}"\nbearer_token_env_var = "YT_WEB_TOKEN"\n`);

    applyInit(planInit({ dir, ...base }));
    expect(JSON.parse(read(dir, '.dragonfly.json'))).toEqual({ url: base.url, project: 'YT', profile: 'yt-web', agents: ['claude', 'codex', 'gemini', 'cursor'] });
    expect(read(dir, '.codex/config.toml')).toBe('[mcp_servers.dragonfly]\ncommand = "dfly"\nargs = ["mcp", "--profile", "yt-web"]\n');
    expect(() => planInit({ dir, ...base, remoteTokenEnv: 'bad name' })).toThrow(/not an environment variable/);
  });

  it('writes only the agents asked for', () => {
    const dir = tmp();
    const files = planInit({ dir, ...base, agents: parseAgents('codex') }).map((c) => c.path.slice(dir.length + 1));
    expect(files.sort()).toEqual(['.codex/config.toml', '.dragonfly.json', 'AGENTS.md']);
    expect(() => parseAgents('claude,vim')).toThrow(/unknown agent "vim"/);
  });

  it('refuses to overwrite a config file that is not JSON', () => {
    const dir = tmp();
    writeFileSync(join(dir, '.mcp.json'), '{ broken');
    expect(() => planInit({ dir, ...base })).toThrow(/not a JSON object/);
  });

  it('upserts text helpers on their own', () => {
    expect(upsertBlock('', 'B')).toBe('# Agent instructions\n\nB\n');
    expect(upsertCodexServer('[mcp_servers.dragonfly]\ncommand = "a"\n', 'dfly', ['mcp'])).toBe('[mcp_servers.dragonfly]\ncommand = "dfly"\nargs = ["mcp"]\n');
  });
});

describe('dfly sign-in resolution', () => {
  const env = (dir: string, extra: Record<string, string> = {}) => ({ DRAGONFLY_CONFIG_DIR: join(dir, 'cfg'), ...extra });

  it('saves profiles privately and picks the folder profile over the default', () => {
    const dir = tmp();
    saveProfile('josh', { url: 'https://a', token: 't-josh', username: 'josh' }, { env: env(dir) });
    saveProfile('yt-web', { url: 'https://a', token: 't-web', username: 'yt-web' }, { env: env(dir) });
    expect(statSync(join(dir, 'cfg/profiles.json')).mode & 0o777).toBe(0o600);

    expect(resolveCredentials({ cwd: dir, env: env(dir) })).toMatchObject({ token: 't-josh', profile: 'josh' });
    const work = join(dir, 'work', 'sub');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(dir, 'work', '.dragonfly.json'), JSON.stringify({ url: 'https://a', profile: 'yt-web', project: 'YT' }));
    expect(resolveCredentials({ cwd: work, env: env(dir) })).toMatchObject({ token: 't-web', profile: 'yt-web' });
    expect(resolveCredentials({ cwd: work, profile: 'josh', env: env(dir) })).toMatchObject({ token: 't-josh' });
    expect(resolveCredentials({ cwd: work, env: env(dir, { DRAGONFLY_PROFILE: 'josh' }) })).toMatchObject({ token: 't-josh' });
    expect(resolveCredentials({ cwd: work, env: env(dir, { DRAGONFLY_TOKEN: 't-env' }) })).toMatchObject({ token: 't-env', url: 'https://a' });
  });

  it('uses the token variable a --remote folder names, unless a profile is asked for', () => {
    const dir = tmp();
    saveProfile('josh', { url: 'https://a', token: 't-josh' }, { env: env(dir) });
    writeFileSync(join(dir, '.dragonfly.json'), JSON.stringify({ url: 'https://b', project: 'YT', token_env: 'YT_TOKEN' }));
    expect(resolveCredentials({ cwd: dir, env: env(dir, { YT_TOKEN: 't-yt' }) })).toMatchObject({ url: 'https://b', token: 't-yt' });
    expect(resolveCredentials({ cwd: dir, profile: 'josh', env: env(dir, { YT_TOKEN: 't-yt' }) })).toMatchObject({ token: 't-josh' });
    expect(resolveCredentials({ cwd: dir, env: env(dir) })).toMatchObject({ token: 't-josh' }); // variable unset: default profile
  });

  it('says how to sign in when the named profile is missing', () => {
    const dir = tmp();
    writeFileSync(join(dir, '.dragonfly.json'), JSON.stringify({ url: 'https://a', profile: 'ghost' }));
    expect(() => resolveCredentials({ cwd: dir, env: env(dir) })).toThrow(/dfly login --url https:\/\/a --profile ghost/);
    expect(() => saveProfile('../x', { url: 'u', token: 't' }, { env: env(dir) })).toThrow(/profile name/);
  });
});
