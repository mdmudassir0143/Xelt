import { useState, useEffect, useCallback, useRef } from "react";
import { tauriInvokeSafe, tauriListenSafe, probeTauriIpc } from "./utils/tauriBridge";
import type { SessionStatus } from "./utils/x402Vpn";
import AccountCard from "./components/AccountCard";
import { openReceipt } from "./utils/system";

const SERVER_IP = import.meta.env.VITE_SERVER_IP || "127.0.0.1";
const SESSION_MINUTES = Number(import.meta.env.VITE_SESSION_MINUTES || "5");
// 'cloud' = CSPR.cloud facilitator + app-managed Casper key (pay in-app);
// 'local' = original browser Casper Wallet + native CSPR.
const PAYMENT_MODE = (import.meta.env.VITE_PAYMENT_MODE || "cloud").toLowerCase();

type VpnStatus = "disconnected" | "connecting" | "connected" | "disconnecting" | "error";

interface ConnectedInfo {
  assigned_ip: string;
  server_endpoint: string;
  wallet_address: string;
  gateway_balance: string;
}

interface VpnStateEvent {
  status: VpnStatus;
  assigned_ip: string | null;
  error: string | null;
}

interface HealthEvent {
  connected: boolean;
  process_alive: boolean;
  handshake_age_secs: number | null;
}

interface PaymentCompleteEvent {
  server_public_key: string;
  endpoint: string;
  assigned_ip: string;
  expires_at: string | null;
  wallet_address: string;
}

type ConnectPhase = "paying" | "tunnel" | "renew" | null;
type SessionAction = "clear" | "renew" | null;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

