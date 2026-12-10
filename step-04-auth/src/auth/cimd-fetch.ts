import type { cimd } from "@better-auth/cimd";

// The fetcher type the CIMD plugin expects, taken from the plugin itself so
// it always matches the installed version.
type ClientMetadataResourceFetch = Parameters<typeof cimd>[0]["fetchClientMetadataResource"];

// Better Auth ships a fetcher for Node (@better-auth/cimd/node) that pins the
// resolved IP address on a raw socket. Workers have no raw sockets, so this is
// our own fetcher for Client ID Metadata Documents (and a client's jwks_uri).
//
// What it guards against: a client_id is a URL the *client* chooses, so the
// server is being asked to fetch an attacker-supplied URL. We only allow
// https, never follow a redirect (a redirect could point somewhere the
// original URL was not allowed to), give up after a few seconds and refuse
// large bodies. What it can't do: pin the IP address. On Workers, outbound
// fetches go out through Cloudflare's network rather than from inside your own
// private network, which is where that risk mostly comes from.

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024; // A metadata document is a few hundred bytes.

// Every redirect status. 304 Not Modified is not one: the plugin revalidates a
// cached document with If-None-Match, and a 304 means "your copy is still good".
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`Client metadata must be fetched over https: ${url.origin}`);
  }

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(url, { ...init, redirect: "manual", signal });

  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(`Client metadata request was redirected (HTTP ${response.status}); redirects are not followed`);
  }

  // A 304 has no body, and the Response constructor throws if given one (even
  // an empty one), so pass on just the status and headers.
  if (response.status === 304) {
    await response.body?.cancel();
    return new Response(null, { status: 304, statusText: response.statusText, headers: response.headers });
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error(`Client metadata is too large (${declaredLength} bytes)`);
  }

  // Read the body ourselves, so a server that omits or lies about
  // Content-Length still can't send more than MAX_BYTES.
  const body = await readCapped(response, MAX_BYTES);
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Client metadata is too large (over ${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
