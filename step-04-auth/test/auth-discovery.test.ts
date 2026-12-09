import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The discovery documents an MCP client fetches after its first 401. They
// come from Better Auth's mcp() and cimd() plugins; these tests pin what
// Claude and ChatGPT rely on. BETTER_AUTH_URL comes from .dev.vars
// (http://localhost:8787) in tests and local dev.
const base = env.BETTER_AUTH_URL;
const get = (path: string) => exports.default.fetch(new Request(`${base}${path}`));

describe("OAuth discovery", () => {
  it("serves protected-resource metadata for /mcp that names our auth server", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();
    expect(metadata.resource).toBe(`${base}/mcp`);
    expect(metadata.authorization_servers).toHaveLength(1);
    expect(metadata.authorization_servers[0]!.startsWith(base)).toBe(true);
  });

  it("serves authorization-server metadata that prefers CIMD and keeps DCR as a fallback", async () => {
    const pr = await (await get("/.well-known/oauth-protected-resource/mcp")).json<{ authorization_servers: string[] }>();
    const issuer = new URL(pr.authorization_servers[0]!);
    // RFC 8414: the issuer's path goes after the well-known segment.
    const path = `/.well-known/oauth-authorization-server${issuer.pathname === "/" ? "" : issuer.pathname}`;
    const response = await get(path);
    expect(response.status).toBe(200);
    const metadata = await response.json<Record<string, unknown>>();
    expect(metadata.issuer).toBe(issuer.toString().replace(/\/$/, ""));
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toEqual(expect.any(String));
    expect(metadata.code_challenge_methods_supported).toContain("S256");
  });
});
