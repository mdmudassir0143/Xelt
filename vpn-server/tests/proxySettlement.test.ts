import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono, type MiddlewareHandler } from 'hono';
import { encodePaymentResponseHeader } from '@x402/core/http';

import { ProxySessionStore } from '../services/proxySessionStore.ts';
import {
  createProxySettlementMiddleware,
  createProxyConnectHandler,
  createProxyRenewHandler,
  createProxySessionStatusHandler,
  createProxyDisconnectHandler,
  type ProxyEnv,
} from '../handlers/proxy.ts';

type Outcome = 'success' | 'settle-fail-402' | 'header-success-false' | 'no-header';

/** Mimics @x402/hono: run handler first, then "settle". */
function fakePayment(outcome: () => Outcome): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (res.status >= 400) return; // handler failed → payment cancelled
    c.res = undefined;
    const o = outcome();
    if (o === 'settle-fail-402') {
      c.res = new Response(JSON.stringify({ error: 'settlement failed' }), { status: 402 });
      return;
    }
    if (o !== 'no-header') {
      res.headers.set(
        'PAYMENT-RESPONSE',
        encodePaymentResponseHeader({
          success: o === 'success',
          transaction: 'deadbeef',
          network: 'casper:casper-test',
          payer: 'payer',
        })
      );
    }
    c.res = res;
  };
}

function makeApp(outcome: () => Outcome) {
  const proxyStore = new ProxySessionStore();
  const env: ProxyEnv = { proxyStore, proxyPublicHost: 'proxy.test', proxyPort: 8899 };
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST') {
      try {
        c.set('parsedBody', await c.req.raw.clone().json());
      } catch {
        c.set('parsedBody', undefined);
      }
    }
    await next();
  });
  app.use(createProxySettlementMiddleware(env));
  app.use('/proxy/connect', fakePayment(outcome));
  app.use('/proxy/renew', fakePayment(outcome));
  app.post('/proxy/connect', createProxyConnectHandler(env));
  app.post('/proxy/renew', createProxyRenewHandler(env));
  app.get('/proxy/session/:sessionId', createProxySessionStatusHandler(env));
  app.post('/proxy/disconnect', createProxyDisconnectHandler(env));
  return { app, proxyStore };
}

const post = (app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const SID = 'ext_session_000001';

test('connect: settlement success → session committed, response has creds + PAYMENT-RESPONSE', async () => {
  const { app, proxyStore } = makeApp(() => 'success');
  const res = await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 3, payerPublicKey: '01ab' });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('payment-response'));
  const j = await res.json();
  assert.equal(j.status, 'ok');
  assert.equal(j.sessionId, SID);
  assert.deepEqual(Object.keys(j.proxy).sort(), ['host', 'password', 'port', 'scheme', 'username']);
  assert.equal(j.proxy.username, SID);
  assert.equal(j.proxy.host, 'proxy.test');
  assert.equal(j.proxy.port, 8899);
  assert.match(j.proxy.password, /^[0-9a-f]{64}$/);
  const s = proxyStore.getSession(SID)!;
  assert.ok(s);
  assert.equal(s.password, j.proxy.password);
  assert.equal(s.payerPublicKey, '01ab');
  assert.equal(new Date(j.expiresAt).getTime(), s.expiresAt);
  assert.ok(!proxyStore.isReserved(SID));
});

for (const outcome of ['settle-fail-402', 'header-success-false', 'no-header'] as const) {
  test(`connect: ${outcome} → no session, reservation released`, async () => {
    const { app, proxyStore } = makeApp(() => outcome);
    const res = await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 3 });
    assert.equal(proxyStore.getSession(SID), undefined);
    assert.equal(proxyStore.size, 0);
    assert.ok(!proxyStore.isReserved(SID));
    if (outcome === 'settle-fail-402') assert.equal(res.status, 402);
  });
}

test('connect: invalid input → 4xx before settlement, no session', async () => {
  const { app, proxyStore } = makeApp(() => 'success');
  assert.equal((await post(app, '/proxy/connect', { sessionId: 'short', durationMinutes: 3 })).status, 400);
  assert.equal((await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 9999 })).status, 400);
  assert.equal(proxyStore.size, 0);
  assert.ok(!proxyStore.isReserved(SID));
});

test('connect twice → 409 (second payment cancelled)', async () => {
  const { app } = makeApp(() => 'success');
  assert.equal((await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 1 })).status, 200);
  assert.equal((await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 1 })).status, 409);
});

test('renew: only extends on settlement success', async () => {
  let outcome: Outcome = 'success';
  const { app, proxyStore } = makeApp(() => outcome);
  await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 2 });
  const before = proxyStore.getSession(SID)!.expiresAt;

  outcome = 'settle-fail-402';
  const failed = await post(app, '/proxy/renew', { sessionId: SID, durationMinutes: 5 });
  assert.equal(failed.status, 402);
  assert.equal(proxyStore.getSession(SID)!.expiresAt, before);
  assert.equal(proxyStore.getSession(SID)!.renewedCount, 0);

  outcome = 'success';
  const ok = await post(app, '/proxy/renew', { sessionId: SID, durationMinutes: 5 });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.deepEqual(
    Object.keys(j).sort(),
    ['durationMinutes', 'expiresAt', 'pricePaidDescription', 'renewedCount', 'sessionId', 'status']
  );
  assert.equal(j.renewedCount, 1);
  assert.equal(j.durationMinutes, 5);
  const s = proxyStore.getSession(SID)!;
  assert.equal(s.expiresAt, before + 5 * 60_000);
  assert.equal(new Date(j.expiresAt).getTime(), s.expiresAt);
});

test('renew without active session → 404, nothing created', async () => {
  const { app, proxyStore } = makeApp(() => 'success');
  assert.equal((await post(app, '/proxy/renew', { sessionId: SID, durationMinutes: 1 })).status, 404);
  assert.equal(proxyStore.size, 0);
});

test('session status + disconnect require Bearer password', async () => {
  const { app, proxyStore } = makeApp(() => 'success');
  const j = await (await post(app, '/proxy/connect', { sessionId: SID, durationMinutes: 2 })).json();
  const pw = j.proxy.password;

  assert.equal((await app.request(`/proxy/session/${SID}`)).status, 401);
  assert.equal(
    (await app.request(`/proxy/session/${SID}`, { headers: { authorization: 'Bearer nope' } })).status,
    401
  );
  const st = await (await app.request(`/proxy/session/${SID}`, { headers: { authorization: `Bearer ${pw}` } })).json();
  assert.equal(st.active, true);
  assert.equal(st.sessionId, SID);
  assert.ok(st.secondsRemaining > 100);
  for (const k of ['expiresAt', 'durationMinutes', 'renewedCount', 'bytesUp', 'bytesDown']) assert.ok(k in st, k);

  assert.equal((await post(app, '/proxy/disconnect', { sessionId: SID }, { authorization: 'Bearer bad' })).status, 401);
  assert.ok(proxyStore.getSession(SID));
  const d = await post(app, '/proxy/disconnect', { sessionId: SID }, { authorization: `Bearer ${pw}` });
  assert.deepEqual(await d.json(), { status: 'ok' });
  assert.equal(proxyStore.getSession(SID), undefined);

  const gone = await (await app.request(`/proxy/session/${SID}`, { headers: { authorization: `Bearer ${pw}` } })).json();
  assert.deepEqual(gone, { active: false, sessionId: SID });
});
