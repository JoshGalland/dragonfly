import { describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import { setup } from './helpers.js';

const ISSUER = 'https://auth.example.test/realms/myrealm';
const CLIENT = 'dragonfly';

async function keycloak() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const sign = (claims: Record<string, unknown>, opts: { exp?: string | number; iss?: string; key?: CryptoKey } = {}) =>
    new SignJWT({ azp: CLIENT, typ: 'Bearer', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(opts.iss ?? ISSUER)
      .setIssuedAt(new Date('2026-12-15T00:00:00Z'))
      .setExpirationTime(opts.exp ?? new Date('2026-12-15T00:05:00Z'))
      .sign(opts.key ?? privateKey);
  return { keys, sign };
}

describe('Keycloak sign-in', () => {
  it('publishes the sign-in config, or null when unset', async () => {
    const { keys } = await keycloak();
    const on = await setup({ oidc: { issuer: ISSUER, clientId: CLIENT }, oidcKeys: keys });
    const r = await on.app.inject({ method: 'GET', url: '/api/v1/auth/config' });
    expect(r.statusCode).toBe(200);
    expect(r.json().oidc).toEqual({ issuer: ISSUER, client_id: CLIENT });
    const off = await setup();
    expect((await off.app.inject({ method: 'GET', url: '/api/v1/auth/config' })).json().oidc).toBeNull();
  });

  it('creates a human user with no roles on first sign-in, then reuses it', async () => {
    const { keys, sign } = await keycloak();
    const { client, asAdmin } = await setup({ oidc: { issuer: ISSUER, clientId: CLIENT }, oidcKeys: keys });
    const tok = await sign({ sub: 'abc-123', preferred_username: 'josh', name: 'Josh G', email: 'j@example.test' }).then((t) => t);
    const me = await client(tok)('GET', '/me');
    expect(me.status).toBe(200);
    // "josh" is taken by the bootstrap admin, so the new user is de-duplicated.
    expect(me.body).toMatchObject({ username: 'josh-2', display_name: 'Josh G', kind: 'human', is_admin: false, scopes: ['read', 'write'], projects: [] });
    expect((await client(tok)('GET', '/projects')).body.projects).toEqual([]);
    expect((await client(tok)('POST', '/issues', { project: 'YT', summary: 'Not allowed yet' })).status).toBe(404);

    const again = await client(await sign({ sub: 'abc-123', preferred_username: 'renamed' }))('GET', '/me');
    expect(again.body.username).toBe('josh-2');
    expect((await asAdmin('GET', '/users')).body.users.filter((u: any) => u.username.startsWith('josh'))).toHaveLength(2);

    // After an admin grants a role, the Keycloak user can work in the project.
    await asAdmin('PUT', '/projects/YT/members', { username: 'josh-2', role: 'developer' });
    expect((await client(tok)('POST', '/issues', { project: 'YT', summary: 'Now allowed' })).status).toBe(201);
  });

  it('rejects wrong client, issuer, expiry and signature', async () => {
    const { keys, sign } = await keycloak();
    const other = await generateKeyPair('RS256');
    const { client } = await setup({ oidc: { issuer: ISSUER, clientId: CLIENT }, oidcKeys: keys });
    const cases = [
      await sign({ sub: 'x', azp: 'some-other-client' }),
      await sign({ sub: 'x' }, { iss: 'https://evil.example.test/realms/myrealm' }),
      await sign({ sub: 'x' }, { exp: new Date('2026-12-14T23:59:00Z') }),
      await sign({ sub: 'x' }, { key: other.privateKey }),
      'not.a.jwt',
    ];
    for (const t of cases) {
      const r = await client(t)('GET', '/me');
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('ignores non-dfly bearers when sign-in is off', async () => {
    const { sign } = await keycloak();
    const { client } = await setup();
    expect((await client(await sign({ sub: 'x' }))('GET', '/me')).status).toBe(401);
  });

  it('admin users signed in through Keycloak get the admin scope', async () => {
    const { keys, sign } = await keycloak();
    const { client, svc } = await setup({ oidc: { issuer: ISSUER, clientId: CLIENT }, oidcKeys: keys });
    const tok = await sign({ sub: 'sub-1', preferred_username: 'kc.user' });
    expect((await client(tok)('GET', '/me')).body.username).toBe('kc.user');
    svc.grantAdmin('kc.user');
    const me = await client(tok)('GET', '/me');
    expect(me.body.is_admin).toBe(true);
    expect(me.body.scopes).toContain('admin');
    expect((await client(tok)('POST', '/projects', { key: 'KC', name: 'Made by Keycloak admin' })).status).toBe(201);
  });
});

describe('local admin commands', () => {
  it('set-role and grant-admin', async () => {
    const { svc, asAdmin } = await setup();
    await asAdmin('POST', '/users', { username: 'helper', kind: 'human' });
    expect(svc.setRole('helper', 'yt', 'manager')).toEqual({ username: 'helper', project: 'YT', role: 'manager' });
    expect((await asAdmin('GET', '/projects/YT')).body.members).toContainEqual({ username: 'helper', kind: 'human', role: 'manager', functions: [] });
    expect(() => svc.setRole('helper', 'YT', 'overlord' as any)).toThrow(/Unknown role/);
    expect(() => svc.setRole('nobody', 'YT', 'viewer')).toThrow(/not found/);
    expect(svc.grantAdmin('helper').is_admin).toBe(true);
  });
});
