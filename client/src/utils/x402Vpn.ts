import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch';
import { CASPER_TESTNET_CAIP2 } from 'x402-casper';
import type { ClientCasperSigner } from 'x402-casper';
import { ExactCasperScheme } from 'x402-casper/exact/client';
// Cloud mode: official CEP-18 exact scheme signed by the app-managed Casper key.
import { ExactCasperScheme as CloudCasperScheme } from '@make-software/casper-x402/exact/client';
import type { CasperSigner } from './casperKey';
import { isTauri, tauriInvokeSafe } from './tauriBridge';

const X402_API = normalizeLoopbackUrl(
  import.meta.env.VITE_X402_API_URL || 'http://localhost:4021'
);

let cachedApiBase: string | null = null;

/** macOS can listen on IPv6 localhost while 127.0.0.1 is unreachable — prefer localhost. */
function normalizeLoopbackUrl(url: string): string {
  return url.replace(/\/\/127\.0\.0\.1(?=[:/]|$)/g, '//localhost');
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function setCachedApiBase(base: string): void {
  cachedApiBase = base.replace(/\/$/, '');
}

/** Force the next ensureX402ApiBase() to re-probe (e.g. routes changed after connect). */
export function clearCachedApiBase(): void {
  cachedApiBase = null;
}

/** True for transport failures (server unreachable), not HTTP/payment errors. */
function isNetworkError(e: unknown): boolean {
  if (e instanceof TypeError) return true; // fetch throws TypeError on network failure
  const m = e instanceof Error ? e.message : String(e);
  return /failed to fetch|load failed|networkerror|network request failed|fetch failed|aborted/i.test(
    m
  );
}

/** Resolve x402 API base URL for local or remote VPN server. */
export function x402ApiBase(serverIp?: string): string {
  if (cachedApiBase) return cachedApiBase;
  if (!serverIp || isLoopbackHost(serverIp)) {
    return X402_API;
  }
  return `http://${serverIp}:4021`;
}

/** Probe reachable base (Tauri uses LAN IP when loopback is broken after VPN routes). */
export async function ensureX402ApiBase(serverIp?: string): Promise<string> {
  if (cachedApiBase) return cachedApiBase;

  if (isTauri()) {
    try {
      const base = await tauriInvokeSafe<string>('get_x402_api_base', {
        serverIp: serverIp ?? null,
      });
      setCachedApiBase(base);
      return base;
    } catch {
      /* fall through to fetch probe */
    }
  }

  const candidates = [
    X402_API,
    x402ApiBase(serverIp),
    X402_API.replace('localhost', '127.0.0.1'),
  ].filter((v, i, a) => a.indexOf(v) === i);

  for (const base of candidates) {
    try {
      const res = await fetchWithTimeout(`${base}/health`, 2000);
      if (res.ok) {
        setCachedApiBase(base);
        return base;
      }
    } catch {
      /* try next */
    }
  }

  const fallback = x402ApiBase(serverIp);
  setCachedApiBase(fallback);
  return fallback;
}

async function fetchWithTimeout(url: string, ms: number, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface VpnConnectResponse {
  status: string;
  server_public_key: string;
  endpoint: string;
  assigned_ip: string;
  expiresAt?: string;
  durationMinutes?: number;
  pricePaidDescription?: string;
  /** Settled Casper deploy hash (from the x402 payment-response header). */
  transactionHash?: string;
}

export interface VpnRenewResponse {
  status: string;
  server_public_key: string;
  endpoint: string;
  assigned_ip: string;
  expiresAt: string;
  durationMinutes: number;
  renewedCount?: number;
  pricePaidDescription?: string;
  /** Settled Casper deploy hash (from the x402 payment-response header). */
  transactionHash?: string;
}

/** Pull the settled Casper deploy hash from the x402 payment-response header. */
function extractSettleTx(response: Response): string | undefined {
  const header =
    response.headers.get('payment-response') || response.headers.get('x-payment-response');
  if (!header) return undefined;
  try {
    const decoded = decodePaymentResponseHeader(header) as { transaction?: string };
    return decoded.transaction || undefined;
  } catch {
    return undefined;
  }
}

export interface SessionStatus {
  active: boolean;
  wireguardPublicKey?: string;
  secondsRemaining?: number;
  canRenew?: boolean;
  expiresAt?: string;
  renewWindowSeconds?: number;
  assignedIp?: string;
  serverPublicKey?: string;
  endpoint?: string;
  durationMinutes?: number;
  /** Casper account (hex) that paid for the session. */
  payerPublicKey?: string;
}

/** Build x402-aware fetch using a connected Casper wallet signer (local mode). */
export async function createX402Fetch(signer: ClientCasperSigner) {
  const client = new x402Client();
  client.register(CASPER_TESTNET_CAIP2, new ExactCasperScheme(signer));
  return wrapFetchWithPayment(fetch, client);
}

/** Build x402-aware fetch using the app-managed Casper key (cloud mode). */
export async function createCloudX402Fetch(signer: CasperSigner) {
  const client = new x402Client();
  // The official exact scheme handles any casper:* network selected by the server.
  client.register('casper:*', new CloudCasperScheme(signer as never));
  return wrapFetchWithPayment(fetch, client);
}

/** Shared: POST a paid request and normalize the response + settle tx hash. */
async function paidRequest<T>(
  fetchFn: typeof fetch,
  url: string,
  body: Record<string, unknown>,
  action: string
): Promise<T> {
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(await formatPaymentError(response, action));
  }
  const txHash = extractSettleTx(response);
  const data = (await response.json()) as T;
  return { ...data, transactionHash: txHash };
}

/** Cloud mode: pay in-app with the app-managed key and connect. */
export async function vpnConnectWithPaymentCloud(
  signer: CasperSigner,
  wireguardPublicKey: string,
  durationMinutes: number,
  serverIp?: string
): Promise<VpnConnectResponse> {
  const base = await ensureX402ApiBase(serverIp);
  const fetchFn = await createCloudX402Fetch(signer);
  return paidRequest<VpnConnectResponse>(
    fetchFn,
    `${base}/connect`,
    { wireguardPublicKey, durationMinutes, payerPublicKey: signer.accountAddress() },
    'Connect'
  );
}

/** Cloud mode: pay in-app with the app-managed key and renew. */
export async function vpnRenewWithPaymentCloud(
  signer: CasperSigner,
  wireguardPublicKey: string,
  durationMinutes: number,
  serverIp?: string
): Promise<VpnRenewResponse> {
  const attempt = async () => {
    const base = await ensureX402ApiBase(serverIp);
    const fetchFn = await createCloudX402Fetch(signer);
    return paidRequest<VpnRenewResponse>(
      fetchFn,
      `${base}/renew`,
      { wireguardPublicKey, durationMinutes, payerPublicKey: signer.accountAddress() },
      'Renew'
    );
  };
  try {
    return await attempt();
  } catch (e) {
    // Renew often runs while the tunnel is up; a transport blip may mean the cached
    // API base is stale (routing changed). Re-probe once, then retry. Payment/HTTP
    // errors (e.g. 60001) are not network errors and fall through to the caller.
    if (!isNetworkError(e)) throw e;
    clearCachedApiBase();
    return attempt();
  }
}

/** Pay via x402 and connect VPN session on the server (registers WireGuard peer). */
export async function vpnConnectWithPayment(
  signer: ClientCasperSigner,
  wireguardPublicKey: string,
  durationMinutes: number,
  serverIp?: string,
  payerPublicKey?: string
): Promise<VpnConnectResponse> {
  const base = await ensureX402ApiBase(serverIp);
  const fetchFn = await createX402Fetch(signer);

  const response = await fetchFn(`${base}/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wireguardPublicKey, durationMinutes, payerPublicKey }),
  });

  if (!response.ok) {
    throw new Error(await formatPaymentError(response, 'Connect'));
  }

  const txHash = extractSettleTx(response);
  const data = (await response.json()) as VpnConnectResponse;
  return { ...data, transactionHash: txHash };
}

/** Pay via x402 and extend an active VPN session. */
export async function vpnRenewWithPayment(
  signer: ClientCasperSigner,
  wireguardPublicKey: string,
  durationMinutes: number,
  serverIp?: string,
  payerPublicKey?: string
): Promise<VpnRenewResponse> {
  const base = await ensureX402ApiBase(serverIp);
  const fetchFn = await createX402Fetch(signer);

  const response = await fetchFn(`${base}/renew`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wireguardPublicKey, durationMinutes, payerPublicKey }),
  });

  if (!response.ok) {
    throw new Error(await formatPaymentError(response, 'Renew'));
  }

  const txHash = extractSettleTx(response);
  const data = (await response.json()) as VpnRenewResponse;
  return { ...data, transactionHash: txHash };
}

/** Drop server-side session + boringtun peer (no payment). */
export async function clearServerSession(wireguardPublicKey: string, serverIp?: string) {
  const base = await ensureX402ApiBase(serverIp);
  const response = await fetch(`${base}/session/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wireguardPublicKey }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Clear session failed (${response.status}): ${text}`);
  }

  return response.json();
}

export async function fetchSessionStatus(
  wireguardPublicKey: string,
  serverIp?: string
): Promise<SessionStatus> {
  const base = await ensureX402ApiBase(serverIp);
  const response = await fetch(`${base}/session/${encodeURIComponent(wireguardPublicKey)}`);

  if (!response.ok) {
    throw new Error(`Session status failed (${response.status})`);
  }

  const data = (await response.json()) as SessionStatus;
  return data.active ? data : { active: false, wireguardPublicKey };
}

export interface ServerHealth {
  serverReachable: boolean;
  boringtunOk: boolean;
  message: string | null;
  apiBase?: string;
}

/** Check vpn-server + boringtun before opening wallet payment. Never throws. */
export async function fetchServerHealth(serverIp?: string): Promise<ServerHealth> {
  if (isTauri()) {
    try {
      const health = await tauriInvokeSafe<ServerHealth>('fetch_server_health', {
        serverIp: serverIp ?? null,
      });
      if (health.apiBase) setCachedApiBase(health.apiBase);
      return health;
    } catch {
      /* fall through */
    }
  }

  const base = await ensureX402ApiBase(serverIp);
  try {
    const response = await fetchWithTimeout(`${base}/health`, 5000);
    if (!response.ok) {
      return {
        serverReachable: true,
        boringtunOk: false,
        message: `VPN server error (${response.status}) at ${base}`,
        apiBase: base,
      };
    }

    const data = await response.json();
    const boringtunOk = Boolean(data?.boringtun?.ok);
    if (!boringtunOk) {
      return {
        serverReachable: true,
        boringtunOk: false,
        message:
          data?.boringtun?.message ||
          'VPN backend (boringtun) is not running on port 8080. Start Terminal 1 (see docs).',
        apiBase: base,
      };
    }

    return { serverReachable: true, boringtunOk: true, message: null, apiBase: base };
  } catch {
    return {
      serverReachable: false,
      boringtunOk: false,
      message: `VPN server not running at ${base}. Start Terminal 2: cd vpn-server && pnpm dev`,
      apiBase: base,
    };
  }
}

async function formatPaymentError(response: Response, action: string): Promise<string> {
  const text = await response.text();

  let paymentDetail: string | undefined;
  const paymentResponseHeader =
    response.headers.get('payment-response') || response.headers.get('x-payment-response');
  if (paymentResponseHeader) {
    try {
      const decoded = decodePaymentResponseHeader(paymentResponseHeader) as {
        errorMessage?: string;
        errorReason?: string;
        invalidMessage?: string;
        invalidReason?: string;
      };
      paymentDetail =
        decoded.errorMessage ||
        decoded.errorReason ||
        decoded.invalidMessage ||
        decoded.invalidReason;
    } catch {
      /* ignore decode errors */
    }
  }

  if (paymentDetail) {
    // CEP-18 `User error: 60001` = InsufficientBalance: the settle went on-chain
    // but the pay-from account didn't hold enough X402 to cover the transfer.
    if (/\b60001\b|insufficient[\s_]*balance/i.test(paymentDetail)) {
      return (
        `${action} failed: the app's X402 payment account doesn't hold enough X402 for this ` +
        `session. Fund that account with more X402 tokens and try again.`
      );
    }
    return `${action} failed (${response.status}): ${paymentDetail}`;
  }

  try {
    const body = JSON.parse(text) as {
      error?: string;
      reason?: string;
      message?: string;
      hint?: string;
    };
    const detail = body.error || body.reason || body.message;
    if (detail) {
      const hint = body.hint ? ` ${body.hint}` : '';
      return `${action} failed (${response.status}): ${detail}${hint}`;
    }
  } catch {
    /* use raw text */
  }

  if (response.status === 402) {
    return `${action} failed: payment was not accepted. Make sure the app's Casper payment account holds enough X402 tokens to cover the session amount, then try again.`;
  }

  return `${action} failed (${response.status}): ${text || 'unknown error'}`;
}

