/**
 * Proxy-gateway routes (Chrome extension path).
 *
 * Settle-before-activate: @x402/hono runs the route handler BEFORE settling the
 * payment. So the paid handlers here only *stage* a pending change on the context
 * (`c.set('proxyPending', …)`) and return a provisional 200. The middleware from
 * `createProxySettlementMiddleware()` — registered BEFORE the payment middleware —
 * runs after settlement and commits the pending change only when the final response
 * is 2xx and carries a PAYMENT-RESPONSE header that decodes to `success: true`.
 * It then rewrites the body with the committed values (real expiresAt etc.).
 * Any other outcome discards the pending change, so no settlement ⇒ no session.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { decodePaymentResponseHeader } from '@x402/core/http';

import { loadPricingConfig, priceDescription, resolveDurationMinutes } from '../services/pricing.js';
import {
  generateProxyPassword,
  isValidProxySessionId,
  safeEqual,
  type ProxySession,
  type ProxySessionStore,
} from '../services/proxySessionStore.js';
import type { ParsedRequestBody } from '../types/vpn.js';

export interface ProxyEnv {
  proxyStore: ProxySessionStore;
  /** What clients are told to use as the proxy host/port. */
  proxyPublicHost: string;
  proxyPort: number;
}

export type ProxyPendingChange =
  | {
      kind: 'connect';
      sessionId: string;
      password: string;
      durationMinutes: number;
      payerPublicKey?: string;
    }
  | { kind: 'renew'; sessionId: string; durationMinutes: number; snapshot: ProxySession };

declare module 'hono' {
  interface ContextVariableMap {
    proxyPending: ProxyPendingChange | undefined;
  }
}

function body(c: Context): ParsedRequestBody | null {
  const b = c.get('parsedBody');
  return b && typeof b === 'object' ? (b as ParsedRequestBody) : null;
}

function bearer(c: Context): string | null {
  const h = c.req.header('authorization');
  const m = h ? /^\s*Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m ? m[1] : null;
}

/** True iff the response carries a PAYMENT-RESPONSE header decoding to success. */
export function paymentSettled(res: Response | undefined): boolean {
  if (!res || res.status < 200 || res.status >= 300) return false;
  const header = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
  if (!header) return false;
  try {
    return decodePaymentResponseHeader(header).success === true;
  } catch {
    return false;
  }
}

/**
 * Wraps the x402 payment middleware for /proxy/connect and /proxy/renew.
 * Must be registered BEFORE app.use(paymentMiddlewareFromHTTPServer(...)).
 */
export function createProxySettlementMiddleware(env: ProxyEnv): MiddlewareHandler {
  const pricing = loadPricingConfig();

  return async (c, next) => {
    if (c.req.method !== 'POST' || (c.req.path !== '/proxy/connect' && c.req.path !== '/proxy/renew')) {
      return next();
    }

    try {
      await next();
    } catch (err) {
      const p = c.get('proxyPending');
      if (p?.kind === 'connect') env.proxyStore.release(p.sessionId);
      c.set('proxyPending', undefined);
      throw err;
    }

    const pending = c.get('proxyPending');
    if (!pending) return;
    c.set('proxyPending', undefined);

    try {
      if (!paymentSettled(c.res)) {
        console.log(`[proxy] ${pending.kind} ${pending.sessionId.slice(0, 8)}… not settled — discarded`);
        return;
      }

      let payload: Record<string, unknown>;
      if (pending.kind === 'connect') {
        const s = env.proxyStore.createSession({
          sessionId: pending.sessionId,
          password: pending.password,
          durationMinutes: pending.durationMinutes,
          payerPublicKey: pending.payerPublicKey,
        });
        payload = {
          status: 'ok',
          sessionId: s.sessionId,
          proxy: {
            scheme: 'http',
            host: env.proxyPublicHost,
            port: env.proxyPort,
            username: s.sessionId,
            password: s.password,
          },
          durationMinutes: s.durationMinutes,
          expiresAt: new Date(s.expiresAt).toISOString(),
          pricePaidDescription: priceDescription(s.durationMinutes, pricing),
        };
      } else {
        const s = env.proxyStore.extendSession(pending.sessionId, pending.durationMinutes, pending.snapshot);
        payload = {
          status: 'ok',
          sessionId: s.sessionId,
          expiresAt: new Date(s.expiresAt).toISOString(),
          durationMinutes: s.durationMinutes,
          renewedCount: s.renewedCount,
          pricePaidDescription: priceDescription(pending.durationMinutes, pricing),
        };
      }
      console.log(`[proxy] ${pending.kind} ${pending.sessionId.slice(0, 8)}… settled — committed`);

      const headers = new Headers(c.res.headers);
      headers.delete('content-length');
      headers.set('content-type', 'application/json');
      c.res = undefined;
      c.res = new Response(JSON.stringify(payload), { status: 200, headers });
    } catch (err) {
      // Paid but commit failed (should not happen: reservation prevents races).
      console.error('[proxy] commit after settlement failed:', err);
    } finally {
      if (pending.kind === 'connect') env.proxyStore.release(pending.sessionId);
    }
  };
}

