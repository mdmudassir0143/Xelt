/**
 * Integration: real @x402/hono payment middleware + real Casper exact scheme,
 * with a fake facilitator. Proves settle-before-activate works end-to-end with
 * the actual middleware (not a stub): session exists only after a successful settle.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { paymentMiddlewareFromHTTPServer } from '@x402/hono';
import { x402ResourceServer, x402HTTPResourceServer, type FacilitatorClient } from '@x402/core/server';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/server';
import { ExactCasperScheme as ClientScheme } from '@make-software/casper-x402/exact/client';

import createPaymentConfig from '../endpoints.config.ts';
import { createVpnProtectedRequestHook } from '../hooks/vpnHooks.ts';
import { SessionStore } from '../services/sessionStore.ts';
import { ProxySessionStore } from '../services/proxySessionStore.ts';
import {
  createProxySettlementMiddleware,
  createProxyConnectHandler,
  createProxyRenewHandler,
} from '../handlers/proxy.ts';

const NET = 'casper:casper-test' as const;
const ASSET = '251dd9698092ad08cb01b859beeb8dd0c7cc7a1699316c1e89e7783b605ea98e';
const PAYEE = '00' + '5a'.repeat(32);

function build(settleOk: boolean) {
  const facilitator: FacilitatorClient = {
    verify: async () => ({ isValid: true, payer: '00' + 'ab'.repeat(32) }) as never,
    settle: async (_p, r) =>
      (settleOk
        ? { success: true, transaction: 'f'.repeat(64), network: r.network, payer: '00' + 'ab'.repeat(32) }
        : { success: false, errorReason: 'transaction_failed', errorMessage: 'User error: 60001', transaction: '', network: r.network }) as never,
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NET }], extensions: [], signers: {} }),
  };
  const scheme = new ExactCasperScheme().registerAsset(NET, ASSET, 9).registerMoneyParser(async (amount) => ({
    asset: ASSET,
    amount: BigInt(Math.round(amount * 1e9)).toString(),
    extra: { name: 'Casper X402 Token', symbol: 'X402', version: '1', decimals: '9' },
  }));
  const rs = new x402ResourceServer(facilitator);
  rs.register(NET, scheme);
  const sessions = new SessionStore();
  const proxyStore = new ProxySessionStore();
  const env = { proxyStore, proxyPublicHost: 'localhost', proxyPort: 8899 };
  const http = new x402HTTPResourceServer(rs, createPaymentConfig(PAYEE, sessions, { network: NET, proxyStore })).onProtectedRequest(
    createVpnProtectedRequestHook(sessions, proxyStore)
  );
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST') {
      const b = await c.req.raw.clone().json().catch(() => undefined);
      c.set('parsedBody', b);
      c.req.json = async () => b;
    }
    await next();
  });
  app.use(createProxySettlementMiddleware(env));
  app.use(paymentMiddlewareFromHTTPServer(http));
  app.post('/proxy/connect', createProxyConnectHandler(env));
  app.post('/proxy/renew', createProxyRenewHandler(env));
  return { app, proxyStore };
}

function payingFetch(app: Hono) {
  const signer = {
    accountAddress: () => '00' + 'ab'.repeat(32),
    publicKey: () => '01' + 'cd'.repeat(32),
    signEIP712: async () => new Uint8Array(65).fill(1),
  };
  const client = new x402Client();
  client.register('casper:*', new ClientScheme(signer as never));
  const inner: typeof fetch = async (input, init) => app.request(input as string, init as RequestInit);
  return wrapFetchWithPayment(inner, client);
}

const SID = 'integration_session_0001';

test('real x402 middleware: successful settle → session committed + creds returned', async () => {
  const { app, proxyStore } = build(true);
  const f = payingFetch(app);
  const res = await f('http://x/proxy/connect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SID, durationMinutes: 1 }),
  });
  const body = (await res.json()) as any;
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(res.headers.get('payment-response'), 'payment-response header');
  assert.ok(proxyStore.getSession(SID), 'session must exist after settle');
  assert.equal(body.proxy.username, SID);
  assert.equal(body.proxy.password, proxyStore.getSession(SID)!.password);

  const r2 = await f('http://x/proxy/renew', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SID, durationMinutes: 2 }),
  });
  assert.equal(r2.status, 200);
  assert.equal(proxyStore.getSession(SID)!.renewedCount, 1);
});

test('real x402 middleware: failed settle → no session', async () => {
  const { app, proxyStore } = build(false);
  const f = payingFetch(app);
  const res = await f('http://x/proxy/connect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SID, durationMinutes: 1 }),
  });
  assert.notEqual(res.status, 200);
  assert.equal(proxyStore.getSession(SID), undefined);
});
