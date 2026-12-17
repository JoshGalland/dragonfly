// Per-IP protection for the public endpoint: a blocklist kept in the database (managed with `dragonfly block-ip`),
// a request rate limit and a lockout after repeated failed sign-ins. Counters live in memory: Dragonfly is one process.
import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { DB } from './db.js';

export interface LimitConfig {
  /** API and MCP requests per IP per minute; 0 turns the limit off. */
  perMinute: number;
  /** Failed sign-ins per IP, within lockoutMinutes, that start a lockout; 0 turns it off. */
  authFailures: number;
  /** The window failures are counted in, and how long the lockout (backoff) then lasts. */
  lockoutMinutes: number;
}

export function limitConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LimitConfig {
  const num = (v: string | undefined, d: number) => (v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : d);
  return {
    perMinute: num(env.DRAGONFLY_RATE_LIMIT, 600),
    authFailures: num(env.DRAGONFLY_AUTH_FAIL_LIMIT, 15),
    lockoutMinutes: num(env.DRAGONFLY_LOCKOUT_MINUTES, 5),
  };
}

/**
 * Where the caller's IP comes from (DRAGONFLY_CLIENT_IP), which depends on what sits in front of Dragonfly:
 * - `direct` (default): the TCP peer. Use when clients connect straight to Dragonfly; headers are ignored, so a client
 *   can't pick its own IP.
 * - `x-forwarded-for`: the last X-Forwarded-For entry, the one your reverse proxy (Caddy, nginx, Traefik) appended.
 *   Only when every request comes through that proxy.
 * - `cf-connecting-ip`: Cloudflare's CF-Connecting-IP, which Cloudflare overwrites on every request it forwards; for a
 *   request without it (reaching the proxy directly, e.g. on a LAN), the last X-Forwarded-For entry. Only when
 *   Dragonfly is reachable solely through Cloudflare (for example a Cloudflare Tunnel) and that proxy.
 */
export const CLIENT_IP_MODES = ['direct', 'x-forwarded-for', 'cf-connecting-ip'] as const;
export type ClientIpMode = (typeof CLIENT_IP_MODES)[number];

export function clientIpModeFromEnv(env: NodeJS.ProcessEnv = process.env): ClientIpMode {
  const v = (env.DRAGONFLY_CLIENT_IP ?? 'direct').trim().toLowerCase();
  if (!(CLIENT_IP_MODES as readonly string[]).includes(v))
    throw new Error(`DRAGONFLY_CLIENT_IP must be one of ${CLIENT_IP_MODES.join(', ')} (got "${v}")`);
  return v as ClientIpMode;
}

/** The last X-Forwarded-For entry, the one the nearest proxy added; '' when absent or not an IP. */
function lastForwardedFor(req: FastifyRequest): string {
  const h = req.headers['x-forwarded-for'];
  const all = (Array.isArray(h) ? h.join(',') : (h ?? '')).split(',').map((s) => s.trim()).filter(Boolean);
  const last = all[all.length - 1] ?? '';
  return isIP(last) ? last : '';
}

/** The caller's IP under the given mode (see CLIENT_IP_MODES). */
export function clientIp(req: FastifyRequest, mode: ClientIpMode = 'direct'): string {
  const peer = req.raw.socket?.remoteAddress ?? req.ip;
  if (mode === 'direct') return peer;
  if (mode === 'cf-connecting-ip') {
    const cf = req.headers['cf-connecting-ip'];
    const v = typeof cf === 'string' ? cf.trim() : '';
    if (isIP(v)) return v;
  }
  return lastForwardedFor(req) || peer;
}

/** Expand an IPv6 address to its eight groups. */
function ipv6Groups(ip: string): string[] {
  const [head, tail] = ip.toLowerCase().split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...fill, ...t].map((g) => g.replace(/^0+(?=.)/, ''));
}

/** Counting key for an IP: IPv4 as is; IPv6 by its /64, since one host usually holds the whole /64. */
export function ipKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (isIP(ip) !== 6) return ip;
  return ipv6Groups(ip).slice(0, 4).join(':') + '::/64';
}

/** Parse "1.2.3.4", "1.2.3.0/24", "2001:db8::1" or "2001:db8::/48"; null when invalid. */
export function parseCidr(input: string): { address: string; prefix: number; type: 'ipv4' | 'ipv6' } | null {
  const [address, bits, extra] = input.trim().split('/');
  if (!address || extra !== undefined) return null;
  const v = isIP(address);
  if (!v) return null;
  const max = v === 4 ? 32 : 128;
  if (bits !== undefined && !/^\d{1,3}$/.test(bits)) return null;
  const prefix = bits === undefined ? max : Number(bits);
  if (prefix < 1 || prefix > max) return null;
  return { address, prefix, type: v === 4 ? 'ipv4' : 'ipv6' };
}

/** Fixed one-minute windows per key. */
export class WindowCounter {
  private hits = new Map<string, { start: number; n: number }>();
  constructor(
    private limit: number,
    private now: () => number,
    private windowMs = 60_000,
  ) {}

  /** Count `n` hits (default 1); returns the seconds to wait when the key is over the limit, else 0. */
  hit(key: string, n = 1): number {
    const t = this.now();
    let w = this.hits.get(key);
    if (!w || t - w.start >= this.windowMs) {
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (t - v.start >= this.windowMs) this.hits.delete(k);
      w = { start: t, n: 0 };
      this.hits.set(key, w);
    }
    w.n += n;
    return w.n > this.limit ? Math.max(1, Math.ceil((w.start + this.windowMs - t) / 1000)) : 0;
  }
}

/** Backoff after too many failed sign-ins from one IP: `limit` failures within `lockoutMs` lock it for `lockoutMs`. */
export class FailureLock {
  private fails: WindowCounter;
  private until = new Map<string, number>();
  constructor(
    limit: number,
    private lockoutMs: number,
    private now: () => number,
  ) {
    this.fails = new WindowCounter(limit - 1, now, lockoutMs); // the limit-th failure starts the backoff
  }

  /** Seconds left on this key's lockout, or 0. */
  locked(key: string): number {
    const u = this.until.get(key);
    if (!u) return 0;
    const left = u - this.now();
    if (left <= 0) {
      this.until.delete(key);
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  fail(key: string) {
    if (this.fails.hit(key)) this.until.set(key, this.now() + this.lockoutMs);
  }
}

/** The active blocks from the ip_blocks table, reloaded every few seconds so `dragonfly block-ip` takes effect quickly. */
export class IpBlocks {
  private list = new BlockList();
  private loadedAt = -Infinity;
  constructor(
    private db: DB,
    private now: () => Date,
    private refreshMs = 10_000,
  ) {}

  reload() {
    const at = this.now().toISOString();
    const rows = this.db.prepare('SELECT cidr FROM ip_blocks WHERE lifted_at IS NULL AND (until IS NULL OR until > ?)').all(at) as { cidr: string }[];
    const list = new BlockList();
    for (const r of rows) {
      const c = parseCidr(r.cidr);
      if (c) list.addSubnet(c.address, c.prefix, c.type);
    }
    this.list = list;
    this.loadedAt = this.now().getTime();
  }

  blocked(ip: string): boolean {
    if (this.now().getTime() - this.loadedAt >= this.refreshMs) this.reload();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    const addr = mapped ? mapped[1]! : ip;
    const v = isIP(addr);
    return v ? this.list.check(addr, v === 4 ? 'ipv4' : 'ipv6') : false;
  }
}
