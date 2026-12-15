// Casberi's stealth receive engine: ERC-5564 and ERC-6538 receiving, with the ERC-8441 hybrid scheme on top,
// driven from Swift through one entry point, `casberiEngine.call(method, paramsJSON)`, which always resolves
// to a JSON envelope, the same shape as the Privacy Pools engine's:
//   {"ok":true,"value":...}  or  {"ok":false,"error":{"name":...,"message":...}}
//
// Scanning runs here, on the phone: eth_getLogs on the Announcer, matched against the viewing key in this page's
// memory. There is no server and no indexer. The one network door is net.js (the app sends every read through
// Tor and checks the host). What crosses back to Swift is public (meta-address, payments, a signed raw
// transaction) plus a persistable `state` of public data (cursor, page size, found payments). The viewing
// key, spending key and one-time keys never leave this page and are never written to `state`.
//
// Nothing here broadcasts. `sweep` returns a signed raw transaction from the one-time address to your
// account; Swift shows it in plain words, then sends it through the app's own funnel.
import './net.js';
import { createStealthWalletKit } from '@ephmoney/stealth-receive/pq';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress } from 'viem';

const NETWORKS = new Set([11155111, 1]);
const hexOf = (n) => `0x${BigInt(n).toString(16)}`;

function rpcProvider(rpcUrl) {
  let id = 0;
  return {
    async request({ method, params = [] }) {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      if (!res.ok) throw Object.assign(new Error(`rpc ${method}: HTTP ${res.status}`), { code: -32005 });
      const j = await res.json();
      if (j.error) throw Object.assign(new Error(j.error.message ?? 'rpc error'), { code: j.error.code, data: j.error.data });
      return j.result;
    },
  };
}

// Public data only: the kit writes a cursor, the page size and found payments (address, block, tx hash, amount).
function mapStorage(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, String(v)), dump: () => Object.fromEntries(m) };
}

let session = null; // { kit, storage, account, chainId, provider }
const live = () => {
  if (!session) throw Object.assign(new Error('call open first'), { name: 'NotOpen' });
  return session;
};

const methods = {
  // open({ account, chainId, rpcUrl, startBlock, state?, schemes?, commitmentsRegistry? })
  async open({ account, chainId, rpcUrl, startBlock, state, schemes, commitmentsRegistry }) {
    if (!NETWORKS.has(chainId)) throw Object.assign(new Error(`chain ${chainId} is not supported here`), { name: 'BadChain' });
    if (typeof rpcUrl !== 'string' || !rpcUrl.startsWith('https://')) throw Object.assign(new Error('rpcUrl must be https'), { name: 'BadRpc' });
    const provider = rpcProvider(rpcUrl);
    const got = Number(BigInt(await provider.request({ method: 'eth_chainId' })));
    if (got !== chainId) throw Object.assign(new Error(`the node is on chain ${got}, not ${chainId}`), { name: 'WrongChain' });
    session?.kit.lock();
    const storage = mapStorage(state ?? {});
    const kit = createStealthWalletKit({ provider, storage, account: getAddress(account), startBlock, schemes, commitmentsRegistry });
    session = { kit, storage, account: getAddress(account), chainId, provider };
    return { locked: kit.locked, account: session.account };
  },

  // The fixed message Swift signs with the account's deterministic (RFC 6979) key; the signature is the seed.
  keyRequest() {
    return live().kit.keyRequest();
  },

  // unlock({ signature }) -> the meta-address to show (and its st:eth: URI) and the registration transactions.
  unlock({ signature }) {
    const u = live().kit.unlock(signature);
    return {
      metaAddress: u.metaAddress,
      metaUri: u.metaUri,
      classicMetaAddress: u.classicMetaAddress,
      registerTx: u.registerTx,
      commitTx: u.commitTx,
      registerTxs: u.registerTxs,
    };
  },

  // Scan new Announcer logs from the stored cursor. Returns only what is new, plus the state to persist.
  async sync() {
    const s = live();
    const r = await s.kit.sync();
    return { ...r, state: s.storage.dump() };
  },

  async payments() {
    return live().kit.payments();
  },

  // sweep({ stealthAddress, blockNumber?, to? }) -> a signed raw type-2 transaction moving everything but the fee.
  // The one-time key is used here, once, and dropped.
  async sweep({ stealthAddress, blockNumber, to }) {
    const s = live();
    const p = await s.kit.prepareSweep({ stealthAddress, blockNumber }, to ? { to } : {});
    const signer = privateKeyToAccount(p.privateKey);
    if (signer.address.toLowerCase() !== p.tx.from.toLowerCase()) throw Object.assign(new Error('key does not match the one-time address'), { name: 'KeyMismatch' });
    const nonce = Number(BigInt(await s.provider.request({ method: 'eth_getTransactionCount', params: [p.tx.from, 'pending'] })));
    const raw = await signer.signTransaction({
      type: 'eip1559',
      chainId: s.chainId,
      nonce,
      to: p.tx.to,
      value: BigInt(p.tx.value),
      gas: BigInt(p.tx.gas),
      maxFeePerGas: BigInt(p.tx.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(p.tx.maxPriorityFeePerGas),
    });
    return {
      rawTx: raw,
      from: p.tx.from,
      to: p.tx.to,
      value: p.tx.value,
      gas: p.tx.gas,
      maxFeePerGas: p.tx.maxFeePerGas,
      feeWei: hexOf(BigInt(p.tx.gas) * BigInt(p.tx.maxFeePerGas)),
      destination: p.destination,
      label: p.label,
      schemeId: p.schemeId,
    };
  },

  state() {
    return { state: live().storage.dump() };
  },

  lock() {
    session?.kit.lock();
    return { locked: true };
  },
};

globalThis.casberiEngine = {
  async call(method, paramsJSON) {
    try {
      const fn = Object.hasOwn(methods, method) ? methods[method] : null;
      if (!fn) throw Object.assign(new Error(`no method ${method}`), { name: 'UnknownMethod' });
      const value = await fn(paramsJSON ? JSON.parse(paramsJSON) : {});
      return JSON.stringify({ ok: true, value }, (_, v) => (typeof v === 'bigint' ? hexOf(v) : v));
    } catch (error) {
      return JSON.stringify({ ok: false, error: { name: String(error?.name ?? 'Error'), message: String(error?.message ?? error).slice(0, 600) } });
    }
  },
};
try { globalThis.webkit.messageHandlers.engineLog.postMessage('ready'); } catch {}
