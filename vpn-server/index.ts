/**
 * Xelt — x402 Resource Server (Casper)
 *
 * Payment-protected endpoints:
 *   POST /connect       — pay to start a WireGuard VPN session (desktop app)
 *   POST /renew         — pay to extend session (last 30s before expiry)
 *   POST /proxy/connect — pay for minutes on the authenticated HTTP proxy (Chrome extension)
 *   POST /proxy/renew   — pay to extend a proxy session
 *
 * Payments settle via the hosted CSPR.cloud x402 facilitator using the official
 * @make-software/casper-x402 exact scheme (CEP-18 transfer_with_authorization).
 */

import { config } from 'dotenv';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { paymentMiddlewareFromHTTPServer } from '@x402/hono';
import {
  x402ResourceServer,
  x402HTTPResourceServer,
  HTTPFacilitatorClient,
  type FacilitatorConfig,
  type FacilitatorClient,
} from '@x402/core/server';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/server';
// Local mode (original browser Casper Wallet + native CSPR) — kept as an option
// via PAYMENT_MODE=local.
import { ExactCasperScheme as NativeCasperScheme } from 'x402-casper/exact/server';
import { CASPER_TESTNET_CAIP2, CSPR_ASSET, LocalFacilitatorClient } from 'x402-casper';

import createPaymentConfig from './endpoints.config.js';
import { createVpnProtectedRequestHook } from './hooks/vpnHooks.js';
import {
  createConnectHandler,
  createRenewHandler,
  createClearSessionHandler,
  createPricingHandler,
  createSessionStatusHandler,
} from './handlers/vpn.js';
import { SessionStore } from './services/sessionStore.js';
import { loadPricingConfig } from './services/pricing.js';
import { probeBoringtunHealth } from './services/boringtun.js';
import { startSessionExpiryWorker } from './services/sessionExpiry.js';
import { payPageRedirect } from './services/payPage.js';
import { getCep18Balance } from './services/tokenBalance.js';
import { ProxySessionStore, startProxyExpiryWorker } from './services/proxySessionStore.js';
import { ProxyGateway } from './services/proxyGateway.js';
import {
  createProxySettlementMiddleware,
  createProxyConnectHandler,
  createProxyRenewHandler,
  createProxySessionStatusHandler,
  createProxyDisconnectHandler,
  type ProxyEnv,
} from './handlers/proxy.js';

config();

// Payment mode: 'cloud' (default) = CSPR.cloud facilitator + CEP-18 token +
// app-managed-key signing; 'local' = original browser Casper Wallet + native CSPR
// + in-process facilitator.
const paymentMode = (process.env.PAYMENT_MODE || 'cloud').toLowerCase();
const isLocal = paymentMode === 'local';

// cloud-mode config
const caip2 = (process.env.CAIP2_CHAIN_ID || 'casper:casper-test') as `${string}:${string}`;
const payeeAddress = process.env.PAYEE_ADDRESS; // 00 + 64-hex account hash
const facilitatorUrl = process.env.FACILITATOR_URL || 'https://x402-facilitator.cspr.cloud';
const facilitatorApiKey = process.env.FACILITATOR_API_KEY || '';
const assetPackage = (process.env.ASSET_PACKAGE || '').replace(/^hash-/, '');
const assetName = process.env.ASSET_NAME || 'Casper X402 Token';
const assetSymbol = process.env.ASSET_SYMBOL || 'X402';
const assetVersion = process.env.ASSET_VERSION || '1';
const assetDecimals = parseInt(process.env.ASSET_DECIMALS || '9', 10);

// local-mode config
const csprPayTo = process.env.CSPR_PAYTO; // Casper account public key (hex)
const casperNodeUrl = process.env.CASPER_NODE_URL || 'https://node.testnet.casper.network/rpc';
const casperNetworkName = process.env.CASPER_NETWORK_NAME || 'casper-test';

const port = parseInt(process.env.PORT || '4021', 10);
const boringtunApi = process.env.BORINGTUN_API_URL || 'http://127.0.0.1:8080';
const proxyPort = parseInt(process.env.PROXY_PORT || '8899', 10);
const proxyBind = process.env.PROXY_BIND || '0.0.0.0';
const proxyPublicHost = process.env.PROXY_PUBLIC_HOST || 'localhost';

if (isLocal ? !csprPayTo : !payeeAddress || !assetPackage) {
  console.error(
    isLocal
      ? '❌ PAYMENT_MODE=local requires CSPR_PAYTO (Casper account public key hex).'
      : '❌ Missing PAYEE_ADDRESS (00+64-hex account hash) and/or ASSET_PACKAGE\n' +
          '   (64-hex CEP-18 x402 package hash). See .env.x402cloud.example.'
  );
  process.exit(1);
}

const pricing = loadPricingConfig();
const sessionStore = new SessionStore();
const serverEnv = { sessionStore };
startSessionExpiryWorker(sessionStore);

