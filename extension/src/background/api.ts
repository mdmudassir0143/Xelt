// Xelt server API (free endpoints + x402-paid proxy endpoints).
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/client';
import type { Balance, Pricing, ProxyEndpoint, SessionStats } from '../shared/types';
import type { CasperSigner } from './wallet';

/**
 * Tokens this extension will sign payments for on Casper testnet (both 9 decimals).
 * x402 payments are pinned to these packages and capped at the quoted price.
 *  - WCSPR: official Wrapped CSPR (CEP-3009 `value` args) — what CSPR.cloud settles today.
 *  - X402:  the original demo token (pre-July-2026 `amount` args; kept for old servers).
 */
export const PAYMENT_ASSET = {
  network: 'casper:casper-test' as const,
  decimals: 9,
  packageHashes: [
    '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e', // WCSPR
    '251dd9698092ad08cb01b859beeb8dd0c7cc7a1699316c1e89e7783b605ea98e', // X402 (legacy)
  ],
};

/** Token units (e.g. 12.5) → integer atomic string (12500000000), without float drift. */
export function toAtomic(amount: number, decimals = PAYMENT_ASSET.decimals): string {
  const [whole, frac = ''] = amount.toFixed(decimals).split('.');
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString();
}

export class ServerUnreachableError extends Error {
  constructor(base: string) {
    super(`Can't reach the Xelt server at ${base}. Run "cd vpn-server && npm start", or change the server URL in Settings.`);
    this.name = 'ServerUnreachableError';
  }
}

/** True for transport failures (server unreachable), not HTTP/payment errors. */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof ServerUnreachableError) return true;
  if (e instanceof TypeError) return true;
  const m = e instanceof Error ? e.message : String(e);
  return /failed to fetch|load failed|networkerror|network request failed|fetch failed|aborted/i.test(m);
}

async function fetchWithTimeout(url: string, ms: number, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

async function getJson<T>(base: string, path: string, ms = 6000, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetchWithTimeout(`${base}${path}`, ms, init);
  } catch (e) {
    if (isNetworkError(e)) throw new ServerUnreachableError(base);
    throw e;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = text;
    try {
      const j = JSON.parse(text) as { error?: string; message?: string };
      detail = j.error || j.message || text;
    } catch {
      /* raw text */
    }
    throw new Error(`${path.split('?')[0]} failed (${res.status})${detail ? `: ${detail}` : ''}`);
  }
  return (await res.json()) as T;
}

export async function checkHealth(base: string): Promise<void> {
  // Judge by the proxy gateway, NOT top-level status (that reports "degraded"
  // whenever boringtun isn't running, which the browser proxy path doesn't need).
  const h = await getJson<{ proxy?: { ok?: boolean; port?: number } }>(base, '/health', 4000);
  if (h?.proxy && h.proxy.ok === false) {
    throw new Error(`The Xelt proxy gateway (port ${h.proxy.port ?? 8899}) is not running on the server. Restart the Xelt server.`);
  }
  if (!h?.proxy) {
    throw new Error('This Xelt server has no browser-proxy support (GET /health has no "proxy" field). Update vpn-server.');
  }
}

export async function fetchPricing(base: string, minutes: number): Promise<Pricing> {
  const p = await getJson<Partial<Pricing>>(base, `/pricing?durationMinutes=${minutes}`);
  return {
    durationMinutes: Number(p.durationMinutes ?? minutes),
    totalAmount: Number(p.totalAmount ?? NaN),
    priceCSPR: p.priceCSPR,
    minSessionMinutes: Number(p.minSessionMinutes ?? 1),
    maxSessionMinutes: Number(p.maxSessionMinutes ?? 60),
  };
}

/** Token balance of the pay-from account, or null when unknown (callers fail open). */
export async function fetchBalance(base: string, account: string): Promise<Balance | null> {
  try {
    const b = await getJson<{ balance?: string | null; symbol?: string }>(
      base,
      `/balance/${encodeURIComponent(account)}`
    );
    if (b?.balance == null) return null;
    return { balance: String(b.balance), num: Number(b.balance), symbol: b.symbol || 'WCSPR' };
  } catch {
    return null;
  }
}

/** Pull the settled Casper deploy hash from the x402 payment-response header. */
function extractSettleTx(response: Response): string | undefined {
  const header = response.headers.get('payment-response') || response.headers.get('x-payment-response');
  if (!header) return undefined;
  try {
    const decoded = decodePaymentResponseHeader(header) as { transaction?: string };
    return decoded.transaction || undefined;
  } catch {
    return undefined;
  }
}

