import type { RoutesConfig, HTTPRequestContext } from '@x402/core/server';

import { loadPricingConfig, resolveDurationMinutes } from './services/pricing.js';

const CASPER_TESTNET_CAIP2 = (process.env.CAIP2_CHAIN_ID || 'casper:casper-test') as `${string}:${string}`;
import type { SessionStore } from './services/sessionStore.js';
import type { ParsedRequestBody } from './types/vpn.js';

export type { RoutesConfig as EndpointConfig };

async function readBody(context: HTTPRequestContext): Promise<ParsedRequestBody | null> {
  const body = await context.adapter.getBody?.();
  if (!body || typeof body !== 'object') return null;
  return body as ParsedRequestBody;
}

function requireWireGuardKey(body: ParsedRequestBody | null): string {
  const key = body?.wireguardPublicKey?.trim();
  if (!key) {
    throw new Error('wireguardPublicKey is required in the JSON body');
  }
  return key;
}

/**
 * x402 payment routes for Xelt.
 *
 * POST /connect — first-time VPN access (user picks session duration → price)
 * POST /renew   — extend session in the last 30 seconds before expiry
 *
 * opts.csprAsset is set only in local (native-CSPR) mode; in cloud mode the
 * scheme declares the CEP-18 asset itself.
 */
export function createPaymentConfig(
  casperPayTo: string,
  sessionStore: SessionStore,
  opts?: { network?: `${string}:${string}`; csprAsset?: string }
): RoutesConfig {
  const pricing = loadPricingConfig();
  const network = opts?.network ?? CASPER_TESTNET_CAIP2;
  const extra = opts?.csprAsset ? { asset: opts.csprAsset } : undefined;

  const dynamicPrice =
    (route: 'connect' | 'renew') =>
    async (context: HTTPRequestContext): Promise<string> => {
      const body = await readBody(context);
      const wgKey = requireWireGuardKey(body);

      let fallbackMinutes: number | undefined;
      if (route === 'renew') {
        fallbackMinutes = sessionStore.getSession(wgKey)?.durationMinutes;
      }

      const minutes = resolveDurationMinutes(body, pricing, fallbackMinutes);
      // Plain decimal token amount (e.g. "12.5") → the scheme's money parser
      // converts it to base units for the CEP-18 asset.
      return String(minutes * pricing.pricePerMinuteCSPR);
    };

  return {
    'POST /connect': {
      accepts: [
        {
          scheme: 'exact',
          price: dynamicPrice('connect'),
          network,
          payTo: casperPayTo,
          ...(extra ? { extra } : {}),
        },
      ],
      description: 'Xelt VPN connect — pay to unlock an encrypted tunnel (duration × price/min)',
      mimeType: 'application/json',
      unpaidResponseBody: async () => ({
        contentType: 'application/json',
        body: {
          error: 'payment_required',
          endpoint: '/connect',
          message:
            'Pay to connect to the VPN. Send JSON body with wireguardPublicKey and durationMinutes.',
          hint: 'Call GET /pricing first to see rates, then POST /connect with payment.',
        },
      }),
    },

    'POST /renew': {
      accepts: [
        {
          scheme: 'exact',
          price: dynamicPrice('renew'),
          network,
          payTo: casperPayTo,
          ...(extra ? { extra } : {}),
        },
      ],
      description: 'Xelt VPN renew — extend an active session',
      mimeType: 'application/json',
      unpaidResponseBody: async () => ({
        contentType: 'application/json',
        body: {
          error: 'payment_required',
          endpoint: '/renew',
          message: 'Pay to extend your active VPN session.',
          hint: 'Send wireguardPublicKey in JSON body. Optional durationMinutes for extension length.',
        },
      }),
    },
  };
}

export default createPaymentConfig;
