// Fund a payer account with testnet WCSPR (Wrapped CSPR) — the official CEP-3009
// token the CSPR.cloud x402 facilitator settles on Casper testnet.
//
// The deployer/treasury key (~/.xelt/x402-deployer.pem) wraps its own testnet CSPR
// into WCSPR (Odra payable `deposit`, called through proxy_caller_with_return.wasm),
// then transfers WCSPR to the recipient.
//
//   npx tsx scripts/fund-wcspr.ts <accountAddress 00+64hex> [amountWCSPR=50]
//   npx tsx scripts/fund-wcspr.ts --wrap-only [amountWCSPR]
//
import * as casperNS from 'casper-js-sdk';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const Casper: any = (casperNS as any).default ?? casperNS;
const { PrivateKey, KeyAlgorithm, SessionBuilder, ContractCallBuilder, Args, CLValue, CLTypeUInt8, Key, RpcClient, HttpHandler } =
  Casper;

const NODE_URL = process.env.CASPER_NODE_URL || 'https://node.testnet.casper.network/rpc';
const CHAIN_NAME = process.env.CASPER_NETWORK_NAME || 'casper-test';
/** Testnet WCSPR package (make-software/casper-x402 .env.testnet). */
const WCSPR_PACKAGE = (process.env.WCSPR_PACKAGE || '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e').replace(/^hash-/, '');
const KEY_PATH = process.env.TREASURY_KEY || join(homedir(), '.xelt', 'x402-deployer.pem');
const PROXY_WASM = join(dirname(fileURLToPath(import.meta.url)), 'proxy_caller_with_return.wasm');

const motes = (cspr: number) => BigInt(Math.round(cspr * 1e9));
const rpc = new RpcClient(new HttpHandler(NODE_URL));

async function waitFor(hash: string, label: string) {
  console.log(`${label} tx: https://testnet.cspr.live/transaction/${hash}`);
  const start = Date.now();
  while (Date.now() - start < 180_000) {
    await new Promise((r) => setTimeout(r, 4000));
    try {
      const info = await rpc.getTransactionByTransactionHash(hash);
      const res = info.executionInfo?.executionResult;
      if (res) {
        if (res.errorMessage) throw new Error(`${label} failed: ${res.errorMessage}`);
        console.log(`  ✅ ${label} executed`);
        return;
      }
    } catch (e: any) {
      if (String(e.message).includes(`${label} failed`)) throw e;
    }
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Odra payable call: proxy_caller attaches CSPR and calls `deposit` on WCSPR. */
async function wrap(pk: any, amount: number) {
  const inner = Args.fromMap({});
  const innerBytes: Uint8Array = inner.toBytes();
  const args = Args.fromMap({
    package_hash: CLValue.newCLByteArray(Uint8Array.from(Buffer.from(WCSPR_PACKAGE, 'hex'))),
    entry_point: CLValue.newCLString('deposit'),
    args: CLValue.newCLList(CLTypeUInt8, Array.from(innerBytes).map((b) => CLValue.newCLUint8(b))),
    attached_value: CLValue.newCLUInt512(motes(amount)),
    amount: CLValue.newCLUInt512(motes(amount)),
  });
  const tx = new SessionBuilder()
    .from(pk.publicKey)
    .wasm(new Uint8Array(readFileSync(PROXY_WASM)))
    .runtimeArgs(args)
    .chainName(CHAIN_NAME)
    .payment(10_000_000_000)
    .build();
  tx.sign(pk);
  const put = await rpc.putTransaction(tx);
  await waitFor(put.transactionHash.toHex(), `wrap ${amount} CSPR → WCSPR`);
}

async function transfer(pk: any, recipientAddr: string, amount: number) {
  const hex = recipientAddr.replace(/^account-hash-/, '').replace(/^00/, '');
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`bad recipient account hash: ${recipientAddr}`);
  const tx = new ContractCallBuilder()
    .from(pk.publicKey)
    .byPackageHash(WCSPR_PACKAGE)
    .entryPoint('transfer')
    .runtimeArgs(
      Args.fromMap({
        recipient: CLValue.newCLKey(Key.newKey('account-hash-' + hex)),
        amount: CLValue.newCLUInt256(motes(amount)),
      })
    )
    .chainName(CHAIN_NAME)
    .payment(5_000_000_000)
    .build();
  tx.sign(pk);
  const put = await rpc.putTransaction(tx);
  await waitFor(put.transactionHash.toHex(), `transfer ${amount} WCSPR → ${hex.slice(0, 10)}…`);
}

async function main() {
  const pk = PrivateKey.fromPem(readFileSync(KEY_PATH, 'utf8'), KeyAlgorithm.ED25519);
  const wrapOnly = process.argv.includes('--wrap-only');
  const pos = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const recipient = wrapOnly ? undefined : pos[0];
  const amount = Number((wrapOnly ? pos[0] : pos[1]) || '50');
  if (!wrapOnly && !recipient) throw new Error('usage: fund-wcspr.ts <accountAddress> [amount] | --wrap-only [amount]');
  console.log(`Treasury: 00${pk.publicKey.accountHash().toHex()}`);
  await wrap(pk, amount);
  if (recipient) await transfer(pk, recipient, amount);
  console.log(`\nDone. Check: curl http://localhost:4021/balance/${recipient ?? '00' + pk.publicKey.accountHash().toHex()}`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
