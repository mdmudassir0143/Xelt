import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

import { ProxySessionStore } from '../services/proxySessionStore.ts';
import { ProxyGateway } from '../services/proxyGateway.ts';

let echo: net.Server;
let echoPort: number;
let web: http.Server;
let webPort: number;
let store: ProxySessionStore;
let gw: ProxyGateway;
let proxyPort: number;

const auth = (u: string, p: string) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

before(async () => {
  echo = net.createServer((s) => s.pipe(s));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  echoPort = (echo.address() as net.AddressInfo).port;

  web = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          body,
          sawProxyAuth: 'proxy-authorization' in req.headers,
          sawProxyConn: 'proxy-connection' in req.headers,
        })
      );
    });
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  webPort = (web.address() as net.AddressInfo).port;

  store = new ProxySessionStore();
  gw = new ProxyGateway({ store, allowPrivateDestinations: true });
  proxyPort = (await gw.listen(0, '127.0.0.1')).port;
});

after(async () => {
  await gw.close();
  echo.close();
  web.closeAllConnections();
  web.close();
});

/** Send a raw CONNECT; resolve with the socket and the response head. */
function rawConnect(target: string, authHeader?: string): Promise<{ sock: net.Socket; head: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
          (authHeader ? `Proxy-Authorization: ${authHeader}\r\n` : '') +
          '\r\n'
      );
    });
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString('latin1');
      const i = buf.indexOf('\r\n\r\n');
      if (i >= 0) {
        sock.off('data', onData);
        resolve({ sock, head: buf.slice(0, i) });
      }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

function proxiedGet(path: string, authHeader?: string, method = 'GET', body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        path: `http://127.0.0.1:${webPort}${path}`,
        headers: {
          ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
          'Proxy-Connection': 'keep-alive',
        },
        agent: false,
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: b }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('CONNECT without auth → 407 with Proxy-Authenticate', async () => {
  const { sock, head } = await rawConnect(`127.0.0.1:${echoPort}`);
  assert.match(head, /^HTTP\/1\.1 407/);
  assert.match(head, /Proxy-Authenticate: Basic realm="Xelt"/);
  sock.destroy();
});

test('HTTP request without auth / bad password → 407', async () => {
  const r1 = await proxiedGet('/x');
  assert.equal(r1.status, 407);
  assert.equal(r1.headers['proxy-authenticate'], 'Basic realm="Xelt"');
  store.createSession({ sessionId: 'badpass_session_1', password: 'right', durationMinutes: 5 });
  const r2 = await proxiedGet('/x', auth('badpass_session_1', 'wrong'));
  assert.equal(r2.status, 407);
});

test('CONNECT with auth → 200 tunnel to echo server, bytes counted', async () => {
  const id = 'connect_session_01';
  store.createSession({ sessionId: id, password: 'pw1', durationMinutes: 5 });
  const { sock, head } = await rawConnect(`127.0.0.1:${echoPort}`, auth(id, 'pw1'));
  assert.match(head, /^HTTP\/1\.1 200 Connection Established/);
  sock.write('hello xelt');
  const [data] = await once(sock, 'data');
  assert.equal(data.toString(), 'hello xelt');
  const s = store.getSession(id)!;
  assert.equal(s.bytesUp, 10);
  assert.equal(s.bytesDown, 10);
  assert.ok(gw.openSocketCount(id) >= 2);

  // disconnect → sockets destroyed
  const closed = once(sock, 'close');
  store.deleteSession(id, 'disconnected');
  await closed;
  assert.equal(gw.openSocketCount(id), 0);
});

test('CONNECT tunnel killed when session expires (purge)', async () => {
  const id = 'expiring_session_1';
  const s = store.createSession({ sessionId: id, password: 'pw', durationMinutes: 1 });
  const { sock, head } = await rawConnect(`127.0.0.1:${echoPort}`, auth(id, 'pw'));
  assert.match(head, /200/);
  const closed = once(sock, 'close');
  s.expiresAt = Date.now() - 1; // simulate time passing
  assert.deepEqual(store.purgeExpired(), [id]);
  await closed;
  // expired creds now rejected
  const again = await rawConnect(`127.0.0.1:${echoPort}`, auth(id, 'pw'));
  assert.match(again.head, /407/);
  again.sock.destroy();
});

