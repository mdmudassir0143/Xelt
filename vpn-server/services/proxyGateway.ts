/**
 * Xelt proxy gateway — authenticated HTTP forward proxy for the Chrome extension.
 *
 * - Plain HTTP: absolute-URI requests (`GET http://host/path`) forwarded with http.request.
 * - HTTPS: `CONNECT host:port` tunnels (raw TCP pipe).
 * - Auth: `Proxy-Authorization: Basic base64(sessionId:password)`; anything else → 407
 *   with `Proxy-Authenticate: Basic realm="Xelt"` (Chrome then asks the extension's
 *   webRequest.onAuthRequired handler for credentials).
 * - Bytes counted per session; when a session expires / is disconnected all of its
 *   sockets are destroyed.
 */
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import type { AddressInfo, LookupFunction } from 'node:net';

import type { ProxySessionStore } from './proxySessionStore.js';

export interface ProxyGatewayOptions {
  store: ProxySessionStore;
  /** Destination ports refused (default [25] — no SMTP spam). */
  blockedPorts?: number[];
  /**
   * Allow destinations on loopback / private / link-local networks. Default false:
   * a paying user must not reach the server's own admin ports or the LAN.
   */
  allowPrivateDestinations?: boolean;
  /** Upstream connect timeout (ms). */
  connectTimeoutMs?: number;
  log?: (msg: string) => void;
}

const HOP_BY_HOP = new Set([
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const REALM = 'Basic realm="Xelt"';

/** True for loopback, private, link-local, CGNAT, unspecified, multicast and ULA addresses. */
export function isPrivateAddress(ip: string): boolean {
  let addr = ip.toLowerCase();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7); // IPv4-mapped IPv6
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(addr)) {
    return (
      addr === '::' || addr === '::1' ||
      addr.startsWith('fc') || addr.startsWith('fd') || // unique local
      addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb') || // link-local
      addr.startsWith('ff') // multicast
    );
  }
  return true; // not an IP — refuse
}