export async function formatPaymentError(response: Response, action: string): Promise<string> {
  const text = await response.text().catch(() => '');

  let paymentDetail: string | undefined;
  const header = response.headers.get('payment-response') || response.headers.get('x-payment-response');
  if (header) {
    try {
      const d = decodePaymentResponseHeader(header) as {
        errorMessage?: string;
        errorReason?: string;
        invalidMessage?: string;
        invalidReason?: string;
      };
      paymentDetail = d.errorMessage || d.errorReason || d.invalidMessage || d.invalidReason;
    } catch {
      /* ignore */
    }
  }

  const insufficient = (s: string) => /\b60001\b|insufficient[\s_]*balance|insufficient_funds/i.test(s);

  if (paymentDetail) {
    // CEP-18 `User error: 60001` = InsufficientBalance.
    if (insufficient(paymentDetail)) {
      return `${action} failed: this extension's payment wallet doesn't hold enough tokens for this session. Fund it with more WCSPR and try again.`;
    }
    return `${action} failed (${response.status}): ${paymentDetail}`;
  }

  try {
    const body = JSON.parse(text) as { error?: string; reason?: string; message?: string; hint?: string };
    const detail = body.error || body.reason || body.message;
    if (detail) {
      if (insufficient(detail)) {
        return `${action} failed: this extension's payment wallet doesn't hold enough tokens for this session. Fund it with more WCSPR and try again.`;
      }
      return `${action} failed (${response.status}): ${detail}${body.hint ? ` ${body.hint}` : ''}`;
    }
  } catch {
    /* raw text */
  }

  if (response.status === 402) {
    return `${action} failed: payment was not accepted. Make sure the extension's Casper payment account holds enough WCSPR to cover the session, then try again.`;
  }
  return `${action} failed (${response.status}): ${text || 'unknown error'}`;
}

/**
 * x402-aware fetch: the official Casper exact scheme signs a CEP-18
 * transfer_with_authorization with the extension key; the server's
 * facilitator settles it on Casper testnet (gasless for the payer).
 * `onStep` reports progress: first call = 402 quote, second = paid retry/settle.
 */
function createPaidFetch(
  signer: CasperSigner,
  onStep: (s: string) => void,
  maxAmount: number
): typeof fetch {
  // Only ever pay a pinned testnet token, and never more than the quote the user saw.
  const cap = BigInt(toAtomic(maxAmount));
  const client = x402Client.fromConfig({
    schemes: [{ network: 'casper:*', client: new ExactCasperScheme(signer as never) }],
    policies: [
      (_version, reqs) =>
        reqs.filter(
          (r) =>
            r.network === PAYMENT_ASSET.network &&
            PAYMENT_ASSET.packageHashes.includes(r.asset.replace(/^hash-/, '').toLowerCase()) &&
            BigInt(r.amount) <= cap
        ),
    ],
  });
  let calls = 0;
  const innerFetch: typeof fetch = (input, init) => {
    calls += 1;
    onStep(calls === 1 ? 'Requesting payment terms…' : 'Settling payment on Casper testnet…');
    return fetch(input, init);
  };
  return wrapFetchWithPayment(innerFetch, client);
}

async function paidPost<T>(
  signer: CasperSigner,
  url: string,
  body: Record<string, unknown>,
  action: string,
  onStep: (s: string) => void,
  maxAmount: number
): Promise<T & { transactionHash?: string }> {
  const fetchFn = createPaidFetch(signer, onStep, maxAmount);
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (isNetworkError(e)) throw new ServerUnreachableError(new URL(url).origin);
    const m = e instanceof Error ? e.message : String(e);
    throw new Error(`${action} failed while signing the payment: ${m}`);
  }
  if (!response.ok) throw new Error(await formatPaymentError(response, action));
  const transactionHash = extractSettleTx(response);
  const data = (await response.json()) as T;
  return { ...data, transactionHash };
}

export interface ProxyConnectResponse {
  status: string;
  sessionId: string;
  proxy: ProxyEndpoint & { username: string; password: string };
  durationMinutes: number;
  expiresAt: string;
  pricePaidDescription?: string;
  transactionHash?: string;
}

export interface ProxyRenewResponse {
  status: string;
  sessionId: string;
  expiresAt: string;
  durationMinutes: number;
  renewedCount?: number;
  pricePaidDescription?: string;
  transactionHash?: string;
}

export function proxyConnect(
  base: string,
  signer: CasperSigner,
  body: { sessionId: string; durationMinutes: number; payerPublicKey: string },
  onStep: (s: string) => void,
  maxAmount: number
) {
  return paidPost<ProxyConnectResponse>(signer, `${base}/proxy/connect`, body, 'Connect', onStep, maxAmount);
}

export function proxyRenew(
  base: string,
  signer: CasperSigner,
  body: { sessionId: string; durationMinutes: number },
  onStep: (s: string) => void,
  maxAmount: number
) {
  return paidPost<ProxyRenewResponse>(signer, `${base}/proxy/renew`, body, 'Renew', onStep, maxAmount);
}

export async function proxySessionStats(base: string, sessionId: string, token: string): Promise<SessionStats> {
  return getJson<SessionStats>(base, `/proxy/session/${encodeURIComponent(sessionId)}`, 5000, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

export async function proxyDisconnect(base: string, sessionId: string, token: string): Promise<void> {
  await getJson<unknown>(base, '/proxy/disconnect', 5000, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId }),
  });
}
