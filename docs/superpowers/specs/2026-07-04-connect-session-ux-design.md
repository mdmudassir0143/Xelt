# Connect / Session UX + Renew-While-Connected Reliability — Design

**Date:** 2026-07-04
**Status:** Approved (mockups A–D reviewed)
**Mode focus:** cloud (`PAYMENT_MODE=cloud`); local mode unaffected except where noted.

## Goals

Three related improvements to the Xelt desktop app (`client/`), all in the existing
neo-brutalist card language used by `pay.html`:

1. **Pre-connect account view** — a new user should immediately see the pay-from
   account, its live X402 balance, whether funding is needed, and the session price,
   before paying.
2. **Transaction details** — after a paid connect/renew, show the settled payment
   (amount, payee, deploy hash → cspr.live) in-app.
3. **Renew-while-connected reliability** — bringing up the tunnel can kill general
   internet; today that hides the session and RENEW. The session + RENEW must survive a
   payment-server outage, deployment-independently.

## Current problems

- The pre-connect "wallet bar" shows only a truncated address and a bare balance; a
  new user gets no funding guidance and the CONNECT button lets them start a doomed pay.
- The settled deploy hash is captured (`extractSettleTx`) but never shown in the app.
- **The bug:** `App.tsx` `refreshSessionStatus()` does `catch { setSessionInfo(null) }`,
  and the session box + RENEW render only when `sessionInfo?.active`. When the tunnel is
  up and a status poll can't reach `:4021`, the session is wiped → RENEW disappears →
  the user cannot extend. macOS full-tunnel already host-routes the server IP via the
  physical gateway (`vpn.rs:974`) and loopback always works, so the request path is fine;
  the app just must stop hiding the UI.

## Architecture (Approach A)

Keep orchestration in `App.tsx`; extract the new UI as small, focused components so the
already-large `App.tsx` doesn't grow further.

### New components

- `client/src/components/AccountCard.tsx` — pre-connect (cloud, not connected). Shows:
  pay-from address with **copy** + **cspr.live** buttons; big live **X402 balance**;
  a color-coded **funding status** (amber "Funding needed" with *Copy address* +
  *faucet* shortcuts when `balance < sessionPrice`; green "Covers ~N sessions"
  otherwise); and the **price** for the selected duration.
  Props: `{ address, balance: {balance,num,symbol}|null, sessionPrice: number|null,
  onCopy(text), onOpen(url) }`. Derives `sessionsCovered = floor(num / sessionPrice)`.

- `client/src/components/TxDetailsCard.tsx` — connected, when a last payment exists.
  A `pay.html`-style card: `✓ Last payment` header + amount badge, and a mono k/v table
  with Session (min), To (payee), Deploy (hash → `testnet.cspr.live/transaction/<hash>`).
  Props: `{ payment: LastPayment, onOpen(url) }`.

### New types / state (in `App.tsx`)

```ts
interface LastPayment {
  txHash?: string; amountLabel: string;   // "12.5 X402"
  durationMinutes: number; payee?: string; at: number;
}
const [lastPayment, setLastPayment] = useState<LastPayment | null>(null);
const [serverReachable, setServerReachable] = useState(true);
const [payee, setPayee] = useState<string | null>(null);       // from GET /info
const [sessionPrice, setSessionPrice] = useState<number | null>(null); // /pricing totalAmount for SESSION_MINUTES
```

`x402Bal` and `casperAccount` already exist.

### New client helpers

- `x402Vpn.ts`: `fetchServerInfo(serverIp)` → `{ receiver, asset:{symbol} }` from `/info`
  (used for payee + symbol). `fetchX402Balance` / `fetchPricing` already exist.
- `tauriBridge.ts` / a tiny util: `openExternal(url)` and `copyText(text)`.
  `copyText` uses `navigator.clipboard.writeText` (works in WebView) with try/catch.
  `openExternal` calls a new Tauri command.

### New Tauri command

- `open_external(url: String)` in `client/src-tauri/src/` using
  `tauri_plugin_shell` `app.shell().open(url, None)` — the same mechanism as
  `open_payment_browser`. Registered in `lib.rs`. Only `https://testnet.cspr.live/*`
  URLs are opened (validate prefix) to avoid opening arbitrary URLs.

## Behavior

### Pre-connect (cloud, disconnected)

- On `casperAccount` known: fetch `/info` (payee, symbol) and `/pricing?durationMinutes=SESSION_MINUTES` (sessionPrice); balance already polled every 30s.
- Render `AccountCard`. When `x402Bal.num < sessionPrice`, the CONNECT button renders
  disabled as **"FUND TO CONNECT"**; otherwise normal CONNECT. (The existing pre-flight
  guard in `handleConnectConfirm` stays as the settle-time backstop.)

### Transaction details

- On successful cloud connect/renew, set `lastPayment` from the returned
  `transactionHash`, the required X402 amount, the duration, and `payee`.
- Render `TxDetailsCard` in the connected view (replaces the pre-connect account card).
- Refresh `x402Bal` after payment (already wired).

### Renew-while-connected reliability (the fix)

Change `refreshSessionStatus` so a **transient failure never wipes an active session**:

```ts
try {
  const info = await fetchSessionStatus(wgPubkey, SERVER_IP);
  setServerReachable(true);
  setSessionInfo(info.active ? info : null);   // server is source of truth on success
} catch {
  setServerReachable(false);
  // keep last-known session; the local-expiry effect ends it when the countdown hits 0
}
```

- The countdown already derives from local `expiresAt` + the 1s tick, so it keeps
  running offline; the expiry effect still auto-disconnects at 0.
- Header shows an **"offline"** chip when `isConnected && !serverReachable`.
- The session box + **RENEW stay rendered** while `sessionInfo.active`.
- RENEW request path is unchanged (reachable via host-route/loopback). Add one light
  retry: on a network error, re-resolve the API base once (`cachedApiBase=null` →
  `ensureX402ApiBase`) and retry the renew before surfacing the error.

## Error handling

- Balance / info / pricing fetches fail **open**: cards show "…"/last-known; never block.
- Copy/open failures are silent (best-effort); `open_external` rejects non-cspr.live URLs.
- Preflight and the `60001`→"fund your account" message (already shipped) remain.

## Out of scope

- Server-side NAT / real egress through the VPN (infra, not app).
- Local-mode tx card (local already shows the deploy in `pay.html`).
- Multi-payment history (only the most recent payment is shown).
- Componentizing the rest of `App.tsx`.

## Verification

- `client`: `npx tsc --noEmit` clean; `AccountCard` funding math unit-checked
  (`num < price` → amber; `floor(num/price)` sessions).
- Renew fix: simulate a status-poll rejection while `status==='connected'` and assert
  `sessionInfo` is preserved and RENEW stays visible (logic-level test or manual).
- Manual: fund flow (0 → shows funding needed → CONNECT disabled), connect (tx card
  shows, links open cspr.live), pull the server mid-session (session persists, offline
  chip, RENEW still tappable).

## Files touched

- New: `client/src/components/AccountCard.tsx`, `client/src/components/TxDetailsCard.tsx`.
- Edit: `client/src/App.tsx` (state, wiring, render, renew-resilience),
  `client/src/utils/x402Vpn.ts` (`fetchServerInfo`, renew retry),
  `client/src/utils/tauriBridge.ts` (or new `util/system.ts`: `openExternal`, `copyText`),
  `client/src-tauri/src/lib.rs` + a command module (`open_external`).
- CSS: extend `client/src/styles.css` with the new card classes.
