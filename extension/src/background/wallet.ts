// App-managed Casper payment key (testnet hot wallet), same model as the desktop
// app's cloud mode: ed25519 key generated here, PEM persisted in chrome.storage.local.
// The user funds THIS account with testnet WCSPR (CEP-18 + CEP-3009).
import * as casperNS from 'casper-js-sdk';
import { STORAGE, type WalletInfo } from '../shared/types';

// casper-js-sdk resolves its default export differently under CJS vs ESM.
const Casper: any = (casperNS as any).default ?? casperNS;
const { PrivateKey, KeyAlgorithm } = Casper;

/** Minimal signer the official @make-software/casper-x402 exact client needs. */
export interface CasperSigner {
  accountAddress(): string; // 00 + 64-hex account hash
  publicKey(): string; // algo-prefixed public key hex
  signEIP712(digest: Uint8Array): Promise<Uint8Array>; // 65 bytes [algo | sig]
}

let cachedKey: any = null;
let loading: Promise<any> | null = null;

async function loadOrCreateKey(): Promise<any> {
  if (cachedKey) return cachedKey;
  if (loading) return loading;
  loading = (async () => {
    const stored = (await chrome.storage.local.get(STORAGE.wallet))[STORAGE.wallet] as
      | { pem?: string }
      | undefined;
    if (stored?.pem) {
      cachedKey = PrivateKey.fromPem(stored.pem, KeyAlgorithm.ED25519);
    } else {
      cachedKey = await PrivateKey.generate(KeyAlgorithm.ED25519);
      await chrome.storage.local.set({
        [STORAGE.wallet]: { pem: cachedKey.toPem(), createdAt: new Date().toISOString() },
      });
    }
    return cachedKey;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

export async function getSigner(): Promise<CasperSigner> {
  const pk = await loadOrCreateKey();
  return {
    accountAddress: () => '00' + pk.publicKey.accountHash().toHex(),
    publicKey: () => pk.publicKey.toHex(),
    signEIP712: async (digest: Uint8Array) => pk.signAndAddAlgorithmBytes(digest),
  };
}

export async function getWallet(): Promise<WalletInfo> {
  const pk = await loadOrCreateKey();
  const accountHash: string = pk.publicKey.accountHash().toHex();
  return { accountHash, accountAddress: '00' + accountHash, publicKey: pk.publicKey.toHex() };
}

/** Drop the key; a fresh one is generated on next use. */
export async function resetWallet(): Promise<WalletInfo> {
  cachedKey = null;
  await chrome.storage.local.remove(STORAGE.wallet);
  return getWallet();
}
