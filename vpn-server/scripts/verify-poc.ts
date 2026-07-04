// POC: prove a LOCAL Casper key produces an EIP-712 payload the real CSPR.cloud
// facilitator accepts at /verify. Builds the ClientCasperSigner manually (the
// official toClientCasperSigner default-imports casper-js-sdk and breaks under
// CJS/tsx) and normalizes the casper-js-sdk CJS/ESM interop like CASPER_NOTES.
import * as casperNS from 'casper-js-sdk';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/client';

const Casper: any = (casperNS as any).default ?? casperNS;
const { PrivateKey, KeyAlgorithm } = Casper;

const FACILITATOR = 'https://x402-facilitator.cspr.cloud';
const KEY = process.env.CSPR_CLOUD_KEY || '55f79117-fc4d-4d60-9956-65423f39a06a';

async function main() {
  const pk = await PrivateKey.generate(KeyAlgorithm.ED25519);

  const signer = {
    accountAddress: () => '00' + pk.publicKey.accountHash().toHex(),
    publicKey: () => pk.publicKey.toHex(),
    signEIP712: async (digest: Uint8Array) => pk.signAndAddAlgorithmBytes(digest),
  };
  console.log('local account :', signer.accountAddress());
  console.log('local pubkey  :', signer.publicKey());

  const asset = '81d557c9dcaadea97c34d79bf7b6af07aa9d760e5dd1aabf78a45fb39e072c3a';
  const payTo = '00' + '81d557c9dcaadea97c34d79bf7b6af07aa9d760e5dd1aabf78a45fb39e072c3a';

  const requirements: any = {
    scheme: 'exact',
    network: 'casper:casper-test',
    payTo,
    amount: '1000000000',
    asset,
    maxTimeoutSeconds: 60,
    extra: { name: 'WCSPR', version: '1' },
  };

  const scheme = new ExactCasperScheme(signer as any);
  const result: any = await scheme.createPaymentPayload(2, requirements);
  console.log('built payload :', JSON.stringify(result.payload, null, 2));

  const body = {
    paymentPayload: {
      x402Version: 2,
      resource: { url: 'https://xelt.local/connect' },
      accepted: requirements,
      payload: result.payload,
    },
    paymentRequirements: requirements,
  };

  const res = await fetch(`${FACILITATOR}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: KEY },
    body: JSON.stringify(body),
  });
  console.log('\n/verify HTTP :', res.status);
  console.log('/verify body :', await res.text());
}

main().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});
