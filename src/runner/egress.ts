// The egress proxy: the only way out of a run's sandbox. The sandbox sits on an internal Docker network with no
// route out; this proxy sits on that network and on an ordinary one, and forwards only to allowlisted hosts.
//
//   - HTTPS (CONNECT host:port) and plain HTTP (absolute-URI requests), nothing else.
//   - A host is allowed when it equals an allowlist entry, or ends with ".x" for an entry "*.x".
//   - Ports: 443 for every allowed host; 80 too for plain-HTTP entries written as "http://host"; the Dragonfly
//     server's own port when it is given as host:port.
//   - After DNS, private, loopback, link-local and metadata addresses are refused (so an allowed name can't be
//     pointed at the host's network), except for hosts listed as private-ok (the Dragonfly server, when it is local).
//   - Every decision that refuses is printed as one JSON line ({"egress":"refused",...}); the runner copies these into
//     the run's log. Allowed connections are printed too, without paths or bodies.
import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP, connect, type Socket } from 'node:net';

export interface EgressOptions {
  port: number;
  host?: string;
  /** Hosts (or *.suffix) allowed on 443; "host:port" entries allow that port too. */
  allow: string[];
  /** Hosts that may resolve to private addresses (the Dragonfly server when it runs on the same machine). */
  privateOk?: string[];
  log?: (line: Record<string, unknown>) => void;
}

interface Rule {
  host: string;
  wildcard: boolean;
  ports: Set<number>;
}

export function parseAllow(entries: string[]): Rule[] {
  const rules: Rule[] = [];
  for (const raw of entries) {
    let e = raw.trim().toLowerCase();
    if (!e) continue;
    const ports = new Set<number>([443]);
    if (e.startsWith('http://')) ports.add(80);
    e = e.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
    const m = /^(.*?)(?::(\d+))?$/.exec(e)!;
    const host = m[1]!;
    if (m[2]) ports.add(Number(m[2]));
    const wildcard = host.startsWith('*.');
    rules.push({ host: wildcard ? host.slice(2) : host, wildcard, ports });
  }
  return rules;
}

export function allowed(rules: Rule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return rules.some((r) => (r.wildcard ? h === r.host || h.endsWith(`.${r.host}`) : h === r.host) && r.ports.has(port));
}

/** Private, loopback, link-local, CGNAT, multicast and cloud metadata addresses. */
export function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

export function startEgressProxy(o: EgressOptions) {
  const rules = parseAllow(o.allow);
  const privateOk = new Set((o.privateOk ?? []).map((h) => h.toLowerCase().replace(/:\d+$/, '')));
  const log = o.log ?? ((l) => process.stdout.write(JSON.stringify(l) + '\n'));

  /** The address to connect to, or why not. */
  async function decide(host: string, port: number): Promise<{ ip: string } | { refused: string }> {
    if (!allowed(rules, host, port)) return { refused: 'not on the allowlist' };
    let ip = host;
    if (!isIP(host)) {
      try {
        ip = (await lookup(host, { order: 'ipv4first' })).address;
      } catch {
        return { refused: 'DNS lookup failed' };
      }
    }
    if (privateAddress(ip) && !privateOk.has(host.toLowerCase())) return { refused: `resolves to a private address (${ip})` };
    return { ip };
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Plain HTTP through the proxy: the request line carries an absolute URL.
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('egress proxy: absolute URL required\n');
      return;
    }
    const port = Number(url.port || 80);
    const d = await decide(url.hostname, port);
    if ('refused' in d) {
      log({ egress: 'refused', host: url.hostname, port, method: req.method, reason: d.refused });
      res.writeHead(403, { 'content-type': 'text/plain' }).end(`egress proxy: ${url.hostname} refused (${d.refused})\n`);
      return;
    }
    log({ egress: 'allowed', host: url.hostname, port, method: req.method });
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const up = httpRequest({ host: d.ip, port, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502).end(`egress proxy: ${e.message}\n`);
      else res.destroy();
    });
    req.pipe(up);
  });

  server.on('connect', async (req: IncomingMessage, client: Socket, head: Buffer) => {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '');
    if (!m) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = m[1]!;
    const port = Number(m[2]);
    const d = await decide(host, port);
    if ('refused' in d) {
      log({ egress: 'refused', host, port, method: 'CONNECT', reason: d.refused });
      client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\negress proxy: ${host} refused (${d.refused})\n`);
      return;
    }
    log({ egress: 'allowed', host, port, method: 'CONNECT' });
    const up = connect(port, d.ip, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    const close = () => {
      up.destroy();
      client.destroy();
    };
    up.on('error', () => {
      if (client.writable) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      close();
    });
    client.on('error', close);
  });

  server.listen(o.port, o.host ?? '0.0.0.0', () => log({ egress: 'listening', port: o.port, allow: o.allow }));
  return server;
}
