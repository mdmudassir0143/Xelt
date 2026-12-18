// Xelt background service worker (MV3).
// Owns the wallet, x402 payments, proxy routing and session lifecycle so that
// closing the popup never loses a paid session. State lives in chrome.storage
// and survives SW restarts.
import './polyfills';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/client';
import {
  DEFAULT_SERVER_URL,
  INITIAL_STATE,
  STORAGE,
  shortAddr,
  type ExtState,
  type Request,
  type Response,
  type Session,
  type Settings,
} from '../shared/types';
import { getSigner, getWallet, resetWallet } from './wallet';
import {
  checkHealth,
  fetchBalance,
  fetchPricing,
  proxyConnect,
  proxyDisconnect,
  proxyRenew,
  proxySessionStats,
} from './api';
import { applyProxy, clearProxy, getCreds, registerAuthHandler, setCreds, type ActiveCreds } from './proxy';

const ALARM_EXPIRE = 'xelt-expire';
const ALARM_TICK = 'xelt-tick';
const ALARM_AUTORENEW = 'xelt-autorenew';
const AUTORENEW_LEAD_MS = 60_000;
const GREEN = '#1bbf73';
const INDIGO = '#5b5bff';

// ───────────────────────── state ─────────────────────────

let state: ExtState = { ...INITIAL_STATE };
let loaded: Promise<void> | null = null;

function load(): Promise<void> {
  if (!loaded) {
    loaded = chrome.storage.local.get(STORAGE.state).then((r) => {
      state = { ...INITIAL_STATE, ...((r[STORAGE.state] as Partial<ExtState>) ?? {}) };
    });
  }
  return loaded;
}

async function update(patch: Partial<ExtState>): Promise<ExtState> {
  await load();
  state = { ...state, ...patch };
  await chrome.storage.local.set({ [STORAGE.state]: state });
  void updateBadge();
  return state;
}

const setStep = (step: string) => void update({ step });

async function getSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get(STORAGE.settings);
  const s = (r[STORAGE.settings] as Partial<Settings> | undefined) ?? {};
  return { serverUrl: normalizeBase(s.serverUrl || DEFAULT_SERVER_URL) };
}

function normalizeBase(url: string): string {
  // macOS often listens on IPv6 localhost only — prefer "localhost" over 127.0.0.1.
  return url.trim().replace(/\/+$/, '').replace(/\/\/127\.0\.0\.1(?=[:/]|$)/, '//localhost');
}

function credsFor(s: Session): ActiveCreds {
  return { host: s.proxy.host, port: s.proxy.port, username: s.sessionId, password: s.password };
}

/** Client-generated session id: 24 random bytes, base64url (32 chars, [A-Za-z0-9-_]). */
function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const secondsLeft = (s: Session) => Math.max(0, Math.floor((Date.parse(s.expiresAt) - Date.now()) / 1000));

// ───────────────────────── badge + alarms ─────────────────────────

async function updateBadge(): Promise<void> {
  try {
    if (state.phase === 'protected' && state.session) {
      const mins = Math.ceil(secondsLeft(state.session) / 60);
      await chrome.action.setBadgeBackgroundColor({ color: GREEN });
      await chrome.action.setBadgeText({ text: `${mins}m` });
      await chrome.action.setTitle({ title: `Xelt — protected, ${mins} min left` });
    } else if (state.phase === 'paying') {
      await chrome.action.setBadgeBackgroundColor({ color: INDIGO });
      await chrome.action.setBadgeText({ text: '…' });
      await chrome.action.setTitle({ title: 'Xelt — paying…' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: 'Xelt VPN — not connected' });
    }
  } catch {
    /* action API unavailable during shutdown */
  }
}

async function scheduleAlarms(s: Session): Promise<void> {
  const expiresMs = Date.parse(s.expiresAt);
  await chrome.alarms.create(ALARM_EXPIRE, { when: Math.max(Date.now() + 500, expiresMs) });
  await chrome.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
  await chrome.alarms.clear(ALARM_AUTORENEW);
  if (state.autoRenew) {
    await chrome.alarms.create(ALARM_AUTORENEW, {
      when: Math.max(Date.now() + 1000, expiresMs - AUTORENEW_LEAD_MS),
    });
  }
}

async function clearAlarms(): Promise<void> {
  await Promise.all([ALARM_EXPIRE, ALARM_TICK, ALARM_AUTORENEW].map((a) => chrome.alarms.clear(a)));
}

function notify(id: string, title: string, message: string) {
  try {
    chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      priority: 1,
    });
  } catch {
    /* notifications may be disabled */
  }
}

// ───────────────────────── flows ─────────────────────────