/** Format a seconds-remaining value as "Xm Ys" (e.g. 246 → "4m 06s"). */
function formatRemaining(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}m ${sec.toString().padStart(2, "0")}s`;
}

/** Format an ISO expiry timestamp as a local clock time (e.g. "4:08 AM"). */
function formatExpiry(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export default function App() {
  const [tauriReady, setTauriReady] = useState<boolean | null>(null);
  const [connectPhase, setConnectPhase] = useState<ConnectPhase>(null);
  const [status, setStatus] = useState<VpnStatus>("disconnected");
  const [assignedIp, setAssignedIp] = useState<string | null>(null);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [balance, setBalance] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthEvent | null>(null);
  const [sessionInfo, setSessionInfo] = useState<SessionStatus | null>(null);
  const [renewModalOpen, setRenewModalOpen] = useState(false);
  const [renewMinutes, setRenewMinutes] = useState(SESSION_MINUTES);
  const [renewPrice, setRenewPrice] = useState<string | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [connectMinutes, setConnectMinutes] = useState(SESSION_MINUTES);
  const [connectPrice, setConnectPrice] = useState<string | null>(null);
  const [sessionAction, setSessionAction] = useState<SessionAction>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [sudoReady, setSudoReady] = useState<boolean | null>(null);
  const [publicIpBefore, setPublicIpBefore] = useState<string | null>(null);
  const [publicIpAfter, setPublicIpAfter] = useState<string | null>(null);
  const [publicIpLoading, setPublicIpLoading] = useState(false);
  // Cloud mode: the app-managed Casper account you fund with the X402 token.
  const [casperAccount, setCasperAccount] = useState<string | null>(null);
  // Its public key — the canonical id cspr.live resolves (the 00+hash address 400s).
  const [casperPubKey, setCasperPubKey] = useState<string | null>(null);
  // Cloud mode: live X402 balance of that pay-from account (display + preflight).
  const [x402Bal, setX402Bal] = useState<{ balance: string; num: number; symbol: string } | null>(
    null
  );
  // Cloud mode: payee + default-session price (for the account card + funding gate).
  const [payee, setPayee] = useState<string | null>(null);
  const [sessionPrice, setSessionPrice] = useState<number | null>(null);
  // False when a session-status poll can't reach the payment server (tunnel killed
  // egress). We keep showing the session so RENEW never disappears.
  const [serverReachable, setServerReachable] = useState(true);
  // Ticks every second so the countdown is live (server only polls every few seconds).
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Tracks whether the in-flight browser payment is a connect or a renew.
  const pendingActionRef = useRef<"connect" | "renew">("connect");
  // Guards against starting the tunnel twice (browser callback + polling can both fire).
  const tunnelStartedRef = useRef(false);
  // Minutes of the in-flight renew, so we can show "X min added" on completion.
  const pendingRenewMinutesRef = useRef(0);
  // Guards the auto-disconnect-on-expiry so it only fires once per session.
  const expiredHandledRef = useRef(false);

  // Live seconds remaining: derive from the session expiry + the 1s tick so the
  // timer counts down smoothly and we can detect the exact end.
  const expiresMs = sessionInfo?.expiresAt ? Date.parse(sessionInfo.expiresAt) : null;
  const secondsLeft =
    expiresMs != null && !Number.isNaN(expiresMs)
      ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000))
      : sessionInfo?.secondsRemaining ?? null;

  useEffect(() => {
    let cancelled = false;
    probeTauriIpc().then((ok) => {
      if (!cancelled) setTauriReady(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Cloud mode: load the app's Casper payment account (shown so you can fund it).
  useEffect(() => {
    if (tauriReady !== true || PAYMENT_MODE !== "cloud") return;
    let cancelled = false;
    import("./utils/casperKey")
      .then(({ getCasperAccount }) => getCasperAccount())
      .then((acct) => {
        if (cancelled) return;
        setCasperAccount(acct.accountAddress);
        setCasperPubKey(acct.publicKey);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tauriReady]);

  const refreshPublicIp = useCallback(async (target: "before" | "after") => {
    setPublicIpLoading(true);
    try {
      const { fetchPublicIp } = await import("./utils/publicIp");
      const ip = await fetchPublicIp();
      if (target === "before") setPublicIpBefore(ip);
      else setPublicIpAfter(ip);
    } catch {
      if (target === "before") setPublicIpBefore(null);
      else setPublicIpAfter(null);
    } finally {
      setPublicIpLoading(false);
    }
  }, []);

  const refreshSessionStatus = useCallback(async () => {
    if (tauriReady !== true) return;
    try {
      const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
      const { fetchSessionStatus, clearCachedApiBase } = await import("./utils/x402Vpn");
      let info: SessionStatus;
      try {
        info = await fetchSessionStatus(wgPubkey, SERVER_IP);
      } catch {
        // The cached API base can go stale once the tunnel changes routes (e.g. a
        // LAN IP that's now tunneled). Loopback stays reachable — re-probe and retry
        // once before we ever flag the server as offline.
        clearCachedApiBase();
        info = await fetchSessionStatus(wgPubkey, SERVER_IP);
      }
      setServerReachable(true);
      setSessionInfo(info.active ? info : null); // server is source of truth on success
    } catch {
      // Still couldn't reach the payment server. Do NOT wipe an active session:
      // that would hide the countdown and RENEW. The local-expiry effect still
      // ends the session when its countdown hits 0.
      setServerReachable(false);
    }
  }, [tauriReady]);

  // Cloud mode: refresh the pay-from account's X402 balance (leaves last-known on error).
  const refreshX402Balance = useCallback(async () => {
    if (PAYMENT_MODE !== "cloud" || !casperAccount) return;
    try {
      const { fetchX402Balance } = await import("./utils/x402Vpn");
      const b = await fetchX402Balance(casperAccount, SERVER_IP);
      if (b) setX402Bal({ balance: b.balance, num: Number(b.balance), symbol: b.symbol });
    } catch {
      /* keep the last-known balance */
    }
  }, [casperAccount]);

  // Load the X402 balance once the pay-from account is known, then poll lightly.
  useEffect(() => {
    if (PAYMENT_MODE !== "cloud" || !casperAccount) return;
    void refreshX402Balance();
    const id = setInterval(refreshX402Balance, 30000);
    return () => clearInterval(id);
  }, [casperAccount, refreshX402Balance]);

  // Cloud mode: fetch payee + the default-session price once (account card funding
  // gate + transaction card). Fails open — the card just shows less detail.
  useEffect(() => {
    if (PAYMENT_MODE !== "cloud" || !casperAccount) return;
    let cancelled = false;
    void (async () => {
      const { fetchServerInfo, fetchPricing } = await import("./utils/x402Vpn");
      const [info, quote] = await Promise.all([
        fetchServerInfo(SERVER_IP),
        fetchPricing(SESSION_MINUTES, SERVER_IP).catch(() => null),
      ]);
      if (cancelled) return;
      if (info?.receiver) setPayee(info.receiver);
      const total = quote ? Number(quote.totalAmount) : NaN;
      if (Number.isFinite(total)) setSessionPrice(total);
    })();
    return () => {
      cancelled = true;
    };
  }, [casperAccount]);

  const startTunnel = useCallback(
    async (reg: PaymentCompleteEvent) => {
      setConnectPhase("tunnel");
      setStatus("connecting");
      if (!publicIpBefore) await refreshPublicIp("before");

      const info = await withTimeout(
        tauriInvokeSafe<ConnectedInfo>("connect_paid", {
          registration: {
            server_public_key: reg.server_public_key,
            endpoint: reg.endpoint,
            assigned_ip: reg.assigned_ip.includes("/") ? reg.assigned_ip : `${reg.assigned_ip}/32`,
            expires_at: reg.expires_at,
          },
          serverIp: SERVER_IP,
          walletAddress: reg.wallet_address,
        }),
        45_000,
        "VPN setup timed out. In Terminal run: sudo -v (enter Mac password), then click CONNECT again."
      );

      setAssignedIp(info.assigned_ip);
      setWalletAddress(info.wallet_address);
      setBalance(info.gateway_balance);
      setStatus("connected");
      setConnectPhase(null);
      await refreshPublicIp("after");
    },
    [publicIpBefore, refreshPublicIp]
  );

  const disconnectTunnel = useCallback(
    async (reason?: "expired") => {
      setConnectPhase(null);
      tunnelStartedRef.current = false;
      setStatus("disconnecting");
      try {
        await tauriInvokeSafe("disconnect");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      setStatus("disconnected");
      setAssignedIp(null);
      setHealth(null);
      setPublicIpAfter(null);
      if (reason === "expired") {
        // Session ran out — drop it so the button reverts to CONNECT.
        setSessionInfo(null);
      } else {
        // Manual disconnect with time left — keep the session so the user can
        // RE-CONNECT without paying again.
        setError(null);
        setSuccessMessage(null);
        refreshSessionStatus();
      }
      refreshPublicIp("before");
    },
    [refreshPublicIp, refreshSessionStatus]
  );

  // VPN status + health events from the tunnel manager.
  useEffect(() => {
    if (tauriReady !== true) return;

    tauriInvokeSafe<VpnStatus>("get_status")
      .then((s) => {
        setStatus(s);
        if (s !== "connecting") setConnectPhase(null);
      })
      .catch(() => {});

    const unsubs: Array<() => void> = [];

    tauriListenSafe<VpnStateEvent>("vpn-state", (payload) => {
      setStatus(payload.status);
      if (payload.assigned_ip) setAssignedIp(payload.assigned_ip);
      if (payload.status === "error") {
        setConnectPhase(null);
        if (payload.error) setError(payload.error);
      }
      if (payload.status === "disconnected" || payload.status === "error") {
        setConnectPhase(null);
      }
      if (payload.status === "disconnected") {
        setAssignedIp(null);
        setHealth(null);
      }
      if (payload.status === "connecting") setError(null);
      if (payload.status === "connected") {
        setConnectPhase(null);
        setError(null);
      }
    }).then((unsub) => unsubs.push(unsub));

    tauriListenSafe<HealthEvent>("vpn-health", (payload) => {
      setHealth(payload);
    }).then((unsub) => unsubs.push(unsub));

    return () => {
      unsubs.forEach((fn) => fn());
    };
  }, [tauriReady]);

  // Browser-signing payment results.
  useEffect(() => {
    if (tauriReady !== true) return;
    const unsubs: Array<() => void> = [];

    tauriListenSafe<PaymentCompleteEvent>("payment-complete", (reg) => {
      if (pendingActionRef.current === "renew") {
        setSessionAction(null);
        setConnectPhase(null);
        setRenewModalOpen(false);
        const added = pendingRenewMinutesRef.current;
        setSuccessMessage(added > 0 ? `Session renewed - ${added} min added.` : "Session renewed.");
        refreshSessionStatus();
        return;
      }
      // Capture the real Casper account from the callback even if polling
      // already kicked off the tunnel (so the wallet bar shows the payer).
      if (reg.wallet_address) setWalletAddress(reg.wallet_address);
      if (tunnelStartedRef.current) return; // polling already started it
      tunnelStartedRef.current = true;
      startTunnel(reg).catch((e) => {
        setError(e instanceof Error ? e.message : String(e));
        setStatus("disconnected");
        setConnectPhase(null);
        tunnelStartedRef.current = false;
      });
    }).then((u) => unsubs.push(u));

    tauriListenSafe<string>("payment-error", (msg) => {
      setError(msg);
      setStatus("disconnected");
      setConnectPhase(null);
      setSessionAction(null);
    }).then((u) => unsubs.push(u));

    return () => unsubs.forEach((fn) => fn());
  }, [tauriReady, startTunnel, refreshSessionStatus]);

  useEffect(() => {
    if (tauriReady !== true) {
      setSessionInfo(null);
      return;
    }
    refreshSessionStatus();
    // Poll fast while waiting on a payment so we can auto-start the tunnel as
    // soon as the paid session appears (independent of the browser callback).
    const intervalMs = connectPhase === "paying" ? 2000 : sessionInfo?.active ? 5000 : 30000;
    const id = setInterval(refreshSessionStatus, intervalMs);
    return () => clearInterval(id);
  }, [tauriReady, refreshSessionStatus, sessionInfo?.active, connectPhase]);

  // Reliable handoff: when a paid session is detected while we're waiting on a
  // connect payment, start the tunnel directly from the polled session data.
  // This does not depend on the browser → app HTTP callback (which can fail on
  // macOS loopback/IPv6 quirks), so the app never gets stuck on "PAYING…".
  useEffect(() => {
    if (tauriReady !== true) return;
    if (connectPhase !== "paying" || pendingActionRef.current !== "connect") return;
    if (tunnelStartedRef.current) return;
    if (
      !sessionInfo?.active ||
      !sessionInfo.serverPublicKey ||
      !sessionInfo.endpoint ||
      !sessionInfo.assignedIp
    ) {
      return;
    }
    tunnelStartedRef.current = true;
    setSuccessMessage("Payment detected, VPN tunnel running...");
    startTunnel({
      server_public_key: sessionInfo.serverPublicKey,
      endpoint: sessionInfo.endpoint,
      assigned_ip: sessionInfo.assignedIp.includes("/")
        ? sessionInfo.assignedIp
        : `${sessionInfo.assignedIp}/32`,
      expires_at: sessionInfo.expiresAt ?? null,
      wallet_address: sessionInfo.payerPublicKey ?? "casper",
    }).catch((e) => {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("disconnected");
      setConnectPhase(null);
      tunnelStartedRef.current = false;
    });
  }, [tauriReady, connectPhase, sessionInfo, startTunnel]);

  // Live 1s tick while there's an active session (drives the countdown + expiry).
  useEffect(() => {
    if (status !== "connected" && !sessionInfo?.active) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [status, sessionInfo?.active]);

  // When the session timer reaches zero: auto-disconnect if connected, or just
  // drop the idle session (so the button reverts from RE-CONNECT to CONNECT).
  useEffect(() => {
    if (secondsLeft == null) return;
    if (secondsLeft > 0) {
      expiredHandledRef.current = false; // re-arm after a renew extends the time
      return;
    }
    if (!sessionInfo?.expiresAt) return; // only act when we know the real expiry
    if (expiredHandledRef.current) return;
    expiredHandledRef.current = true;
    if (status === "connected") {
      setSuccessMessage("Session time ended - disconnected.");
      void disconnectTunnel("expired");
    } else {
      setSuccessMessage("Session time ended.");
      setSessionInfo(null);
    }
  }, [status, secondsLeft, sessionInfo, disconnectTunnel]);

  useEffect(() => {
    if (tauriReady !== true) return;
    const check = () =>
      tauriInvokeSafe<boolean>("check_sudo").then(setSudoReady).catch(() => setSudoReady(false));
    check();
    const id = setInterval(check, 15000);
    return () => clearInterval(id);
  }, [tauriReady]);

  useEffect(() => {
    if (!renewModalOpen) return;
    let cancelled = false;
    import("./utils/x402Vpn")
      .then(({ fetchPricing }) => fetchPricing(renewMinutes, SERVER_IP))
      .then((quote) => {
        if (!cancelled) setRenewPrice(quote.priceCSPR ?? null);
      })
      .catch(() => {
        if (!cancelled) setRenewPrice(null);
      });
    return () => {
      cancelled = true;
    };
  }, [renewModalOpen, renewMinutes]);

  useEffect(() => {
    if (!connectModalOpen) return;
    let cancelled = false;
    setConnectPrice(null);
    import("./utils/x402Vpn")
      .then(({ fetchPricing }) => fetchPricing(connectMinutes, SERVER_IP))
      .then((quote) => {
        if (!cancelled) setConnectPrice(quote.priceCSPR ?? null);
      })
      .catch(() => {
        if (!cancelled) setConnectPrice(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connectModalOpen, connectMinutes]);

  useEffect(() => {
    if (tauriReady !== true || status === "connected") return;
    refreshPublicIp("before");
  }, [tauriReady, status, refreshPublicIp]);

  const apiBaseFor = async (): Promise<string> => {
    const { ensureX402ApiBase } = await import("./utils/x402Vpn");
    return ensureX402ApiBase(SERVER_IP);
  };

  const doConnect = async () => {
    if (tauriReady === false) {
      setError("Use the Xelt desktop window (menu bar icon), not a browser tab.");
      return;
    }
    try {
      setError(null);
      setSuccessMessage(null);
      tunnelStartedRef.current = false;
      await tauriInvokeSafe<boolean>("check_sudo").then(setSudoReady).catch(() => {});

      const { fetchServerHealth, fetchSessionStatus } = await import("./utils/x402Vpn");
      const health = await fetchServerHealth(SERVER_IP);
      if (!health.serverReachable || !health.boringtunOk) {
        throw new Error(health.message ?? "VPN backend not ready");
      }

      const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
      const existing = await fetchSessionStatus(wgPubkey, SERVER_IP);

      if (existing.active && existing.serverPublicKey && existing.endpoint && existing.assignedIp) {
        setSuccessMessage("Paid session active - starting VPN tunnel (no new payment).");
        tunnelStartedRef.current = true;
        await startTunnel({
          server_public_key: existing.serverPublicKey,
          endpoint: existing.endpoint,
          assigned_ip: existing.assignedIp.includes("/") ? existing.assignedIp : `${existing.assignedIp}/32`,
          expires_at: existing.expiresAt ?? null,
          wallet_address: existing.payerPublicKey ?? "casper",
        });
        return;
      }

      // No active session → ask for duration + show CSPR cost before signing.
      setConnectMinutes(SESSION_MINUTES);
      setConnectModalOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      setStatus("disconnected");
      setConnectPhase(null);
    }
  };

  const handleConnectConfirm = async () => {
    if (tauriReady !== true) {
      setError("Use the Xelt desktop window (menu bar icon), not a browser tab.");
      return;
    }
    setConnectModalOpen(false);
    setError(null);
    setSuccessMessage(null);
    setConnectPhase("paying");
    pendingActionRef.current = "connect";

    if (PAYMENT_MODE === "cloud") {
      // Pay in-app with the app-managed Casper key (no browser round-trip).
      tunnelStartedRef.current = true; // block the polling auto-start; we drive it here
      try {
        const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
        const { getCasperSigner } = await import("./utils/casperKey");
        const { vpnConnectWithPaymentCloud, fetchX402Balance, fetchPricing } = await import(
          "./utils/x402Vpn"
        );
        const signer = await getCasperSigner();

        // Amount for this session (used by the pre-flight guard + the tx card).
        const required = Number((await fetchPricing(connectMinutes, SERVER_IP))?.totalAmount);

        // Pre-flight: don't ask the facilitator to settle a transfer the pay-from
        // account can't cover — a doomed CEP-18 transfer still burns gas and comes
        // back as the cryptic `User error: 60001` (InsufficientBalance). Fail open
        // if the balance can't be read.
        const bal = await fetchX402Balance(signer.accountAddress(), SERVER_IP);
        if (bal) {
          const held = Number(bal.balance);
          setX402Bal({ balance: bal.balance, num: held, symbol: bal.symbol });
          if (Number.isFinite(required) && held + 1e-9 < required) {
            throw new Error(
              `Not enough ${bal.symbol}: this ${connectMinutes}-min session costs ${required} ${bal.symbol}, ` +
                `but the app's payment account (${shortAddr(signer.accountAddress())}) holds ${bal.balance} ${bal.symbol}. ` +
                `Fund it with ${bal.symbol} and try again.`
            );
          }
        }

        const paid = await vpnConnectWithPaymentCloud(signer, wgPubkey, connectMinutes, SERVER_IP);
        void refreshX402Balance();
        const amountLabel = `${Number.isFinite(required) ? required : ""} ${
          bal?.symbol ?? "X402"
        }`.trim();
        // Open the pay.html-style receipt with all the details (cloud signs in-app,
        // so there's no signing page — this is the equivalent "receipt" view).
        void openReceipt({
          route: "connect",
          amount: amountLabel,
          duration: connectMinutes,
          expires: paid.expiresAt ?? undefined,
          tunnelIp: paid.assigned_ip,
          payee: payee ?? undefined,
          txHash: paid.transactionHash,
        });
        await startTunnel({
          server_public_key: paid.server_public_key,
          endpoint: paid.endpoint,
          assigned_ip: paid.assigned_ip.includes("/") ? paid.assigned_ip : `${paid.assigned_ip}/32`,
          expires_at: paid.expiresAt ?? null,
          wallet_address: signer.accountAddress(),
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setStatus("disconnected");
        setConnectPhase(null);
        tunnelStartedRef.current = false;
      }
      return;
    }

    // Local mode: sign in the system browser with Casper Wallet.
    tunnelStartedRef.current = false;
    try {
      const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
      const apiBase = await apiBaseFor();
      await tauriInvokeSafe("open_payment_browser", {
        wgPub: wgPubkey,
        duration: connectMinutes,
        serverBase: apiBase,
        route: "connect",
      });
      // Continues in the payment-complete / polling auto-start path.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("disconnected");
      setConnectPhase(null);
    }
  };

  const handleClearSession = async () => {
    if (tauriReady !== true) {
      setError("Use the Xelt desktop window (menu bar icon), not a browser tab.");
      return;
    }
    setSessionAction("clear");
    setError(null);
    setSuccessMessage(null);
    try {
      const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
      const { clearServerSession } = await import("./utils/x402Vpn");
      await clearServerSession(wgPubkey, SERVER_IP);
      setSessionInfo(null);
      setSuccessMessage("Server session cleared. You can connect again.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSessionAction(null);
    }
  };

  const handleRenewConfirm = async () => {
    if (tauriReady !== true) {
      setError("Use the Xelt desktop window (menu bar icon), not a browser tab.");
      return;
    }
    setSessionAction("renew");
    setConnectPhase("renew");
    setError(null);
    setSuccessMessage(null);
    pendingActionRef.current = "renew";
    pendingRenewMinutesRef.current = renewMinutes;

    if (PAYMENT_MODE === "cloud") {
      try {
        const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
        const { getCasperSigner } = await import("./utils/casperKey");
        const { vpnRenewWithPaymentCloud, fetchX402Balance, fetchPricing } = await import(
          "./utils/x402Vpn"
        );
        const signer = await getCasperSigner();

        const required = Number((await fetchPricing(renewMinutes, SERVER_IP))?.totalAmount);

        // Pre-flight the pay-from balance (see the connect handler) before settling.
        const bal = await fetchX402Balance(signer.accountAddress(), SERVER_IP);
        if (bal) {
          const held = Number(bal.balance);
          setX402Bal({ balance: bal.balance, num: held, symbol: bal.symbol });
          if (Number.isFinite(required) && held + 1e-9 < required) {
            setRenewModalOpen(false); // so the error bar is visible under the modal
            throw new Error(
              `Not enough ${bal.symbol}: renewing ${renewMinutes} min costs ${required} ${bal.symbol}, ` +
                `but the app's payment account holds ${bal.balance} ${bal.symbol}. Fund it with ${bal.symbol} and try again.`
            );
          }
        }

        const renewed = await vpnRenewWithPaymentCloud(signer, wgPubkey, renewMinutes, SERVER_IP);
        void refreshX402Balance();
        const amountLabel = `${Number.isFinite(required) ? required : ""} ${
          bal?.symbol ?? "X402"
        }`.trim();
        void openReceipt({
          route: "renew",
          amount: amountLabel,
          duration: renewMinutes,
          expires: renewed.expiresAt ?? undefined,
          tunnelIp: renewed.assigned_ip,
          payee: payee ?? undefined,
          txHash: renewed.transactionHash,
        });
        setSessionAction(null);
        setConnectPhase(null);
        setRenewModalOpen(false);
        setSuccessMessage(`Session renewed - ${renewMinutes} min added.`);
        refreshSessionStatus();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setSessionAction(null);
        setConnectPhase(null);
      }
      return;
    }

    try {
      const wgPubkey = await tauriInvokeSafe<string>("get_pubkey");
      const apiBase = await apiBaseFor();
      await tauriInvokeSafe("open_payment_browser", {
        wgPub: wgPubkey,
        duration: renewMinutes,
        serverBase: apiBase,
        route: "renew",
      });
      // Completion handled in the payment-complete listener.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSessionAction(null);
      setConnectPhase(null);
    }
  };

  const handleClick = async () => {
    if (status === "connected" || status === "error") {
      await disconnectTunnel();
    } else if (status === "disconnected") {
      await doConnect();
    }
  };

  const isLoading = status === "connecting" || status === "disconnecting" || connectPhase !== null;
  const isConnected = status === "connected";
  const isError = status === "error";
  const showSessionActions = Boolean(sessionInfo?.active);
  const expiringSoon = isConnected && secondsLeft != null && secondsLeft <= 30;
  // Disconnected but a paid session still has time left → offer a no-payment reconnect.
  const canReconnect = status === "disconnected" && Boolean(sessionInfo?.active);
  // Cloud mode: pay-from account can't cover a default session → prompt to fund.
  const needsFunding =
    PAYMENT_MODE === "cloud" &&
    !isConnected &&
    !canReconnect &&
    x402Bal != null &&
    sessionPrice != null &&
    x402Bal.num + 1e-9 < sessionPrice;

  const statusLabel = isConnected
    ? expiringSoon
      ? "ENDING SOON"
      : "SECURED"
    : isError
      ? "ERROR"
      : connectPhase === "paying" || connectPhase === "renew"
        ? "PAYING..."
        : connectPhase === "tunnel" || status === "connecting"
          ? "STARTING VPN..."
          : status === "disconnecting"
            ? "DISCONNECTING..."
            : "READY";

  const shortAddr = (addr: string) => `${addr.slice(0, 6)}...${addr.slice(-4)}`;

  return (
    <div className={`app ${isConnected ? "secured" : ""}`}>
      {tauriReady === false && (
        <div className="error-bar">
          Open this from the Xelt desktop window (menu bar tray icon), not a Chrome tab at localhost:1420.
        </div>
      )}

      {sudoReady === false && (
        <div className="error-bar">
          Admin access required for VPN tunnel. Click CONNECT — macOS will prompt for your password.
        </div>
      )}

      <div className="header" data-tauri-drag-region>
        <span className="logo" data-tauri-drag-region>
          <span className="logo-badge">
            <span className="logo-dot-sun" />
            <span className="logo-dot-pink" />
          </span>
          <span className="logo-word">Xelt</span>
        </span>
        <div style={{ display: "flex", alignItems: "center" }}>
          <div className={`status-pill ${isConnected ? "on" : ""} ${isError ? "err" : ""} ${expiringSoon ? "warn" : ""}`}>
            <span className={`status-dot ${isConnected ? "on" : ""} ${isError ? "err" : ""} ${expiringSoon ? "warn" : ""}`} />
            <span className="status-pill-text">{statusLabel}</span>
          </div>
          {isConnected && !serverReachable && (
            <span className="offline-chip" title="Can't reach the payment server — countdown is local; RENEW will retry.">
              <span className="dot" />
              offline
            </span>
          )}
        </div>
      </div>

      {/* Local mode: simple wallet bar with the CSPR balance. */}
      {walletAddress && PAYMENT_MODE !== "cloud" && (
        <div className="wallet-bar">
          <div className="wallet-left">
            <span className="wallet-label">CSPR</span>
            <span className="wallet-addr">{shortAddr(walletAddress)}</span>
          </div>
          <div className="wallet-right">
            <span className="wallet-bal">{balance}</span>
          </div>
        </div>
      )}

      {/* Cloud mode, pre-connect ONLY: fresh, idle, no active session and not mid-pay.
          (Otherwise the session box / paying UI covers this state.) */}
      {PAYMENT_MODE === "cloud" &&
        casperAccount &&
        !isConnected &&
        !showSessionActions &&
        connectPhase === null && (
          <AccountCard
            address={casperAccount}
            publicKey={casperPubKey}
            balance={x402Bal}
            sessionPrice={sessionPrice}
          />
        )}

      <div className="ip-bar">
        <div className="ip-row">
          <span className="ip-label">Public IP</span>
          <span className="ip-value">
            {publicIpLoading && !publicIpBefore && !publicIpAfter ? "…" : publicIpBefore ?? "—"}
            {isConnected && (
              <>
                <span className="ip-arrow"> → </span>
                {publicIpAfter ?? (publicIpLoading ? "…" : "—")}
              </>
            )}
          </span>
        </div>
        {assignedIp && isConnected && (
          <div className="ip-row">
            <span className="ip-label">Tunnel IP</span>
            <span className="ip-value accent">{assignedIp}</span>
          </div>
        )}
      </div>

      {sessionInfo?.active && secondsLeft != null && (
        <div className="session-box">
          <div className="session-cell">
            <span className="session-cell-label">Time left</span>
            <span className={`session-cell-value ${secondsLeft <= 30 ? "danger" : "accent"}`}>
              {formatRemaining(secondsLeft)}
            </span>
          </div>
          <div className="session-divider" />
          <div className="session-cell">
            <span className="session-cell-label">Expires</span>
            <span className="session-cell-value">
              {sessionInfo.expiresAt ? formatExpiry(sessionInfo.expiresAt) : "—"}
            </span>
          </div>
        </div>
      )}

      <div className="connected-bar">
        <span className="connected-ip">Server: {SERVER_IP}</span>
        {health?.handshake_age_secs != null && health.handshake_age_secs < 3600 && (
          <span className="connected-ping">{health.handshake_age_secs}s ago</span>
        )}
      </div>

      {canReconnect && connectPhase === null && !successMessage && !error && (
        <div className="success-bar">
          Paid session active - click RE-CONNECT to resume (no new payment).
        </div>
      )}
      {successMessage && <div className="success-bar">{successMessage}</div>}
      {error && <div className="error-bar">{error}</div>}

      {showSessionActions && (
        <div className="btn-row">
          <button
            type="button"
            className="btn-secondary"
            disabled={sessionAction !== null || isLoading}
            onClick={handleClearSession}
          >
            {sessionAction === "clear" ? "CLEARING..." : "CLEAR SESSION"}
          </button>
          <button
            type="button"
            className="btn-secondary accent"
            disabled={sessionAction !== null || isLoading}
            onClick={() => {
              setRenewMinutes(SESSION_MINUTES);
              setRenewModalOpen(true);
            }}
          >
            RENEW
          </button>
        </div>
      )}

      {renewModalOpen && (
        <div
          className="modal-overlay"
          onClick={() => sessionAction !== "renew" && setRenewModalOpen(false)}
        >
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3>Renew session</h3>
            <p className="modal-hint">
              Choose how long to extend your VPN session. Payment is via x402 (CSPR on Casper) —
              signing opens in your browser.
            </p>
            <label className="modal-label">
              Duration (minutes)
              <input
                type="number"
                min={1}
                max={60}
                value={renewMinutes}
                disabled={sessionAction === "renew"}
                onChange={(e) => setRenewMinutes(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
              />
            </label>
            {renewPrice && <p className="modal-price">{renewPrice}</p>}
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary accent"
                disabled={sessionAction === "renew"}
                onClick={handleRenewConfirm}
              >
                {sessionAction === "renew" ? "PAYING..." : "PAY & RENEW"}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={sessionAction === "renew"}
                onClick={() => setRenewModalOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {connectModalOpen && (
        <div className="modal-overlay" onClick={() => setConnectModalOpen(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3>Start VPN session</h3>
            <p className="modal-hint">
              Choose how long you want to connect. Payment is via x402 (CSPR on Casper) —
              signing opens in your browser.
            </p>
            <label className="modal-label">
              Duration (minutes)
              <input
                type="number"
                min={1}
                max={60}
                value={connectMinutes}
                onChange={(e) =>
                  setConnectMinutes(Math.max(1, Math.min(60, Number(e.target.value) || 1)))
                }
              />
            </label>
            <p className="modal-price">{connectPrice ?? "Calculating cost…"}</p>
            <div className="modal-actions">
              <button type="button" className="btn-secondary accent" onClick={handleConnectConfirm}>
                PAY &amp; CONNECT
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConnectModalOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <button
        className={`btn-action ${isConnected || isError ? "disconnect" : ""} ${isLoading ? "loading" : ""}`}
        onClick={handleClick}
        disabled={isLoading || needsFunding}
      >
        {isLoading
          ? connectPhase === "paying" || connectPhase === "renew"
            ? "PAY..."
            : "..."
          : isConnected || isError
            ? "DISCONNECT"
            : canReconnect
              ? "RE-CONNECT"
              : needsFunding
                ? "FUND TO CONNECT"
                : "CONNECT"}
      </button>

      <div className="footer">
        <span>
          XELT - Pay Per Use VPN
        </span>
      </div>
    </div>
  );
}
