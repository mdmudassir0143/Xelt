// Deploy the CEP-18 + x402 (transfer_with_authorization) token on Casper testnet.
//
// The deployer key is generated once and stored LOCALLY at ~/.xelt/x402-deployer.pem
// (never printed). Contract install costs ~800 CSPR, so that account must be funded
// from the testnet faucet first.
//
//   npx tsx scripts/deploy-token.ts            # generate key + show address to fund
//   npx tsx scripts/deploy-token.ts --deploy   # once funded: install the token
//
import * as casperNS from 'casper-js-sdk';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const Casper: any = (casperNS as any).default ?? casperNS;
const {
  PrivateKey,
  KeyAlgorithm,
  SessionBuilder,
  ContractCallBuilder,
  Args,
  CLValue,
  Key,
  RpcClient,
  HttpHandler,
} = Casper;

const NODE_URL = process.env.CASPER_NODE_URL || 'https://node.testnet.casper.network/rpc';
const CHAIN_NAME = process.env.CASPER_NETWORK_NAME || 'casper-test';
const CAIP2 = process.env.CAIP2_CHAIN_ID || 'casper:casper-test';
const ASSET_PACKAGE =
  (process.env.ASSET_PACKAGE || '251dd9698092ad08cb01b859beeb8dd0c7cc7a1699316c1e89e7783b605ea98e').replace(
    /^hash-/,
    ''
  );
const KEY_PATH = join(homedir(), '.xelt', 'x402-deployer.pem');
const WASM_PATH = join(dirname(fileURLToPath(import.meta.url)), 'Cep18X402.wasm');

async function loadOrCreateKey() {
  if (existsSync(KEY_PATH)) {
    return PrivateKey.fromPem(readFileSync(KEY_PATH, 'utf8'), KeyAlgorithm.ED25519);
  }
  const pk = await PrivateKey.generate(KeyAlgorithm.ED25519);
  mkdirSync(dirname(KEY_PATH), { recursive: true });
  writeFileSync(KEY_PATH, pk.toPem(), { mode: 0o600 });
  console.log(`\n🔑 Generated a new deployer key → ${KEY_PATH} (keep this safe)\n`);
  return pk;
}

/** Transfer X402 from the deployer (holds the supply) to an account. */
async function fundToken(recipientAddr: string, amountX402: number) {
  const pk = await loadOrCreateKey();
  const rpc = new RpcClient(new HttpHandler(NODE_URL));
  const hex = recipientAddr.replace(/^account-hash-/, '').replace(/^00/, '');
  if (hex.length !== 64) throw new Error(`bad recipient account hash: ${recipientAddr}`);

  const args = Args.fromMap({
    recipient: CLValue.newCLKey(Key.newKey('account-hash-' + hex)),
    amount: CLValue.newCLUInt256(BigInt(Math.round(amountX402 * 1e9))),
  });

  console.log(`Transferring ${amountX402} X402 → account-hash-${hex} ...`);
  const tx = new ContractCallBuilder()
    .from(pk.publicKey)
    .byPackageHash(ASSET_PACKAGE)
    .entryPoint('transfer')
    .runtimeArgs(args)
    .chainName(CHAIN_NAME)
    .payment(5_000_000_000)
    .build();
  tx.sign(pk);

  const put = await rpc.putTransaction(tx);
  const hash = put.transactionHash.toHex();
  console.log('Transfer tx :', hash);
  console.log('Explorer    : https://testnet.cspr.live/transaction/' + hash);

  const start = Date.now();
  while (Date.now() - start < 120_000) {
    await new Promise((r) => setTimeout(r, 4000));
    try {
      const info = await rpc.getTransactionByTransactionHash(hash);
      const exec = info.executionInfo;
      if (exec && exec.executionResult) {
        if (exec.executionResult.errorMessage) {
          throw new Error('transfer failed: ' + exec.executionResult.errorMessage);
        }
        console.log(`\n✅ Funded ${amountX402} X402 to the app account.`);
        return;
      }
    } catch (e: any) {
      if (String(e.message).includes('transfer failed')) throw e;
    }
  }
  throw new Error('timed out waiting for transfer execution');
}