// Proxy gateway (Chrome extension path) — independent of boringtun.
const proxyStore = new ProxySessionStore();
const proxyGateway = new ProxyGateway({
  store: proxyStore,
  // Local dev/testing only: PROXY_ALLOW_PRIVATE=1 lets sessions reach loopback/LAN hosts.
  allowPrivateDestinations: process.env.PROXY_ALLOW_PRIVATE === '1',
  log: (m) => console.log(m),
});
const proxyEnv: ProxyEnv = { proxyStore, proxyPublicHost, proxyPort };
startProxyExpiryWorker(proxyStore);

// Pick facilitator + scheme + payee for the active mode.
const activeCaip2 = (isLocal ? CASPER_TESTNET_CAIP2 : caip2) as `${string}:${string}`;
const activePayTo = (isLocal ? csprPayTo : payeeAddress) as string;

let facilitatorClient: FacilitatorClient;
if (isLocal) {
  facilitatorClient = new LocalFacilitatorClient({
    nodeUrl: casperNodeUrl,
    networkName: casperNetworkName,
    verifyBalance: process.env.VERIFY_BALANCE === '1',
  });
} else {
  const facilitatorConfig: FacilitatorConfig = { url: facilitatorUrl };
  if (facilitatorApiKey) {
    const auth = { Authorization: facilitatorApiKey };
    facilitatorConfig.createAuthHeaders = async () => ({
      verify: auth,
      settle: auth,
      supported: auth,
      bazaar: auth,
    });
  }
  facilitatorClient = new HTTPFacilitatorClient(facilitatorConfig);
}

console.log('\n' + '═'.repeat(60));
console.log(`Xelt — x402 Resource Server (Casper · ${isLocal ? 'local' : 'CSPR.cloud'} mode)`);
console.log('═'.repeat(60));
console.log(`  Network:      ${activeCaip2}`);
console.log(`  Payee:        ${activePayTo}`);
if (isLocal) {
  console.log(`  Facilitator:  in-process (node ${casperNodeUrl})`);
  console.log(`  Asset:        native CSPR`);
} else {
  console.log(`  Facilitator:  ${facilitatorUrl}${facilitatorApiKey ? ' (auth)' : ''}`);
  console.log(`  Asset:        ${assetName} (${assetSymbol}) hash-${assetPackage}`);
}
console.log(`  Port:         ${port}`);
console.log(`  Price/min:    ${pricing.pricePerMinuteCSPR} ${isLocal ? 'CSPR' : assetSymbol}`);
console.log(`  Boringtun API: ${boringtunApi}`);
console.log(`  Renew window: last ${pricing.renewWindowSeconds}s before expiry`);

// Official CEP-18 exact scheme (cloud) — settle via transfer_with_authorization.
const cloudScheme = new ExactCasperScheme()
  .registerAsset(caip2, assetPackage, assetDecimals)
  .registerMoneyParser(async (amount) => ({
    asset: assetPackage,
    amount: BigInt(Math.round(amount * 10 ** assetDecimals)).toString(),
    extra: {
      name: assetName,
      symbol: assetSymbol,
      version: assetVersion,
      decimals: String(assetDecimals),
    },
  }));

const x402Server = new x402ResourceServer(facilitatorClient);
x402Server.register(activeCaip2, isLocal ? new NativeCasperScheme() : cloudScheme);

const paymentConfig = createPaymentConfig(activePayTo, sessionStore, {
  network: activeCaip2,
  csprAsset: isLocal ? CSPR_ASSET : undefined,
  proxyStore,
});
const httpResourceServer = new x402HTTPResourceServer(x402Server, paymentConfig).onProtectedRequest(
  createVpnProtectedRequestHook(sessionStore, proxyStore)
);

console.log('📋 Payment-protected endpoints:');
console.log('   POST /connect — VPN session start (duration × price/min)');
console.log(`   POST /renew   — extend session (last ${pricing.renewWindowSeconds}s only)`);
console.log('   POST /proxy/connect — browser proxy session (duration × price/min)');
console.log('   POST /proxy/renew   — extend browser proxy session');
console.log(`  Proxy gateway: ${proxyBind}:${proxyPort} (advertised as ${proxyPublicHost}:${proxyPort})`);
console.log();

const app = new Hono();

// Cache JSON body so x402 dynamic pricing + hooks can read it
app.use('*', async (c, next) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400',
  };

  if (c.req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  Object.entries(corsHeaders).forEach(([key, value]) => c.header(key, value));

  if (c.req.method === 'POST') {
    try {
      const body = await c.req.raw.clone().json();
      c.set('parsedBody', body);
      c.req.json = async () => body;
    } catch {
      c.set('parsedBody', undefined);
    }
  }

  await next();
});