export async function fetchPricing(durationMinutes: number, serverIp?: string) {
  const base = await ensureX402ApiBase(serverIp);
  const res = await fetch(`${base}/pricing?durationMinutes=${durationMinutes}`);
  if (!res.ok) throw new Error(`Pricing request failed: ${res.status}`);
  return res.json();
}

export interface X402Balance {
  account: string; // 64-hex account hash
  raw: string; // base units
  decimals: number;
  symbol: string;
  balance: string; // human-readable
}

/**
 * X402 balance of the app's pay-from account (cloud mode). Returns null if the
 * balance can't be read — callers should treat that as "unknown" and NOT block
 * payment on it (fail open).
 */
export async function fetchX402Balance(
  account: string,
  serverIp?: string
): Promise<X402Balance | null> {
  const base = await ensureX402ApiBase(serverIp);
  try {
    const res = await fetchWithTimeout(`${base}/balance/${encodeURIComponent(account)}`, 6000);
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<X402Balance> & { balance?: string | null };
    if (data == null || data.balance == null) return null; // local mode / error shape
    return data as X402Balance;
  } catch {
    return null;
  }
}

/** Server metadata (payee + token symbol) for the transaction/account cards. */
export async function fetchServerInfo(
  serverIp?: string
): Promise<{ receiver?: string; symbol?: string } | null> {
  const base = await ensureX402ApiBase(serverIp);
  try {
    const res = await fetchWithTimeout(`${base}/info`, 5000);
    if (!res.ok) return null;
    const j = (await res.json()) as { receiver?: string; asset?: { symbol?: string } };
    return { receiver: j.receiver, symbol: j.asset?.symbol };
  } catch {
    return null;
  }
}