async function connect(minutes: number): Promise<ExtState> {
  await load();
  if (state.phase === 'paying') throw new Error('A payment is already in progress.');
  if (state.phase === 'protected' && state.session) throw new Error('Already protected — use Renew to add time.');
  const { serverUrl: base } = await getSettings();

  await update({ phase: 'paying', busy: 'connect', step: 'Checking server…', error: null, notice: null });
  try {
    await checkHealth(base);

    setStep('Getting price…');
    const pricing = await fetchPricing(base, minutes);
    if (minutes < pricing.minSessionMinutes || minutes > pricing.maxSessionMinutes) {
      throw new Error(`Pick between ${pricing.minSessionMinutes} and ${pricing.maxSessionMinutes} minutes.`);
    }

    setStep('Checking balance…');
    const wallet = await getWallet();
    await preflightBalance(base, wallet.accountAddress, pricing.totalAmount);

    setStep('Signing payment…');
    const signer = await getSigner();
    const sessionId = newSessionId();
    const res = await proxyConnect(
      base,
      signer,
      { sessionId, durationMinutes: minutes, payerPublicKey: wallet.publicKey },
      setStep,
      pricing.totalAmount
    );
    if (!res?.proxy?.host || !res.proxy.port || !res.proxy.password) {
      throw new Error('Server paid response is missing proxy details.');
    }

    setStep('Routing your browser through Xelt…');
    const now = new Date().toISOString();
    const session: Session = {
      sessionId: res.sessionId || sessionId,
      password: res.proxy.password,
      proxy: { scheme: 'http', host: res.proxy.host, port: Number(res.proxy.port) },
      expiresAt: res.expiresAt,
      durationMinutes: res.durationMinutes ?? minutes,
      renewedCount: 0,
      startedAt: now,
      segmentStart: now,
      serverUrl: base,
    };
    setCreds(credsFor(session));
    await applyProxy(session.proxy, base);
    await update({
      phase: 'protected',
      busy: null,
      step: null,
      session,
      lastDuration: minutes,
      notice: `Protected for ${minutes} min.`,
      lastReceipt: {
        action: 'connect',
        minutes,
        txHash: res.transactionHash,
        description: res.pricePaidDescription,
        at: now,
      },
    });
    await scheduleAlarms(session);
    return state;
  } catch (e) {
    await update({ phase: 'idle', busy: null, step: null, error: msg(e) });
    throw e;
  }
}

async function preflightBalance(base: string, account: string, total: number) {
  const bal = await fetchBalance(base, account);
  // Fail open when the balance is unknown; block only when we KNOW it's short.
  if (bal && Number.isFinite(total) && bal.num + 1e-9 < total) {
    throw new Error(
      `Not enough ${bal.symbol}: this costs ${total} ${bal.symbol} but your payment account ` +
        `(${shortAddr(account, 8, 6)}) holds ${bal.balance}. Fund this account with ${bal.symbol} and try again.`
    );
  }
}

async function renew(minutes: number, fromAlarm = false): Promise<ExtState> {
  await load();
  const s = state.session;
  if (state.phase !== 'protected' || !s) throw new Error('No active session to renew.');
  if (state.busy) throw new Error('Another action is in progress.');
  const base = s.serverUrl;

  await update({ busy: 'renew', step: 'Getting price…', error: null, notice: null });
  try {
    const pricing = await fetchPricing(base, minutes);
    setStep('Checking balance…');
    const wallet = await getWallet();
    await preflightBalance(base, wallet.accountAddress, pricing.totalAmount);

    setStep('Signing payment…');
    const signer = await getSigner();
    const res = await proxyRenew(base, signer, { sessionId: s.sessionId, durationMinutes: minutes }, setStep, pricing.totalAmount);
    const now = new Date().toISOString();
    const session: Session = {
      ...s,
      expiresAt: res.expiresAt,
      durationMinutes: s.durationMinutes + minutes,
      renewedCount: res.renewedCount ?? s.renewedCount + 1,
      segmentStart: now,
    };
    await update({
      session,
      busy: null,
      step: null,
      lastDuration: minutes,
      notice: `+${minutes} min added${fromAlarm ? ' (auto-renew)' : ''}.`,
      lastReceipt: { action: 'renew', minutes, txHash: res.transactionHash, description: res.pricePaidDescription, at: now },
    });
    await scheduleAlarms(session);
    return state;
  } catch (e) {
    await update({ busy: null, step: null, error: msg(e) });
    throw e;
  }
}

async function disconnect(): Promise<ExtState> {
  await load();
  const s = state.session;
  await update({ busy: 'disconnect', step: 'Disconnecting…', error: null });
  if (s) {
    try {
      await proxyDisconnect(s.serverUrl, s.sessionId, s.password);
    } catch {
      /* best effort — the session still expires server-side */
    }
  }
  await teardown();
  return update({ phase: 'idle', busy: null, step: null, session: null, notice: 'Disconnected. Your browser is going direct again.' });
}

