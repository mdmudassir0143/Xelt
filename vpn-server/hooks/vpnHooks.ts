import type { ProtectedRequestHook } from '@x402/core/server';

import { loadPricingConfig, resolveDurationMinutes } from '../services/pricing.js';
import { probeBoringtunHealth } from '../services/boringtun.js';
import { SessionStore } from '../services/sessionStore.js';
import { isValidProxySessionId, type ProxySessionStore } from '../services/proxySessionStore.js';
import type { ParsedRequestBody } from '../types/vpn.js';

async function readBody(context: Parameters<ProtectedRequestHook>[0]): Promise<ParsedRequestBody | null> {
  const body = await context.adapter.getBody?.();
  if (!body || typeof body !== 'object') return null;
  return body as ParsedRequestBody;
}

/**
 * Runs before x402 payment on protected routes.
 * - Validates JSON body
 * - For /renew: requires an active session
 */
export function createVpnProtectedRequestHook(
  sessionStore: SessionStore,
  proxyStore?: ProxySessionStore
): ProtectedRequestHook {
  const pricing = loadPricingConfig();

  return async (context) => {
    const body = await readBody(context);

    // Proxy-gateway routes (Chrome extension): no WireGuard key, no boringtun.
    if (context.path.startsWith('/proxy/')) {
      const sessionId = body?.sessionId;
      if (!isValidProxySessionId(sessionId)) {
        return { abort: true, reason: 'sessionId must be 16–64 chars of [A-Za-z0-9_-]' };
      }
      if (!proxyStore) {
        return { abort: true, reason: 'Proxy gateway not enabled on this server' };
      }
      const active = proxyStore.getSession(sessionId);
      const isRenew = context.path === '/proxy/renew';
      try {
        resolveDurationMinutes(body, pricing, isRenew ? active?.durationMinutes : undefined);
      } catch (err) {
        return { abort: true, reason: err instanceof Error ? err.message : 'Invalid durationMinutes' };
      }
      if (isRenew) {
        if (!active) {
          return { abort: true, reason: 'No active session. Call POST /proxy/connect first.' };
        }
      } else if (active || proxyStore.isReserved(sessionId)) {
        return {
          abort: true,
          reason: 'Session already active for this sessionId. Use POST /proxy/renew instead.',
        };
      }
      return;
    }

    const wgKey = body?.wireguardPublicKey?.trim();

    if (!wgKey) {
      return { abort: true, reason: 'wireguardPublicKey is required in JSON body' };
    }

    try {
      resolveDurationMinutes(body, pricing);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid durationMinutes';
      return { abort: true, reason: message };
    }

    const boringtun = await probeBoringtunHealth();
    if (!boringtun.ok) {
      return {
        abort: true,
        reason: boringtun.message,
      };
    }

    if (context.path === '/renew' || context.routePattern === 'POST /renew') {
      const session = sessionStore.getSession(wgKey);
      if (!session) {
        return { abort: true, reason: 'No active session. Call POST /connect first.' };
      }
    }

    if (context.path === '/connect' || context.routePattern === 'POST /connect') {
      const existing = sessionStore.getSession(wgKey);
      if (existing) {
        return {
          abort: true,
          reason: 'Session already active for this WireGuard key. Use POST /renew instead.',
        };
      }
    }
  };
}
