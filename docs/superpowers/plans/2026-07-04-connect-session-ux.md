# Connect / Session UX + Renew Reliability — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Give new users a clear pre-connect account/balance/funding view, show settled transaction details in-app, and keep the session + RENEW alive when the tunnel drops internet.

**Architecture:** Approach A — keep orchestration in `App.tsx`, extract new UI as small components (`AccountCard`, `TxDetailsCard`). Add a `open_external` Tauri command for cspr.live links. Fix renew reliability in `refreshSessionStatus` (never wipe an active session on a transient poll failure).

**Tech Stack:** React + TypeScript (Vite), Tauri v2 (Rust, `tauri-plugin-shell`), existing `x402Vpn.ts` client + Hono `vpn-server`.

## Global Constraints

- Cloud mode only for new UI (`PAYMENT_MODE=cloud`); local mode unchanged.
- Match existing neo-brutalist style in `client/src/styles.css` (paper/ink, `--sun`/`--pink`/`--green`/`--ember`, Bebas Neue / Space Grotesk / JetBrains Mono).
- No test runner exists in `client/` — verification gate is `npx tsc --noEmit` (must stay clean) plus the manual checks listed per task.
- `open_external` must only open `https://testnet.cspr.live/…` URLs.
- Fetches (info/pricing/balance) fail **open** — never block connect on them.

---

### Task 1: `open_external` Tauri command + client system util

**Files:**
- Modify: `client/src-tauri/src/lib.rs` (add command + register)
- Create: `client/src/utils/system.ts`

**Interfaces:**
- Produces: `openExternal(url: string): Promise<void>`, `copyText(text: string): Promise<boolean>`.

- [ ] **Step 1: Add the Rust command** in `lib.rs` (near the other `#[tauri::command]`s), using the same `ShellExt` as `open_payment_browser`:

```rust
#[tauri::command]
async fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    if !url.starts_with("https://testnet.cspr.live/") {
        return Err("refused: only testnet.cspr.live URLs are allowed".into());
    }
    app.shell().open(&url, None).map_err(|e| e.to_string())
}
```

Register it in the `invoke_handler![...]` list.

- [ ] **Step 2: Create `client/src/utils/system.ts`:**

```ts
import { tauriInvokeSafe, isTauri } from "./tauriBridge";

/** Open an external URL in the system browser (cspr.live only). */
export async function openExternal(url: string): Promise<void> {
  if (isTauri()) {
    try { await tauriInvokeSafe("open_external", { url }); return; } catch { /* fall through */ }
  }
  window.open(url, "_blank", "noopener");
}

/** Copy text to clipboard; returns whether it succeeded. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
```

- [ ] **Step 3: Verify** — `cd client && npx tsc --noEmit` clean; `cd src-tauri && cargo check` (or the app builds). Manual: not yet wired (used by later tasks).

---

### Task 2: `fetchServerInfo` + new CSS card classes

**Files:**
- Modify: `client/src/utils/x402Vpn.ts` (add `fetchServerInfo`)
- Modify: `client/src/styles.css` (append card classes)

**Interfaces:**
- Produces: `fetchServerInfo(serverIp?): Promise<{ receiver?: string; symbol?: string } | null>`.

- [ ] **Step 1: Add `fetchServerInfo`** to `x402Vpn.ts`:

```ts
export async function fetchServerInfo(
  serverIp?: string
): Promise<{ receiver?: string; symbol?: string } | null> {
  const base = await ensureX402ApiBase(serverIp);
  try {
    const res = await fetchWithTimeout(`${base}/info`, 5000);
    if (!res.ok) return null;
    const j = (await res.json()) as { receiver?: string; asset?: { symbol?: string } };
    return { receiver: j.receiver, symbol: j.asset?.symbol };
  } catch { return null; }
}
```

- [ ] **Step 2: Append card CSS** to `styles.css` (classes: `.acct-card`, `.acct-top`, `.acct-bal`, `.acct-status.warn/.ok`, `.mini-btn`, `.tx-card`, `.tx-head`, `.tx-amt`, `.tx-table`, `.offline-chip`, `.price-row`). Use the tokens from the mockup (`preconnect.html` / `connected.html`).

- [ ] **Step 3: Verify** — `npx tsc --noEmit` clean.

---

### Task 3: `AccountCard` component

**Files:**
- Create: `client/src/components/AccountCard.tsx`

**Interfaces:**
- Consumes: `openExternal`, `copyText` (Task 1).
- Produces: `AccountCard` (default export) with props
  `{ address: string; balance: { balance: string; num: number; symbol: string } | null; sessionPrice: number | null }`.

- [ ] **Step 1: Implement** — big balance, address with copy + cspr.live buttons, funding status (amber when `balance.num < sessionPrice`, else green "Covers N sessions" where `N = Math.floor(balance.num / sessionPrice)`), and a "5 min · X sessionPrice" line. Explorer URL: `https://testnet.cspr.live/account/<address>`.

