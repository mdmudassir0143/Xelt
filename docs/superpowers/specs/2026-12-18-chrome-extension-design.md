# Xelt Chrome Extension — design (testnet)

## Goal
Everything the Tauri app does, as a Chrome extension: pick how many minutes you want,
pay via x402 on Casper testnet (cloud mode — gasless CEP-18 `transfer_with_authorization`
through the CSPR.cloud facilitator), and your browser traffic goes through Xelt for
exactly that time. Renew, disconnect, auto-expire, receipts, wallet + balance.

## Key constraint → design choice
A Chrome extension cannot create a WireGuard tunnel (no TUN device, no raw sockets).
It *can* route all browser traffic through a proxy with `chrome.proxy`. So the extension
buys **time on an authenticated Xelt proxy gateway** instead of a WireGuard peer. Same
x402 payment flow, same pricing (duration × price/min), same pay-per-use model. The
WireGuard/desktop path stays untouched.

## Server additions (`vpn-server/`)
New, independent of boringtun:

- `services/proxyGateway.ts` — HTTP forward proxy (HTTP absolute-URI requests + `CONNECT`
  tunnels for HTTPS) listening on `PROXY_PORT` (default `8899`, host `PROXY_BIND`
  default `0.0.0.0`). Requires `Proxy-Authorization: Basic base64(username:password)`;
  without valid, active credentials replies `407` with
  `Proxy-Authenticate: Basic realm="Xelt"`. Counts bytes per session. When a session
  expires or is disconnected, its open sockets are destroyed.
- `services/proxySessionStore.ts` — sessions keyed by `sessionId`.
- Settle-before-activate: x402's Hono middleware runs the route handler **before**
  settlement. Proxy handlers therefore only stage a *pending* change; a wrapper
  middleware placed before the payment middleware applies it only if the final
  response is 2xx **and** carries a successful `payment-response` header; otherwise the
  pending change is discarded.

### HTTP contract
All JSON. CORS open (extension origin).

`POST /proxy/connect` (x402-paid)
- body `{ sessionId: string /* client-generated, 16–64 chars [A-Za-z0-9-_] */, durationMinutes: number, payerPublicKey?: string }`
- 402 first (standard x402 v2, `PAYMENT-REQUIRED`), then with `PAYMENT-SIGNATURE` →
- 200 `{ status:"ok", sessionId, proxy:{ scheme:"http", host, port, username, password }, durationMinutes, expiresAt /*ISO*/, pricePaidDescription }`
  + `PAYMENT-RESPONSE` header (settled tx hash in `transaction`).
- `username` = `sessionId`; `password` = server-generated 32-byte random hex. The password
  is also the bearer token for the endpoints below.
- Rejected before payment (no charge) if `sessionId` invalid/already active or duration out of range.

`POST /proxy/renew` (x402-paid)
- body `{ sessionId, durationMinutes }` → 200 `{ status:"ok", sessionId, expiresAt, durationMinutes, renewedCount, pricePaidDescription }`
- Rejected before payment if no active session.

`GET /proxy/session/:sessionId` — header `Authorization: Bearer <password>`
- 200 `{ active, sessionId, expiresAt, secondsRemaining, durationMinutes, renewedCount, bytesUp, bytesDown }`
  or `{ active:false, sessionId }`. 401 on bad token.

`POST /proxy/disconnect` — `Authorization: Bearer <password>`, body `{ sessionId }` → `{ status:"ok" }` (ends session, kills sockets, no refund).

Existing, reused: `GET /pricing?durationMinutes=N`, `GET /balance/:account`, `GET /info`
(add `proxy: { host, port }`), `GET /health` (proxy path must not require boringtun).

Env: `PROXY_PORT=8899`, `PROXY_BIND=0.0.0.0`, `PROXY_PUBLIC_HOST=localhost` (what clients are told).

## Extension (`extension/`)
Manifest V3, Vite + React + TypeScript, built to `extension/dist` (load unpacked).

- **Wallet**: app-managed ed25519 Casper key generated in the extension, PEM in
  `chrome.storage.local` (testnet hot wallet, same model as the desktop app's cloud mode).
  Shows account address (copy), X402 balance, cspr.live link, "fund this account" hint.
- **Payment**: `@x402/fetch` + `@make-software/casper-x402` exact client scheme, signer
  from the extension key. Runs in the background service worker (or an offscreen
  document if the SDK can't run in a SW) so closing the popup never loses a paid session.
  Pre-flight balance check before paying (same as app).
- **Routing**: on connect, `chrome.proxy.settings.set` fixed_servers http proxy with
  bypass for the Xelt API host + localhost; `webRequest.onAuthRequired`
  (`webRequestAuthProvider`) answers the proxy's 407 with the session credentials.
- **Lifecycle**: `chrome.alarms` — expire at `expiresAt` (clear proxy, notify), badge
  with minutes left, optional auto-renew ~60s before expiry. State survives SW restarts
  via `chrome.storage`.
- **Popup UI**: status (Disconnected / Paying / Protected + countdown), duration picker
  with live price, Connect, Renew (+N min), Disconnect, wallet card, last tx receipt
  link (`https://testnet.cspr.live/transaction/<hash>`), current exit IP.
- **Options**: server URL (default `http://localhost:4021`).

## Out of scope (this iteration)
Mainnet, TLS on the proxy (testnet/local only — Basic auth over plain HTTP), multiple
exit regions, Chrome Web Store publishing.
