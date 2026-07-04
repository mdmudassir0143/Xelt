import * as casperNS from 'casper-js-sdk';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
const Casper = casperNS.default ?? casperNS;
const { PrivateKey, KeyAlgorithm } = Casper;
const NODE = 'https://node.testnet.casper.network/rpc';
const CONTRACT = 'b854c1f23c1abdffe0fb75cc8e986e734f64c1fa122bc4e4d76fef1b17ceace2';

function acct(p){ const pk=PrivateKey.fromPem(readFileSync(p,'utf8'),KeyAlgorithm.ED25519);
  return { hash: pk.publicKey.accountHash().toHex(), pub: pk.publicKey.toHex() }; }
const app=acct(join(homedir(),'.xelt','casper_key.pem'));
const dep=acct(join(homedir(),'.xelt','x402-deployer.pem'));

async function rpc(method,params){ const r=await fetch(NODE,{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}); return r.json(); }

const srh = (await rpc('chain_get_state_root_hash',{})).result.state_root_hash;
console.log('state root       :', srh);

function dictKey(hashHex){
  const bytes = Buffer.concat([Buffer.from([0x00]), Buffer.from(hashHex,'hex')]);
  return bytes.toString('base64');
}
async function bal(label,hashHex){
  const item=dictKey(hashHex);
  // try Casper 2.0 entity-addressed first, then legacy contract-addressed
  const variants=[
    {ContractNamedKey:{key:'hash-'+CONTRACT,dictionary_name:'balances',dictionary_item_key:item}},
    {EntityNamedKey:{key:'entity-contract-'+CONTRACT,dictionary_name:'balances',dictionary_item_key:item}},
  ];
  for(const v of variants){
    const res=await rpc('state_get_dictionary_item',{state_root_hash:srh,dictionary_identifier:v});
    if(!res.error){
      const parsed=res.result?.stored_value?.CLValue?.parsed;
      console.log(label,'X402 balance:', parsed!=null?(Number(BigInt(parsed))/1e9).toFixed(6):'0', '(raw '+parsed+')');
      return;
    }
  }
  console.log(label,'X402 balance: 0  (no dictionary entry — never received tokens)');
}
console.log('APP  account-hash-'+app.hash);
console.log('DEP  account-hash-'+dep.hash);
await bal('APP ',app.hash);
await bal('DEP ',dep.hash);
