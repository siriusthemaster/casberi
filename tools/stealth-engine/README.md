# Stealth receive engine

ERC-5564 and ERC-6538 stealth receiving, with the ERC-8441 hybrid scheme on top, as one script the app can run in a hidden web view, the same way it runs the Privacy Pools engine. It answers prd §1538's open item: "Stealth Receive stays open if built on the phone with no server."

The scan runs on the phone. The engine reads the Announcer's logs through the app's network door (so through Tor), matches them against a viewing key held only in the page's memory, and hands Swift the payments it found. No indexer, no server, no account with anyone.

| Output | Committed at |
| --- | --- |
| The engine | `Casberi/Casberi/Resources/stealth-engine.js` (0.20 MB, gzip 0.07 MB) |

The engine is [`@ephmoney/stealth-receive`](https://github.com/siriusthemaster/stealth-receive) 0.5.1 (MIT, its noble crypto) plus viem's signer, pinned exactly. `src/engine.js` is the only code here that is new.

## Reproducing the committed bundle

```sh
npm ci
```

```sh
node build.mjs --check
```

`--check` rebuilds in memory and fails if the committed file differs. `node build.mjs` writes the file and prints its size and SHA-256. The build also fails if the output names a Node module.

## Checking it

```sh
node selftest.mjs
```

Runs the committed bundle in a context that has browser globals only (no `require`, `process` or `Buffer`), with `webkit.messageHandlers.engineNet` answered by an in-memory chain. It pays the account with the SDK's sender and checks that the engine finds the payment among someone else's, resumes from a persisted state, signs a sweep whose signer recovers to the one-time address, refuses an address that is not the user's, keeps key material out of `state`, and fails after `lock`. No network, no real key.

## The entry point

`casberiEngine.call(method, paramsJSON)` always resolves to `{"ok":true,"value":...}` or `{"ok":false,"error":{"name","message"}}`, the same envelope as the Privacy Pools engine.

| Method | What it does |
| --- | --- |
| `open({ account, chainId, rpcUrl, startBlock, state? })` | Ethereum or Sepolia only, `https` only, and the node must report the same chain id. `state` is what `sync` last returned. |
| `keyRequest()` | The fixed message Swift signs with the account's deterministic (RFC 6979) key. |
| `unlock({ signature })` | Derives the keys from that signature. Returns the meta-address, its `st:eth:` URI and the registration transactions (unsigned). |
| `sync()` | Reads new Announcer logs from the stored cursor, halves the page when the node refuses a range. Returns only new payments and the `state` to persist. |
| `payments()` | Everything found so far. |
| `sweep({ stealthAddress, blockNumber?, to? })` | A signed raw transaction from the one-time address to `to` (default: the account), everything minus the fee, gas from `eth_estimateGas`, with a warning when the destination is a known EIP-7702 poisoning delegate. |
| `state()`, `lock()` | The public state; zero-fill the keys. |

What crosses back to Swift is public: meta-address, payments, a signed raw transaction. `state` holds the cursor, the page size and found payments (address, block, transaction hash, amount). The viewing key, the spending key and the one-time keys are never in it. Nothing here broadcasts: Swift shows the sweep in plain words and sends it through the app's own funnel.

## What the Swift side still needs (not in this change)

This change adds the engine and its checks only. It was written on Linux, where Xcode does not run, so none of the Swift or the project file is touched and nothing here has been built into the app.

- A reader for `stealth-engine.js` beside `PrivacyEngine.swift`, reusing `engineNet` and `engineLog`, with `purpose: 'stealth'` filed in the receipts ledger.
- An entry in `NetworkReach` for the RPC host the engine is given, and Tor for these reads like any read that names a wallet.
- A signature source: the app signs `keyRequest().message` with a key whose signatures are deterministic. If the account's signer cannot promise that, derive a 32-byte seed in the keyring and use the SDK's `generatePqKeys({ master })` with `createPqReceiver` instead; the rest of the engine is the same.
- Receive: show the `st:eth:` URI and a QR beside the existing private and public addresses, with registration optional and its gas shown from `eth_estimateGas`.
- A line in `Resources/Licenses.md` for `@ephmoney/stealth-receive`, noble and viem (all MIT).

## Honest limits

Spending from a one-time address is ordinary ECDSA. Discovery under the hybrid scheme needs both ML-KEM-768 and secp256k1 broken to link a payment to you, scheme 1 discovery is classical only, and the kit labels each payment that way. The package has not been independently reviewed. Native ETH only for now; tokens would need a sweep per token.
