// Shared between the background service worker, popup and options page.

export const DEFAULT_SERVER_URL = 'http://localhost:4021';
export const EXPLORER = 'https://testnet.cspr.live';

export const STORAGE = {
  state: 'xelt.state',
  settings: 'xelt.settings',
  wallet: 'xelt.wallet',
} as const;

export type Phase = 'idle' | 'paying' | 'protected' | 'expired';

export interface ProxyEndpoint {
  scheme: 'http';
  host: string;
  port: number;
}

export interface Session {
  sessionId: string;
  /** Proxy password; also the Bearer token for /proxy/session + /proxy/disconnect. */
  password: string;
  proxy: ProxyEndpoint;
  expiresAt: string; // ISO
  durationMinutes: number;
  renewedCount: number;
  startedAt: string; // ISO
  /** Start of the current paid segment (connect or last renew) — for the progress ring. */
  segmentStart: string; // ISO
  serverUrl: string;
}

export interface Receipt {
  action: 'connect' | 'renew';
  minutes: number;
  txHash?: string;
  description?: string;
  at: string; // ISO
}

export interface ExtState {
  phase: Phase;
  /** Human step text while paying ("Signing payment…"). */
  step: string | null;
  /** What the in-flight payment is for (connect vs renew), for the UI. */
  busy: 'connect' | 'renew' | 'disconnect' | null;
  error: string | null;
  notice: string | null;
  session: Session | null;
  lastReceipt: Receipt | null;
  autoRenew: boolean;
  lastDuration: number;
}

export const INITIAL_STATE: ExtState = {
  phase: 'idle',
  step: null,
  busy: null,
  error: null,
  notice: null,
  session: null,
  lastReceipt: null,
  autoRenew: false,
  lastDuration: 5,
};

export interface Settings {
  serverUrl: string;
}

export interface WalletInfo {
  accountAddress: string; // 00 + 64-hex
  accountHash: string; // 64-hex
  publicKey: string; // algo-prefixed hex
}

export interface Balance {
  balance: string;
  num: number;
  symbol: string;
}

export interface Pricing {
  durationMinutes: number;
  totalAmount: number;
  priceCSPR?: string;
  minSessionMinutes: number;
  maxSessionMinutes: number;
}

export interface SessionStats {
  active: boolean;
  bytesUp?: number;
  bytesDown?: number;
  secondsRemaining?: number;
}

export type Request =
  | { type: 'getState' }
  | { type: 'getWallet' }
  | { type: 'getBalance' }
  | { type: 'getPricing'; minutes: number }
  | { type: 'health' }
  | { type: 'connect'; minutes: number }
  | { type: 'renew'; minutes: number }
  | { type: 'disconnect' }
  | { type: 'setAutoRenew'; enabled: boolean }
  | { type: 'sessionStats' }
  | { type: 'exitIp' }
  | { type: 'dismiss' }
  | { type: 'resetWallet' }
  | { type: 'getSettings' }
  | { type: 'setSettings'; settings: Partial<Settings> };

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

/** Popup/options → background RPC. Throws on error. */
export async function send<T>(req: Request): Promise<T> {
  const res = (await chrome.runtime.sendMessage(req)) as Response<T> | undefined;
  if (!res) throw new Error('No response from the Xelt background worker');
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

export const shortAddr = (a: string, head = 6, tail = 4) =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a;

export function formatBytes(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatRemaining(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? m.toString().padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${sec.toString().padStart(2, '0')}`;
}
