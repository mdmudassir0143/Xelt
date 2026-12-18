# Xelt Chrome extension (Casper testnet)

Buy VPN time by the minute. Pick the minutes, the extension pays with x402 on
Casper testnet, and Chrome sends your traffic through the Xelt proxy gateway for
exactly that long. You can renew, disconnect, turn on auto-renew, and see receipts.

## How it works

- **Background service worker** (`src/background/`) does everything that must
  keep running after you close the popup:
  - **Wallet.** An ed25519 Casper key is generated in the extension and stored
    as PEM in `chrome.storage.local`. It is a testnet hot wallet, the same model
    as the desktop app's cloud mode.
  - **Payment.** It uses `@x402/fetch` with the `@make-software/casper-x402`
    exact client scheme, signed by that key. The facilitator settles a CEP-18
    `transfer_with_authorization`, so the payer pays no gas.
  - **Routing.** `chrome.proxy` is set to `fixed_servers`, pointing at the Xelt
    gateway. `webRequest.onAuthRequired` answers the gateway's 407 challenge
    with the session credentials.
  - **Lifecycle.** `chrome.alarms` handle expiry, the badge countdown and
    auto-renew. State is kept in `chrome.storage` and checked again each time
    the service worker wakes.
- **Popup** (`src/popup/`) shows status and the countdown, lets you pick minutes
  (the price updates as you choose), has Connect, Renew and Disconnect, and shows
  the exit IP, data used, the wallet card and the last receipt.
- **Options** (`src/options/`) has the server URL, export public key and reset
  wallet.

## Build

```bash
cd extension
npm install
npm run build          # tsc --noEmit + vite build (pages) + vite build (service worker)
```

The output goes to `extension/dist`. To redraw the toolbar icons, run `npm run icons`.

## Load it in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose `extension/dist`.
4. Pin **Xelt**. Under **Settings**, the server URL defaults to `http://localhost:4021`.

## Run the server

```bash
cd vpn-server
npm start              # API on :4021, proxy gateway on :8899
```

## Fund the wallet

Open the popup and copy the pay-from address (`00…`), or use Settings → Copy.
Then fund it with testnet WCSPR (Wrapped CSPR, the CEP-3009 token CSPR.cloud's
x402 facilitator settles). The treasury key at `~/.xelt/x402-deployer.pem` wraps
its own testnet CSPR and sends it:

```bash
cd vpn-server
npx tsx scripts/fund-wcspr.ts <accountAddress> 50
```

To refresh the balance, click ↻ on the wallet card.

## Use it

1. Pick 1, 5, 15, 30 or 60 minutes and check the price (for example 12.5 WCSPR).
2. Click **Pay · Connect**. The popup walks through: checking server → price →
   balance check → signing → settling on Casper testnet → routing.
3. When it shows **Protected**, you get a countdown ring, your exit IP, the data
   used and a receipt link (`testnet.cspr.live/transaction/<hash>`). The toolbar
   badge shows the minutes left.
4. **Renew +N min** pays again and extends the session. **Disconnect** ends the
   session; there is no refund.
5. When time is up, the proxy is cleared and you get a "Your Xelt time is up"
   notification. With **Auto-renew** on, it buys your last duration again about
   60 seconds before expiry.

## Smoke test

```bash
npm run build && npm run test:smoke     # HEADED=1 to watch
```

The smoke test does the following:

- Loads `dist` in Playwright Chromium.
- Creates the wallet in the service worker.
- Checks that the EIP-712 signature is 65 bytes and that a full x402 Casper
  payload is built inside the service worker.
- If the server is running, checks that an unpaid `POST /proxy/connect` returns
  402 and signs a payload against the server's real requirements. That payload
  is never sent, so nothing is charged.
- Saves screenshots of the popup (idle, after Connect with an unfunded wallet,
  and a protected-state preview) and of the options page to `test-artifacts/`.

## Limits (testnet)

- Proxy Basic auth goes over plain HTTP. Keep this local or testnet only.
- There is one exit region.
- The key is a hot wallet kept in extension storage.
- WebRTC and DNS settings are not changed. Only Chrome's own traffic goes
  through the proxy, not other apps.

## Paid end-to-end test (real testnet payments)

```bash
node scripts/e2e-paid.mjs address   # print the wallet address, then fund it (above)
node scripts/e2e-paid.mjs pay       # connect 1 min → browse via proxy → renew → disconnect
node scripts/e2e-paid.mjs expire    # connect 1 min → wait → auto-expiry clears the proxy
```

> **Why WCSPR, not the old X402 token?** On 2026-07-23 CSPR.cloud's facilitator switched
> `transfer_with_authorization` to the CEP-3009 `value` argument. The X402 token deployed
> on 2026-07-04 still expects `amount`, so every settle reverts with `User error: 64658`
> (Odra `MissingArg`). Testnet WCSPR (`3d80df21…847c1e`) uses `value` and works.
