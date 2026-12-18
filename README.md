<div align="center">

<img src="extension/public/icons/icon128.png" width="88" alt="Xelt logo" />

# Xelt

**Buy VPN time by the minute. Pay with x402 on Casper.**

No accounts. No subscriptions. No sign-up.<br/>
Pick how long you need, pay a micro-amount, and you're protected for exactly that long.

[![Casper Testnet](https://img.shields.io/badge/Casper-Testnet-ff2d2e?style=flat-square)](https://testnet.cspr.live)
[![x402](https://img.shields.io/badge/payments-x402%20v2-111?style=flat-square)](https://x402.org)
[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3%20extension-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](#-chrome-extension)
[![Tauri](https://img.shields.io/badge/Desktop-Tauri-24C8DB?style=flat-square&logo=tauri&logoColor=white)](#-desktop-app)
[![WireGuard](https://img.shields.io/badge/Tunnel-WireGuard-88171A?style=flat-square&logo=wireguard&logoColor=white)](#-desktop-app)

[Chrome extension](#-chrome-extension) ·
[Desktop app](#-desktop-app) ·
[Quickstart](#-quickstart) ·
[API](#-server-api) ·
[Configuration](#-configuration) ·
[Troubleshooting](#-troubleshooting)

<br/>

<img src="docs/images/extension-buy.png" width="250" alt="Pick minutes and pay" />
&nbsp;
<img src="docs/images/extension-protected.png" width="250" alt="Protected, with countdown" />
&nbsp;
<img src="docs/images/extension-expired.png" width="250" alt="Session ended on its own" />

<sub>The Chrome extension on Casper testnet: <b>pick minutes → protected → time's up</b>. Real screenshots from a paid end-to-end run.</sub>

</div>

---

## Why Xelt

Normal VPNs want an account, a card and a monthly plan, even if you only need ten
minutes on airport Wi-Fi. Xelt drops all of that.

| | |
|---|---|
| **⏱ Pay per minute** | Buy 1, 5, 15, 30 or 60 minutes. Access ends on its own when the time is up. |
| **🔑 No identity** | The payment *is* the login. There is nothing to sign up for. |
| **⛽ Gasless** | You sign a token authorization; the CSPR.cloud facilitator pays the network fee. |
| **🔗 Verifiable** | Every session is a real transfer settled on Casper, with a receipt link. |

---

## Two ways to use it

| | 🧩 **Chrome extension** — *new* | 🖥 **Desktop app** |
|---|---|---|
| What's protected | Chrome's traffic | The whole machine |
| How | Paid HTTPS proxy gateway (`chrome.proxy`) | Real WireGuard tunnel (boringtun) |
| Install | Load unpacked, no admin rights | Tauri app, needs `sudo` for the tunnel |
| Wallet | Built into the extension | Built into the app (cloud mode) or Casper Wallet (local mode) |
| Pays in | WCSPR (gasless, x402 `exact`) | WCSPR (cloud) or native CSPR (local) |
| Server routes | `/proxy/connect`, `/proxy/renew`, … | `/connect`, `/renew`, … |

Both talk to the same **`vpn-server`**, which charges with x402 and only turns
access on **after the payment has settled on-chain**.

---

## 🧩 Chrome extension

A Manifest V3 extension (Vite + React + TypeScript) that does everything the desktop
app does, inside the browser.

**What you get**

- **Pick and pay** — choose minutes, see the price live (`2.5 WCSPR / min`), one click to pay and connect.
- **Live session** — countdown ring, exit IP, data up/down, and a toolbar badge with minutes left.
- **Renew & disconnect** — add time without dropping the connection, or stop early.
- **Auto-renew** — optionally re-buys your last duration ~60 s before it runs out.
- **Auto-expiry** — when time is up the proxy is cleared and you get a *"Your Xelt time is up"* notification.
- **Built-in wallet** — an ed25519 Casper key generated in the extension, with balance, copy address and explorer links.
- **Receipts** — every payment links to its transaction on [testnet.cspr.live](https://testnet.cspr.live).

### How a session works

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant Ext as Xelt extension<br/>(service worker)
    participant Srv as vpn-server :4021
    participant Fac as CSPR.cloud facilitator
    participant Tok as WCSPR token (Casper)
    participant GW as Proxy gateway :8899

    U->>Ext: Pick 5 min · Pay & Connect
    Ext->>Srv: POST /proxy/connect {sessionId, durationMinutes}
    Srv-->>Ext: 402 Payment Required {payTo, asset=WCSPR, amount}
    Note over Ext: Checks network, token and amount<br/>against the price it showed you
    Ext->>Ext: Sign EIP-712 transfer_with_authorization
    Ext->>Srv: POST /proxy/connect + PAYMENT-SIGNATURE
    Srv->>Fac: verify → settle
    Fac->>Tok: submit tx (facilitator pays gas)
    Fac-->>Srv: settled ✓ tx hash
    Note over Srv: Session is created only now,<br/>after settlement succeeded
    Srv-->>Ext: 200 {proxy host/port, username, password, expiresAt}
    Ext->>Ext: chrome.proxy → gateway, answer 407 with credentials
    U->>GW: Browse — traffic goes through Xelt
    Note over Ext,GW: At expiresAt: alarm clears the proxy,<br/>server closes the session
```

### Under the hood

| Piece | File | Job |
|---|---|---|
| Service worker | [`extension/src/background/index.ts`](extension/src/background/index.ts) | State machine, alarms, badge, auto-renew, notifications |
| Payments | [`extension/src/background/api.ts`](extension/src/background/api.ts) | `@x402/fetch` + `@make-software/casper-x402`, with a policy that only pays the expected token, on testnet, up to the shown price |
| Routing | [`extension/src/background/proxy.ts`](extension/src/background/proxy.ts) | `chrome.proxy` fixed server + `webRequest.onAuthRequired` |
| Wallet | [`extension/src/background/wallet.ts`](extension/src/background/wallet.ts) | ed25519 key in `chrome.storage.local` |
| Popup / Settings | [`extension/src/popup`](extension/src/popup) · [`extension/src/options`](extension/src/options) | UI |
| Proxy gateway | [`vpn-server/services/proxyGateway.ts`](vpn-server/services/proxyGateway.ts) | HTTP + CONNECT forward proxy, per-session Basic auth, byte counting, blocks private/local destinations |
| Paid routes | [`vpn-server/handlers/proxy.ts`](vpn-server/handlers/proxy.ts) | Settle-before-activate session handling |

The full design and HTTP contract are in
[`docs/superpowers/specs/2026-12-18-chrome-extension-design.md`](docs/superpowers/specs/2026-12-18-chrome-extension-design.md).
Extension-specific docs: [`extension/README.md`](extension/README.md).

---

## 🖥 Desktop app

A Tauri app (React UI + Rust core) that brings up a real **WireGuard** tunnel for the
minutes you paid for. It supports two payment backends, picked with `PAYMENT_MODE`.
The WireGuard side is the same in both.

| | **`cloud`** (default) | **`local`** |
|---|---|---|
| Token paid | **WCSPR** (CEP-18, CEP-3009) | **native CSPR** |
| Who signs | The app's own Casper key | Your **Casper Wallet** (in the system browser) |
| Signature | EIP-712 `transfer_with_authorization` (gasless) | A native-transfer `Deploy` |
| Who pays gas | The CSPR.cloud facilitator | You |
| Facilitator | Hosted [x402-facilitator.cspr.cloud](https://x402-facilitator.cspr.cloud) | In-process (`LocalFacilitatorClient`) |
| Money goes to | `PAYEE_ADDRESS` | `CSPR_PAYTO` |

<details>
<summary><b>Cloud mode flow</b> (sequence diagram)</summary>

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant App as Xelt App (Tauri)
    participant Key as ~/.xelt/casper_key.pem
    participant Srv as vpn-server :4021
    participant Fac as CSPR.cloud Facilitator
    participant Tok as WCSPR Token (Casper)
    participant BT as boringtun :8080

    U->>App: Click CONNECT, pick minutes
    App->>Srv: GET /balance/:appAcct  +  GET /pricing
    Note over App: Pre-flight: is the balance ≥ price?<br/>If not, stop and ask to fund (no doomed tx)
    App->>Srv: POST /connect (no payment)
    Srv-->>App: 402 Payment Required + accepts{payTo, asset, amount}
    App->>Key: sign EIP-712 transfer_with_authorization
    App->>Srv: POST /connect + PAYMENT-SIGNATURE
    Srv->>Fac: /verify then /settle
    Fac->>Tok: submit tx (facilitator pays CSPR gas)
    Fac-->>Srv: settled { transaction hash }
    Srv->>BT: register WireGuard peer
    BT-->>Srv: server pubkey + assigned IP
    Srv-->>App: 200 { server_public_key, assigned_ip, expiresAt, tx }
    App->>App: bring up WireGuard tunnel ✅
```

Wiring: [`client/src/utils/x402Vpn.ts`](client/src/utils/x402Vpn.ts) `vpnConnectWithPaymentCloud`
→ `createCloudX402Fetch`; the server registers the matching scheme and the `HTTPFacilitatorClient`
in [`vpn-server/index.ts`](vpn-server/index.ts).

</details>

<details>
<summary><b>Local mode flow</b> (sequence diagram)</summary>

The Casper Wallet extension can't inject into the Tauri WebView, so signing opens in your
system browser and the result comes back over a localhost callback.

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant App as Xelt App (Tauri)
    participant Br as System Browser + Casper Wallet
    participant Srv as vpn-server :4021
    participant Fac as In-process Facilitator
    participant Cas as Casper Testnet
    participant BT as boringtun :8080

    U->>App: Click CONNECT, pick minutes
    App->>Br: open_payment_browser → /pay
    Br->>Srv: POST /connect (no payment)
    Srv-->>Br: 402 Payment Required + accepts{payTo=CSPR_PAYTO, native CSPR}
    Br->>Br: Casper Wallet signs a native-transfer Deploy
    Br->>Srv: POST /connect + signed deploy
    Srv->>Fac: verify (amount, target, TTL, replay, signature)
    Fac->>Cas: settle the Deploy (you pay gas)
    Srv->>BT: register WireGuard peer
    Srv-->>Br: 200 { server pubkey, assigned IP, expiresAt }
    Br-->>App: localhost callback (payment-complete)
    App->>App: bring up WireGuard tunnel ✅
```

Wiring: `vpnConnectWithPayment` → `createX402Fetch` ([`packages/x402-casper`](packages/x402-casper));
Rust [`callback.rs`](client/src-tauri/src/callback.rs) `open_payment_browser`.

</details>

---

## Architecture

```
                         ┌─────────────────── PAYMENT (x402) ───────────────────┐
                         │  sign EIP-712 ─▶ vpn-server ─▶ CSPR.cloud ─▶ Casper    │
                         └───────────────────────────────────────────────────────┘
                                                │ only after settlement succeeds
                                                ▼
 ┌──────────────────────┐  /proxy/*   ┌──────────────────────────┐  /connect  ┌────────────────┐
 │  Chrome extension    │ ──────────▶ │     vpn-server :4021     │ ◀───────── │  Desktop app   │
 │  (MV3 service worker)│ ◀────────── │  pricing · sessions ·    │ ─────────▶ │  (Tauri)       │
 └──────────┬───────────┘  creds      │  x402 middleware         │  peer cfg  └───────┬────────┘
            │                         └──────┬──────────┬────────┘                    │
            │ HTTP/CONNECT + Basic auth      │          │ POST /v1/register           │ WireGuard
            ▼                                ▼          ▼                             ▼ UDP :51820
 ┌──────────────────────────────────────────────┐   ┌──────────────────────────────────────┐
 │  Proxy gateway :8899  (in vpn-server)        │   │  boringtun :8080  (WireGuard server) │
 │  per-session auth · expiry · byte counters   │   │  peer registration · tunnel          │
 └──────────────────────────────────────────────┘   └──────────────────────────────────────┘
```

---

## 🚀 Quickstart

**You need:** Node 20+ (tested on 22) and a CSPR.cloud facilitator key for `vpn-server/.env`.
The desktop app also needs Rust, and on macOS `brew install wireguard-tools` is recommended.

### 1 · Start the server

```bash
cd vpn-server
cp .env.x402cloud.example .env     # testnet WCSPR, CSPR.cloud facilitator
npm install
npm start                          # API on :4021, proxy gateway on :8899
# check:  curl http://127.0.0.1:4021/health
```

### 2a · Chrome extension

```bash
cd extension
npm install
npm run build                      # → extension/dist
```

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose `extension/dist`. Pin **Xelt**.
3. Copy the wallet address from the popup and fund it with testnet WCSPR:

   ```bash
   cd vpn-server
   npx tsx scripts/fund-wcspr.ts <00…account-address> 50
   ```

4. Pick your minutes → **Pay · Connect**. ✅

### 2b · Desktop app

<details>
<summary>Two more terminals: WireGuard server + Tauri app</summary>

**WireGuard server (boringtun)**, from the repo root:

```bash
cargo build --release --features payment -p boringtun-cli
sudo WG_SUDO=1 BT_PAYMENT_SERVER=0 BT_REGISTRATION_API=1 \
  BT_HTTP_BIND=0.0.0.0:8080 BT_PUBLIC_IP=127.0.0.1 BT_WG_PORT=51820 \
  WG_LOG_LEVEL=info ./target/release/boringtun-cli utun --foreground
# check:  curl http://127.0.0.1:8080/health
```

**Desktop client**

```bash
cd client
cp .env.example .env.local         # VITE_SERVER_IP=127.0.0.1, VITE_PAYMENT_MODE=cloud
npm install
npm run tauri dev
```

Fund the app wallet (address shown in the app's wallet bar) the same way:
`npx tsx scripts/fund-wcspr.ts <00…app-account-address> 50`.

</details>

---

## 💸 Payment token: WCSPR

Cloud-mode payments (extension and desktop) settle in testnet **Wrapped CSPR**, a
CEP-18 token that supports CEP-3009 `transfer_with_authorization`.

| Field | Value |
|---|---|
| Name / symbol | Wrapped CSPR · **WCSPR** |
| Decimals | `9` |
| Package hash | [`3d80df21…847c1e`](https://testnet.cspr.live/contract-package/3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e) |
| Price | `2.5 WCSPR / minute` → 5 min = **12.5 WCSPR** |

`scripts/fund-wcspr.ts` uses the treasury key (`~/.xelt/x402-deployer.pem`) to wrap its own
testnet CSPR into WCSPR and send it to the address you give it.

> [!NOTE]
> **Why not the original X402 token?** On 2026-07-23 CSPR.cloud's facilitator switched
> `transfer_with_authorization` to the CEP-3009 `value` argument. The X402 token
> ([`251dd969…605ea98e`](https://testnet.cspr.live/contract-package/251dd9698092ad08cb01b859beeb8dd0c7cc7a1699316c1e89e7783b605ea98e))
> was deployed earlier and still expects `amount`, so every settlement now reverts with
> `User error: 64658` (Odra `MissingArg`). WCSPR uses `value` and works.

<details>
<summary><b>Wallets & accounts</b> (all testnet)</summary>

| Role | Account | Used in |
|---|---|---|
| **Extension wallet** — payer | Generated in the extension, stored in `chrome.storage.local` | extension |
| **App wallet** — payer | `01e02614…4791ff66` · [explorer ↗](https://testnet.cspr.live/account/01e02614d2916c2aaa6f986d857c1609c9b46d670e2afe838f70dfc6474791ff66) | desktop (cloud) |
| **Treasury / payee** — receives payments, funds wallets | `012bc40f…2d11efa5` (`PAYEE_ADDRESS = 005aa260…8d9a61`) · [explorer ↗](https://testnet.cspr.live/account/012bc40fee1d05fc7f8c40cda65bf6298d5336ef50bfb2e305d0d13cc72d11efa5) | cloud |
| **Payee (native CSPR)** | `020332de…ec74d93f` · [explorer ↗](https://testnet.cspr.live/account/020332def46c79fa31c3b2996fb8eb18c9d7a96510392b6f01a22561a1fcec74d93f) | local |
| **Facilitator** — relays and pays gas | `0202b2d6…2e00032a3449`, run by CSPR.cloud | cloud |

Local key files (never in the repo):

```
~/.xelt/casper_key.pem       # desktop app wallet (ed25519 PEM, chmod 600)
~/.xelt/x402-deployer.pem    # treasury key, used by fund-wcspr.ts
```

> [!WARNING]
> These are **hot wallets** with unencrypted keys — fine for testnet only.

</details>

---

## 🔌 Server API

| Route | Paid | Used by | What it does |
|---|:---:|---|---|
| `POST /proxy/connect` | 💰 | extension | Buy a proxy session → `{proxy:{host,port,username,password}, expiresAt}` |
| `POST /proxy/renew` | 💰 | extension | Extend a proxy session |
| `GET /proxy/session/:id` | | extension | Status + bytes up/down (`Authorization: Bearer <password>`) |
| `POST /proxy/disconnect` | | extension | End a proxy session (Bearer) |
| `POST /connect` | 💰 | desktop | Buy a WireGuard session |
| `POST /renew` | 💰 | desktop | Extend a WireGuard session |
| `GET /session/:wgPublicKey` | | desktop | WireGuard session status |
| `POST /session/clear` | | desktop | End a WireGuard session |
| `GET /pricing` | | both | Price per minute, token, decimals |
| `GET /balance/:account` | | both | Token balance of an account |
| `GET /health` · `GET /info` | | — | Health and route list |

Paid routes answer `402 Payment Required` first, then accept an x402 v2
`PAYMENT-SIGNATURE` header.

---

## ⚙️ Configuration

`vpn-server/.env` (start from [`.env.x402cloud.example`](vpn-server/.env.x402cloud.example)):

| Variable | Default | Meaning |
|---|---|---|
| `PAYMENT_MODE` | `cloud` | `cloud` (facilitator, token) or `local` (native CSPR) |
| `FACILITATOR_URL` | `https://x402-facilitator.cspr.cloud` | Hosted facilitator |
| `FACILITATOR_API_KEY` | — | CSPR.cloud key (**secret**, keep out of git) |
| `ASSET_PACKAGE` | WCSPR package | 64-hex CEP-18 token package hash |
| `ASSET_NAME` / `ASSET_SYMBOL` / `ASSET_DECIMALS` / `ASSET_VERSION` | `Wrapped CSPR` / `WCSPR` / `9` / `1` | Token metadata (must match its EIP-712 domain) |
| `PAYEE_ADDRESS` | — | `00`+64-hex account hash that receives payments |
| `PRICE_PER_MINUTE_CSPR` | `2.5` | Price per minute, in token units |
| `CASPER_NODE_URL` | testnet RPC | Used for balance lookups |
| `PORT` | `4021` | API port |
| `PROXY_PORT` | `8899` | Proxy gateway port (extension) |
| `PROXY_BIND` | `0.0.0.0` | Proxy gateway bind address |
| `PROXY_PUBLIC_HOST` | `localhost` | Host the extension is told to use |
| `PROXY_ALLOW_PRIVATE` | off | `1` lets the proxy reach private/local addresses (dev only) |
| `CSPR_PAYTO` | — | Local mode: public key that receives CSPR |
| `PAY_PAGE_BASE` | `http://localhost:1420` | Local mode: browser signing page |

| Port | Service |
|---|---|
| `4021` | x402 payment API |
| `8899` | Proxy gateway (extension) |
| `8080` | boringtun peer registration (desktop) |
| `51820/udp` | WireGuard (desktop) |
| `1420` | Desktop pay page (Vite, dev) |

---

## 🧪 Testing

```bash
# server: unit + real x402 middleware integration (27 tests)
cd vpn-server && npm test

# extension: build + smoke test (no money moves)
cd extension && npm run build && npm run test:smoke      # HEADED=1 to watch

# extension: paid end-to-end on testnet (real WCSPR)
node scripts/e2e-paid.mjs address    # print wallet address, then fund it
node scripts/e2e-paid.mjs pay        # connect → browse → renew → disconnect
node scripts/e2e-paid.mjs expire     # connect 1 min → wait → auto-expiry
```

---

## 🗂 Repo layout

```
xelt/
├── extension/               # Chrome MV3 extension (Vite + React + TS)
│   ├── src/background/      #   service worker: wallet, x402 payments, proxy, alarms
│   ├── src/popup/           #   popup UI
│   ├── src/options/         #   settings page
│   └── scripts/             #   smoke + paid e2e tests, icon generator
├── vpn-server/              # x402 resource server (Hono)
│   ├── handlers/            #   /connect, /renew, /proxy/*
│   ├── services/            #   proxyGateway, session stores, pricing, token balance
│   ├── tests/               #   node:test suites
│   └── scripts/             #   fund-wcspr, deploy-token, balance checks
├── client/                  # Tauri desktop app (React UI + Rust core)
├── packages/x402-casper/    # x402 scheme for native CSPR (local mode)
├── protocol/boringtun/      # WireGuard server (Rust)
├── server/                  # Docker deploy (optional)
└── docs/                    # Casper notes, x402 guide, specs, screenshots
```

---

## 🛠 Troubleshooting

<details>
<summary><b><code>User error: 64658</code> when paying</b></summary>

The server is pointed at the old X402 token. Set `ASSET_PACKAGE` (and the other
`ASSET_*` vars) to WCSPR as in `.env.x402cloud.example`, restart, and fund the
wallet with `fund-wcspr.ts`. See [Payment token](#-payment-token-wcspr).

</details>

<details>
<summary><b><code>User error: 60001</code> when paying</b></summary>

CEP-18 `InsufficientBalance`: the paying wallet doesn't hold enough of the token.
Fund it and retry. Both clients check the balance first and tell you instead of
sending a payment that would fail.

```bash
curl http://localhost:4021/balance/00<account-hash>
```

</details>

<details>
<summary><b>Extension says "protected" but pages don't load</b></summary>

- Make sure `vpn-server` is running and port `8899` is reachable.
- `PROXY_PUBLIC_HOST` must be a host Chrome can reach (`localhost` for local testing).
- After rebuilding, click **reload** on the extension in `chrome://extensions`.

</details>

<details>
<summary><b>Port already in use</b></summary>

```bash
lsof -ti tcp:4021 -sTCP:LISTEN | xargs kill
lsof -ti tcp:8899 -sTCP:LISTEN | xargs kill
```

</details>

<details>
<summary><b>Force-stop the desktop app</b></summary>

```bash
pkill -f "target/debug/xelt"; pkill -f "target/release/xelt"; pkill -f "tauri dev"; pkill -f "vite"
```

</details>

---

## Testnet limits

- **Extension:** the proxy login travels over plain HTTP, the exit IP is wherever
  `vpn-server` runs (your own machine when local), and in-browser WebRTC can bypass the
  proxy. Deploying the gateway to a server with TLS fixes the first two.
- **Desktop:** same-machine dev (`127.0.0.1`) is fine for the pay → tunnel flow; for
  real internet egress, run boringtun on a Linux VPS with IP forwarding + NAT (the
  Docker `entrypoint.sh` sets this up). Use `XELT_SPLIT_TUNNEL=1` to keep your normal
  internet during local demos.
- All wallets are hot wallets on testnet.

More background: [`docs/CASPER_NOTES.md`](docs/CASPER_NOTES.md) ·
[`docs/X402_IMPLEMENTATION_GUIDE.md`](docs/X402_IMPLEMENTATION_GUIDE.md).

<div align="center">
<br/>
<sub>Built on <a href="https://casper.network">Casper</a> with <a href="https://x402.org">x402</a> · Testnet only</sub>
</div>
