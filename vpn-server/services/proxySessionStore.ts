import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Paid sessions on the Xelt proxy gateway (Chrome extension path).
 *
 * Keyed by a client-generated sessionId (which doubles as the proxy username).
 * The server-generated password is both the proxy password and the Bearer token
 * for GET /proxy/session/:id and POST /proxy/disconnect.
 */
export interface ProxySession {
  sessionId: string;
  password: string;
  durationMinutes: number;
  expiresAt: number;
  createdAt: number;
  renewedCount: number;
  payerPublicKey?: string;
  bytesUp: number;
  bytesDown: number;
}

export type ProxySessionRemovedReason = 'expired' | 'disconnected';
type RemoveListener = (sessionId: string, reason: ProxySessionRemovedReason) => void;

export const PROXY_SESSION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isValidProxySessionId(id: unknown): id is string {
  return typeof id === 'string' && PROXY_SESSION_ID_RE.test(id);
}

export function generateProxyPassword(): string {
  return randomBytes(32).toString('hex');
}

/** Constant-time string comparison (hash first so lengths always match). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export class ProxySessionStore {
  private sessions = new Map<string, ProxySession>();
  /** sessionIds with a paid /proxy/connect in flight (between handler and settlement). */
  private reserved = new Set<string>();
  private listeners: RemoveListener[] = [];

  onRemove(listener: RemoveListener): void {
    this.listeners.push(listener);
  }

  private emitRemove(sessionId: string, reason: ProxySessionRemovedReason) {
    for (const l of this.listeners) {
      try {
        l(sessionId, reason);
      } catch (err) {
        console.error('[proxy-store] remove listener failed:', err);
      }
    }
  }

  /** Reserve a sessionId for an in-flight connect. False if active or already reserved. */
  reserve(sessionId: string): boolean {
    if (this.reserved.has(sessionId) || this.getSession(sessionId)) return false;
    this.reserved.add(sessionId);
    return true;
  }

  release(sessionId: string): void {
    this.reserved.delete(sessionId);
  }

  isReserved(sessionId: string): boolean {
    return this.reserved.has(sessionId);
  }

  createSession(params: {
    sessionId: string;
    password: string;
    durationMinutes: number;
    payerPublicKey?: string;
    now?: number;
  }): ProxySession {
    const now = params.now ?? Date.now();
    if (this.getSession(params.sessionId, now)) {
      throw new Error('Session already active for this sessionId. Use POST /proxy/renew instead.');
    }
    const session: ProxySession = {
      sessionId: params.sessionId,
      password: params.password,
      durationMinutes: params.durationMinutes,
      expiresAt: now + params.durationMinutes * 60_000,
      createdAt: now,
      renewedCount: 0,
      payerPublicKey: params.payerPublicKey,
      bytesUp: 0,
      bytesDown: 0,
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  /**
   * Extend a session by `durationMinutes`. Called after settlement succeeded, so
   * the user has paid: if the session lapsed (or was reaped) while settling, it is
   * revived from `fallback` and extended from now.
   */
  extendSession(
    sessionId: string,
    durationMinutes: number,
    fallback?: ProxySession,
    now = Date.now()
  ): ProxySession {
    let session = this.sessions.get(sessionId);
    if (!session && fallback) {
      session = fallback;
      this.sessions.set(sessionId, session);
    }
    if (!session) {
      throw new Error('No active session found. Call POST /proxy/connect first.');
    }
    session.expiresAt = Math.max(session.expiresAt, now) + durationMinutes * 60_000;
    session.durationMinutes = durationMinutes;
    session.renewedCount += 1;
    return session;
  }

  /** Active (non-expired) session, or undefined. */
  getSession(sessionId: string, now = Date.now()): ProxySession | undefined {
    const s = this.sessions.get(sessionId);
    if (!s || s.expiresAt <= now) return undefined;
    return s;
  }

  /** Session regardless of expiry (for internal bookkeeping). */
  peek(sessionId: string): ProxySession | undefined {
    return this.sessions.get(sessionId);
  }

  /** Active session whose password matches (constant-time). */
  validateCredentials(sessionId: string, password: string, now = Date.now()): ProxySession | undefined {
    const s = this.sessions.get(sessionId);
    // Always do one comparison so timing doesn't reveal whether the id exists.
    const ok = safeEqual(s?.password ?? '\u0000no-session', password);
    if (!s || !ok || s.expiresAt <= now) return undefined;
    return s;
  }

  deleteSession(sessionId: string, reason: ProxySessionRemovedReason = 'disconnected'): boolean {
    const existed = this.sessions.delete(sessionId);
    if (existed) this.emitRemove(sessionId, reason);
    return existed;
  }

  /** Delete every expired session; returns removed ids. */
  purgeExpired(now = Date.now()): string[] {
    const removed: string[] = [];
    for (const [id, s] of this.sessions) {
      if (s.expiresAt <= now) {
        this.sessions.delete(id);
        removed.push(id);
        this.emitRemove(id, 'expired');
      }
    }
    return removed;
  }

  addBytes(sessionId: string, up: number, down: number): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.bytesUp += up;
    s.bytesDown += down;
  }

  get size(): number {
    return this.sessions.size;
  }
}

/** Periodically reap expired sessions (listeners kill their sockets). */
export function startProxyExpiryWorker(store: ProxySessionStore, intervalMs = 5_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    const removed = store.purgeExpired();
    for (const id of removed) console.log(`[proxy-expiry] session ${id.slice(0, 8)}… expired`);
  }, intervalMs);
  timer.unref();
  return timer;
}