test('CONNECT to port 25 blocked; to closed port → 502', async () => {
  const id = 'blocked_session_01';
  store.createSession({ sessionId: id, password: 'pw', durationMinutes: 5 });
  const r = await rawConnect('127.0.0.1:25', auth(id, 'pw'));
  assert.match(r.head, /403/);
  r.sock.destroy();

  const tmp = net.createServer();
  tmp.listen(0, '127.0.0.1');
  await once(tmp, 'listening');
  const deadPort = (tmp.address() as net.AddressInfo).port;
  tmp.close();
  await once(tmp, 'close');
  const r2 = await rawConnect(`127.0.0.1:${deadPort}`, auth(id, 'pw'));
  assert.match(r2.head, /502/);
  r2.sock.destroy();
});

test('plain HTTP forwarding with auth; Proxy-* headers stripped; bytes counted', async () => {
  const id = 'http_fwd_session_1';
  store.createSession({ sessionId: id, password: 'pw', durationMinutes: 5 });
  const r = await proxiedGet('/hello?q=1', auth(id, 'pw'), 'POST', 'payload');
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body);
  assert.equal(j.url, '/hello?q=1');
  assert.equal(j.method, 'POST');
  assert.equal(j.body, 'payload');
  assert.equal(j.sawProxyAuth, false);
  assert.equal(j.sawProxyConn, false);
  const s = store.getSession(id)!;
  assert.equal(s.bytesUp, 'payload'.length);
  assert.equal(s.bytesDown, Buffer.byteLength(r.body));
});

test('plain HTTP to unreachable upstream → 502 (no crash)', async () => {
  const id = 'http_502_session_1';
  store.createSession({ sessionId: id, password: 'pw', durationMinutes: 5 });
  const r = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: 'http://127.0.0.1:1/',
        headers: { 'Proxy-Authorization': auth(id, 'pw') },
        agent: false,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(r, 502);
});

test('isPrivateAddress classifies loopback/private/public', async () => {
  const { isPrivateAddress } = await import('../services/proxyGateway.ts');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1'])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'])
    assert.equal(isPrivateAddress(ip), false, ip);
});

test('default gateway refuses loopback destinations (CONNECT + HTTP + localhost name)', async () => {
  const strictStore = new ProxySessionStore();
  const strict = new ProxyGateway({ store: strictStore });
  const strictPort = (await strict.listen(0, '127.0.0.1')).port;
  strictStore.createSession({ sessionId: 'strict_session_01', password: 'pw', durationMinutes: 5 });
  const a = auth('strict_session_01', 'pw');
  try {
    for (const target of [`127.0.0.1:${echoPort}`, `localhost:${echoPort}`, `[::1]:${echoPort}`]) {
      const head = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(strictPort, '127.0.0.1', () =>
          sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${a}\r\n\r\n`)
        );
        let buf = '';
        sock.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n')) { sock.destroy(); resolve(buf); } });
        sock.on('error', reject);
      });
      assert.match(head, /^HTTP\/1\.1 403/, target);
    }
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: strictPort, path: `http://127.0.0.1:${webPort}/x`, headers: { 'Proxy-Authorization': a }, agent: false },
        (res) => { res.resume(); resolve(res.statusCode!); }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await strict.close();
  }
});

test('publicOnlyLookup: honors all:true and refuses hostnames resolving to loopback', async () => {
  const { publicOnlyLookup } = await import('../services/proxyGateway.ts');
  const run = (opts: object) =>
    new Promise<{ err: any; a: any; f: any }>((r) => (publicOnlyLookup as any)('localhost', opts, (err: any, a: any, f: any) => r({ err, a, f })));
  for (const opts of [{}, { all: true }, { all: false, family: 4 }]) {
    const { err } = await run(opts);
    assert.equal(err?.code, 'EXELT_PRIVATE_DEST', JSON.stringify(opts));
  }
});

test('strict gateway: CONNECT via hostname uses lookup with happy-eyeballs (no "Invalid IP" crash)', async () => {
  // Real Node net.connect calls lookup with {all:true}; a private-resolving name must be refused cleanly.
  const strictStore = new ProxySessionStore();
  const strict = new ProxyGateway({ store: strictStore });
  const port = (await strict.listen(0, '127.0.0.1')).port;
  strictStore.createSession({ sessionId: 'strict_session_02', password: 'pw', durationMinutes: 5 });
  try {
    // 'localhost.' (trailing dot) is not caught by the literal check, so it exercises the lookup path.
    const head = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () =>
        sock.write(`CONNECT localhost.:${echoPort} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth('strict_session_02', 'pw')}\r\n\r\n`)
      );
      let buf = '';
      sock.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n')) { sock.destroy(); resolve(buf); } });
      sock.on('error', reject);
    });
    assert.match(head, /^HTTP\/1\.1 502/);
  } finally {
    await strict.close();
  }
});
