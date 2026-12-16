import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.js';

const web = mkdtempSync(join(tmpdir(), 'dfly-web-'));
writeFileSync(join(web, 'index.html'), '<!doctype html><title>Dragonfly</title><div id="root"></div>');
const docs = mkdtempSync(join(tmpdir(), 'dfly-docs-'));
const inline = 'var palette=1';
mkdirSync(join(docs, 'agents'));
mkdirSync(join(docs, 'assets'));
writeFileSync(join(docs, 'index.html'), `<!doctype html><title>Dragonfly Docs</title><script>${inline}</script><script id="__config" type="application/json">{}</script>`);
writeFileSync(join(docs, 'agents', 'index.html'), '<!doctype html><title>Agents</title>');
writeFileSync(join(docs, '404.html'), '<!doctype html><title>Not found</title>');
writeFileSync(join(docs, 'assets', 'extra.css'), 'body{}');
afterAll(() => {
  rmSync(web, { recursive: true, force: true });
  rmSync(docs, { recursive: true, force: true });
});

describe('docs site at /docs/', () => {
  it('serves pages without sign-in, with a CSP that allows only the hashed inline scripts', async () => {
    const { app } = await setup({ webRoot: web, docsRoot: docs });
    const r = await app.inject({ method: 'GET', url: '/docs/' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Dragonfly Docs');
    expect(r.headers['cache-control']).toBe('no-cache');
    const csp = String(r.headers['content-security-policy']);
    const hash = createHash('sha256').update(inline).digest('base64');
    expect(csp).toContain(`'sha256-${hash}'`);
    const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src'))!;
    expect(scriptSrc).not.toContain('unsafe-inline');
    expect(scriptSrc).not.toContain('unsafe-eval');
    expect(csp).toContain("frame-ancestors 'none'");
    expect((await app.inject({ method: 'GET', url: '/docs/agents/' })).body).toContain('Agents');
    const css = await app.inject({ method: 'GET', url: '/docs/assets/extra.css' });
    expect(css.headers['cache-control']).toBe('public, max-age=3600');
  });

  it('redirects /docs and directory paths, and 404s with the docs page instead of the app', async () => {
    const { app } = await setup({ webRoot: web, docsRoot: docs });
    const bare = await app.inject({ method: 'GET', url: '/docs' });
    expect(bare.statusCode).toBe(301);
    expect(bare.headers.location).toBe('/docs/');
    const dir = await app.inject({ method: 'GET', url: '/docs/agents' });
    expect(dir.statusCode).toBe(301);
    const missing = await app.inject({ method: 'GET', url: '/docs/nope/' });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain('Not found');
    expect(missing.body).not.toContain('id="root"');
  });

  it('keeps the app strict CSP outside /docs', async () => {
    const { app } = await setup({ webRoot: web, docsRoot: docs });
    const r = await app.inject({ method: 'GET', url: '/' });
    expect(String(r.headers['content-security-policy'])).toContain("script-src 'self';");
  });
});