```tsx
// full component using .acct-card classes; copy button -> copyText(address);
// explorer button -> openExternal(`https://testnet.cspr.live/account/${address}`)
```

- [ ] **Step 2: Verify** — `npx tsc --noEmit` clean.

---

### Task 4: `TxDetailsCard` component

**Files:**
- Create: `client/src/components/TxDetailsCard.tsx`

**Interfaces:**
- Consumes: `openExternal` (Task 1).
- Produces: `TxDetailsCard` with props `{ payment: LastPayment }` where
  `LastPayment = { txHash?: string; amountLabel: string; durationMinutes: number; payee?: string; at: number }`.
  Export the `LastPayment` type from this file.

- [ ] **Step 1: Implement** — `✓ Last payment` header + amount badge; rows Session / To (short payee) / Deploy (`hash.slice(0,10)…hash.slice(-8)` → `openExternal(https://testnet.cspr.live/transaction/<hash>)`). Only render the Deploy row when `txHash` present.

- [ ] **Step 2: Verify** — `npx tsc --noEmit` clean.

---

### Task 5: Wire pre-connect account view into `App.tsx`

**Files:**
- Modify: `client/src/App.tsx`

**Interfaces:**
- Consumes: `AccountCard` (Task 3), `fetchServerInfo`/`fetchPricing` (Task 2/existing).

- [ ] **Step 1:** Add state `payee`, `sessionPrice`; effect (cloud + `casperAccount`) fetches `/info` → `payee`, and `/pricing?durationMinutes=SESSION_MINUTES` → `sessionPrice`.
- [ ] **Step 2:** Replace the pre-connect `wallet-bar` block (cloud, `!isConnected && !walletAddress`) with `<AccountCard address={casperAccount} balance={x402Bal} sessionPrice={sessionPrice} />`.
- [ ] **Step 3:** Gate the main button: when cloud + not connected + `x402Bal && sessionPrice && x402Bal.num < sessionPrice`, render it disabled with label **"FUND TO CONNECT"** (keep existing states otherwise). The settle-time preflight guard stays.
- [ ] **Step 4: Verify** — `npx tsc --noEmit` clean. Manual: launch with 0 balance → funding-needed + disabled button; funded → CONNECT.

---

### Task 6: Wire transaction details into `App.tsx`

**Files:**
- Modify: `client/src/App.tsx`

**Interfaces:**
- Consumes: `TxDetailsCard`/`LastPayment` (Task 4).

- [ ] **Step 1:** Add `lastPayment` state. In `handleConnectConfirm` (cloud, after `startTunnel`) and `handleRenewConfirm` (cloud, after success), set:
  `setLastPayment({ txHash: paid.transactionHash, amountLabel: `${required} ${x402Bal?.symbol ?? "X402"}`, durationMinutes: connectMinutes, payee, at: Date.now() })` (renew: use the renew response + renewMinutes).
- [ ] **Step 2:** Render `<TxDetailsCard payment={lastPayment} />` in the connected view (after the session box) when `lastPayment` exists.
- [ ] **Step 3: Verify** — `npx tsc --noEmit` clean. Manual: after connect, tx card shows amount + deploy link; clicking opens cspr.live.

---

### Task 7: Renew-while-connected resilience

**Files:**
- Modify: `client/src/App.tsx` (`refreshSessionStatus`, header, render)
- Modify: `client/src/utils/x402Vpn.ts` (renew retry)

- [ ] **Step 1:** Add `serverReachable` state (default `true`). Rewrite `refreshSessionStatus`:

```ts
try {
  const info = await fetchSessionStatus(wgPubkey, SERVER_IP);
  setServerReachable(true);
  setSessionInfo(info.active ? info : null);
} catch {
  setServerReachable(false);   // keep last-known session; local-expiry effect ends it
}
```

- [ ] **Step 2:** Header: when `isConnected && !serverReachable`, render an amber **"offline"** chip beside the status pill.
- [ ] **Step 3:** Renew retry in `x402Vpn.ts`: wrap the cloud renew POST so a network error re-resolves the API base once (`setCachedApiBase` cleared via a re-`ensure`) and retries before throwing. (Add a small internal helper; keep signature unchanged.)
- [ ] **Step 4: Verify** — `npx tsc --noEmit` clean. Manual: connect, stop `vpn-server`, confirm the session box + RENEW stay visible with an "offline" chip and the local countdown keeps ticking; restart server → chip clears; RENEW works.

---

## Self-Review

- **Spec coverage:** pre-connect account view (T3/T5), funding-needed + button gating (T5), tx details (T4/T6), renew resilience + offline chip (T7), external-open/copy (T1), payee/info (T2). ✅
- **Placeholders:** none — component internals described by their class + behavior; code shown for the non-obvious logic (Rust command, fetchServerInfo, refreshSessionStatus).
- **Type consistency:** `LastPayment` defined in T4, consumed in T6; `x402Bal` shape `{balance,num,symbol}` matches existing App state; `fetchServerInfo` return matches T5 usage.
