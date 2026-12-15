// The web view's ONE door to the network, same contract as privacy-pools-engine/src/net.js:
// every request goes to the app (`engineNet`), which checks the host against NetworkReach and sends
// it through its one funnel (Tor for anything that names a wallet). The page's CSP allows
// `connect-src casberi-engine:` only, so a direct https request fails in WebKit before it leaves.
// Imported first, so it is in place before anything looks for `fetch`.

function headersObject(headers) {
  const out = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => { out[key] = value; });
  return out;
}

async function engineFetch(input, init = {}) {
  const request = input instanceof Request ? input : null;
  const url = request ? request.url : String(input);
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = headersObject(init.headers ?? request?.headers);
  const body = init.body == null ? (request && method !== 'GET' ? await request.text() : null) : String(init.body);
  if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  let reply;
  try {
    // `purpose` files the request under the stealth service in the app's receipts ledger.
    reply = await globalThis.webkit.messageHandlers.engineNet.postMessage({ url, method, headers, body, purpose: 'stealth' });
  } catch (refusal) {
    throw new TypeError(`Failed to fetch (${String(refusal?.message ?? refusal)})`);
  }
  const nullBody = [101, 204, 205, 304].includes(reply.status);
  const bytes = nullBody ? null : Uint8Array.from(atob(reply.body64 ?? ''), (c) => c.charCodeAt(0));
  return new Response(bytes, { status: reply.status, headers: reply.headers ?? {} });
}

globalThis.fetch = engineFetch;
