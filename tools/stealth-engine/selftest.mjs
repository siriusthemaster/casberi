// Runs the committed Resources/stealth-engine.js the way the hidden web view does: in a context with browser
// globals only (no require, process or Buffer), its one network door `webkit.messageHandlers.engineNet` answered
// by an in-memory chain. Pays the account with the SDK's sender, then checks that the engine finds the payment,
// signs a sweep that recovers to the one-time address, and never lets key material into `state`.
//   node selftest.mjs          (needs npm ci first; no network, nothing is signed with a real key)
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ANNOUNCEMENT_TOPIC, generatePqKeys, preparePqPayment } from '@ephmoney/stealth-receive/pq';
import { encodeAbiParameters, parseTransaction, recoverTransactionAddress } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const bundle = readFileSync(join(here, '../../Casberi/Casberi/Resources/stealth-engine.js'), 'utf8');

const SIG = `0x${'ab'.repeat(64)}1b`;
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const ours = generatePqKeys({ signature: SIG });
const theirs = generatePqKeys({ master: `0x${'0c'.repeat(32)}` });
const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');

// ---- an in-memory chain behind JSON-RPC
const logs = [];
const balances = new Map();
const nonces = new Map();
let head = 20_000;
const seenHosts = new Set();
const pay = (meta, amountWei, block) => {
  const p = preparePqPayment({ metaAddress: meta, amountWei });
  logs.push({
    topics: [ANNOUNCEMENT_TOPIC, word('3'), word(p.stealthAddress), word('0xcafe')],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [p.ephemeralPubKey, p.metadata]),
    blockNumber: `0x${block.toString(16)}`, transactionHash: word(`${block.toString(16)}${logs.length}`), logIndex: '0x0',
  });
  balances.set(p.stealthAddress.toLowerCase(), amountWei);
  head = Math.max(head, block);
  return p;
};
function rpc(method, params = []) {
  switch (method) {
    case 'eth_chainId': return '0x1';
    case 'eth_blockNumber': return `0x${head.toString(16)}`;
    case 'eth_getLogs': {
      const f = params[0]; const from = Number(f.fromBlock); const to = f.toBlock === 'latest' ? head : Number(f.toBlock);
      if (to - from + 1 > 1000) throw Object.assign(new Error('query exceeds max block range 1000'), { code: -32600 });
      return logs.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to && f.topics.every((t, i) => t === null || (Array.isArray(t) ? t : [t]).some((x) => l.topics[i]?.toLowerCase() === x.toLowerCase())));
    }
    case 'eth_getBalance': return `0x${(balances.get(String(params[0]).toLowerCase()) ?? 0n).toString(16)}`;
    case 'eth_getCode': return '0x';
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0x5208';
    case 'eth_getTransactionCount': return `0x${(nonces.get(String(params[0]).toLowerCase()) ?? 0).toString(16)}`;
    default: throw new Error(`unexpected ${method}`);
  }
}
const engineNet = {
  async postMessage({ url, method, body, purpose }) {
    seenHosts.add(`${new URL(url).host} ${purpose}`);
    assert.equal(method, 'POST');
    const q = JSON.parse(body);
    let payload;
    try { payload = { jsonrpc: '2.0', id: q.id, result: rpc(q.method, q.params) }; }
    catch (e) { payload = { jsonrpc: '2.0', id: q.id, error: { code: e.code ?? -32000, message: e.message } }; }
    return { status: 200, headers: { 'content-type': 'application/json' }, body64: Buffer.from(JSON.stringify(payload)).toString('base64') };
  },
};

// ---- the web view: browser globals, nothing else
const logsOut = [];
const sandbox = {
  console, TextEncoder, TextDecoder, URL, URLSearchParams, Headers, Request, Response, Blob, DOMException,
  atob, btoa, crypto: globalThis.crypto, performance, queueMicrotask, setTimeout, clearTimeout, AbortController,
  fetch: async () => { throw new Error('the page fetch must not be reached: connect-src is casberi-engine: only'); },
  webkit: { messageHandlers: { engineNet, engineLog: { postMessage: (m) => logsOut.push(m) } } },
};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
for (const name of ['require', 'process', 'Buffer', 'module']) assert.equal(vm.runInContext(`typeof ${name}`, ctx), 'undefined', `${name} must not exist in the sandbox`);
vm.runInContext(bundle, ctx);
assert.deepEqual(logsOut, ['ready']);

