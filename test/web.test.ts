import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'dfly-web-'));
mkdirSync(join(root, 'assets'));
writeFileSync(join(root, 'index.html'), '<!doctype html><title>Dragonfly</title><div id="root"></div>');
writeFileSync(join(root, 'assets', 'app-abc123.js'), 'console.log(1)');
writeFileSync(join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('web UI hosting', () => {
  it('serves index.html at / and for client routes, with security headers and no-cache', async () => {
    const { app } = await setup({ webRoot: root, oidc: { issuer: 'https://auth.example.test/realms/x', clientId: 'c' } });
    for (const url of ['/', '/issues/YT-1', '/auth/callback?code=x&state=y', '/projects/YT']) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers['content-type']).toMatch(/text\/html/);
      expect(r.body).toContain('<div id="root">');
      expect(r.headers['cache-control']).toBe('no-cache');
      const csp = String(r.headers['content-security-policy']);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("connect-src 'self' https://auth.example.test");
      expect(csp).not.toContain('unsafe-inline');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    }
  });

  it('serves hashed assets with long cache, top-level files, and real 404s for missing assets', async () => {
    const { app } = await setup({ webRoot: root });
    const a = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(a.statusCode).toBe(200);
    expect(a.headers['cache-control']).toMatch(/max-age=31536000/);
    expect(a.headers['cache-control']).toMatch(/immutable/);
    expect((await app.inject({ method: 'GET', url: '/favicon.svg' })).headers['content-type']).toMatch(/svg/);
    const missing = await app.inject({ method: 'GET', url: '/assets/nope.js' });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['content-type']).toMatch(/json/);
    expect((await app.inject({ method: 'GET', url: '/../package.json' })).body).toContain('<div id="root">');
  });

  it('leaves the API, MCP and health routes alone', async () => {
    const { app } = await setup({ webRoot: root });
    const api = await app.inject({ method: 'GET', url: '/api/v1/nope' });
    expect(api.statusCode).toBe(404);
    expect(api.json().error.code).toBe('NO_ROUTE');
    expect((await app.inject({ method: 'GET', url: '/api/v1/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json().ok).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(405);
    expect((await app.inject({ method: 'POST', url: '/issues/YT-1' })).statusCode).toBe(404);
  });

  it('without a built UI, / stays a plain-text pointer to the API', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'GET', url: '/' });
    expect(r.headers['content-type']).toMatch(/text\/plain/);
    expect((await app.inject({ method: 'GET', url: '/issues' })).statusCode).toBe(404);
  });
});
