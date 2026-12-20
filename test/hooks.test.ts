// The Claude Code hooks dfly init writes (DF-41): merging into existing settings, the hook commands with and without
// dfly installed, the Stop hook's decision (never loops, never blocks twice for the same unread set), and the
// session-start text.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HOOKS_FILE, checkInText, hookCommand, mergeHooks, planHooks, stopDecision } from '../src/agenthooks.js';
import { applyInit } from '../src/agentinit.js';
import { httpCaller, type Caller } from '../src/mcp.js';
import { setup } from './helpers.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dfly-hooks-'));

describe('merging hooks into Claude Code settings', () => {
  it('adds both hooks, keeps every other key and hook, and is idempotent', () => {
    const settings: any = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }],
      },
    };
    expect(mergeHooks(settings, true)).toEqual([{ event: 'SessionStart', action: 'added' }, { event: 'Stop', action: 'added' }]);
    expect(settings.permissions).toEqual({ allow: ['Bash(npm test)'] });
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }]);
    expect(settings.hooks.Stop).toEqual([
      { hooks: [{ type: 'command', command: 'say done' }] },
      { hooks: [{ type: 'command', command: hookCommand('stop'), timeout: 10 }] },
    ]);
    expect(settings.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: hookCommand('session-start'), timeout: 20 }] }]);
    const before = JSON.stringify(settings);
    expect(mergeHooks(settings, true)).toEqual([{ event: 'SessionStart', action: 'unchanged' }, { event: 'Stop', action: 'unchanged' }]);
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('updates only its own entries (an old timeout, a duplicate), and removes them with want=false', () => {
    const settings: any = {
      hooks: {
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: hookCommand('session-start'), timeout: 99 }] }],
        Stop: [{ hooks: [{ type: 'command', command: hookCommand('stop') }] }, { hooks: [{ type: 'command', command: hookCommand('stop'), timeout: 10 }] }],
      },
    };
    expect(mergeHooks(settings, true)).toEqual([{ event: 'SessionStart', action: 'updated' }, { event: 'Stop', action: 'updated' }]);
    expect(settings.hooks.SessionStart).toEqual([{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: hookCommand('session-start'), timeout: 20 }] }]);
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: hookCommand('stop'), timeout: 10 }] }]);
    expect(mergeHooks(settings, false)).toEqual([{ event: 'SessionStart', action: 'removed' }, { event: 'Stop', action: 'removed' }]);
    expect(settings).toEqual({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }] } });
    const plain: any = { model: 'x' };
    expect(mergeHooks(plain, false)).toEqual([]);
    expect(plain).toEqual({ model: 'x' });
  });

  it('never overwrites a hand-written hook that runs dfly hook, and refuses settings it cannot read', () => {
    const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'dfly hook stop --profile work 2>/dev/null' }] }] } };
    const r = mergeHooks(settings, true);
    expect(r).toEqual([{ event: 'SessionStart', action: 'added' }, { event: 'Stop', action: 'skipped', reason: expect.stringContaining('hand-written') }]);
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'dfly hook stop --profile work 2>/dev/null' }] }]);
    expect(() => mergeHooks({ hooks: [] }, true)).toThrow(/not an object/);
    expect(() => mergeHooks({ hooks: { Stop: {} } }, true)).toThrow(/not a list/);
  });

  it('planHooks writes .claude/settings.json (a file it creates or updates), and --no-hooks writes nothing new', () => {
    const dir = tmp();
    expect(planHooks(dir, false)).toEqual({ change: null, report: [] });
    const p = planHooks(dir, true);
    expect(p.change).toMatchObject({ path: join(dir, HOOKS_FILE), action: 'create', note: 'Claude Code hooks: SessionStart added, Stop added' });
    applyInit([p.change!]);
    const text = readFileSync(join(dir, HOOKS_FILE), 'utf8');
    expect(text).not.toMatch(/dfly_|\/home\/|token/i); // no token, no machine path
    expect(planHooks(dir, true).change!.action).toBe('unchanged');
    writeFileSync(join(dir, HOOKS_FILE), '{ nope');
    expect(() => planHooks(dir, true)).toThrow(/not valid JSON/);
  });
});

