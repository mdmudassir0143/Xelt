import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EXPLORER,
  INITIAL_STATE,
  STORAGE,
  formatBytes,
  formatRemaining,
  send,
  shortAddr,
  type Balance,
  type ExtState,
  type Pricing,
  type SessionStats,
  type WalletInfo,
} from '../shared/types';

const PRESETS = [1, 5, 15, 30, 60];

function Logo() {
  return (
    <div className="logo">
      <div className="logo-badge" aria-hidden>
        <div className="logo-dot-sun" />
        <div className="logo-dot-pink" />
      </div>
      <span className="logo-word">XELT</span>
    </div>
  );
}

function Ring({ secondsLeft, totalSeconds }: { secondsLeft: number; totalSeconds: number }) {
  const r = 40;
  const c = 2 * Math.PI * (r - 5);
  const frac = totalSeconds > 0 ? Math.min(1, Math.max(0, secondsLeft / totalSeconds)) : 0;
  const danger = secondsLeft <= 30;
  return (
    <div className="ring" role="timer" aria-label={`${formatRemaining(secondsLeft)} left`}>
      <svg width="92" height="92" viewBox="0 0 92 92">
        <circle cx="46" cy="46" r={r} fill="var(--paper)" stroke="var(--ink)" strokeWidth="2" />
        <circle cx="46" cy="46" r={r - 5} fill="none" stroke="var(--paper-2)" strokeWidth="7" />
        <circle
          className="ring-arc"
          cx="46"
          cy="46"
          r={r - 5}
          fill="none"
          stroke={danger ? 'var(--red)' : 'var(--green)'}
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
        />
      </svg>
      <div className="ring-center">
        <span className={`ring-time${danger ? ' danger' : ''}`}>{formatRemaining(secondsLeft)}</span>
        <span className="ring-cap">left</span>
      </div>
    </div>
  );
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function friendly(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function App() {
  const [state, setState] = useState<ExtState>(INITIAL_STATE);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [balance, setBalance] = useState<Balance | null | undefined>(undefined);
  const [balLoading, setBalLoading] = useState(false);
  const [minutes, setMinutes] = useState(5);
  const [pricing, setPricing] = useState<Pricing | null>(null);
  const [limits, setLimits] = useState<{ min: number; max: number }>({ min: 1, max: 60 });
  const [serverOk, setServerOk] = useState<boolean | null>(null);
  const [serverMsg, setServerMsg] = useState<string | null>(null);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [exitIp, setExitIp] = useState<string | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const minutesInit = useRef(false);

  const session = state.session;
  const protectedNow = state.phase === 'protected' && !!session;
  const now = useNow(protectedNow);
  const secsLeft = session ? Math.max(0, Math.floor((Date.parse(session.expiresAt) - now) / 1000)) : 0;
  const segTotal = session
    ? Math.max(1, Math.floor((Date.parse(session.expiresAt) - Date.parse(session.segmentStart)) / 1000))
    : 1;

  // ── state sync with the background worker ──
  useEffect(() => {
    send<ExtState>({ type: 'getState' }).then(setState).catch(() => {});
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[STORAGE.state]?.newValue) {
        setState({ ...INITIAL_STATE, ...(changes[STORAGE.state].newValue as ExtState) });
      }
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);

  useEffect(() => {
    if (!minutesInit.current && state.lastDuration) {
      minutesInit.current = true;
      setMinutes(state.lastDuration);
    }
  }, [state.lastDuration]);

  const refreshBalance = useCallback(async () => {
    setBalLoading(true);
    try {
      setBalance(await send<Balance | null>({ type: 'getBalance' }));
    } catch {
      setBalance(null);
    } finally {
      setBalLoading(false);
    }
  }, []);

  const checkServer = useCallback(async () => {
    try {
      await send({ type: 'health' });
      setServerOk(true);
      setServerMsg(null);
    } catch (e) {
      setServerOk(false);
      setServerMsg(friendly(e));
    }
  }, []);

  useEffect(() => {
    send<WalletInfo>({ type: 'getWallet' }).then(setWallet).catch((e) => setLocalErr(friendly(e)));
    void checkServer();
    void refreshBalance();
  }, [checkServer, refreshBalance]);

  // live price for the selected duration
  useEffect(() => {
    let cancelled = false;
    send<Pricing>({ type: 'getPricing', minutes })
      .then((p) => {
        if (cancelled) return;
        setPricing(p);
        setLimits({ min: p.minSessionMinutes, max: p.maxSessionMinutes });
      })
      .catch(() => !cancelled && setPricing(null));
    return () => {
      cancelled = true;
    };
  }, [minutes, serverOk]);

  // session stats + exit IP while protected
  useEffect(() => {
    if (!protectedNow) {
      setStats(null);
      setExitIp(undefined);
      return;
    }
    let alive = true;
    const poll = () =>
      send<SessionStats>({ type: 'sessionStats' })
        .then((s) => alive && setStats(s))
        .catch(() => {});
    void poll();
    const t = setInterval(poll, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [protectedNow, session?.sessionId]);

  const refreshExitIp = useCallback(async () => {
    setExitIp(undefined);
    try {
      setExitIp(await send<string | null>({ type: 'exitIp' }));
    } catch {
      setExitIp(null);
    }
  }, []);

  useEffect(() => {
    if (protectedNow) void refreshExitIp();
  }, [protectedNow, session?.sessionId, refreshExitIp]);

  // refresh balance after a payment lands
  const receiptAt = state.lastReceipt?.at;
  useEffect(() => {
    if (receiptAt) void refreshBalance();
  }, [receiptAt, refreshBalance]);

  const presets = useMemo(() => PRESETS.map((m) => ({ m, ok: m >= limits.min && m <= limits.max })), [limits]);
  const symbol = balance?.symbol ?? 'WCSPR';
  const price = pricing && Number.isFinite(pricing.totalAmount) ? pricing.totalAmount : null;
  const perMin = price != null && pricing ? price / pricing.durationMinutes : null;
  const needsFunding = balance != null && price != null && balance.num + 1e-9 < price;
  const busy = state.phase === 'paying' || state.busy != null;

  const act = async (fn: () => Promise<unknown>) => {
    setLocalErr(null);
    try {
      await fn();
    } catch {
      /* the background stores the error in state.error */
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard blocked */
    }
  };

  const error = state.error ?? localErr;
  const offline = serverOk === false;

  return (
    <div className="app">
      <header className="header">
        <Logo />
        <div className="header-right">
          {offline && (
            <span className="offline-chip" title={serverMsg ?? ''}>
              <span className="dot" /> offline
            </span>
          )}
          <span className="net-badge">Casper Testnet</span>
          <button className="icon-btn" title="Settings" aria-label="Settings" onClick={() => chrome.runtime.openOptionsPage()}>
            ⚙
          </button>
        </div>
      </header>

      <div className="body">
        {/* ── status ── */}
        <section className="card" aria-live="polite">
          {protectedNow && session ? (
            <>
              <div className="hero on">
                <Ring secondsLeft={secsLeft} totalSeconds={segTotal} />
                <div className="hero-text">
                  <span className="label green">Protected</span>
                  <span className="hero-title">Traffic via Xelt</span>
                  <span className="hero-sub">
                    {state.busy === 'renew' && state.step
                      ? state.step
                      : `Ends at ${new Date(session.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                  </span>
                </div>
              </div>
              <div className="stats">
                <div className="stat">
                  <span className="stat-label">Exit IP</span>
                  <span className="stat-value accent" title="Click to refresh" onClick={refreshExitIp} style={{ cursor: 'pointer' }}>
                    {exitIp === undefined ? '…' : exitIp ?? 'unknown'}
                  </span>
                </div>
                <div className="stat">
                  <span className="stat-label">Data ↑ / ↓</span>
                  <span className="stat-value">
                    {stats?.bytesUp != null ? `${formatBytes(stats.bytesUp)} / ${formatBytes(stats.bytesDown)}` : '—'}
                  </span>
                </div>
                <div className="stat">
                  <span className="stat-label">Paid</span>
                  <span className="stat-value">{session.durationMinutes} min</span>
                </div>
              </div>
            </>
          ) : state.phase === 'paying' ? (
            <div className="hero paying">
              <div className="spinner" aria-hidden />
              <div className="hero-text">
                <span className="label">Paying</span>
                <span className="hero-title">Buying {minutes} min…</span>
                <span className="hero-sub">{state.step ?? 'Working…'}</span>
              </div>
            </div>
          ) : (
            <div className={`hero${state.phase === 'expired' ? ' expired' : ''}`}>
              <div className="shield" aria-hidden>
                <svg width="28" height="32" viewBox="0 0 28 32" fill="none">
                  <path d="M14 2 3 6v9c0 7 4.6 12.4 11 15 6.4-2.6 11-8 11-15V6L14 2Z" stroke="#0a0a0a" strokeWidth="2.4" strokeLinejoin="round" />
                  <path d="M14 11v6" stroke="#0a0a0a" strokeWidth="2.4" strokeLinecap="round" />
                  <circle cx="14" cy="21.5" r="1.6" fill="#0a0a0a" />
                </svg>
              </div>
              <div className="hero-text">
                <span className="label ink">{state.phase === 'expired' ? 'Time is up' : 'Not protected'}</span>
                <span className="hero-title">{state.phase === 'expired' ? 'Session ended' : 'Disconnected'}</span>
                <span className="hero-sub">Buy VPN time by the minute. Pay only for the time you use.</span>
              </div>
            </div>
          )}
        </section>

        {/* ── banners ── */}
        {error && (
          <div className="banner error" role="alert">
            <div className="banner-body">
              <span>{error}</span>
              {/fund|enough/i.test(error) && wallet && (
                <div>
                  <button className="mini-btn sun" onClick={() => copy(wallet.accountAddress)}>
                    {copied ? 'Copied!' : 'Copy pay-from address'}
                  </button>
                </div>
              )}
            </div>
            <button className="x" aria-label="Dismiss" onClick={() => act(() => send({ type: 'dismiss' }))}>
              ×
            </button>
          </div>
        )}
        {!error && state.notice && (
          <div className="banner ok">
            <span>{state.notice}</span>
            <button className="x" aria-label="Dismiss" onClick={() => act(() => send({ type: 'dismiss' }))}>
              ×
            </button>
          </div>
        )}
        {offline && !error && (
          <div className="banner info">
            <div className="banner-body">
              <span>
                <b>Start the Xelt server.</b> {serverMsg?.replace(/^Can't reach the Xelt server at \S+ /, '')}
              </span>
              <div>
                <button className="mini-btn" onClick={checkServer}>
                  Retry
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── duration picker ── */}
        <section className="card">
          <div className="card-head">
            <span className="label">{protectedNow ? 'Add time' : 'Buy time'}</span>
            <span className="per-min">{perMin != null ? `${perMin} ${symbol} / min` : ''}</span>
          </div>
          <div className="picker">
            <div className="chips" role="radiogroup" aria-label="Minutes">
              {presets.map(({ m, ok }) => (
                <button
                  key={m}
                  role="radio"
                  aria-checked={minutes === m}
                  className={`chip${minutes === m ? ' sel' : ''}`}
                  disabled={!ok || busy}
                  onClick={() => setMinutes(m)}
                >
                  {m}
                  <small>MIN</small>
                </button>
              ))}
            </div>
            <div className="price-row">
              <span className="price">
                {price != null ? price : '…'}
                <small>{symbol}</small>
              </span>
              <span className="per-min">for {minutes} min</span>
            </div>
            {protectedNow ? (
              <div className="btn-row">
                <button className="btn accent" disabled={busy || offline} onClick={() => act(() => send({ type: 'renew', minutes }))}>
                  {state.busy === 'renew' ? 'Paying…' : `Renew +${minutes} min`}
                </button>
                <button className="btn danger" disabled={busy} onClick={() => act(() => send({ type: 'disconnect' }))}>
                  {state.busy === 'disconnect' ? 'Stopping…' : 'Disconnect'}
                </button>
              </div>
            ) : (
              <button
                className="btn-action"
                disabled={busy || offline || needsFunding}
                onClick={() => act(() => send({ type: 'connect', minutes }))}
              >
                {state.phase === 'paying'
                  ? 'Paying…'
                  : needsFunding
                    ? 'Fund wallet to connect'
                    : `Pay ${price ?? '…'} ${symbol} · Connect`}
              </button>
            )}
          </div>
          <div className="toggle-row" style={{ borderTop: '2px solid var(--ink)' }}>
            <div className="toggle-text">
              <span className="toggle-title">Auto-renew</span>
              <span className="toggle-sub">Buy another {state.lastDuration || minutes} min ~60s before time runs out</span>
            </div>
            <button
              className={`switch${state.autoRenew ? ' on' : ''}`}
              role="switch"
              aria-checked={state.autoRenew}
              aria-label="Auto-renew"
              onClick={() => act(() => send({ type: 'setAutoRenew', enabled: !state.autoRenew }))}
            />
          </div>
        </section>

        {/* ── wallet ── */}
        <section className="card">
          <div className="card-head">
            <div className="acct-addr-col">
              <span className="label">{symbol} · Pay-from wallet</span>
              <span className="addr" title={wallet?.accountAddress}>
                {wallet ? shortAddr(wallet.accountAddress, 8, 6) : 'creating…'}
              </span>
            </div>
            <div className="ico-row">
              <button className="ico" title={copied ? 'Copied!' : 'Copy address'} aria-label="Copy address" disabled={!wallet} onClick={() => wallet && copy(wallet.accountAddress)}>
                {copied ? '✓' : '⧉'}
              </button>
              <a
                className="ico"
                title="View on cspr.live"
                aria-label="View on cspr.live"
                href={wallet ? `${EXPLORER}/account/${wallet.publicKey}` : undefined}
                target="_blank"
                rel="noreferrer"
              >
                ↗
              </a>
            </div>
          </div>
          <div className="bal-row">
            <span className="label ink">Balance</span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="bal">
                {balance === undefined || balLoading ? '…' : balance ? balance.balance : '?'}
                <span className="bal-unit">{symbol}</span>
              </span>
              <button className="ico" title="Refresh balance" aria-label="Refresh balance" onClick={refreshBalance} disabled={balLoading}>
                ↻
              </button>
            </span>
          </div>
          {(needsFunding || (balance != null && balance.num === 0)) && (
            <div className="acct-status">
              <b>Fund this account with {symbol} to pay.</b> Send {symbol} to the pay-from address above
              {price != null ? ` (this session costs ${price} ${symbol})` : ''}.
              <div className="actions">
                <button className="mini-btn sun" onClick={() => wallet && copy(wallet.accountAddress)}>
                  {copied ? 'Copied!' : 'Copy address'}
                </button>
              </div>
            </div>
          )}
        </section>

        {/* ── receipt ── */}
        {state.lastReceipt && (
          <section className="card">
            <div className="receipt">
              <div className="receipt-main">
                <span className="label ink">Last payment</span>
                <span className="receipt-title">
                  {state.lastReceipt.action === 'renew' ? 'Renewed' : 'Connected'} · {state.lastReceipt.minutes} min
                </span>
                <span className="receipt-sub">
                  {new Date(state.lastReceipt.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
                  {state.lastReceipt.txHash ? ` · ${shortAddr(state.lastReceipt.txHash, 8, 6)}` : ''}
                </span>
              </div>
              {state.lastReceipt.txHash ? (
                <a className="mini-btn" href={`${EXPLORER}/transaction/${state.lastReceipt.txHash}`} target="_blank" rel="noreferrer">
                  cspr.live ↗
                </a>
              ) : (
                <span className="receipt-sub">no tx hash</span>
              )}
            </div>
          </section>
        )}
      </div>

      <footer className="footer">
        <span>x402 · pay per minute</span>
        <button className="link-btn" onClick={() => chrome.runtime.openOptionsPage()}>
          Settings
        </button>
      </footer>
    </div>
  );
}