/**
 * DNS lookup that refuses private destinations. It checks the *resolved* IPs, so a
 * public hostname pointed at 127.0.0.1 (DNS rebinding) is still refused. Honors
 * `options.all` — Node's happy-eyeballs (autoSelectFamily) asks for every address.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  const wantAll = Boolean((options as dns.LookupAllOptions).all);
  dns.lookup(hostname, { ...options, all: true } as dns.LookupAllOptions, (err, addresses) => {
    if (err) return (callback as any)(err);
    const blocked = addresses.find((a) => isPrivateAddress(a.address));
    if (blocked || addresses.length === 0) {
      const e = Object.assign(new Error(`Destination ${hostname} (${blocked?.address ?? 'no address'}) is not allowed`), {
        code: 'EXELT_PRIVATE_DEST',
      });
      return (callback as any)(e);
    }
    if (wantAll) return (callback as any)(null, addresses);
    (callback as any)(null, addresses[0].address, addresses[0].family);
  });
};

export function parseProxyAuthorization(header: string | undefined): { username: string; password: string } | null {
  if (!header) return null;
  const m = /^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!m) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const idx = decoded.indexOf(':');
  if (idx <= 0) return null;
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

function stripHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  // Also drop any header named in `Connection: a, b`.
  const extra = new Set(
    String(headers['connection'] ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || extra.has(key) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

export class ProxyGateway {
  readonly server: http.Server;
  private store: ProxySessionStore;
  private blockedPorts: Set<number>;
  private connectTimeoutMs: number;
  private lookup: LookupFunction | undefined;
  private log: (msg: string) => void;
  private socketsBySession = new Map<string, Set<net.Socket>>();

  constructor(opts: ProxyGatewayOptions) {
    this.store = opts.store;
    this.blockedPorts = new Set(opts.blockedPorts ?? [25]);
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
    this.lookup = opts.allowPrivateDestinations ? undefined : publicOnlyLookup;
    this.log = opts.log ?? (() => {});

    this.server = http.createServer();
    // Tunnels can live for the whole paid session — don't time them out.
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
    this.server.on('request', (req, res) => this.handleRequest(req, res));
    this.server.on('connect', (req, socket, head) => this.handleConnect(req, socket as net.Socket, head));
    this.server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    });

    this.store.onRemove((sessionId, reason) => {
      const n = this.closeSession(sessionId);
      if (n) this.log(`[proxy] ${reason}: closed ${n} socket(s) for ${sessionId.slice(0, 8)}…`);
    });
  }

  listen(port: number, host = '0.0.0.0'): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        resolve(this.server.address() as AddressInfo);
      });
    });
  }

  close(): Promise<void> {
    for (const id of [...this.socketsBySession.keys()]) this.closeSession(id);
    this.server.closeAllConnections?.();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Destroy every socket belonging to a session. Returns how many were open. */
  closeSession(sessionId: string): number {
    const set = this.socketsBySession.get(sessionId);
    if (!set) return 0;
    this.socketsBySession.delete(sessionId);
    const n = set.size;
    for (const s of set) s.destroy();
    return n;
  }

  openSocketCount(sessionId: string): number {
    return this.socketsBySession.get(sessionId)?.size ?? 0;
  }

  private track(sessionId: string, socket: net.Socket) {
    let set = this.socketsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.socketsBySession.set(sessionId, set);
    }
    if (set.has(socket)) return;
    set.add(socket);
    socket.once('close', () => {
      const cur = this.socketsBySession.get(sessionId);
      if (!cur) return;
      cur.delete(socket);
      if (cur.size === 0) this.socketsBySession.delete(sessionId);
    });
  }

  private authenticate(req: http.IncomingMessage): string | null {
    const creds = parseProxyAuthorization(req.headers['proxy-authorization']);
    if (!creds) return null;
    const session = this.store.validateCredentials(creds.username, creds.password);
    return session ? session.sessionId : null;
  }

  // ── plain HTTP (absolute-URI) ────────────────────────────────────────────
  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const sessionId = this.authenticate(req);
    if (!sessionId) {
      res.writeHead(407, { 'Proxy-Authenticate': REALM, 'Content-Type': 'text/plain' });
      res.end('Proxy authentication required');
      return;
    }

    let target: URL;
    try {
      target = new URL(req.url ?? '');
      if (target.protocol !== 'http:') throw new Error('unsupported');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad request: expected absolute http:// URI (use CONNECT for https)');
      return;
    }

    const port = target.port ? Number(target.port) : 80;
    if (this.isBlockedLiteral(target.hostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Destination not allowed');
      return;
    }
    if (this.blockedPorts.has(port)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Port ${port} is blocked`);
      return;
    }

    this.track(sessionId, req.socket);

    req.on('data', (chunk: Buffer) => this.store.addBytes(sessionId, chunk.length, 0));

    const upstream = http.request({
      host: target.hostname,
      port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: stripHopByHop(req.headers),
      timeout: this.connectTimeoutMs,
      ...(this.lookup ? { lookup: this.lookup } : {}),
    });

    upstream.on('socket', (s) => this.track(sessionId, s));
    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));

    upstream.on('response', (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, stripHopByHop(upRes.headers));
      upRes.on('data', (chunk: Buffer) => this.store.addBytes(sessionId, 0, chunk.length));
      upRes.pipe(res);
      upRes.on('error', () => res.destroy());
    });

    upstream.on('error', (err) => {
      this.log(`[proxy] upstream ${target.host} error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad gateway');
      } else {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    req.pipe(upstream);
  }

  /** IP literals and 'localhost' skip DNS lookup, so check them directly. */
  private isBlockedLiteral(host: string): boolean {
    if (!this.lookup) return false;
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    return net.isIP(h) !== 0 && isPrivateAddress(h);
  }

  // ── CONNECT tunnels (HTTPS) ──────────────────────────────────────────────
  private handleConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer) {
    client.on('error', () => client.destroy());

    const sessionId = this.authenticate(req);
    if (!sessionId) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
          `Proxy-Authenticate: ${REALM}\r\n` +
          'Content-Length: 0\r\n' +
          'Connection: close\r\n\r\n'
      );
      return;
    }

    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(req.url ?? '');
    const host = m?.[1];
    const port = m ? Number(m[2]) : NaN;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (this.blockedPorts.has(port) || this.isBlockedLiteral(host)) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    this.track(sessionId, client);

    const upstream = net.connect({ host, port, ...(this.lookup ? { lookup: this.lookup } : {}) });
    this.track(sessionId, upstream);
    upstream.setTimeout(this.connectTimeoutMs, () => upstream.destroy(new Error('connect timeout')));

    let established = false;
    upstream.once('connect', () => {
      established = true;
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) {
        this.store.addBytes(sessionId, head.length, 0);
        upstream.write(head);
      }
      client.on('data', (chunk: Buffer) => this.store.addBytes(sessionId, chunk.length, 0));
      upstream.on('data', (chunk: Buffer) => this.store.addBytes(sessionId, 0, chunk.length));
      client.pipe(upstream);
      upstream.pipe(client);
    });

    upstream.on('error', (err) => {
      this.log(`[proxy] CONNECT ${host}:${port} error: ${err.message}`);
      if (!established && client.writable) {
        client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      } else {
        client.destroy();
      }
    });
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  }
}
