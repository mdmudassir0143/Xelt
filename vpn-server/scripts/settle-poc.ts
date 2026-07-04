// POC: end-to-end /settle against CSPR.cloud with the REAL X402 token.
// Payer = the deployer account (holds the X402 supply). It signs an EIP-712
// transfer_with_authorization moving 1 X402 to a fresh payee, and we submit to
// the hosted facilitator's /settle — which should push it on-chain (fee-payer
// pays gas). This proves the token + facilitator + demo key end-to-end.
import * as casperNS from 'casper-js-sdk';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/client';

const Casper: any = (casperNS as any).default ?? casperNS;
const { PrivateKey, KeyAlgorithm } = Casper;

const FACILITATOR = 'https://x402-facilitator.cspr.cloud';
const KEY = process.env.CSPR_CLOUD_KEY || '55f79117-fc4d-4d60-9956-65423f39a06a';
const ASSET = '251dd9698092ad08cb01b859beeb8dd0c7cc7a1699316c1e89e7783b605ea98e';

function signerFor(pk: any) {
  return {
    accountAddress: () => '00' + pk.publicKey.accountHash().toHex(),
    publicKey: () => pk.publicKey.toHex(),
    signEIP712: async (digest: Uint8Array) => pk.signAndAddAlgorithmBytes(digest),
  };
}

async function loadOrCreate(path: string) {
  if (existsSync(path)) return PrivateKey.fromPem(readFileSync(path, 'utf8'), KeyAlgorithm.ED25519);
  const pk = await PrivateKey.generate(KeyAlgorithm.ED25519);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, pk.toPem(), { mode: 0o600 });
  return pk;
}

async function main() {
  const payer = await loadOrCreate(join(homedir(), '.xelt', 'x402-deployer.pem')); // holds X402
  const payee = await loadOrCreate(join(homedir(), '.xelt', 'x402-payee.pem'));

  const payerSigner = signerFor(payer);
  const payTo = '00' + payee.publicKey.accountHash().toHex();
  console.log('payer (from) :', payerSigner.accountAddress());
  console.log('payee (to)   :', payTo);
  console.log('asset        :', ASSET);

  const requirements: any = {
    scheme: 'exact',
    network: 'casper:casper-test',
    payTo,
    amount: '1000000000', // 1 X402 (9 decimals)
    asset: ASSET,
    maxTimeoutSeconds: 300,
    extra: { name: 'Casper X402 Token', version: '1' },
  };

  const result: any = await new ExactCasperScheme(payerSigner as any).createPaymentPayload(2, requirements);

  const body = {
    paymentPayload: {
      x402Version: 2,
      resource: { url: 'https://xelt.local/connect' },
      accepted: requirements,
      payload: result.payload,
    },
    paymentRequirements: requirements,
  };

  console.log('\n📡 POST /settle ...');
  const res = await fetch(`${FACILITATOR}/settle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: KEY },
    body: JSON.stringify(body),
  });
  console.log('/settle HTTP :', res.status);
  const text = await res.text();
  console.log('/settle body :', text);

  try {
    const j = JSON.parse(text);
    if (j.success && j.transaction) {
      console.log('\n✅ SETTLED ON-CHAIN');
      console.log('   tx: https://testnet.cspr.live/transaction/' + j.transaction);
    } else {
      console.log('\n⚠️  not settled — reason:', j.errorReason, '|', j.errorMessage);
    }
  } catch {
    /* raw text already printed */
  }
}

main().catch((e) => {
  console.error('ERR', e.message || e);
  process.exit(1);
});
