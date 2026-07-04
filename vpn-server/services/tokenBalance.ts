// CEP-18 balance lookup for the X402 token, via raw Casper node JSON-RPC.
//
// Used by GET /balance/:account so the app can show the pay-from account's X402
// balance and pre-flight that it covers a session BEFORE asking the facilitator
// to settle. A doomed transfer_with_authorization still burns facilitator gas and
// comes back as a cryptic CEP-18 `User error: 60001` (InsufficientBalance), so the
// app should never submit one it can already tell will revert.
//
// Deliberately dependency-free (plain fetch, no casper-js-sdk) to dodge the
// CJS/ESM default-export interop the SDK needs under tsx.

/** Env read lazily so dotenv has loaded before first use (import order agnostic). */
function cfg() {
  return {
    nodeUrl: process.env.CASPER_NODE_URL || 'https://node.testnet.casper.network/rpc',
    pkg: (process.env.ASSET_PACKAGE || '').replace(/^hash-/, ''),
    decimals: parseInt(process.env.ASSET_DECIMALS || '9', 10),
    symbol: process.env.ASSET_SYMBOL || 'X402',
  };
}

// The token package can be upgraded (new contract version) but the package hash
// is stable, so resolve+cache the latest contract hash from it.
let cachedContractHash: string | null = null;

async function rpc(method: string, params: unknown): Promise<any> {
  const res = await fetch(cfg().nodeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json();
}

/** Latest contract (entity) hash for the token package. Cached after first resolve. */
async function resolveContractHash(): Promise<string> {
  if (cachedContractHash) return cachedContractHash;
  const pkg = cfg().pkg;
  if (!pkg) throw new Error('ASSET_PACKAGE is not configured');
  const r = await rpc('query_global_state', {
    state_identifier: null,
    key: 'hash-' + pkg,
    path: [],
  });
  const stored = r.result?.stored_value?.ContractPackage || r.result?.stored_value?.Package;
  const versions = stored?.versions;
  if (!versions?.length) {
    throw new Error(`could not resolve token contract from package hash-${pkg}`);
  }
  const latest = versions[versions.length - 1];
  const hash = String(
    latest.contract_hash || latest.entity_hash || latest.addressable_entity_hash || ''
  ).replace(/^(contract-|entity-contract-|hash-)/, '');
  if (!hash) throw new Error('token package version has no contract hash');
  cachedContractHash = hash;
  return hash;
}

/** Accept 00+64-hex address, account-hash-prefixed, or bare 64-hex → 64-hex hash. */
function normalizeAccountHash(input: string): string {
  let h = (input || '').trim().toLowerCase().replace(/^account-hash-/, '');
  if (h.length === 66 && h.startsWith('00')) h = h.slice(2); // strip the 00 address tag
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`invalid account: ${input}`);
  return h;
}

/** CEP-18 balances dictionary key: base64( Key::Account(hash).to_bytes() ) = 0x00 || 32 bytes. */
function balancesDictKey(accountHashHex: string): string {
  const bytes = Buffer.concat([Buffer.from([0x00]), Buffer.from(accountHashHex, 'hex')]);
  return bytes.toString('base64');
}

/** raw base units → human string, e.g. 12500000000 @ 9 decimals → "12.5". */
function formatUnits(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const digits = (neg ? -raw : raw).toString().padStart(decimals + 1, '0');
  const intPart = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return (neg ? '-' : '') + intPart + (frac ? '.' + frac : '');
}

export interface Cep18Balance {
  account: string; // 64-hex account hash
  raw: string; // balance in base units
  decimals: number;
  symbol: string;
  balance: string; // human-readable (raw / 10^decimals)
}

/**
 * X402 balance for a Casper account. Returns 0 (not an error) for an account
 * that has never held the token (no `balances` dictionary entry).
 */
export async function getCep18Balance(accountInput: string): Promise<Cep18Balance> {
  const { decimals, symbol } = cfg();
  const accountHash = normalizeAccountHash(accountInput);
  const contract = await resolveContractHash();
  const srh = (await rpc('chain_get_state_root_hash', {})).result?.state_root_hash;
  if (!srh) throw new Error('could not fetch state root hash');
  const item = balancesDictKey(accountHash);

  // Casper 2.0 may address the token as a legacy contract or an entity — try both.
  const variants = [
    { ContractNamedKey: { key: 'hash-' + contract, dictionary_name: 'balances', dictionary_item_key: item } },
    { EntityNamedKey: { key: 'entity-contract-' + contract, dictionary_name: 'balances', dictionary_item_key: item } },
  ];

  let raw = 0n;
  for (const dictionary_identifier of variants) {
    const res = await rpc('state_get_dictionary_item', {
      state_root_hash: srh,
      dictionary_identifier,
    });
    if (!res.error) {
      const parsed = res.result?.stored_value?.CLValue?.parsed;
      raw = parsed != null ? BigInt(parsed) : 0n;
      break;
    }
    // else: dictionary item / addressing form not found → keep 0 or try next form
  }

  return {
    account: accountHash,
    raw: raw.toString(),
    decimals,
    symbol,
    balance: formatUnits(raw, decimals),
  };
}