const call = async (method, params) => {
  const out = JSON.parse(await vm.runInContext('globalThis.casberiEngine', ctx).call(method, params === undefined ? undefined : JSON.stringify(params)));
  return out;
};
const ok = async (method, params) => { const o = await call(method, params); assert.equal(o.ok, true, JSON.stringify(o)); return o.value; };

// 1. refuses other chains, plain http and a node on the wrong chain
assert.equal((await call('open', { account: ACCOUNT, chainId: 137, rpcUrl: 'https://rpc.example', startBlock: 0 })).error.name, 'BadChain');
assert.equal((await call('open', { account: ACCOUNT, chainId: 1, rpcUrl: 'http://rpc.example', startBlock: 0 })).error.name, 'BadRpc');
assert.equal((await call('open', { account: ACCOUNT, chainId: 11155111, rpcUrl: 'https://rpc.example', startBlock: 0 })).error.name, 'WrongChain');
assert.equal((await call('sync')).error.name, 'NotOpen');
assert.equal((await call('nope')).error.name, 'UnknownMethod');

// 2. open, ask for the message, unlock: the meta-address is the one the SDK derives from the same signature
await ok('open', { account: ACCOUNT, chainId: 1, rpcUrl: 'https://rpc.example', startBlock: 10_000 });
const req = await ok('keyRequest');
assert.ok(req.message.length > 10);
const u = await ok('unlock', { signature: SIG });
assert.equal(u.metaAddress, ours.metaAddress);
assert.ok(u.metaUri.startsWith('st:eth:0x'));
assert.ok(!JSON.stringify(u).includes(ours.masterKey.slice(2)));

// 3. payments: two for us among someone else's; sync halves the refused range, finds only ours
const mine = [pay(ours.metaAddress, 10n ** 16n, 10_050), pay(ours.metaAddress, 3n * 10n ** 15n, 19_999)];
pay(theirs.metaAddress, 10n ** 16n, 12_000);
const s1 = await ok('sync');
assert.deepEqual(s1.newPayments.map((p) => p.stealthAddress.toLowerCase()), mine.map((p) => p.stealthAddress.toLowerCase()));
assert.equal(s1.scannedTo, 20_000);
const dump = JSON.stringify(s1.state).toLowerCase();
for (const secret of [ours.masterKey, ours.trackingKey]) assert.ok(!dump.includes(secret.slice(2).toLowerCase()), 'state holds key material');
assert.ok(!dump.includes('privatekey'));

// 4. a second page resumes from the persisted state and returns only what is new
await ok('lock');
await ok('open', { account: ACCOUNT, chainId: 1, rpcUrl: 'https://rpc.example', startBlock: 10_000, state: s1.state });
await ok('unlock', { signature: SIG });
const late = pay(ours.metaAddress, 2n * 10n ** 16n, 20_400);
const s2 = await ok('sync');
assert.deepEqual(s2.newPayments.map((p) => p.stealthAddress), [late.stealthAddress]);
assert.equal((await ok('payments')).length, 3);

// 5. sweep: a signed raw transaction whose signer is the one-time address, to the account, value + fee = balance
const sw = await ok('sweep', { stealthAddress: late.stealthAddress, blockNumber: 20_400 });
const tx = parseTransaction(sw.rawTx);
assert.equal(tx.to.toLowerCase(), ACCOUNT);
assert.equal(tx.chainId, 1);
assert.equal(tx.value + tx.gas * tx.maxFeePerGas, 2n * 10n ** 16n);
assert.equal((await recoverTransactionAddress({ serializedTransaction: sw.rawTx })).toLowerCase(), late.stealthAddress.toLowerCase());
assert.ok(!JSON.stringify(sw).toLowerCase().includes('privatekey'));

// 6. an address that is not ours is refused
const other = pay(theirs.metaAddress, 10n ** 16n, 20_500);
assert.equal((await call('sweep', { stealthAddress: other.stealthAddress, blockNumber: 20_500 })).ok, false);

// 7. lock zero-fills: sync and sweep fail until the next unlock
await ok('lock');
assert.equal((await call('sync')).ok, false);
assert.equal((await call('sweep', { stealthAddress: late.stealthAddress, blockNumber: 20_400 })).ok, false);

// 8. every read went through the app's door, filed under 'stealth', to the one host it was given
assert.deepEqual([...seenHosts], ['rpc.example stealth']);
console.log('stealth-engine selftest: ok');
