#!/usr/bin/env node
// Dragonfly server and local admin commands (these open the database directly, so run them where the data lives).
import { parseArgs } from 'node:util';
import { openDb } from './db.js';
import { buildApp } from './http.js';
import { Service } from './service.js';
import { VERSION } from './version.js';

const USAGE = `dragonfly ${VERSION}
  dragonfly serve                                   start the API and web UI (env: DRAGONFLY_DB, PORT, HOST,
                                                    DRAGONFLY_OIDC_ISSUER, DRAGONFLY_OIDC_CLIENT_ID)
  dragonfly bootstrap <username>                    first admin user + admin token (empty database only)
  dragonfly create-user <username> [--agent] [--admin] [--display-name NAME]
  dragonfly token <username> --name NAME [--scopes read,write] [--days N (1-365, default 365)]
  dragonfly grant-admin <username>                  make a user an administrator (e.g. after their first Keycloak sign-in)
  dragonfly set-role <username> <PROJECT> <role>    set a project role: viewer, reporter, updater, developer, manager
  dragonfly backup <file>                           consistent copy of the database (VACUUM INTO)
  dragonfly block-ip <ip|cidr> [--days N] [--reason TEXT]   refuse the whole site to an IP or range (in force within 10 s)
  dragonfly unblock-ip <ip|cidr>                    lift a block
  dragonfly blocks                                  list blocks in force
Limits (env): DRAGONFLY_RATE_LIMIT API/MCP requests per IP per minute (600); DRAGONFLY_AUTH_FAIL_LIMIT failed
  sign-ins per IP (15) within DRAGONFLY_LOCKOUT_MINUTES (5), which then refuse that IP's failing sign-ins for as long.
  DRAGONFLY_CLIENT_IP says where the caller's IP comes from: direct (default), x-forwarded-for, cf-connecting-ip.
Tokens are printed once: store them in a password manager.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agent: { type: 'boolean', default: false },
    admin: { type: 'boolean', default: false },
    'display-name': { type: 'string' },
    name: { type: 'string' },
    scopes: { type: 'string', default: 'read,write' },
    days: { type: 'string' },
    reason: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [cmd, arg, arg2, arg3] = positionals;
const dbPath = process.env.DRAGONFLY_DB ?? './data/dragonfly.db';
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function main() {
  if (!cmd || values.help) return console.log(USAGE);
  const db = openDb(dbPath);
  const svc = new Service(db);
  switch (cmd) {
    case 'serve': {
      const app = buildApp({ db, logger: true });
      const port = Number(process.env.PORT ?? 8080);
      await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
      const stop = async () => {
        await app.close();
        db.close();
        process.exit(0);
      };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      return;
    }
    case 'bootstrap': {
      if (!arg) throw new Error('usage: dragonfly bootstrap <username>');
      const n = (db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n;
      if (n > 0) throw new Error('Database already has users; use create-user and token instead.');
      const user = svc.createUser(null, { username: arg, kind: 'human', is_admin: true, display_name: values['display-name'] });
      const token = svc.createToken(null, { username: arg, name: 'bootstrap', scopes: ['read', 'write', 'admin'] });
      return print({ user, token });
    }
    case 'create-user': {
      if (!arg) throw new Error('usage: dragonfly create-user <username>');
      return print(svc.createUser(null, { username: arg, kind: values.agent ? 'agent' : 'human', is_admin: values.admin, display_name: values['display-name'] }));
    }
    case 'token': {
      if (!arg || !values.name) throw new Error('usage: dragonfly token <username> --name NAME');
      const scopes = values.scopes!.split(',').map((s) => s.trim()) as any;
      return print(svc.createToken(null, { username: arg, name: values.name, scopes, expires_in_days: values.days ? Number(values.days) : undefined }));
    }
    case 'grant-admin': {
      if (!arg) throw new Error('usage: dragonfly grant-admin <username>');
      return print(svc.grantAdmin(arg));
    }
    case 'set-role': {
      if (!arg || !arg2 || !arg3) throw new Error('usage: dragonfly set-role <username> <PROJECT> <role>');
      return print(svc.setRole(arg, arg2, arg3 as any));
    }
    case 'backup': {
      if (!arg) throw new Error('usage: dragonfly backup <file>');
      db.prepare('VACUUM INTO ?').run(arg);
      return print({ backup: arg });
    }
    case 'block-ip': {
      if (!arg) throw new Error('usage: dragonfly block-ip <ip|cidr> [--days N] [--reason TEXT]');
      return print(svc.blockIp(arg, values.days ? Number(values.days) : undefined, values.reason ?? ''));
    }
    case 'unblock-ip': {
      if (!arg) throw new Error('usage: dragonfly unblock-ip <ip|cidr>');
      return print(svc.unblockIp(arg));
    }
    case 'blocks':
      return print({ blocks: svc.listIpBlocks() });
    default:
      console.error(USAGE);
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
