import { tauriInvokeSafe, isTauri } from './tauriBridge';

/** Open an external URL in the system browser (cspr.live only; enforced in Rust). */
export async function openExternal(url: string): Promise<void> {
  if (isTauri()) {
    try {
      await tauriInvokeSafe('open_external', { url });
      return;
    } catch {
      /* fall through to window.open */
    }
  }
  window.open(url, '_blank', 'noopener');
}

/** Copy text to the clipboard; returns whether it succeeded. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface ReceiptParams {
  route: "connect" | "renew";
  amount?: string; // "12.5 X402"
  duration?: number;
  expires?: string | null;
  tunnelIp?: string;
  payee?: string;
  txHash?: string;
}

/**
 * Open the browser receipt page (`/receipt.html`) with the settled payment +
 * session details. Cloud mode signs in-app, so this is the pay.html-equivalent
 * "here are all the details" page. Served from the app's own origin (devUrl in
 * dev, the localhost plugin in prod) — both are http://localhost:<port>.
 */
export async function openReceipt(p: ReceiptParams): Promise<void> {
  const q = new URLSearchParams();
  q.set("route", p.route);
  if (p.amount) q.set("amount", p.amount);
  if (p.duration != null) q.set("duration", String(p.duration));
  if (p.expires) q.set("expires", p.expires);
  if (p.tunnelIp) q.set("tunnelIp", p.tunnelIp);
  if (p.payee) q.set("payee", p.payee);
  if (p.txHash) q.set("txHash", p.txHash);
  await openExternal(`${window.location.origin}/receipt.html?${q.toString()}`);
}