async function main() {
  const fundIdx = process.argv.indexOf('--fund');
  if (fundIdx !== -1) {
    const recipient = process.argv[fundIdx + 1];
    const amount = Number(process.argv[fundIdx + 2] || '100');
    if (!recipient) throw new Error('usage: --fund <accountAddress> [amountX402]');
    await fundToken(recipient, amount);
    return;
  }

  const deploy = process.argv.includes('--deploy');
  const pk = await loadOrCreateKey();
  const pubHex = pk.publicKey.toHex();
  const accountHash = pk.publicKey.accountHash().toHex();
  const rpc = new RpcClient(new HttpHandler(NODE_URL));

  console.log('Deployer public key :', pubHex);
  console.log('Deployer account    : account-hash-' + accountHash);
  console.log('Node                :', NODE_URL, '| chain', CHAIN_NAME);

  // Best-effort balance check.
  let balance = 'unknown';
  try {
    const id = Casper.PurseIdentifier.fromPublicKey(pk.publicKey);
    const res = await rpc.queryLatestBalance(id);
    balance = (Number(BigInt(res.balance.toString())) / 1e9).toFixed(2) + ' CSPR';
  } catch {
    /* purse may not exist until funded */
  }
  console.log('Balance             :', balance);

  if (!deploy) {
    console.log('\n👉 Fund this account with ~1000 testnet CSPR:');
    console.log('   https://testnet.cspr.live/tools/faucet   (public key: ' + pubHex + ')');
    console.log('\nThen run:  npx tsx scripts/deploy-token.ts --deploy\n');
    return;
  }

  console.log('\n📦 Installing Cep18X402.wasm ...');
  const wasm = new Uint8Array(readFileSync(WASM_PATH));

  const args = Args.fromMap({
    name: CLValue.newCLString('Casper X402 Token'),
    symbol: CLValue.newCLString('X402'),
    decimals: CLValue.newCLUint8(9),
    initial_supply: CLValue.newCLUInt256(1_000_000_000_000_000n),
    chain_id: CLValue.newCLString(CAIP2),
    odra_cfg_is_upgradable: CLValue.newCLValueBool(true),
    odra_cfg_is_upgrade: CLValue.newCLValueBool(false),
    odra_cfg_allow_key_override: CLValue.newCLValueBool(true),
    odra_cfg_package_hash_key_name: CLValue.newCLString('X402_package_hash'),
  });

  const tx = new SessionBuilder()
    .from(pk.publicKey)
    .wasm(wasm)
    .installOrUpgrade()
    .runtimeArgs(args)
    .chainName(CHAIN_NAME)
    .payment(800_000_000_000)
    .build();
  tx.sign(pk);

  const put = await rpc.putTransaction(tx);
  const hash = put.transactionHash.toHex();
  console.log('Install tx hash     :', hash);
  console.log('Explorer            : https://testnet.cspr.live/transaction/' + hash);

  console.log('\n⏳ Waiting for execution (up to 3 min) ...');
  const start = Date.now();
  let ok = false;
  while (Date.now() - start < 180_000) {
    await new Promise((r) => setTimeout(r, 4000));
    try {
      const info = await rpc.getTransactionByTransactionHash(hash);
      const exec = info.executionInfo;
      if (exec && exec.executionResult) {
        if (exec.executionResult.errorMessage) {
          throw new Error('execution failed: ' + exec.executionResult.errorMessage);
        }
        ok = true;
        break;
      }
    } catch (e: any) {
      if (String(e.message).includes('execution failed')) throw e;
      // not found yet — keep polling
    }
  }
  if (!ok) throw new Error('timed out waiting for install execution');
  console.log('✅ Install executed.');

  // Resolve the package hash from the install transaction effects. On Casper 2.0
  // the account entity doesn't return named keys inline, but the install writes a
  // single `package-<hash>` under the X402_package_hash named key — pull it from
  // the raw transaction effects.
  console.log('\n🔎 Resolving X402_package_hash ...');
  try {
    const resp = await fetch(NODE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'info_get_transaction',
        params: { transaction_hash: { Version1: hash } },
      }),
    });
    const text = await resp.text();
    const m = text.match(/package-([0-9a-f]{64})/);
    if (m) {
      console.log('\n🎉 ASSET_PACKAGE =', m[1]);
      console.log('   ASSET_NAME    = Casper X402 Token');
      console.log('   (put these in vpn-server/.env)\n');
    } else {
      console.log('Package hash not found in effects. Check the explorer:');
      console.log('  https://testnet.cspr.live/transaction/' + hash);
    }
  } catch (e: any) {
    console.log('Could not read transaction effects:', e.message);
    console.log('  https://testnet.cspr.live/transaction/' + hash);
  }
}

main().catch((e) => {
  console.error('\n❌', e.message || e);
  process.exit(1);
});
