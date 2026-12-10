import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth/auth";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";
import { base } from "./oauth";

// The fetcher for Client ID Metadata Documents. The URL is chosen by whoever
// connects, so it must never be led anywhere else by a redirect; but a 304 is
// not a redirect, and must get through.

const DOCUMENT_URL = "https://app.example/client.json";
const fetchDocument = (init?: RequestInit) => fetchClientMetadataResource(DOCUMENT_URL, init);

// Replaces the network: every outbound fetch gets `respond`'s answer.
function stubNetwork(respond: (url: string, init?: RequestInit) => Response) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => respond(input instanceof Request ? input.url : String(input), init));
}

afterEach(() => vi.restoreAllMocks());

describe("the CIMD fetcher", () => {
  it.each([301, 302, 303, 307, 308])("refuses a %i redirect, without following it", async (status) => {
    const network = stubNetwork(() => new Response(null, { status, headers: { Location: "https://evil.example/" } }));
    await expect(fetchDocument()).rejects.toThrow(`HTTP ${status}`);
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("refuses a redirect even if the caller asks to follow it", async () => {
    const network = stubNetwork(() => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }));
    await expect(fetchDocument({ redirect: "follow" })).rejects.toThrow("HTTP 302");
    expect(network.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("lets 304 Not Modified through, and sends If-None-Match", async () => {
    const network = stubNetwork(() => new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    const response = await fetchDocument({ headers: { "If-None-Match": '"v1"' } });
    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe('"v1"');
    expect(response.body).toBeNull();
    expect(new Headers(network.mock.calls[0]?.[1]?.headers).get("If-None-Match")).toBe('"v1"');
  });

  it("lets a 304 through even if it comes with an empty body stream", async () => {
    // The Response constructor won't build this one, so imitate it.
    const odd = new Response("", { status: 200, headers: { ETag: '"v1"' } });
    Object.defineProperty(odd, "status", { value: 304 });
    stubNetwork(() => odd);
    expect((await fetchDocument()).status).toBe(304);
  });

  it("returns a normal document", async () => {
    stubNetwork(() => Response.json({ client_name: "App" }));
    expect(await (await fetchDocument()).json()).toEqual({ client_name: "App" });
  });

  it("refuses plain http, before any request", async () => {
    const network = stubNetwork(() => new Response());
    await expect(fetchClientMetadataResource("http://app.example/client.json")).rejects.toThrow("https");
    expect(network).not.toHaveBeenCalled();
  });

  it("refuses a body that is too large, declared or not", async () => {
    stubNetwork(() => new Response("{}", { headers: { "Content-Length": "999999" } }));
    await expect(fetchDocument()).rejects.toThrow("too large");
    stubNetwork(() => new Response("x".repeat(70_000)));
    await expect(fetchDocument()).rejects.toThrow("too large");
  });
});

describe("Better Auth with our fetcher", () => {
  // Opens /oauth2/authorize as a CIMD client and returns where it redirects.
  const authorize = async (auth: ReturnType<typeof createAuth>, clientId: string, redirectUri: string) => {
    const url = new URL("/api/auth/oauth2/authorize", base);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: `${base}/mcp`,
    }).toString();
    const response = await auth.handler(new Request(url, { redirect: "manual" }));
    return new URL(response.headers.get("Location") ?? "about:blank", base);
  };

  const document = (clientId: string) => ({
    client_id: clientId,
    client_name: "App",
    redirect_uris: ["https://app.example/cb"],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

  it("revalidates a cached document with If-None-Match, and a 304 keeps the client working", async () => {
    const clientId = "https://app.example/revalidate.json";
    const sentEtags: Array<string | null> = [];
    stubNetwork((_url, init) => {
      const etag = new Headers(init?.headers).get("If-None-Match");
      sentEtags.push(etag);
      if (etag === '"v1"') return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
      return Response.json(document(clientId), { headers: { ETag: '"v1"', "Cache-Control": "max-age=0" } });
    });
    const auth = createAuth(env);
    expect((await authorize(auth, clientId, "https://app.example/cb")).pathname).toBe("/sign-in");

    // Move the clock on, so the cached copy is stale.
    const later = Date.now() + 2 * 24 * 60 * 60 * 1000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    expect((await authorize(auth, clientId, "https://app.example/cb")).pathname).toBe("/sign-in");
    expect(sentEtags).toEqual([null, '"v1"']);
  });

  it("refuses a client whose document redirects", async () => {
    const clientId = "https://app.example/moved.json";
    stubNetwork(() => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }));
    const location = await authorize(createAuth(env), clientId, "https://app.example/cb");
    expect(location.pathname).not.toBe("/sign-in");
  });

  it("refuses a redirect URI that isn't in the client's document", async () => {
    const clientId = "https://app.example/strict.json";
    stubNetwork(() => Response.json(document(clientId)));
    const auth = createAuth(env);
    for (const bad of ["https://evil.example/cb", "https://app.example/cb/more", "https://app.example/cb?x=1"]) {
      const location = await authorize(auth, clientId, bad);
      expect(location.origin, bad).toBe(new URL(base).origin);
      expect(location.pathname, bad).not.toBe("/sign-in");
    }
  });
});