describe('the hook commands', () => {
  // spawnSync, not execFileSync: when dfly is missing the command exits without reading stdin, and writing the hook
  // input to it can then fail with EPIPE, which is not a failure of the hook.
  const run = (cmd: string, path: string, input = '{}') => {
    const r = spawnSync('sh', ['-c', cmd], { env: { PATH: path }, input, encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout;
  };

  it('do nothing and exit 0 when dfly is not installed', () => {
    const empty = tmp();
    expect(run(hookCommand('stop'), `${empty}:/usr/bin:/bin`)).toBe('');
    expect(run(hookCommand('session-start'), `${empty}:/usr/bin:/bin`)).toBe('');
  });

  it('run dfly hook <kind> with the hook input on stdin when it is', () => {
    const bin = tmp();
    writeFileSync(join(bin, 'dfly'), '#!/bin/sh\necho "args: $*"\ncat\n');
    chmodSync(join(bin, 'dfly'), 0o755);
    expect(run(hookCommand('stop'), `${bin}:/usr/bin:/bin`, '{"stop_hook_active":false}')).toBe('args: hook stop\n{"stop_hook_active":false}');
    expect(run(hookCommand('session-start'), `${bin}:/usr/bin:/bin`)).toBe('args: hook session-start\n{}');
  });
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('the Stop hook decision', () => {
  it('blocks once per unread set, never when stop_hook_active, and again when something new arrives', async () => {
    const s = await setup();
    const lane = await s.member('lane', 'developer');
    await s.member('bot', 'developer');
    const tok = (await s.asAdmin('POST', '/tokens', { username: 'bot', name: 'x', scopes: ['read', 'write'] })).body.token;
    await s.app.listen({ port: 0, host: '127.0.0.1' });
    close = () => s.app.close();
    const call = httpCaller(`http://127.0.0.1:${(s.app.server.address() as any).port}`, tok);
    const stateFile = join(tmp(), 'state', 'hook-state.json');
    const opts = { stateFile };
    expect(await stopDecision({ session_id: 'a' }, call, opts)).toBeNull(); // nothing unread
    await lane('POST', '/chat/channels/general/messages', { body: 'hey @bot, the build is red' });
    const d = await stopDecision({ session_id: 'a' }, call, opts);
    expect(d).toEqual({ decision: 'block', reason: expect.stringMatching(/^Unread in Dragonfly: 1 chat mention \(lane in #general\)\..*before you stop/) });
    expect(await stopDecision({ session_id: 'a', stop_hook_active: true }, call, opts)).toBeNull();
    expect(await stopDecision({ session_id: 'a' }, call, opts)).toBeNull(); // same set: already told
    expect(await stopDecision({ session_id: 'b' }, call, opts)).not.toBeNull(); // another session hasn't been told
    await lane('POST', '/chat/channels/general/messages', { body: '@bot and the deploy' });
    expect(await stopDecision({ session_id: 'a' }, call, opts)).not.toBeNull(); // something new
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).sessions.a.key).toMatch(/^[0-9a-f]{32}$/);
  });

  it('never blocks when the server refuses or is unreachable', async () => {
    const refused: Caller = async () => ({ status: 401, json: { error: { code: 'UNAUTHENTICATED' } } });
    expect(await stopDecision({}, refused, { stateFile: join(tmp(), 's.json') })).toBeNull();
    const down = httpCaller('http://127.0.0.1:9', 'dfly_x', { timeoutMs: 500 });
    await expect(stopDecision({}, down, { stateFile: join(tmp(), 's.json') })).rejects.toThrow(); // dfly hook catches this and exits 0
  });
});

describe('the session-start text', () => {
  it('is short: identity, briefs, unread items, tickets, next', () => {
    const text = checkInText({
      you: { username: 'bot', kind: 'agent' },
      project: { key: 'YT', role: 'developer', functions: ['web'] },
      inbox: {
        total: 2,
        mentions: { count: 1, items: [{ id: 9, author: 'lane', ticket: 'YT-3', channel: 'yt', text: 'the cache' }] },
        dms: { count: 1, items: [{ channel: 'dm-1', with: ['sam'], unread: 1, last: { text: 'hi' } }] },
        note_mentions: { count: 0, items: [] },
        asks: { count: 0, items: [] },
      },
      asks_you_made: { answered: { count: 0, items: [] }, open: { count: 0, items: [] } },
      tickets: { claimed: { count: 1, items: [{ key: 'YT-1', claim_expires_at: '2026-12-15T01:00:00Z' }] }, assigned: { count: 0, items: [] } },
      reviews: { count: 0 },
      waiting: null,
      skills: { changed: { count: 0, items: [] }, briefs: ['web-style'] },
      next: ['Read your 2 unread messages.'],
    }, ['dfly sync refreshed 2 file(s).']);
    expect(text).toBe([
      'Dragonfly check-in: you are bot (agent), developer on YT, functions: web.',
      'Briefs to read now: web-style (in AGENTS.md, or get_skill).',
      'Unread: 1 chat mention, 1 direct message.',
      "- lane in YT-3's thread (message 9): the cache",
      '- direct message from sam (dm-1, 1 unread): hi',
      'Your tickets: YT-1 (claimed until 2026-12-15T01:00:00Z).',
      'dfly sync refreshed 2 file(s).',
      'Next:',
      '- Read your 2 unread messages.',
    ].join('\n'));
  });
});