/** POST /proxy/connect — payment verified (not yet settled): stage a new session. */
export function createProxyConnectHandler(env: ProxyEnv) {
  const pricing = loadPricingConfig();
  return (c: Context) => {
    const b = body(c);
    const sessionId = b?.sessionId;
    if (!isValidProxySessionId(sessionId)) {
      return c.json({ error: 'sessionId must be 16–64 chars of [A-Za-z0-9_-]' }, 400);
    }
    let durationMinutes: number;
    try {
      durationMinutes = resolveDurationMinutes(b, pricing);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Invalid durationMinutes' }, 400);
    }
    // Returning >=400 makes x402 cancel the payment (no settlement, no charge).
    if (!env.proxyStore.reserve(sessionId)) {
      return c.json({ error: 'Session already active or being created for this sessionId' }, 409);
    }
    const password = generateProxyPassword();
    const payerPublicKey =
      typeof b?.payerPublicKey === 'string' && b.payerPublicKey.trim() ? b.payerPublicKey.trim() : undefined;
    c.set('proxyPending', { kind: 'connect', sessionId, password, durationMinutes, payerPublicKey });

    // Provisional body; replaced with committed values after settlement.
    return c.json({
      status: 'ok',
      sessionId,
      proxy: { scheme: 'http', host: env.proxyPublicHost, port: env.proxyPort, username: sessionId, password },
      durationMinutes,
      expiresAt: new Date(Date.now() + durationMinutes * 60_000).toISOString(),
      pricePaidDescription: priceDescription(durationMinutes, pricing),
    });
  };
}

/** POST /proxy/renew — payment verified (not yet settled): stage an extension. */
export function createProxyRenewHandler(env: ProxyEnv) {
  const pricing = loadPricingConfig();
  return (c: Context) => {
    const b = body(c);
    const sessionId = b?.sessionId;
    if (!isValidProxySessionId(sessionId)) {
      return c.json({ error: 'sessionId must be 16–64 chars of [A-Za-z0-9_-]' }, 400);
    }
    const session = env.proxyStore.getSession(sessionId);
    if (!session) {
      return c.json({ error: 'No active session. Call POST /proxy/connect first.' }, 404);
    }
    let durationMinutes: number;
    try {
      durationMinutes = resolveDurationMinutes(b, pricing, session.durationMinutes);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Invalid durationMinutes' }, 400);
    }
    c.set('proxyPending', { kind: 'renew', sessionId, durationMinutes, snapshot: session });
    return c.json({
      status: 'ok',
      sessionId,
      expiresAt: new Date(session.expiresAt + durationMinutes * 60_000).toISOString(),
      durationMinutes,
      renewedCount: session.renewedCount + 1,
      pricePaidDescription: priceDescription(durationMinutes, pricing),
    });
  };
}

/** GET /proxy/session/:sessionId — Bearer <password>. */
export function createProxySessionStatusHandler(env: ProxyEnv) {
  return (c: Context) => {
    const sessionId = c.req.param('sessionId') ?? '';
    if (!isValidProxySessionId(sessionId)) {
      return c.json({ error: 'invalid sessionId' }, 400);
    }
    const session = env.proxyStore.getSession(sessionId);
    if (!session) return c.json({ active: false, sessionId });
    const token = bearer(c);
    if (!token || !safeEqual(session.password, token)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    return c.json({
      active: true,
      sessionId,
      expiresAt: new Date(session.expiresAt).toISOString(),
      secondsRemaining: Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)),
      durationMinutes: session.durationMinutes,
      renewedCount: session.renewedCount,
      bytesUp: session.bytesUp,
      bytesDown: session.bytesDown,
    });
  };
}

/** POST /proxy/disconnect — Bearer <password>, body { sessionId }. No refund. */
export function createProxyDisconnectHandler(env: ProxyEnv) {
  return (c: Context) => {
    const sessionId = body(c)?.sessionId;
    if (!isValidProxySessionId(sessionId)) {
      return c.json({ error: 'sessionId must be 16–64 chars of [A-Za-z0-9_-]' }, 400);
    }
    const session = env.proxyStore.peek(sessionId);
    if (!session) return c.json({ status: 'ok' }); // already gone — idempotent
    const token = bearer(c);
    if (!token || !safeEqual(session.password, token)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    env.proxyStore.deleteSession(sessionId, 'disconnected'); // listener kills sockets
    return c.json({ status: 'ok' });
  };
}