app.use('*', async (c, next) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${c.req.method} ${c.req.path}`);
  if (c.req.header('payment-signature')) {
    console.log('  ✓ Payment-Signature header present');
  }
  await next();
  console.log(`  → ${c.res.status}`);
});

// Settle-before-activate for /proxy/connect + /proxy/renew: MUST be registered
// before the payment middleware so it observes the post-settlement response.
app.use(createProxySettlementMiddleware(proxyEnv));

app.use(paymentMiddlewareFromHTTPServer(httpResourceServer));

// Paid handlers (only run after x402 verifies payment)
app.post('/connect', createConnectHandler(serverEnv));
app.post('/renew', createRenewHandler(serverEnv));
app.post('/proxy/connect', createProxyConnectHandler(proxyEnv));
app.post('/proxy/renew', createProxyRenewHandler(proxyEnv));

// Proxy session helpers (Bearer <password>, no payment)
app.get('/proxy/session/:sessionId', createProxySessionStatusHandler(proxyEnv));
app.post('/proxy/disconnect', createProxyDisconnectHandler(proxyEnv));

// Free helpers (not in payment config — no x402 required)
app.post('/session/clear', createClearSessionHandler(serverEnv));
app.get('/health', async (c) => {
  const boringtun = await probeBoringtunHealth();
  return c.json({
    status: boringtun.ok ? 'ok' : 'degraded',
    service: 'xelt-x402',
    uptime: process.uptime(),
    boringtun,
    proxy: { ok: proxyGateway.server.listening, port: proxyPort, activeSessions: proxyStore.size },
  });
});

app.get('/pricing', createPricingHandler());

// X402 balance of the app's pay-from account — lets the client show the balance
// and pre-flight that it covers a session before settling (avoids a doomed
// CEP-18 transfer_with_authorization that reverts with User error 60001).
app.get('/balance/:account', async (c) => {
  if (isLocal) {
    // Local mode pays in native CSPR (no CEP-18 balance to report).
    return c.json({ mode: 'local', account: c.req.param('account'), balance: null, symbol: 'CSPR' });
  }
  try {
    const balance = await getCep18Balance(c.req.param('account'));
    return c.json(balance);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

// Browser-signing entry: redirect to the client pay page, preserving query params.
app.get('/pay', (c) => {
  const url = new URL(c.req.url);
  return c.redirect(payPageRedirect(url.searchParams.toString()), 302);
});

app.get('/session/:wireguardPublicKey', createSessionStatusHandler(serverEnv));

app.get('/info', (c) =>
  c.json({
    service: 'xelt-x402',
    network: caip2,
    receiver: payeeAddress,
    asset: { name: assetName, symbol: assetSymbol, package: assetPackage },
    facilitator: facilitatorUrl,
    endpoints: {
      paid: ['POST /connect', 'POST /renew', 'POST /proxy/connect', 'POST /proxy/renew'],
      free: [
        'GET /health',
        'GET /info',
        'GET /pricing',
        'GET /balance/:account',
        'GET /session/:wireguardPublicKey',
        'POST /session/clear',
        'GET /proxy/session/:sessionId',
        'POST /proxy/disconnect',
      ],
    },
    proxy: { scheme: 'http', host: proxyPublicHost, port: proxyPort },
    pricing: {
      pricePerMinuteCSPR: pricing.pricePerMinuteCSPR,
      defaultSessionMinutes: pricing.defaultSessionMinutes,
      renewWindowSeconds: pricing.renewWindowSeconds,
    },
  })
);

app.notFound((c) =>
  c.json({ error: 'Not found', path: c.req.path, hint: 'Try GET /info' }, 404)
);

const server = serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => {
  console.log(`\n✅ Xelt server running at http://localhost:${port}\n`);
  console.log('Quick test:');
  console.log(`  curl http://localhost:${port}/health`);
  console.log(`  curl "http://localhost:${port}/pricing?durationMinutes=5"`);
  console.log(`  curl -X POST http://localhost:${port}/connect  → 402 Payment Required\n`);
});

proxyGateway
  .listen(proxyPort, proxyBind)
  .then(() => console.log(`✅ Xelt proxy gateway listening on ${proxyBind}:${proxyPort}`))
  .catch((err: NodeJS.ErrnoException) => {
    console.error(`\n❌ Proxy gateway failed to listen on ${proxyBind}:${proxyPort}: ${err.message}`);
    if (err.code === 'EADDRINUSE') console.error(`   Free it:  lsof -ti :${proxyPort} | xargs kill`);
    process.exit(1);
  });

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${port} is already in use (EADDRINUSE).`);
    console.error('   Another vpn-server instance is probably still running.');
    console.error('\n   Fix:');
    console.error('   • Stop the other terminal running `pnpm dev`, or');
    console.error(`   • Free the port:  lsof -ti :${port} | xargs kill`, '\n');
    process.exit(1);
  }
  console.error('Server error:', err);
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return; // ignore repeated ^C while already closing
  shuttingDown = true;
  console.log(`\n[${signal}] Shutting down...`);
  // The app polls /session every 5s over keep-alive, so idle sockets never
  // drain on their own — force them closed or server.close() hangs and the
  // process lingers holding the port (wedging the next restart).
  (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  void proxyGateway.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

declare module 'hono' {
  interface ContextVariableMap {
    parsedBody: unknown;
  }
}
