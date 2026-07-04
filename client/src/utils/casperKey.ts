// App-managed Casper payment account.
//
// The x402 "exact" scheme (CSPR.cloud facilitator) is signed with a Casper key,
// which the browser wallet can't do (it only signs deploys). So the app holds
// its own Casper ed25519 key — generated in the webview, persisted as PEM by
// Rust at ~/.xelt/casper_key.pem — and signs the EIP-712 authorization locally.
// The user funds THIS account with the CEP-18 (X402) token.
import * as casperNS from 'casper-js-sdk';
import { tauriInvokeSafe } from './tauriBridge';

// casper-js-sdk resolves its default export differently under CJS vs ESM.
const Casper: any = (casperNS as any).default ?? casperNS;
const { PrivateKey, KeyAlgorithm } = Casper;

/** The minimal signer the official exact/client scheme needs. */
export interface CasperSigner {
  accountAddress(): string; // 00 + 64-hex account hash
  publicKey(): string; // algo-prefixed public key hex
  signEIP712(digest: Uint8Array): Promise<Uint8Array>; // 65 bytes [algo | 64 sig]
}

let cachedKey: any = null;

async function loadOrCreateKey(): Promise<any> {
  if (cachedKey) return cachedKey;
  const existing = await tauriInvokeSafe<string | null>('casper_key_read');
  if (existing) {
    cachedKey = PrivateKey.fromPem(existing, KeyAlgorithm.ED25519);
  } else {
    cachedKey = await PrivateKey.generate(KeyAlgorithm.ED25519);
    await tauriInvokeSafe('casper_key_write', { pem: cachedKey.toPem() });
  }
  return cachedKey;
}

/** Build the signer the ExactCasperScheme client expects. */
export async function getCasperSigner(): Promise<CasperSigner> {
  const pk = await loadOrCreateKey();
  return {
    accountAddress: () => '00' + pk.publicKey.accountHash().toHex(),
    publicKey: () => pk.publicKey.toHex(),
    signEIP712: async (digest: Uint8Array) => pk.signAndAddAlgorithmBytes(digest),
  };
}

export interface CasperAccount {
  publicKey: string;
  accountHash: string; // 64-hex
  accountAddress: string; // 00 + 64-hex (this is what you fund with X402)
}

/** The app's Casper payment account (stable across launches). */
export async function getCasperAccount(): Promise<CasperAccount> {
  const pk = await loadOrCreateKey();
  const accountHash = pk.publicKey.accountHash().toHex();
  return {
    publicKey: pk.publicKey.toHex(),
    accountHash,
    accountAddress: '00' + accountHash,
  };
}