async function teardown() {
  setCreds(null);
  await clearAlarms();
  await clearProxy().catch(() => {});
}

async function expire(reason: 'time' | 'server' = 'time'): Promise<void> {
  await load();
  if (!state.session) return;
  await teardown();
  await update({
    phase: 'expired',
    busy: null,
    step: null,
    session: null,
    notice: reason === 'time' ? 'Your Xelt time is up. Buy more minutes to reconnect.' : 'The server ended this session.',
  });
  notify(
    'xelt-expired',
    reason === 'time' ? 'Your Xelt time is up' : 'Xelt session ended',
    reason === 'time'
      ? 'Your browser is going direct again. Open Xelt to buy more minutes.'
      : 'The Xelt server ended your session. Your browser is going direct again.'
  );
}

/** On every SW wake: make chrome.proxy + alarms match stored state. */
async function reconcile(): Promise<void> {
  await load();
  if (state.phase === 'paying') {
    await update({
      phase: 'idle',
      busy: null,
      step: null,
      error: 'The last payment was interrupted. If it settled, check the receipt; otherwise try again.',
    });
  } else if (state.busy) {
    await update({ busy: null, step: null });
  }
  const s = state.session;
  if (s) {
    if (Date.parse(s.expiresAt) <= Date.now()) {
      await expire('time');
      return;
    }
    setCreds(credsFor(s));
    await applyProxy(s.proxy, s.serverUrl);
    if (state.phase !== 'protected') await update({ phase: 'protected' });
    await scheduleAlarms(s);
  } else {
    if (state.phase === 'protected') await update({ phase: 'idle' });
    // Never leave a stale proxy we set behind.
    try {
      const cur = (await chrome.proxy.settings.get({})) as unknown as { levelOfControl?: string };
      if (cur.levelOfControl === 'controlled_by_this_extension') await clearProxy();
    } catch {
      /* ignore */
    }
    await clearAlarms();
  }
  await updateBadge();
}

// ───────────────────────── misc handlers ─────────────────────────

async function exitIp(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch('https://api.ipify.org?format=json', { cache: 'no-store', signal: controller.signal });
    const j = (await r.json()) as { ip?: string };
    return j.ip ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let firstInactiveAt: number | null = null;

async function sessionStats() {
  await load();
  const s = state.session;
  if (!s) return { active: false };
  const stats = await proxySessionStats(s.serverUrl, s.sessionId, s.password);
  // "Inactive" answers spanning ≥4s before we tear down, so a
  // transient server hiccup doesn't kill a paid session.
  if (!stats.active && Date.parse(s.expiresAt) > Date.now() + 5000 && state.phase === 'protected' && !state.busy) {
    if (firstInactiveAt == null) firstInactiveAt = Date.now();
    else if (Date.now() - firstInactiveAt >= 4000) {
      firstInactiveAt = null;
      await expire('server');
    }
  } else {
    firstInactiveAt = null;
  }
  return stats;
}

async function handle(req: Request): Promise<unknown> {
  switch (req.type) {
    case 'getState':
      await load();
      return state;
    case 'getWallet':
      return getWallet();
    case 'getBalance': {
      const [{ serverUrl }, w] = await Promise.all([getSettings(), getWallet()]);
      return fetchBalance(serverUrl, w.accountAddress);
    }
    case 'getPricing': {
      const { serverUrl } = await getSettings();
      return fetchPricing(serverUrl, req.minutes);
    }
    case 'health': {
      const { serverUrl } = await getSettings();
      await checkHealth(serverUrl);
      return { ok: true, serverUrl };
    }
    case 'connect':
      return connect(req.minutes);
    case 'renew':
      return renew(req.minutes);
    case 'disconnect':
      return disconnect();
    case 'setAutoRenew': {
      await update({ autoRenew: req.enabled });
      if (state.session) await scheduleAlarms(state.session);
      return state;
    }
    case 'sessionStats':
      return sessionStats();
    case 'exitIp':
      return exitIp();
    case 'dismiss':
      await load();
      return update({ error: null, notice: null, phase: state.phase === 'expired' ? 'idle' : state.phase });
    case 'resetWallet':
      await load();
      if (state.session || state.phase === 'paying') throw new Error('Disconnect before resetting the wallet.');
      return resetWallet();
    case 'getSettings':
      return getSettings();
    case 'setSettings': {
      const cur = await getSettings();
      const next: Settings = { ...cur, ...req.settings };
      next.serverUrl = normalizeBase(next.serverUrl || DEFAULT_SERVER_URL);
      new URL(next.serverUrl); // throws on invalid URL
      await chrome.storage.local.set({ [STORAGE.settings]: next });
      return next;
    }
    default:
      throw new Error(`Unknown request ${(req as { type: string }).type}`);
  }
}

// ───────────────────────── top-level listeners (sync!) ─────────────────────────

registerAuthHandler(async () => {
  await load();
  if (state.session && Date.parse(state.session.expiresAt) > Date.now()) {
    setCreds(credsFor(state.session));
  }
  return getCreds();
});

chrome.runtime.onMessage.addListener((req: Request, _sender, sendResponse) => {
  handle(req).then(
    (data) => sendResponse({ ok: true, data } satisfies Response),
    (e) => sendResponse({ ok: false, error: msg(e) } satisfies Response)
  );
  return true; // async response
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    await load();
    const s = state.session;
    if (alarm.name === ALARM_EXPIRE || alarm.name === ALARM_TICK) {
      if (s && Date.parse(s.expiresAt) <= Date.now() + 1000) {
        await expire('time');
      } else {
        await updateBadge();
      }
    } else if (alarm.name === ALARM_AUTORENEW) {
      if (!state.autoRenew || state.phase !== 'protected' || !s) return;
      try {
        await renew(state.lastDuration || s.durationMinutes || 5, true);
        notify('xelt-renewed', 'Xelt auto-renewed', `Added ${state.lastDuration} min to your session.`);
      } catch (e) {
        notify('xelt-renew-failed', 'Xelt auto-renew failed', msg(e));
      }
    }
  })();
});

