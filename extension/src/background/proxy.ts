// chrome.proxy routing + proxy auth (webRequestAuthProvider).
import type { ProxyEndpoint } from '../shared/types';

export interface ActiveCreds {
  host: string;
  port: number;
  username: string;
  password: string;
}

/** In-memory creds for onAuthRequired (restored from storage on SW wake). */
let creds: ActiveCreds | null = null;
/** requestIds we've already answered — a 2nd challenge means bad creds; cancel to avoid a loop. */
const answered = new Map<string, number>();

export function setCreds(c: ActiveCreds | null) {
  creds = c;
  answered.clear();
}

export function getCreds(): ActiveCreds | null {
  return creds;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const sameHost = (a: string, b: string) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || (LOOPBACK.has(x) && LOOPBACK.has(y));
};

/**
 * Must be called synchronously at SW top level so Chrome can wake the worker
 * for proxy auth challenges.
 */
export function registerAuthHandler(ensureCreds: () => Promise<ActiveCreds | null>) {
  chrome.webRequest.onAuthRequired.addListener(
    (details, callback) => {
      const cb = callback as (r: chrome.webRequest.BlockingResponse) => void;
      if (!details.isProxy) {
        cb({}); // not ours — let Chrome show its normal prompt
        return;
      }
      void (async () => {
        const c = creds ?? (await ensureCreds());
        const ch = details.challenger;
        if (!c || !ch || Number(ch.port) !== c.port || !sameHost(ch.host, c.host)) {
          cb({});
          return;
        }
        if (answered.has(details.requestId)) {
          // Same request challenged twice → credentials rejected. Stop the loop.
          answered.delete(details.requestId);
          cb({ cancel: true });
          return;
        }
        answered.set(details.requestId, Date.now());
        if (answered.size > 200) {
          const cutoff = Date.now() - 60_000;
          for (const [k, t] of answered) if (t < cutoff) answered.delete(k);
        }
        cb({ authCredentials: { username: c.username, password: c.password } });
      })();
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  );
  // (No onCompleted listener for cleanup on purpose: it would wake the SW on
  // every request. The answered-map is pruned by age instead.)
}

export async function applyProxy(proxy: ProxyEndpoint, serverUrl: string): Promise<void> {
  const bypass = new Set<string>(['localhost', '127.0.0.1', '[::1]', '<local>']);
  try {
    const u = new URL(serverUrl);
    bypass.add(u.hostname);
    if (u.port) bypass.add(`${u.hostname}:${u.port}`);
  } catch {
    /* bad URL — ignore */
  }
  await chrome.proxy.settings.set({
    value: {
      mode: 'fixed_servers',
      rules: {
        singleProxy: { scheme: proxy.scheme || 'http', host: proxy.host, port: proxy.port },
        bypassList: [...bypass],
      },
    },
    scope: 'regular',
  });
}

export async function clearProxy(): Promise<void> {
  await chrome.proxy.settings.clear({ scope: 'regular' });
}
