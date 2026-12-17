import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';
import { ipKey, parseCidr } from '../src/ratelimit.js';

const from = (ip: string, token?: string) => ({ 'cf-connecting-ip': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) });

describe('per-IP protection', () => {
  it('groups IPv6 by /64 and reads IPv4-mapped addresses as IPv4', () => {
    expect(ipKey('2403:5803:e2aa:0:325a:3aff:fe00:6f77')).toBe('2403:5803:e2aa:0::/64');
    expect(ipKey('2403:5803:e2aa::1')).toBe('2403:5803:e2aa:0::/64');
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(parseCidr('203.0.113.0/24')).toEqual({ address: '203.0.113.0', prefix: 24, type: 'ipv4' });
    expect(parseCidr('nope')).toBeNull();
    expect(parseCidr('203.0.113.0/33')).toBeNull();
  });

  it('15 failed sign-ins start a 5-minute backoff for that IP; valid tokens still work', async () => {
    const { app, admin, clock } = await setup({ limits: { perMinute: 0, authFailures: 15, lockoutMinutes: 5 } });
    const me = (ip: string, token?: string) => app.inject({ method: 'GET', url: '/api/v1/me', headers: from(ip, token) });
    for (let i = 0; i < 14; i++) expect((await me('198.51.100.9', 'dfly_wrong')).statusCode).toBe(401);
    const locked = await me('198.51.100.9', 'dfly_wrong');
    expect(locked.statusCode).toBe(429);
    expect(locked.headers['retry-after']).toBe('300');
    expect(locked.json().error.code).toBe('RATE_LIMITED');
    expect((await me('198.51.100.9')).statusCode).toBe(429); // no token counts as a failure too
    expect((await me('198.51.100.9', admin)).statusCode).toBe(200); // a valid token is never locked out
    expect((await me('198.51.100.10', 'dfly_wrong')).statusCode).toBe(401); // other addresses are unaffected
    clock.t += 5 * 60_000 + 1000;
    expect((await me('198.51.100.9', 'dfly_wrong')).statusCode).toBe(401);
  });

  it('failures spread over more than 5 minutes do not trip the backoff', async () => {
    const { app, clock } = await setup({ limits: { perMinute: 0, authFailures: 15, lockoutMinutes: 5 } });
    for (let i = 0; i < 30; i++) {
      const r = await app.inject({ method: 'GET', url: '/api/v1/me', headers: from('198.51.100.9', 'dfly_wrong') });
      expect(r.statusCode).toBe(401);
      clock.t += 25_000; // 12 failures per 5 minutes
    }
  });

  it('limits requests per IP per minute, IPv6 by /64', async () => {
    const { app, admin, clock } = await setup({ limits: { perMinute: 5, authFailures: 0, lockoutMinutes: 5 } });
    const me = (ip: string) => app.inject({ method: 'GET', url: '/api/v1/me', headers: from(ip, admin) });
    for (let i = 0; i < 5; i++) expect((await me(`2001:db8:1:2::${i + 1}`)).statusCode).toBe(200);
    const over = await me('2001:db8:1:2::99');
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await me('2001:db8:1:3::1')).statusCode).toBe(200); // another /64
    expect((await app.inject({ method: 'GET', url: '/healthz', headers: from('2001:db8:1:2::99') })).statusCode).toBe(200);
    clock.t += 60_000;
    expect((await me('2001:db8:1:2::1')).statusCode).toBe(200);
  });

  it('percent-encoded, doubled-slash or upper-case spellings of /api and /mcp still count; /healthz stays exempt', async () => {
    const { app, admin } = await setup({ limits: { perMinute: 3, authFailures: 0, lockoutMinutes: 5 } });
    const hit = (url: string, method: 'GET' | 'POST' = 'GET', ip = '198.51.100.20') =>
      app.inject({ method, url, headers: from(ip, admin), ...(method === 'POST' ? { payload: {} } : {}) });
    // The encoded path reaches the real route (so it must be counted the same way).
    expect((await hit('/%61pi/v1/me')).statusCode).toBe(200);
    expect((await hit('/%61%70%69/v1/me')).statusCode).toBe(200);
    expect((await hit('//api/v1/me')).statusCode).not.toBe(429);
    const over = await hit('/%61pi/v1/me');
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('RATE_LIMITED');
    for (const url of ['/%6dcp', '/api/v1/chat/stream', '/%61pi/v1/chat/stream', '/API/v1/me', '/%2561pi/v1/me'])
      expect((await hit(url, url.includes('cp') ? 'POST' : 'GET')).statusCode).toBe(429);
    expect((await hit('/healthz')).statusCode).toBe(200);
    expect((await hit('/%68ealthz')).statusCode).toBe(200);
    // Unauthenticated encoded calls are refused and counted like /api.
    const anon = (ip: string) => app.inject({ method: 'GET', url: '/%61pi/v1/me', headers: from(ip) });
    expect((await anon('198.51.100.21')).statusCode).toBe(401);
    for (let i = 0; i < 2; i++) await anon('198.51.100.21');
    expect((await anon('198.51.100.21')).statusCode).toBe(429);
  });

  it('a JSON-RPC batch to /mcp counts once per message', async () => {
    const { app, admin } = await setup({ limits: { perMinute: 5, authFailures: 0, lockoutMinutes: 5 } });
    const msg = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
    const post = (payload: unknown, ip = '198.51.100.30') =>
      app.inject({
        method: 'POST', url: '/mcp', payload: payload as any,
        headers: { ...from(ip, admin), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      });
    expect((await post([msg(1), msg(2), msg(3)])).statusCode).not.toBe(429); // 3 of 5
    const over = await post([msg(4), msg(5), msg(6)]); // would be 6
    expect(over.statusCode).toBe(429);
    expect(over.json().error.hint).toMatch(/smaller batches/);
    expect((await post(msg(7), '198.51.100.31')).statusCode).toBe(200); // a single message elsewhere is fine
    const big = Array.from({ length: 6 }, (_, i) => msg(i));
    expect((await post(big, '198.51.100.32')).statusCode).toBe(429);
  });

  it('a spoofed X-Forwarded-For does not dodge the limit when CF-Connecting-IP is set', async () => {
    const { app, admin } = await setup({ limits: { perMinute: 2, authFailures: 0, lockoutMinutes: 5 } });
    const codes = [];
    for (let i = 0; i < 3; i++)
      codes.push((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { ...from('198.51.100.9', admin), 'x-forwarded-for': `10.0.0.${i}` } })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('direct mode (the default) ignores client-supplied IP headers', async () => {
    // Every inject comes from 127.0.0.1, so the setup's own project creation already used 1 of the 3.
    const { app, admin } = await setup({ clientIp: 'direct', limits: { perMinute: 3, authFailures: 0, lockoutMinutes: 5 } });
    const codes = [];
    for (let i = 0; i < 3; i++)
      codes.push((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${admin}`, 'cf-connecting-ip': `198.51.100.${i}`, 'x-forwarded-for': `10.0.0.${i}` } })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('x-forwarded-for mode counts the entry the proxy appended (the last), not what the client sent', async () => {
    const { app, admin } = await setup({ clientIp: 'x-forwarded-for', limits: { perMinute: 2, authFailures: 0, lockoutMinutes: 5 } });
    const hit = (xff: string) => app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${admin}`, 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-for': xff } });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await hit(`10.0.0.${i}, 198.51.100.7`)).statusCode);
    expect(codes).toEqual([200, 200, 429]);
    expect((await hit('198.51.100.8')).statusCode).toBe(200);
  });

  it('DRAGONFLY_CLIENT_IP defaults to direct and refuses unknown values', async () => {
    const { clientIpModeFromEnv } = await import('../src/ratelimit.js');
    expect(clientIpModeFromEnv({})).toBe('direct');
    expect(clientIpModeFromEnv({ DRAGONFLY_CLIENT_IP: 'CF-Connecting-IP' })).toBe('cf-connecting-ip');
    expect(() => clientIpModeFromEnv({ DRAGONFLY_CLIENT_IP: 'anything' })).toThrow(/must be one of/);
  });

  it('block-ip refuses the whole site to an address or range until lifted or expired', async () => {
    const { app, svc, admin, clock } = await setup({ limits: null });
    const get = (url: string, ip: string) => app.inject({ method: 'GET', url, headers: from(ip, admin) });
    expect(svc.blockIp('203.0.113.0/24', 1, 'scanning')).toMatchObject({ ip: '203.0.113.0/24', until: '2026-12-16T00:00:00.000Z' });
    expect(() => svc.blockIp('not-an-ip')).toThrow(/not an IP/);
    clock.t += 10_000; // blocks reload every 10 s
    const r = await get('/api/v1/me', '203.0.113.77');
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('IP_BLOCKED');
    expect((await get('/', '203.0.113.77')).statusCode).toBe(403);
    expect((await get('/api/v1/me', '203.0.114.1')).statusCode).toBe(200);
    expect(svc.listIpBlocks()).toHaveLength(1);
    expect(svc.unblockIp('203.0.113.0/24')).toEqual({ ip: '203.0.113.0/24', lifted: 1 });
    clock.t += 10_000;
    expect((await get('/api/v1/me', '203.0.113.77')).statusCode).toBe(200);
    svc.blockIp('2001:db8::1');
    clock.t += 10_000;
    expect((await get('/api/v1/me', '2001:db8::1')).statusCode).toBe(403);
    clock.t += 86400_000; // a block with no days lasts until lifted
    expect((await get('/api/v1/me', '2001:db8::1')).statusCode).toBe(403);
  });
});