chrome.proxy.onProxyError.addListener((details) => {
  void (async () => {
    await load();
    if (state.phase !== 'protected') return;
    const text = `Proxy error (${details.error}). Pages may not load — check the Xelt server, or Disconnect to browse directly.`;
    if (state.error !== text) await update({ error: text });
  })();
});

chrome.runtime.onStartup.addListener(() => void reconcile());
chrome.runtime.onInstalled.addListener(() => {
  void reconcile();
  void getWallet().catch(() => {}); // create the wallet on install
});

// Every SW wake: reconcile proxy/alarms with persisted state.
void reconcile();

// ───────────────────────── test hook (used by scripts/e2e-smoke.mjs) ─────────────────────────

/** Proves casper-js-sdk + the x402 Casper exact scheme run inside this SW. */
async function selfTest() {
  const wallet = await getWallet();
  const signer = await getSigner();
  const digest = crypto.getRandomValues(new Uint8Array(32));
  const sig = await signer.signEIP712(digest);
  const scheme = new ExactCasperScheme(signer as never);
  const payload = await scheme.createPaymentPayload(2, {
    scheme: 'exact',
    network: 'casper:casper-test',
    amount: '12500000000',
    asset: 'ab'.repeat(32),
    payTo: '00' + 'cd'.repeat(32),
    maxTimeoutSeconds: 300,
    extra: { name: 'X402', version: '1' },
  } as never);
  const p = payload.payload as { signature: string; publicKey: string; authorization: { from: string } };
  return {
    wallet,
    rawSignatureBytes: sig.length,
    rawSignatureAlgoByte: sig[0],
    x402Signature: p.signature,
    x402SignatureHexLen: p.signature.length,
    x402From: p.authorization.from,
    x402PublicKey: p.publicKey,
  };
}

/**
 * Hits POST /proxy/connect WITHOUT paying: expects 402 + PAYMENT-REQUIRED, then
 * signs a payload against the server's real requirements (never sent — no charge).
 */
async function probe402() {
  const { serverUrl: base } = await getSettings();
  const wallet = await getWallet();
  const r = await fetch(`${base}/proxy/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: newSessionId(), durationMinutes: 1, payerPublicKey: wallet.publicKey }),
  });
  const header = r.headers.get('payment-required');
  let required: any = null;
  if (header) {
    try {
      required = JSON.parse(atob(header));
    } catch {
      required = null;
    }
  }
  let signedPayload: unknown = null;
  const req = required?.accepts?.[0];
  if (req) {
    const scheme = new ExactCasperScheme((await getSigner()) as never);
    const p = await scheme.createPaymentPayload(required.x402Version ?? 2, req);
    signedPayload = { signatureHexLen: (p.payload as any).signature.length, from: (p.payload as any).authorization.from };
  }
  return { status: r.status, hasPaymentRequired: !!header, accepts: required?.accepts, signedPayload };
}

/** Test-only: render a UI state without paying (does NOT touch chrome.proxy). */
async function previewState(patch: Partial<ExtState>) {
  await load();
  state = { ...state, ...patch };
  await chrome.storage.local.set({ [STORAGE.state]: state });
  return state;
}

(globalThis as any).__xelt = { selfTest, probe402, previewState, getWallet, getState: () => load().then(() => state) };
